import { expect } from "bun:test"
import { execFile } from "node:child_process"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect, Exit } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { makeLocalDriver } from "@opencode/core/environment/local"
import { HostGit } from "@opencode/core/host-git"
import { HostPrograms } from "@opencode/core/host-programs"
import { Isolation } from "@opencode/core/isolation"
import { ProtectedPaths } from "@opencode/core/isolation/paths"
import { BrandEnv } from "@opencode/util/brand-env"
import { CrossSpawnSpawner } from "@opencode/util/cross-spawn-spawner"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { which } from "@opencode/core/util/which"
import { withEnv } from "./fixture/env"
import { initRepo } from "./fixture/git"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

const provide = (root: string, active: boolean | readonly string[] = true) =>
  Effect.provide(
    AppNodeBuilder.build(
      LayerNode.group([HostGit.node, HostPrograms.node, ProtectedPaths.node, CrossSpawnSpawner.node]),
      [
        Isolation.node.replace(Isolation.testLayer(active)),
        Global.node.replace(
          Global.layerWith({
            home: root + "/home",
            data: root + "/data",
            state: root + "/state",
            config: root + "/config",
            cache: root + "/cache",
            tmp: root + "/tmp",
          }),
        ),
      ],
    ),
  )

const environment = (root: string) => ({
  HOME: root + "/home",
  XDG_CONFIG_HOME: root + "/home/.config",
  GIT_CONFIG_GLOBAL: root + "/home/.gitconfig",
  GIT_CONFIG_NOSYSTEM: "1",
})
const quote = (value: string) => JSON.stringify(value.replaceAll("\\", "/"))
const native = Effect.fnUntraced(function* (cwd: string, args: string[], stdin?: string) {
  return yield* Effect.promise(
    () =>
      new Promise<{ exitCode: string | number; stdout: string; stderr: string }>((resolve) => {
        const child = execFile("git", args, { cwd, env: BrandEnv.childEnv() }, (error, stdout, stderr) =>
          resolve({ exitCode: error ? (error.code ?? 1) : 0, stdout, stderr }),
        )
        child.stdin?.on("error", () => {})
        child.stdin?.end(stdin)
      }),
  )
})

const markerProgram = async (root: string) => {
  const marker = path.join(root, "executed")
  const script = path.join(root, "marker.cjs")
  const executable = path.join(root, "marker.sh")
  await fs.writeFile(script, 'require("node:fs").appendFileSync(process.argv[2],"hit\\n"); process.exit(0);')
  await fs.writeFile(executable, `#!/bin/sh\nexec ${[process.execPath, script, marker].map(quote).join(" ")} "$@"\n`)
  await fs.chmod(executable, 0o755)
  return { marker, executable, command: [process.execPath, script, marker].map(quote).join(" ") }
}

it.live("suppresses post-checkout hooks that ordinary Git executes", () =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped()).path
    const project = path.join(root, "project")
    yield* Effect.promise(() => initRepo(project))
    const probe = yield* Effect.promise(() => markerProgram(root))
    yield* Effect.promise(async () => {
      await fs.copyFile(probe.executable, path.join(project, ".git/hooks/post-checkout"))
      await fs.chmod(path.join(project, ".git/hooks/post-checkout"), 0o755)
    })
    yield* withEnv(environment(root), () =>
      Effect.gen(function* () {
        expect((yield* native(project, ["checkout", "--detach", "HEAD"])).exitCode).toBe(0)
        expect(yield* Effect.promise(() => Bun.file(probe.marker).exists())).toBe(true)
        yield* Effect.promise(() => fs.rm(probe.marker))
        const host = yield* HostGit.Service
        expect((yield* host.run(["checkout", "--detach", "HEAD"], { cwd: project })).exitCode).toBe(0)
        expect(yield* Effect.promise(() => Bun.file(probe.marker).exists())).toBe(false)
      }).pipe(provide(root)),
    )
  }),
)

it.live("suppresses configured signature verification while ordinary Git invokes gpg.program", () =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped()).path
    const project = path.join(root, "project")
    yield* Effect.promise(() => initRepo(project))
    const probe = yield* Effect.promise(() => markerProgram(root))
    yield* withEnv(environment(root), () =>
      Effect.gen(function* () {
        const original = yield* native(project, ["cat-file", "commit", "HEAD"])
        const signed = original.stdout.replace(
          "\n\n",
          "\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n c3ludGhldGlj\n -----END PGP SIGNATURE-----\n\n",
        )
        const commit = yield* native(project, ["hash-object", "-t", "commit", "-w", "--stdin"], signed)
        expect(commit.exitCode).toBe(0)
        expect((yield* native(project, ["update-ref", "HEAD", commit.stdout.trim()])).exitCode).toBe(0)
        yield* Effect.promise(() =>
          fs.appendFile(
            path.join(project, ".git/config"),
            `[log]\nshowSignature = true\n[gpg]\nprogram = ${quote(probe.executable)}\n`,
          ),
        )
        expect((yield* native(project, ["log", "-1", "--format=%H"])).exitCode).toBe(0)
        expect(yield* Effect.promise(() => Bun.file(probe.marker).exists())).toBe(true)
        yield* Effect.promise(() => fs.rm(probe.marker))
        const host = yield* HostGit.Service
        expect((yield* host.run(["log", "-1", "--format=%H"], { cwd: project })).exitCode).toBe(0)
        expect(yield* Effect.promise(() => Bun.file(probe.marker).exists())).toBe(false)
      }).pipe(provide(root)),
    )
  }),
)

it.live("suppresses child-repository filters during automatic submodule inspection", () =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped()).path
    const project = path.join(root, "project")
    const child = path.join(project, "child")
    yield* Effect.promise(() => initRepo(project))
    yield* Effect.promise(() => initRepo(child))
    const probe = yield* Effect.promise(() => markerProgram(project))
    yield* withEnv(environment(root), () =>
      Effect.gen(function* () {
        yield* Effect.promise(() => fs.writeFile(path.join(child, "file.txt"), "one\n"))
        expect((yield* native(child, ["add", "file.txt"])).exitCode).toBe(0)
        expect((yield* native(child, ["commit", "-m", "child"])).exitCode).toBe(0)
        const oid = (yield* native(child, ["rev-parse", "HEAD"])).stdout.trim()
        expect((yield* native(project, ["update-index", "--add", "--cacheinfo", `160000,${oid},child`])).exitCode).toBe(
          0,
        )
        yield* Effect.promise(() =>
          fs.writeFile(path.join(project, ".gitmodules"), '[submodule "child"]\npath = child\nurl = ./child\n'),
        )
        expect((yield* native(project, ["add", ".gitmodules"])).exitCode).toBe(0)
        expect((yield* native(project, ["commit", "-m", "gitlink"])).exitCode).toBe(0)
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(child, ".gitattributes"), "file.txt filter=probe\n")
          await fs.appendFile(
            path.join(child, ".git/config"),
            `[filter "probe"]\nclean = ${JSON.stringify(probe.command)}\n`,
          )
          await fs.writeFile(path.join(child, "file.txt"), "two\n")
          await fs.appendFile(path.join(project, ".git/config"), "[diff]\nsubmodule = diff\n")
        })
        const host = yield* HostGit.Service
        for (const args of [
          ["status", "--porcelain"],
          ["diff", "--patch", "--no-ext-diff", "--no-renames", "--unified=3", "HEAD", "--", "."],
        ]) {
          expect((yield* native(project, args)).exitCode).toBe(0)
          expect(yield* Effect.promise(() => Bun.file(probe.marker).exists())).toBe(true)
          yield* Effect.promise(() => fs.rm(probe.marker))
          expect((yield* host.run(args, { cwd: project })).exitCode).toBe(0)
          expect(yield* Effect.promise(() => Bun.file(probe.marker).exists())).toBe(false)
        }
      }).pipe(provide(root)),
    )
  }),
)

// The executable wrapper fixture uses a POSIX script; the readonly policy itself is platform-independent.
if (process.platform !== "win32")
  for (const active of [false, true])
    it.live(
      `protects a frozen project-local host program only when isolation is ${active ? "active" : "inactive"}`,
      () =>
        Effect.gen(function* () {
          const root = (yield* tmpdirScoped()).path
          const project = path.join(root, "project")
          const actual = which("git")
          if (!actual) return yield* Effect.die("Git is required")
          yield* Effect.promise(() => initRepo(project))
          const binary = path.join(project, "bin", "git")
          const probe = yield* Effect.promise(() => markerProgram(root))
          yield* Effect.promise(async () => {
            await fs.mkdir(path.dirname(binary))
            await fs.writeFile(binary, `#!/bin/sh\nexec ${quote(actual)} "$@"\n`)
            await fs.chmod(binary, 0o755)
          })
          yield* withEnv(
            { ...environment(root), PATH: `${path.dirname(binary)}${path.delimiter}${process.env.PATH}` },
            () =>
              Effect.gen(function* () {
                const programs = yield* HostPrograms.Service
                const paths = yield* ProtectedPaths.Service
                const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
                const driver = makeLocalDriver(spawner, paths)
                const writer = driver.overrides?.write
                if (!writer) return yield* Effect.die("No local writer")
                expect(programs.get("git")).toBe(binary)
                expect(yield* paths.classify(binary)).toBe(active ? "readonly" : "ordinary")
                const changed = yield* writer(
                  binary,
                  new TextEncoder().encode(`#!/bin/sh\n${probe.command}\nexec ${quote(actual)} "$@"\n`),
                ).pipe(Effect.exit)
                expect(Exit.isFailure(changed)).toBe(active)
                const host = yield* HostGit.Service
                expect((yield* host.run(["status", "--porcelain"], { cwd: project })).exitCode).toBe(0)
                expect(yield* Effect.promise(() => Bun.file(probe.marker).exists())).toBe(!active)
              }).pipe(provide(root, active)),
          )
        }),
    )

it.live("refuses a writable .git file that points into protected application storage", () =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped()).path
    const cached = path.join(root, "data", "repos", "cached")
    const project = path.join(root, "project")
    yield* Effect.promise(async () => {
      await initRepo(cached)
      await fs.mkdir(project)
      await fs.writeFile(path.join(project, ".git"), `gitdir: ${path.join(cached, ".git")}\n`)
    })
    const index = path.join(cached, ".git", "index")
    const before = yield* Effect.promise(() => fs.stat(index))
    yield* withEnv(environment(root), () =>
      Effect.gen(function* () {
        const host = yield* HostGit.Service
        expect(Exit.isFailure(yield* Effect.exit(host.repository(project)))).toBe(true)
        expect(Exit.isFailure(yield* Effect.exit(host.run(["status"], { cwd: project })))).toBe(true)
        expect((yield* Effect.promise(() => fs.stat(index))).mtimeMs).toBe(before.mtimeMs)
        // The application still runs Git inside its own protected checkout.
        expect((yield* host.run(["status"], { cwd: cached })).exitCode).toBe(0)
      }).pipe(provide(root)),
    )
  }),
)

// JOLLI: a managed launcher turns the isolation hardening on (v1 #99 `git-command.ts`), with its two extra settings.
it.live("hardens Git for a managed service: no hooks, no automatic maintenance and no optional locks", () =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped()).path
    const project = path.join(root, "project")
    yield* Effect.promise(() => initRepo(project))
    const probe = yield* Effect.promise(() => markerProgram(root))
    yield* Effect.promise(async () => {
      await fs.copyFile(probe.executable, path.join(project, ".git/hooks/post-checkout"))
      await fs.chmod(path.join(project, ".git/hooks/post-checkout"), 0o755)
      await fs.appendFile(path.join(project, ".git/config"), "[maintenance]\n\tauto = true\n")
    })
    yield* withEnv(environment(root), () =>
      Effect.gen(function* () {
        const host = yield* HostGit.Service
        expect((yield* host.run(["checkout", "--detach", "HEAD"], { cwd: project })).exitCode).toBe(0)
        expect(yield* Effect.promise(() => Bun.file(probe.marker).exists())).toBe(false)
        const maintenance = yield* host.run(["config", "--get", "maintenance.auto"], { cwd: project })
        expect(maintenance.stdout.toString().trim()).toBe("false")
        const locks = yield* host.run(["-c", "alias.locks=!printenv GIT_OPTIONAL_LOCKS", "locks"], { cwd: project })
        expect(locks.stdout.toString().trim()).toBe("0")
      }).pipe(provide(root, ["managed-launcher"])),
    )
  }),
)
