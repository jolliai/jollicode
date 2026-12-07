import { expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Context, Effect, Exit, Layer, Stream } from "effect"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Environment } from "@opencode/core/environment/index"
import { Isolation } from "@opencode/core/isolation"
import { ProtectedPaths } from "@opencode/core/isolation/paths"
import { HostPrograms } from "@opencode/core/host-programs"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { tmpdirScoped } from "./fixture/tmpdir"
import { withEnv } from "./fixture/env"
import { testEffect } from "./lib/effect"

const global = Layer.unwrap(
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped().pipe(Effect.orDie)
    return Global.layerWith({
      home: tmp.path,
      data: path.join(tmp.path, "data"),
      cache: path.join(tmp.path, "cache"),
      config: path.join(tmp.path, "config"),
      state: path.join(tmp.path, "state"),
      tmp: path.join(tmp.path, "tmp"),
      bin: path.join(tmp.path, "bin"),
      log: path.join(tmp.path, "data", "log"),
      repos: path.join(tmp.path, "data", "repos"),
    })
  }),
)
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Global.node, FSUtil.node, AppProcess.node, HostPrograms.node, Isolation.node, Database.node]),
    [Global.node.replace(global), Isolation.node.replace(Isolation.testLayer(true))],
  ),
)
const fixture = Effect.fnUntraced(function* (database?: Database.Options) {
  const global = yield* Global.Service
  const layer = database ? ProtectedPaths.layer.pipe(Layer.provide(Database.layer(database))) : ProtectedPaths.layer
  const context = yield* Layer.build(layer)
  const paths = Context.get(context, ProtectedPaths.Service)
  const processes = yield* AppProcess.Service
  const files = Environment.makeFiles(Environment.makeLocalDriver(processes, paths))
  return { global, paths, files }
})

it.live("classifies database channels, journals, backups, service credentials and process metadata", () =>
  Effect.gen(function* () {
    const env = yield* fixture()
    for (const file of [
      path.join(env.global.data, "jollicode.db"),
      path.join(env.global.data, "opencode-next.db-wal"),
      path.join(env.global.data, "preview.db-shm"),
      path.join(env.global.data, "auth.json"),
      path.join(env.global.data, "backups", "jolli-checkpoint.db"),
      path.join(env.global.data, "log", "run.log"),
      path.join(env.global.state, "anything"),
      path.join(env.global.config, "service-dev.json"),
      // Windows has no native /proc namespace; its rooted paths resolve on the current drive.
      ...(process.platform === "win32" ? [] : ["/proc/self/environ", "/proc/thread-self/fd/3", "/proc/1234/mem"]),
    ])
      expect(yield* env.paths.classify(file)).toBe("secret")
    expect(yield* env.paths.classify(path.join(env.global.cache, "plugin.js"))).toBe("readonly")
    expect(yield* env.paths.classify(path.join(env.global.config, "jollicode.json"))).toBe("readonly")
    expect(yield* env.paths.classify(path.join(env.global.data, "tool-output", "result.txt"))).toBe("ordinary")
    expect(yield* env.paths.classify(path.join(env.global.config, "project", "id", "skills", "SKILL.md"))).toBe(
      "ordinary",
    )
  }),
)

it.live("protects the configured database and its journals outside the application data directory", () =>
  Effect.gen(function* () {
    const global = yield* Global.Service
    const project = path.join(global.home, "project")
    const database = path.join(project, "fixture.sqlite")
    const ordinary = path.join(project, "ordinary.txt")
    yield* Effect.promise(() => Bun.write(ordinary, "ordinary"))
    const env = yield* fixture({ path: database })
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      expect(yield* env.paths.classify(database + suffix)).toBe("secret")
      expect(yield* env.paths.excludes(project)).toContain("fixture.sqlite" + suffix)
    }
    expect(yield* env.files.list(project)).toEqual([{ name: "ordinary.txt", type: "file" }])
    expect(yield* env.files.read(database).pipe(Effect.flip)).toBeInstanceOf(Environment.Failed)
    expect(yield* env.paths.assert(project, "write").pipe(Effect.flip)).toBeInstanceOf(Error)
  }),
)

it.live("resolves an ordinary directory that appears before the missing-path readlink fallback", () =>
  Effect.gen(function* () {
    const global = yield* Global.Service
    const fsutil = yield* FSUtil.Service
    const directory = path.join(global.home, "ordinary")
    const env = yield* fixture().pipe(
      Effect.provideService(FSUtil.Service, {
        ...fsutil,
        realPath: (file) =>
          fsutil
            .realPath(file)
            .pipe(
              Effect.tapError((error) =>
                file === directory && error.reason._tag === "NotFound"
                  ? Effect.promise(() => fs.mkdir(directory))
                  : Effect.void,
              ),
            ),
      }),
    )
    expect(yield* env.paths.canonical(directory)).toBe(yield* fsutil.realPath(directory))
  }),
)

it.live("denies all local content paths to secret files and preserves ordinary I/O", () =>
  Effect.gen(function* () {
    const env = yield* fixture()
    const secret = path.join(env.global.data, "account.db")
    const normal = path.join(env.global.home, "project", "file.txt")
    yield* Effect.promise(() => Bun.write(secret, "synthetic-token"))
    yield* env.files.write(normal, new TextEncoder().encode("ordinary"))
    expect(new TextDecoder().decode((yield* env.files.read(normal)).bytes)).toBe("ordinary")
    for (const operation of [
      env.files.read(secret).pipe(Effect.asVoid),
      env.files.read(secret, { offset: 0, length: 0 }).pipe(Effect.asVoid),
      env.files.stat(secret).pipe(Effect.asVoid),
      env.files.write(secret, new Uint8Array()),
      env.files.append(secret, new Uint8Array()),
      env.files.remove(secret),
      env.files.move(secret, normal),
    ])
      expect(Exit.isFailure(yield* operation.pipe(Effect.exit))).toBe(true)
    expect(Exit.isFailure(yield* Environment.stream(env.files, secret).pipe(Stream.runCollect, Effect.exit))).toBe(true)
    expect(yield* Effect.promise(() => Bun.file(secret).text())).toBe("synthetic-token")
    expect((yield* env.files.list(env.global.data)).some((entry) => entry.name === "account.db")).toBe(false)
  }),
)

it.live("refuses readonly writes and removal or moves of protected ancestors", () =>
  Effect.gen(function* () {
    const env = yield* fixture()
    const file = path.join(env.global.config, "jollicode.json")
    yield* Effect.promise(() => Bun.write(file, "{}"))
    expect((yield* env.files.read(file)).bytes.length).toBe(2)
    for (const operation of [
      env.files.write(file, new Uint8Array()),
      env.files.append(file, new Uint8Array()),
      env.files.remove(env.global.home),
      env.files.move(env.global.home, path.join(env.global.home, "moved")),
    ])
      expect(Exit.isFailure(yield* operation.pipe(Effect.exit))).toBe(true)
    expect(yield* Effect.promise(() => Bun.file(file).text())).toBe("{}")
  }),
)

if (process.platform !== "win32")
  it.live("follows existing and dangling symlinks before deciding whether bytes may be read or written", () =>
    Effect.gen(function* () {
      const env = yield* fixture()
      const secret = path.join(env.global.data, "token.db")
      const link = path.join(env.global.home, "visible.txt")
      const dangling = path.join(env.global.home, "new.txt")
      yield* Effect.promise(() => Bun.write(secret, "token"))
      yield* Effect.promise(() => fs.symlink(secret, link))
      yield* Effect.promise(() => fs.symlink(path.join(env.global.config, "future.json"), dangling))
      expect(yield* env.paths.classify(link)).toBe("secret")
      expect(yield* env.paths.classify(dangling)).toBe("readonly")
      expect(Exit.isFailure(yield* env.files.read(link).pipe(Effect.exit))).toBe(true)
      expect(Exit.isFailure(yield* env.files.write(dangling, new Uint8Array()).pipe(Effect.exit))).toBe(true)
    }),
  )

it.live("uses git's parser to protect included global configuration files", () =>
  Effect.gen(function* () {
    const global = yield* Global.Service
    const include = path.join(global.home, "shared config.txt")
    yield* Effect.promise(() =>
      Bun.write(path.join(global.home, ".gitconfig"), '[include]\npath = "shared config.txt" # comment\n'),
    )
    yield* Effect.promise(() => Bun.write(include, '[filter "safe"]\nclean = cat\n'))
    const paths = yield* withEnv(
      { HOME: global.home, XDG_CONFIG_HOME: path.join(global.home, ".config"), GIT_CONFIG_GLOBAL: undefined },
      () =>
        Layer.build(ProtectedPaths.layer).pipe(Effect.map((context) => Context.get(context, ProtectedPaths.Service))),
    )
    expect(yield* paths.classify(include)).toBe("readonly")
  }),
)

it.live("provides search exclusions and retains an explicit inactive control", () =>
  Effect.gen(function* () {
    const env = yield* fixture()
    expect(yield* env.paths.excludes(env.global.home)).toContain("data/*.db")
    expect(yield* env.paths.excludes(env.global.state)).toEqual(["**"])
    const disabled = yield* Layer.build(Isolation.testLayer(false))
    const inactive = Context.get(
      yield* Layer.build(ProtectedPaths.layer).pipe(
        Effect.provideService(Isolation.Service, Context.get(disabled, Isolation.Service)),
      ),
      ProtectedPaths.Service,
    )
    expect(yield* inactive.classify(path.join(env.global.data, "account.db"))).toBe("ordinary")
  }),
)

// Windows symlink creation needs a privilege CI runners do not grant to unelevated tests.
if (process.platform !== "win32")
  it.live("keeps protecting an application path that cannot be resolved instead of failing startup", () =>
    Effect.gen(function* () {
      const global = yield* Global.Service
      const loop = path.join(global.home, "profile-loop")
      yield* Effect.promise(() => fs.symlink(loop, loop))
      const paths = yield* withEnv({ JOLLICODE_DESKTOP_USER_DATA: loop }, () =>
        Layer.build(ProtectedPaths.layer).pipe(Effect.map((context) => Context.get(context, ProtectedPaths.Service))),
      )
      expect(yield* paths.classify(path.join(loop, "Cookies"))).toBe("secret")
      expect(yield* paths.classify(path.join(global.home, "project", "file.txt"))).toBe("ordinary")
    }),
  )
