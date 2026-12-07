import { expect } from "bun:test"
import { NodeFileSystem } from "@effect/platform-node"
import fs from "node:fs/promises"
import path from "node:path"
import { Context, Effect, Exit, Layer, PlatformError, Stream } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Environment } from "@opencode/core/environment/index"
import { Isolation } from "@opencode/core/isolation"
import { ProtectedPaths } from "@opencode/core/isolation/paths"
import { ProtectedFile } from "@opencode/core/isolation/file"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { FSUtil } from "@opencode/util/fs-util"
import { AppProcess } from "@opencode/util/process"
import { tmpdirScoped } from "./fixture/tmpdir"
import { withEnv } from "./fixture/env"
import { it } from "./lib/effect"

const secretText = "synthetic-service-secret-preserve-all-bytes"
const configText = '{"synthetic":"readonly-preserve-all-bytes"}'
const bytes = (text: string) => new TextEncoder().encode(text)
const text = (value: Uint8Array) => new TextDecoder().decode(value)

const fixture = Effect.fnUntraced(function* (backupsUnavailable = false) {
  const temporary = yield* tmpdirScoped()
  const root = temporary.path
  const global = {
    home: path.join(root, "home"),
    data: path.join(root, "data"),
    state: path.join(root, "state"),
    config: path.join(root, "config"),
    cache: path.join(root, "cache"),
    tmp: path.join(root, "tmp"),
    log: path.join(root, "data", "log"),
    bin: path.join(root, "bin"),
    repos: path.join(root, "repos"),
  }
  const project = path.join(root, "project")
  const secret = path.join(global.data, "account.db")
  const config = path.join(global.config, "jollicode.json")
  const directoryReads = { count: 0 }
  const backups = path.join(global.data, "backups")
  yield* Effect.promise(async () => {
    await Promise.all([...Object.values(global), project].map((directory) => fs.mkdir(directory, { recursive: true })))
    await fs.writeFile(secret, secretText)
    await fs.writeFile(config, configText)
    if (backupsUnavailable) await fs.mkdir(backups)
  })
  const context = yield* withEnv(
    {
      HOME: global.home,
      XDG_CONFIG_HOME: path.join(global.home, ".config"),
      GIT_CONFIG_GLOBAL: path.join(global.home, ".gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_SYSTEM: undefined,
      GIT_CONFIG_COUNT: undefined,
      GIT_CONFIG_PARAMETERS: undefined,
      HGRCPATH: path.join(global.home, ".hgrc"),
    },
    () =>
      Layer.build(
        AppNodeBuilder.build(LayerNode.group([ProtectedPaths.node, AppProcess.node]), [
          Global.node.replace(Global.layerWith(global)),
          Isolation.node.replace(Isolation.testLayer(true)),
          FSUtil.node.replace(
            Layer.effect(
              FSUtil.Service,
              Effect.map(
                FSUtil.Service.pipe(Effect.provide(FSUtil.layer.pipe(Layer.provide(NodeFileSystem.layer)))),
                (filesystem) => ({
                  ...filesystem,
                  readDirectory: (directory) =>
                    backupsUnavailable && directory === backups
                      ? Effect.fail(
                          PlatformError.systemError({
                            _tag: "PermissionDenied",
                            module: "FileSystem",
                            method: "readDirectory",
                            pathOrDescriptor: directory,
                          }),
                        )
                      : filesystem.readDirectory(directory).pipe(
                          Effect.tap(() =>
                            Effect.sync(() => {
                              directoryReads.count++
                            }),
                          ),
                        ),
                }),
              ),
            ),
          ),
        ]),
      ),
  )
  const paths = Context.get(context, ProtectedPaths.Service)
  const processes = Context.get(context, AppProcess.Service)
  const make = (policy = paths) => Environment.makeFiles(Environment.makeLocalDriver(processes, policy))
  return { global, project, secret, config, paths, make, files: make(), directoryReads }
})

it.live("keeps ordinary files usable when backups cannot be enumerated and refuses unverifiable hardlinks", () =>
  Effect.gen(function* () {
    const input = yield* fixture(true)
    const file = path.join(input.project, "ordinary.txt")
    const alias = path.join(input.project, "alias.txt")
    yield* Effect.promise(() => fs.writeFile(file, "ordinary"))
    expect(text((yield* input.files.read(file)).bytes)).toBe("ordinary")
    expect(yield* input.paths.classify(path.join(input.global.data, "backups", "unknown"))).toBe("secret")
    yield* Effect.promise(() => fs.link(file, alias))
    expect(yield* input.files.read(alias).pipe(Effect.isFailure)).toBe(true)
  }),
)

/** Decorate the existing policy dependency; all checks remain real and the swap runs at a precise boundary. */
function afterCheck(
  input: Effect.Success<ReturnType<typeof fixture>>,
  file: string,
  access: ProtectedPaths.Access,
  swap: () => Promise<void>,
) {
  const state = { switched: false }
  const files = input.make({
    ...input.paths,
    assert: (absolute, intent, opened) =>
      input.paths.assert(absolute, intent, opened).pipe(
        Effect.tap(() => {
          if (absolute !== file || intent !== access || state.switched) return Effect.void
          state.switched = true
          return Effect.promise(swap)
        }),
      ),
  })
  return { files, switched: () => state.switched }
}

it.live("denies secret hardlink reads and multi-linked writes while ordinary I/O remains available", () =>
  Effect.gen(function* () {
    const input = yield* fixture()
    const secretAlias = path.join(input.project, "ordinary-name.txt")
    const configAlias = path.join(input.project, "linked-config.txt")
    const shared = path.join(input.project, "shared.txt")
    const sharedAlias = path.join(input.project, "shared-alias.txt")
    yield* Effect.promise(async () => {
      await fs.link(input.secret, secretAlias)
      await fs.link(input.config, configAlias)
      await fs.writeFile(shared, "ordinary linked bytes")
      await fs.link(shared, sharedAlias)
    })
    for (const operation of [
      input.files.read(secretAlias).pipe(Effect.asVoid),
      input.files.read(secretAlias, { offset: 0, length: 0 }).pipe(Effect.asVoid),
      Environment.stream(input.files, secretAlias).pipe(Stream.runCollect, Effect.asVoid),
      input.files.write(secretAlias, bytes("overwrite")),
      input.files.append(secretAlias, bytes("append")),
      input.files.write(configAlias, bytes("overwrite")),
      input.files.append(configAlias, bytes("append")),
    ])
      expect(Exit.isFailure(yield* operation.pipe(Effect.exit))).toBe(true)
    expect(text((yield* input.files.read(configAlias)).bytes)).toBe(configText)
    expect(text((yield* input.files.read(sharedAlias)).bytes)).toBe("ordinary linked bytes")
    const ordinary = path.join(input.project, "ordinary.txt")
    yield* input.files.write(ordinary, bytes("safe"))
    yield* input.files.append(ordinary, bytes(" append"))
    expect(text((yield* input.files.read(ordinary)).bytes)).toBe("safe append")
    expect(yield* Effect.promise(() => fs.readFile(input.secret, "utf8"))).toBe(secretText)
    expect(yield* Effect.promise(() => fs.readFile(input.config, "utf8"))).toBe(configText)
  }),
)

it.live("refreshes secret identities when a database journal appears after policy construction", () =>
  Effect.gen(function* () {
    const input = yield* fixture()
    const journal = path.join(input.global.data, "new-channel.db-wal")
    const alias = path.join(input.project, "later-journal.txt")
    yield* Effect.promise(async () => {
      await fs.writeFile(journal, secretText)
      await fs.link(journal, alias)
    })
    expect(Exit.isFailure(yield* input.files.read(alias).pipe(Effect.exit))).toBe(true)
    expect(Exit.isFailure(yield* input.files.write(alias, bytes("changed")).pipe(Effect.exit))).toBe(true)
    expect(yield* Effect.promise(() => fs.readFile(journal, "utf8"))).toBe(secretText)
  }),
)

it.live("retains a secret identity after its original name is removed", () =>
  Effect.gen(function* () {
    const input = yield* fixture()
    const alias = path.join(input.project, "retained.txt")
    yield* Effect.promise(async () => {
      await fs.link(input.secret, alias)
      await fs.unlink(input.secret)
    })
    expect((yield* Effect.promise(() => fs.stat(alias))).nlink).toBe(1)
    expect(Exit.isFailure(yield* input.files.read(alias).pipe(Effect.exit))).toBe(true)
    expect(yield* Effect.promise(() => fs.readFile(alias, "utf8"))).toBe(secretText)
  }),
)

for (const nested of [false, true])
  it.live(`rechecks ${nested ? "nested " : ""}protected namespaces when a hardlink's metadata does not change`, () =>
    Effect.gen(function* () {
      const input = yield* fixture()
      const directory = path.join(input.project, "movable")
      const file = path.join(directory, "content.txt")
      const alias = path.join(input.project, "ordinary-alias.txt")
      yield* Effect.promise(async () => {
        await fs.mkdir(directory)
        if (nested) await fs.mkdir(path.join(input.global.state, "nested"))
        await fs.writeFile(file, secretText)
        await fs.link(file, alias)
      })
      expect(text((yield* input.files.read(alias)).bytes)).toBe(secretText)
      const before = yield* Effect.promise(() => fs.stat(alias, { bigint: true }))
      yield* Effect.promise(() =>
        fs.rename(directory, path.join(input.global.state, ...(nested ? ["nested"] : []), "now-private")),
      )
      const after = yield* Effect.promise(() => fs.stat(alias, { bigint: true }))
      expect([after.dev, after.ino, after.ctimeNs, after.nlink]).toEqual([
        before.dev,
        before.ino,
        before.ctimeNs,
        before.nlink,
      ])
      expect(Exit.isFailure(yield* input.files.read(alias).pipe(Effect.exit))).toBe(true)
    }),
  )

it.live("reuses unchanged protected directory entries across separate ordinary hardlink reads", () =>
  Effect.gen(function* () {
    const input = yield* fixture()
    const file = path.join(input.project, "shared.txt")
    const alias = path.join(input.project, "shared-alias.txt")
    yield* Effect.promise(async () => {
      await fs.writeFile(file, "ordinary")
      await fs.link(file, alias)
    })
    expect(text((yield* input.files.read(alias)).bytes)).toBe("ordinary")
    const scans = input.directoryReads.count
    expect(scans).toBeGreaterThan(0)
    for (const target of [file, alias, file, alias]) {
      expect(yield* input.paths.classify(target)).toBe("ordinary")
      expect(text((yield* input.files.read(target)).bytes)).toBe("ordinary")
    }
    expect(input.directoryReads.count).toBe(scans)
  }),
)

it.live("streams an unchanged ordinary hardlink without rescanning private directories for every chunk", () =>
  Effect.gen(function* () {
    const input = yield* fixture()
    const file = path.join(input.project, "large.txt")
    const alias = path.join(input.project, "large-alias.txt")
    yield* Effect.promise(async () => {
      await fs.writeFile(file, "ordinary bytes\n".repeat(100_000))
      await fs.link(file, alias)
    })
    const observed = { chunks: 0, scans: 0 }
    yield* Environment.stream(input.files, alias).pipe(
      Stream.runForEach(() =>
        Effect.sync(() => {
          observed.chunks++
          if (observed.chunks === 1) observed.scans = input.directoryReads.count
          expect(input.directoryReads.count).toBe(observed.scans)
        }),
      ),
    )
    expect(observed.chunks).toBeGreaterThan(1)
  }),
)

it.live("accepts an existing case alias only for the same regular file in the exact approved parent", () =>
  Effect.gen(function* () {
    const input = yield* fixture()
    const file = path.join(input.project, "same.txt")
    const alias = path.join(input.project, "SAME.txt")
    const other = path.join(input.project, "other", "SAME.txt")
    yield* Effect.promise(() => fs.writeFile(file, "ordinary"))
    expect(yield* ProtectedFile.sameDestination(file, file)).toBe(true)
    const insensitive = yield* Effect.promise(() =>
      fs.access(alias).then(
        () => true,
        () => false,
      ),
    )
    if (insensitive) expect(yield* ProtectedFile.sameDestination(file, alias)).toBe(true)
    if (!insensitive) {
      yield* Effect.promise(() => fs.writeFile(alias, "different ordinary object"))
      expect(yield* ProtectedFile.sameDestination(file, alias)).toBe(false)
      if (process.platform !== "win32") {
        yield* Effect.promise(async () => {
          await fs.unlink(alias)
          await fs.symlink(file, alias)
        })
        expect(yield* ProtectedFile.sameDestination(file, alias)).toBe(false)
      }
    }
    yield* Effect.promise(async () => {
      await fs.mkdir(path.dirname(other))
      await fs.link(file, other)
    })
    expect(yield* ProtectedFile.sameDestination(file, other)).toBe(false)
  }),
)

it.live("fails closed when the kernel cannot identify an opened ordinary file", () =>
  Effect.gen(function* () {
    const input = yield* fixture()
    const file = path.join(input.project, "ordinary.txt")
    yield* Effect.promise(() => fs.writeFile(file, "ordinary"))
    const files = input.make({
      ...input.paths,
      handlePath: () => Effect.fail(new Error("Synthetic unavailable verifier")),
    })
    expect(Exit.isFailure(yield* files.read(file).pipe(Effect.exit))).toBe(true)
    expect(Exit.isFailure(yield* files.write(file, bytes("changed")).pipe(Effect.exit))).toBe(true)
    expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe("ordinary")
  }),
)

// Windows CI does not promise permission to create symlinks; hardlink coverage above runs on every platform.
if (process.platform !== "win32") {
  for (const initial of ["file", "directory", "missing"] as const)
    for (const replacement of ["file", "directory"] as const)
      it.live(`rechecks a secret symlink when its external ${initial} target becomes a ${replacement}`, () =>
        Effect.gen(function* () {
          const input = yield* fixture()
          const target = path.join(input.project, "external-target")
          const warm = path.join(input.project, "ordinary.txt")
          const warmAlias = path.join(input.project, "ordinary-link.txt")
          const alias = path.join(input.project, "replacement-alias.txt")
          yield* Effect.promise(async () => {
            if (initial === "file") await fs.writeFile(target, "previous target")
            if (initial === "directory") {
              await fs.mkdir(target)
              await fs.writeFile(path.join(target, "previous.txt"), "previous target")
            }
            await fs.symlink(target, path.join(input.global.state, "external-link"))
            await fs.writeFile(warm, "ordinary")
            await fs.link(warm, warmAlias)
          })
          expect(text((yield* input.files.read(warmAlias)).bytes)).toBe("ordinary")
          const before = yield* Effect.promise(() => fs.stat(input.global.state, { bigint: true }))
          const file = replacement === "directory" ? path.join(target, "replacement.txt") : target
          yield* Effect.promise(async () => {
            if (initial !== "missing") await fs.rename(target, `${target}.previous`)
            if (replacement === "directory") await fs.mkdir(target)
            await fs.writeFile(file, secretText)
            await fs.link(file, alias)
          })
          const after = yield* Effect.promise(() => fs.stat(input.global.state, { bigint: true }))
          expect([after.dev, after.ino, after.nlink, after.mtimeNs, after.ctimeNs]).toEqual([
            before.dev,
            before.ino,
            before.nlink,
            before.mtimeNs,
            before.ctimeNs,
          ])
          expect(Exit.isFailure(yield* input.files.read(alias).pipe(Effect.exit))).toBe(true)
          expect(
            Exit.isFailure(yield* Environment.stream(input.files, alias).pipe(Stream.runCollect, Effect.exit)),
          ).toBe(true)
        }),
      )

  for (const access of ["read", "write"] as const)
    it.live(`verifies the kernel target after a parent changes during ${access} open`, () =>
      Effect.gen(function* () {
        const input = yield* fixture()
        const parent = path.join(input.project, "parent")
        const file = path.join(parent, "account.db")
        yield* Effect.promise(async () => {
          await fs.mkdir(parent)
          await fs.writeFile(file, "ordinary original")
        })
        const state = { changed: false }
        const files = input.make({
          ...input.paths,
          canonical: (absolute) =>
            input.paths.canonical(absolute).pipe(
              Effect.tap(() => {
                if (absolute !== file || state.changed) return Effect.void
                state.changed = true
                return Effect.promise(async () => {
                  await fs.rename(parent, `${parent}.original`)
                  await fs.symlink(input.global.data, parent)
                })
              }),
            ),
        })
        const operation = access === "read" ? files.read(file) : files.write(file, bytes("changed"))
        expect(Exit.isFailure(yield* operation.pipe(Effect.exit))).toBe(true)
        expect(state.changed).toBe(true)
        expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe(secretText)
        expect(yield* Effect.promise(() => fs.readFile(path.join(`${parent}.original`, "account.db"), "utf8"))).toBe(
          "ordinary original",
        )
      }),
    )

  it.live("reads ordinary descriptor aliases but rejects a detached open file", () =>
    Effect.gen(function* () {
      const input = yield* fixture()
      const file = path.join(input.project, "descriptor.txt")
      yield* Effect.promise(() => fs.writeFile(file, "ordinary descriptor"))
      const handle = yield* Effect.acquireRelease(
        Effect.promise(() => fs.open(file, "r")),
        (handle) => Effect.promise(() => handle.close()),
      )
      expect(text((yield* input.files.read(`/dev/fd/${handle.fd}`)).bytes)).toBe("ordinary descriptor")
      yield* Effect.promise(() => fs.unlink(file))
      expect(Exit.isFailure(yield* input.files.read(`/dev/fd/${handle.fd}`).pipe(Effect.exit))).toBe(true)
    }),
  )

  for (const mode of ["whole", "empty-range", "stream"] as const)
    it.live(`refuses a secret symlink switched after the ${mode} read precheck`, () =>
      Effect.gen(function* () {
        const input = yield* fixture()
        const ordinary = path.join(input.project, "safe.txt")
        const alias = path.join(input.project, "switched.txt")
        yield* Effect.promise(async () => {
          await fs.writeFile(ordinary, "safe")
          await fs.symlink(ordinary, alias)
        })
        const raced = afterCheck(input, alias, "read", async () => {
          await fs.symlink(input.secret, `${alias}.next`)
          await fs.rename(`${alias}.next`, alias)
        })
        const operation =
          mode === "stream"
            ? Environment.stream(raced.files, alias).pipe(Stream.runCollect, Effect.asVoid)
            : raced.files.read(alias, mode === "empty-range" ? { offset: 0, length: 0 } : undefined).pipe(Effect.asVoid)
        expect(Exit.isFailure(yield* operation.pipe(Effect.exit))).toBe(true)
        expect(raced.switched()).toBe(true)
      }),
    )

  for (const access of ["write", "append"] as const)
    for (const target of ["secret", "readonly"] as const)
      for (const initial of ["linked", "missing"] as const)
        it.live(`checks the opened target before ${access} can modify a ${target} file (${initial} path)`, () =>
          Effect.gen(function* () {
            const input = yield* fixture()
            const ordinary = path.join(input.project, "safe.txt")
            const alias = path.join(input.project, "switched.txt")
            const protectedFile = target === "secret" ? input.secret : input.config
            const original = target === "secret" ? secretText : configText
            yield* Effect.promise(async () => {
              await fs.writeFile(ordinary, "safe original")
              if (initial === "linked") await fs.symlink(ordinary, alias)
            })
            const raced = afterCheck(input, alias, "write", async () => {
              await fs.symlink(protectedFile, `${alias}.next`)
              await fs.rename(`${alias}.next`, alias)
            })
            expect(Exit.isFailure(yield* raced.files[access](alias, bytes("changed")).pipe(Effect.exit))).toBe(true)
            expect(raced.switched()).toBe(true)
            expect(yield* Effect.promise(() => fs.readFile(protectedFile, "utf8"))).toBe(original)
            expect(yield* Effect.promise(() => fs.readFile(ordinary, "utf8"))).toBe("safe original")
          }),
        )

  it.live("keeps a validated stream on its opened file when the path changes between chunks", () =>
    Effect.gen(function* () {
      const input = yield* fixture()
      const ordinary = path.join(input.project, "large.txt")
      const alias = path.join(input.project, "stream-link.txt")
      const content = "safe-stream-content\n".repeat(20_000)
      yield* Effect.promise(async () => {
        await fs.writeFile(ordinary, content)
        await fs.symlink(ordinary, alias)
      })
      const chunks: Uint8Array[] = []
      yield* Environment.stream(input.files, alias).pipe(
        Stream.runForEach((chunk) =>
          Effect.gen(function* () {
            chunks.push(chunk)
            if (chunks.length !== 1) return
            yield* Effect.promise(async () => {
              await fs.symlink(input.secret, `${alias}.next`)
              await fs.rename(`${alias}.next`, alias)
            })
          }),
        ),
      )
      expect(chunks.length).toBeGreaterThan(1)
      expect(Buffer.concat(chunks).toString()).toBe(content)
    }),
  )

  it.live("blocks descriptor aliases opened through a hardlink with an ordinary pathname", () =>
    Effect.gen(function* () {
      const input = yield* fixture()
      const alias = path.join(input.project, "descriptor-target.txt")
      yield* Effect.promise(() => fs.link(input.secret, alias))
      const handle = yield* Effect.acquireRelease(
        Effect.promise(() => fs.open(alias, "r+")),
        (handle) => Effect.promise(() => handle.close()),
      )
      const prefixes = process.platform === "linux" ? ["/dev/fd", "/proc/self/fd"] : ["/dev/fd"]
      for (const prefix of prefixes) {
        const descriptor = `${prefix}/${handle.fd}`
        for (const operation of [
          input.files.read(descriptor).pipe(Effect.asVoid),
          Environment.stream(input.files, descriptor).pipe(Stream.runCollect, Effect.asVoid),
          input.files.write(descriptor, bytes("changed")),
          input.files.append(descriptor, bytes("changed")),
        ])
          expect(Exit.isFailure(yield* operation.pipe(Effect.exit))).toBe(true)
      }
      expect(yield* Effect.promise(() => fs.readFile(input.secret, "utf8"))).toBe(secretText)
    }),
  )
}

if (process.platform === "linux") {
  it.live("creates a file in place where the filesystem cannot hard link a staged write", () =>
    Effect.gen(function* () {
      const input = yield* fixture()
      const file = path.join(input.project, "created.txt")
      // vfat, exFAT and vboxsf refuse link(2) with EPERM; no such mount is available to a test.
      const original = fs.link
      const refused: string[] = []
      fs.link = async (_source, target) => {
        refused.push(String(target))
        throw Object.assign(new Error("Operation not permitted"), { code: "EPERM" })
      }
      yield* input.files
        .write(file, bytes("created in place"))
        .pipe(Effect.ensuring(Effect.sync(() => void (fs.link = original))))
      expect(refused).toHaveLength(1)
      expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe("created in place")
      expect((yield* Effect.promise(() => fs.stat(file))).nlink).toBe(1)
      const names = yield* Effect.promise(() => fs.readdir(input.project))
      expect(names.filter((name) => name.startsWith(".jollicode-write-"))).toEqual([])
    }),
  )

  it.live("removes only stale staged writes a crashed process left behind", () =>
    Effect.gen(function* () {
      const input = yield* fixture()
      const stale = path.join(input.project, ".jollicode-write-00000000-0000-4000-8000-000000000001")
      const active = path.join(input.project, ".jollicode-write-00000000-0000-4000-8000-000000000002")
      const unrelated = path.join(input.project, ".jollicode-write-notes")
      yield* Effect.promise(async () => {
        await Promise.all([stale, active, unrelated].map((file) => fs.writeFile(file, "partial")))
        const hourAgo = new Date(Date.now() - 60 * 60 * 1000)
        await Promise.all([stale, unrelated].map((file) => fs.utimes(file, hourAgo, hourAgo)))
      })
      yield* input.files.write(path.join(input.project, "next.txt"), bytes("next"))
      const names = yield* Effect.promise(() => fs.readdir(input.project))
      expect(names).not.toContain(path.basename(stale))
      expect(names).toContain(path.basename(active))
      expect(names).toContain(path.basename(unrelated))
    }),
  )
}
