import { describe, expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Git } from "@opencode/core/git"
import { HostGit } from "@opencode/core/host-git"
import { HostHg } from "@opencode/core/host-hg"
import { HostPrograms } from "@opencode/core/host-programs"
import { Isolation } from "@opencode/core/isolation"
import { AbsolutePath, RelativePath } from "@opencode/core/schema"
import { parseGitConfig } from "@opencode/core/util/git-config"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { withEnv } from "./fixture/env"
import { initRepo } from "./fixture/git"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

const provide = (root: string, active = true) =>
  Effect.provide(
    AppNodeBuilder.build(LayerNode.group([Git.node, HostGit.node, HostPrograms.node]), [
      Isolation.node.replace(Isolation.testLayer(active)),
      Global.node.replace(
        Global.layerWith({
          home: path.join(root, "home"),
          data: path.join(root, "internal", "data"),
          config: path.join(root, "internal", "config"),
          cache: path.join(root, "internal", "cache"),
          state: path.join(root, "internal", "state"),
          tmp: path.join(root, "internal", "tmp"),
          bin: path.join(root, "internal", "bin"),
          repos: path.join(root, "internal", "repos"),
          log: path.join(root, "internal", "log"),
        }),
      ),
    ]),
  )

const environment = (root: string) => ({
  HOME: path.join(root, "home"),
  XDG_CONFIG_HOME: path.join(root, "home", ".config"),
  GIT_CONFIG_GLOBAL: path.join(root, "home", ".gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: undefined,
  GIT_CONFIG_PARAMETERS: undefined,
})

describe("Host tools", () => {
  it.live("creates and captures a snapshot and manages linked worktrees with isolation enabled", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped()).path
      const project = path.join(root, "project")
      yield* Effect.promise(() => initRepo(project))
      yield* withEnv(environment(root), () =>
        Effect.gen(function* () {
          const git = yield* Git.Service
          const source = yield* git.repo.discover(AbsolutePath.make(project))
          if (!source) return yield* Effect.die("Repository was not discovered")
          const store = yield* git.repo.create({
            worktree: source.worktree,
            gitDirectory: AbsolutePath.make(path.join(root, "storage")),
            seed: source,
          })
          yield* Effect.promise(() => fs.writeFile(path.join(project, "file.txt"), "one\n"))
          const before = yield* git.tree.capture({ repository: store, scopes: [RelativePath.make(".")] })
          yield* Effect.promise(() => fs.writeFile(path.join(project, "file.txt"), "two\n"))
          const after = yield* git.tree.capture({ repository: store, scopes: [RelativePath.make(".")] })
          expect(
            (yield* git.tree.diff({ repository: store, from: before, to: after })).map((file) => file.file),
          ).toEqual(["file.txt"])
          const linked = yield* git.worktree.create({
            repository: source,
            directory: AbsolutePath.make(path.join(root, "linked")),
          })
          expect((yield* git.worktree.list(source)).some((entry) => entry.directory === linked.worktree)).toBe(true)
          yield* git.worktree.remove({ repository: linked, directory: linked.worktree, force: false })
          expect((yield* git.worktree.list(source)).some((entry) => entry.directory === linked.worktree)).toBe(false)
        }).pipe(provide(root)),
      )
    }),
  )

  it.live("pins repository discovery and commands despite core.worktree and ambient Git redirection", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped()).path
      const project = path.join(root, "project")
      const other = path.join(root, "other")
      yield* Effect.promise(async () => {
        await initRepo(project)
        await initRepo(other)
        await fs.appendFile(path.join(project, ".git", "config"), `\n[core]\nworktree = ${JSON.stringify(other)}\n`)
      })
      yield* withEnv({ ...environment(root), GIT_DIR: path.join(other, ".git"), GIT_WORK_TREE: other }, () =>
        Effect.gen(function* () {
          const git = yield* Git.Service
          const host = yield* HostGit.Service
          const repository = yield* git.repo.discover(AbsolutePath.make(project))
          expect(repository?.worktree).toBe(AbsolutePath.make(project))
          const result = yield* host.run(["rev-parse", "--show-toplevel"], { cwd: project })
          expect(result.exitCode).toBe(0)
          expect(path.resolve(result.stdout.toString("utf8").trim())).toBe(project)
        }).pipe(provide(root)),
      )
    }),
  )

  it.live("disables local and locally included filters but preserves a protected global filter", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped()).path
      const project = path.join(root, "project")
      const marker = path.join(root, "filter-runs")
      const script = path.join(root, "filter.cjs")
      const command = [process.execPath, script, marker].map((value) => JSON.stringify(value)).join(" ")
      yield* Effect.promise(async () => {
        await initRepo(project)
        await fs.mkdir(path.join(root, "home"), { recursive: true })
        await fs.writeFile(
          script,
          'const fs = require("node:fs"); fs.appendFileSync(process.argv[2], "hit\\n"); process.stdout.write(fs.readFileSync(0));',
        )
        await fs.writeFile(
          path.join(root, "home", ".gitconfig"),
          `[filter "trusted"]\nclean = ${JSON.stringify(command)}\n`,
        )
        await fs.writeFile(
          path.join(project, ".gitattributes"),
          "local.txt filter=local\nincluded.txt filter=included\ntrusted.txt filter=trusted\n",
        )
        await fs.writeFile(
          path.join(project, "included.gitconfig"),
          `[filter "included"]\nclean = ${JSON.stringify(command)}\nrequired = true\n`,
        )
        await fs.appendFile(
          path.join(project, ".git", "config"),
          `[filter "local"]\nclean = ${JSON.stringify(command)}\nrequired = true\n[include]\npath = ../included.gitconfig\n`,
        )
        await Promise.all(
          ["local.txt", "included.txt", "trusted.txt"].map((file) => fs.writeFile(path.join(project, file), "hello\n")),
        )
      })
      yield* withEnv(environment(root), () =>
        Effect.gen(function* () {
          const host = yield* HostGit.Service
          const local = yield* host.run(["add", "local.txt", "included.txt"], { cwd: project })
          expect(local.exitCode).toBe(0)
          expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
          const trusted = yield* host.run(["add", "trusted.txt"], { cwd: project })
          expect(trusted.exitCode).toBe(0)
          expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("hit\n")
        }).pipe(provide(root)),
      )
    }),
  )

  it.live("overrides execution config, including caller global options and per-protocol allowances", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped()).path
      const project = path.join(root, "project")
      yield* Effect.promise(async () => {
        await initRepo(project)
        await fs.appendFile(
          path.join(project, ".git", "config"),
          '[core]\nfsmonitor = project-command\nhooksPath = project-hooks\nalternateRefsCommand = ignored-fixture-value\n[protocol "file"]\nallow = always\n[protocol "custom"]\nallow = always\n',
        )
      })
      yield* withEnv(environment(root), () =>
        Effect.gen(function* () {
          const host = yield* HostGit.Service
          const config = yield* host.run(
            ["-c", "core.fsmonitor=caller-command", "config", "--null", "--list", "--show-origin", "--show-scope"],
            { cwd: project },
          )
          expect(config.exitCode).toBe(0)
          const entries = parseGitConfig(config.stdout.toString("utf8"))
          expect(entries.filter((entry) => entry.key === "core.fsmonitor").at(-1)?.value).toBe("false")
          expect(entries.filter((entry) => entry.key === "core.alternaterefscommand").at(-1)?.value).toBe(": #")
          const hooks = entries.filter((entry) => entry.key === "core.hookspath").at(-1)?.value
          expect(hooks).toStartWith(path.join(root, "internal", "cache", "host-git-hooks-"))
          expect(yield* Effect.promise(() => fs.readdir(hooks!))).toEqual([])
          expect(entries.filter((entry) => entry.key === "protocol.file.allow").at(-1)?.value).toBe("never")
          expect(entries.filter((entry) => entry.key === "protocol.custom.allow").at(-1)?.value).toBe("never")
          const status = yield* host.run(["-c", "core.quotepath=false", "status", "--porcelain"], { cwd: project })
          expect(status.exitCode).toBe(0)
          const clone = yield* host.run(["clone", "--", project, path.join(root, "clone")], {
            cwd: root,
            mode: "network",
          })
          expect(clone.exitCode).not.toBe(0)
          expect(clone.stderr.toString("utf8")).toContain("transport 'file' not allowed")
        }).pipe(provide(root)),
      )
    }),
  )

  if (process.platform !== "win32")
    it.live("keeps Git available when the configured Claude executable cannot be resolved", () =>
      Effect.gen(function* () {
        const root = (yield* tmpdirScoped()).path
        const unresolved = path.join(root, "unresolved-claude")
        yield* Effect.promise(() => fs.symlink(unresolved, unresolved))
        yield* withEnv({ ...environment(root), JOLLICODE_CLAUDE_PATH: unresolved }, () =>
          Effect.gen(function* () {
            const host = yield* HostGit.Service
            const programs = yield* HostPrograms.Service
            expect(programs.get("claude")).toBeUndefined()
            expect((yield* host.run(["version"], { cwd: root })).exitCode).toBe(0)
          }).pipe(provide(root)),
        )
      }),
    )

  if (process.platform !== "win32")
    it.live("names the minimum Git version when isolation cannot read configuration scopes", () =>
      Effect.gen(function* () {
        const root = (yield* tmpdirScoped()).path
        const bin = path.join(root, "old-git")
        yield* Effect.promise(async () => {
          await fs.mkdir(bin)
          await fs.writeFile(
            path.join(bin, "git"),
            [
              "#!/bin/sh",
              'if [ "$1" = "--version" ]; then echo "git version 2.25.1"; exit 0; fi',
              'for arg in "$@"; do [ "$arg" = "--show-scope" ] && { echo "error: unknown option" >&2; exit 129; }; done',
              "exit 0",
            ].join("\n"),
            { mode: 0o755 },
          )
        })
        yield* withEnv({ ...environment(root), PATH: bin }, () =>
          Effect.gen(function* () {
            const host = yield* HostGit.Service
            const error = yield* host.run(["status"], { cwd: root }).pipe(Effect.flip)
            expect(error.message).toContain("Git 2.26 or later is required, found git version 2.25.1")
          }).pipe(provide(root)),
        )
      }),
    )

  it.live("freezes absolute host programs before PATH changes", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped()).path
      yield* withEnv(environment(root), () =>
        Effect.gen(function* () {
          const programs = yield* HostPrograms.Service
          const host = yield* HostGit.Service
          const git = programs.get("git")
          expect(git && path.isAbsolute(git)).toBe(true)
          yield* withEnv({ PATH: root }, () =>
            Effect.gen(function* () {
              expect(programs.get("git")).toBe(git)
              const result = yield* host.run(["--version"], { cwd: root })
              expect(result.exitCode).toBe(0)
              expect(result.stdout.toString("utf8")).toStartWith("git version")
            }),
          )
        }).pipe(provide(root, false)),
      )
    }),
  )

  it.live("keeps a hard link to a secret out of an isolated snapshot", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped()).path
      const project = path.join(root, "project")
      yield* Effect.promise(() => initRepo(project))
      const secret = path.join(root, "internal", "data", "auth.json")
      yield* Effect.promise(async () => {
        await fs.mkdir(path.dirname(secret), { recursive: true })
        await fs.writeFile(secret, '{"token":"fixture-secret"}\n')
      })
      yield* withEnv(environment(root), () =>
        Effect.gen(function* () {
          const git = yield* Git.Service
          const source = yield* git.repo.discover(AbsolutePath.make(project))
          if (!source) return yield* Effect.die("Repository was not discovered")
          const store = yield* git.repo.create({
            worktree: source.worktree,
            gitDirectory: AbsolutePath.make(path.join(root, "storage")),
            seed: source,
          })
          const before = yield* git.tree.capture({ repository: store, scopes: [RelativePath.make(".")] })
          yield* Effect.promise(async () => {
            await fs.link(secret, path.join(project, "leak.txt"))
            await fs.writeFile(path.join(project, "notes.txt"), "ordinary\n")
          })
          const after = yield* git.tree.capture({ repository: store, scopes: [RelativePath.make(".")] })
          const diff = yield* git.tree.diff({ repository: store, from: before, to: after })
          expect(diff.map((file) => file.file)).toEqual(["notes.txt"])
          expect(JSON.stringify(diff)).not.toContain("fixture-secret")
        }).pipe(provide(root)),
      )
    }),
  )

  it.live("finds a program installed after startup only when isolation is off", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped()).path
      const bin = path.join(root, "late-bin")
      yield* Effect.promise(() => fs.mkdir(bin))
      for (const active of [false, true])
        yield* withEnv({ ...environment(root), PATH: bin }, () =>
          Effect.gen(function* () {
            const programs = yield* HostPrograms.Service
            expect(programs.get("az")).toBeUndefined()
            yield* Effect.promise(async () => {
              await fs.writeFile(path.join(bin, "az"), "#!/bin/sh\n", { mode: 0o755 })
              await fs.writeFile(path.join(bin, "az.cmd"), "@echo off\r\n")
            })
            const found = programs.get("az")
            if (active) expect(found).toBeUndefined()
            else expect(found && path.dirname(found)).toBe(bin)
            yield* Effect.promise(() => Promise.all(["az", "az.cmd"].map((name) => fs.rm(path.join(bin, name)))))
          }).pipe(provide(root, active)),
        )
    }),
  )

  it.live("Hg passes HGRCSKIPREPO only for an isolated startup and strips service credentials", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped()).path
      const script = path.join(root, "environment.cjs")
      yield* Effect.promise(() =>
        fs.writeFile(
          script,
          "console.log(JSON.stringify({plain:process.env.HGPLAIN,skip:process.env.HGRCSKIPREPO,credential:process.env.JOLLICODE_PASSWORD}))",
        ),
      )
      for (const active of [false, true]) {
        yield* withEnv({ JOLLICODE_PASSWORD: "fixture-credential", HGRCSKIPREPO: undefined }, () =>
          Effect.gen(function* () {
            const hg = yield* HostHg.Service
            const result = yield* hg.run([script], { cwd: root })
            expect(result.exitCode).toBe(0)
            expect(JSON.parse(result.stdout.toString("utf8"))).toEqual({ plain: "1", ...(active ? { skip: "1" } : {}) })
          }).pipe(
            Effect.provide(
              AppNodeBuilder.build(HostHg.node, [
                HostPrograms.node.replace(
                  Layer.succeed(HostPrograms.Service, { get: () => process.execPath, aliases: [process.execPath] }),
                ),
                Isolation.node.replace(Isolation.testLayer(active)),
              ]),
            ),
          ),
        )
      }
    }),
  )
})
