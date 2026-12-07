import { describe, expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import { Context, Effect, Layer, Logger, PlatformError } from "effect"
import { ChildProcess } from "effect/process"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Environment } from "@opencode/core/environment/index"
import { HostGit } from "@opencode/core/host-git"
import { HostHg } from "@opencode/core/host-hg"
import { HostPrograms } from "@opencode/core/host-programs"
import { Isolation } from "@opencode/core/isolation"
import { ProtectedPaths } from "@opencode/core/isolation/paths"
import { parseGitConfig } from "@opencode/core/util/git-config"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { initRepo } from "./fixture/git"
import { withEnv } from "./fixture/env"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

const environment = (root: string) => ({
  HOME: path.join(root, "home"),
  XDG_CONFIG_HOME: path.join(root, "home", ".config"),
  GIT_CONFIG_GLOBAL: path.join(root, "home", ".gitconfig"),
  GIT_CONFIG_SYSTEM: undefined,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: undefined,
  GIT_CONFIG_PARAMETERS: undefined,
  HGRCPATH: undefined,
})

const provide = (
  root: string,
  overrides: Partial<Global.Interface> = {},
  dependencies: { programs?: HostPrograms.Interface; processes?: AppProcess.Interface } = {},
  replacements: LayerNode.Replacements = [],
) =>
  Effect.provide(
    AppNodeBuilder.build(LayerNode.group([ProtectedPaths.node, HostGit.node, HostHg.node, AppProcess.node]), [
      Isolation.node.replace(Isolation.testLayer(true)),
      ...replacements,
      ...(dependencies.programs
        ? [HostPrograms.node.replace(Layer.succeed(HostPrograms.Service, dependencies.programs))]
        : []),
      ...(dependencies.processes
        ? [AppProcess.node.replace(Layer.succeed(AppProcess.Service, dependencies.processes))]
        : []),
      Global.node.replace(
        Global.layerWith({
          home: path.join(root, "home"),
          data: path.join(root, "internal", "data"),
          config: path.join(root, "internal", "config"),
          cache: path.join(root, "internal", "cache"),
          state: path.join(root, "internal", "state"),
          tmp: path.join(root, "internal", "tmp"),
          log: path.join(root, "internal", "data", "log"),
          bin: path.join(root, "internal", "cache", "bin"),
          repos: path.join(root, "internal", "data", "repos"),
          ...overrides,
        }),
      ),
    ]),
  )

it.live("protects Git-reported configs and keeps trusted values when the same keys also appear locally", () =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped()).path
    const project = path.join(root, "project")
    const system = path.join(root, "git-install", "etc", "gitconfig")
    const included = path.join(project, "system-filter.gitconfig")
    const dormant = path.join(project, "dormant.gitconfig")
    const script = path.join(root, "clean.cjs")
    const marker = path.join(root, "filter-ran")
    yield* Effect.promise(async () => {
      await initRepo(project)
      await Bun.write(
        script,
        'const fs = require("node:fs"); fs.writeFileSync(process.argv[2], "ran"); process.stdout.write(fs.readFileSync(0, "utf8").replaceAll("working", "stored"));',
      )
      await Bun.write(
        system,
        `[include]\npath = ${JSON.stringify(included)}\n[includeIf "onbranch:never-matches"]\npath = ${JSON.stringify(dormant)}\n`,
      )
      await Bun.write(
        included,
        `[filter "sample"]\nclean = ${JSON.stringify([process.execPath, script, marker].map((value) => JSON.stringify(value)).join(" "))}\nrequired\n[credential]\nhelper = synthetic-helper\nhelper = next-helper\n[credential "https://fixture.test"]\nhelper = scoped-helper\n`,
      )
      await Bun.write(dormant, "[user]\nname = Dormant\n")
      await Bun.write(path.join(project, ".gitattributes"), "file.txt filter=sample\n")
      await Bun.write(path.join(project, "file.txt"), "working\n")
    })
    const processes = Context.get(yield* Layer.build(AppNodeBuilder.build(AppProcess.node)), AppProcess.Service)
    // Model an installation-specific system path without exposing its location in the host's environment.
    // Every command still runs real Git; only the installation's config path is supplied at the process boundary.
    const installation = {
      ...processes,
      run: (command: ChildProcess.Command, options?: AppProcess.RunOptions) =>
        processes.run(ChildProcess.setEnv(command, { GIT_CONFIG_SYSTEM: system }), options),
    }
    yield* withEnv({ ...environment(root), GIT_CONFIG_NOSYSTEM: undefined }, () =>
      Effect.gen(function* () {
        const paths = yield* ProtectedPaths.Service
        const host = yield* HostGit.Service
        expect(
          (yield* host.run(["config", "--get-all", "credential.helper"], { cwd: project, mode: "network" })).stdout
            .toString()
            .trim()
            .split(/\r?\n/),
        ).toEqual(["synthetic-helper", "next-helper"])
        for (const file of [system, included, dormant]) {
          expect(yield* paths.classify(file)).toBe("readonly")
          expect(yield* paths.assert(file, "write").pipe(Effect.isFailure)).toBe(true)
        }
        expect((yield* host.run(["add", "."], { cwd: project })).exitCode).toBe(0)
        expect((yield* host.run(["commit", "-qm", "synthetic"], { cwd: project })).exitCode).toBe(0)
        expect((yield* host.run(["status", "--porcelain"], { cwd: project })).stdout.toString()).toBe("")
        expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("ran")
        yield* Effect.promise(async () => {
          await fs.rm(marker)
          await fs.appendFile(
            path.join(project, ".git", "config"),
            '[filter "sample"]\nclean = unused-local-filter\nrequired = false\n[credential "https://fixture.test"]\nhelper = unused-local-helper\n',
          )
          await Bun.write(path.join(project, "file.txt"), "working updated\n")
        })
        expect((yield* host.run(["add", "file.txt"], { cwd: project })).exitCode).toBe(0)
        expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("ran")
        expect((yield* host.run(["show", ":file.txt"], { cwd: project })).stdout.toString()).toBe("stored updated\n")
        const config = yield* host.run(["config", "--null", "--list", "--show-origin", "--show-scope"], {
          cwd: project,
          mode: "network",
        })
        const overrides = parseGitConfig(config.stdout.toString()).filter((entry) => entry.scope === "command")
        expect(
          overrides.filter((entry) => entry.key.endsWith(".helper")).map(({ key, value }) => [key, value]),
        ).toEqual([
          ["credential.helper", ""],
          ["credential.helper", "synthetic-helper"],
          ["credential.helper", "next-helper"],
          ["credential.https://fixture.test.helper", "scoped-helper"],
        ])
        expect(overrides.find((entry) => entry.key === "filter.sample.required")?.value).toBe("true")
      }).pipe(provide(root, {}, { processes: installation })),
    )
  }),
)

for (const program of ["git", "hg"] as const)
  it.live(`keeps file policy available when the ${program} configuration path cannot be resolved`, () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped()).path
      const file = path.join(root, "ordinary.txt")
      const invalid = path.join(root, "config.rc")
      yield* Effect.promise(async () => {
        await Bun.write(file, "ordinary")
        await Bun.write(invalid, "[user]\nname = Synthetic\n")
      })
      const filesystem = FSUtil.node.replace(
        FSUtil.node.mapLayer((base) =>
          Layer.effect(
            FSUtil.Service,
            Effect.map(FSUtil.Service, (fs) => ({
              ...fs,
              realPath: (file: string) =>
                file === invalid
                  ? Effect.fail(
                      PlatformError.systemError({
                        _tag: "PermissionDenied",
                        module: "FileSystem",
                        method: "realPath",
                        pathOrDescriptor: file,
                      }),
                    )
                  : fs.realPath(file),
            })),
          ).pipe(Layer.provide(base)),
        ),
      )
      yield* withEnv(
        {
          ...environment(root),
          ...(program === "git" ? { GIT_CONFIG_GLOBAL: invalid } : { HGRCPATH: invalid }),
        },
        () =>
          Effect.gen(function* () {
            const paths = yield* ProtectedPaths.Service
            expect(yield* paths.classify(file)).toBe("ordinary")
            expect(yield* paths.assertProgram(program).pipe(Effect.isFailure)).toBe(true)
            expect(yield* paths.assertProgram(program === "git" ? "hg" : "git").pipe(Effect.isSuccess)).toBe(true)
          }).pipe(provide(root, {}, {}, [filesystem])),
      )
    }),
  )

it.live("keeps file isolation available when Git is absent but a global Git config exists", () =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped()).path
    const config = path.join(root, "home", ".gitconfig")
    yield* Effect.promise(() => Bun.write(config, '[include]\npath = "unknown.gitconfig"\n'))
    const warnings: unknown[] = []
    yield* withEnv(environment(root), () =>
      Effect.gen(function* () {
        const paths = yield* ProtectedPaths.Service
        const processes = yield* AppProcess.Service
        const host = yield* HostGit.Service
        const files = Environment.makeFiles(Environment.makeLocalDriver(processes, paths))
        const ordinary = path.join(root, "project", "ordinary.txt")
        yield* files.write(ordinary, new TextEncoder().encode("ordinary"))
        expect(new TextDecoder().decode((yield* files.read(ordinary)).bytes)).toBe("ordinary")
        expect(yield* paths.classify(config)).toBe("readonly")
        expect(yield* paths.assert(config, "write").pipe(Effect.isFailure)).toBe(true)
        expect((yield* host.run(["status"], { cwd: root }).pipe(Effect.flip)).message).toContain("not found at startup")
        expect(warnings).toHaveLength(1)
      }).pipe(
        provide(root, {}, { programs: { get: () => undefined, aliases: [] } }),
        Effect.provide(
          Logger.layer([
            Logger.make(({ logLevel, message }) => {
              if (logLevel === "Warn") warnings.push(message)
            }),
          ]),
        ),
      ),
    )
  }),
)

it.live("protects all conditional Git include targets and preserves a global clean filter", () =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped()).path
    const project = path.join(root, "project")
    const included = path.join(project, "conditional.gitconfig")
    const nested = path.join(project, "nested.gitconfig")
    const dormant = path.join(project, "dormant.gitconfig")
    const script = path.join(root, "clean.cjs")
    yield* withEnv(environment(root), () =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await initRepo(project)
          await Bun.write(
            script,
            'process.stdout.write(require("node:fs").readFileSync(0, "utf8").replaceAll("working", "stored"))',
          )
          const command = [process.execPath, script].map((value) => JSON.stringify(value)).join(" ")
          await Bun.write(
            path.join(root, "home", ".gitconfig"),
            `[includeIf "gitdir:${project.replaceAll("\\", "/")}/.git"]\npath = ${JSON.stringify(included)}\n[includeIf "onbranch:never-matches"]\npath = ${JSON.stringify(dormant)}\n`,
          )
          await Bun.write(
            included,
            `[include]\npath = nested.gitconfig\n[filter "sample"]\nclean = ${JSON.stringify(command)}\n`,
          )
          await Bun.write(nested, "[user]\nname = Synthetic\n")
          await Bun.write(dormant, "[user]\nname = Dormant\n")
          await Bun.write(path.join(project, ".gitattributes"), "file.txt filter=sample\n")
          await Bun.write(path.join(project, "file.txt"), "working\n")
        })
        return yield* Effect.gen(function* () {
          const paths = yield* ProtectedPaths.Service
          const host = yield* HostGit.Service
          const processes = yield* AppProcess.Service
          const raw = (args: readonly string[]) =>
            processes
              .run(ChildProcess.make("git", [...args], { cwd: project, stdin: "ignore" }))
              .pipe(Effect.flatMap(AppProcess.requireSuccess))
          yield* raw(["add", "."])
          yield* raw(["commit", "-qm", "synthetic"])
          expect((yield* raw(["status", "--porcelain"])).stdout.toString()).toBe("")
          for (const file of [included, nested, dormant]) {
            expect(yield* paths.classify(file)).toBe("readonly")
            expect(yield* paths.assert(file, "write").pipe(Effect.isFailure)).toBe(true)
          }
          const result = yield* host.run(["status", "--porcelain"], { cwd: project })
          expect(result.exitCode).toBe(0)
          expect(result.stdout.toString()).toBe("")
        }).pipe(provide(root))
      }),
    )
  }),
)

it.live("protects Mercurial includes from user, XDG and HGRCPATH file and directory sources", () =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped()).path
    const project = path.join(root, "project")
    const rcDirectory = path.join(root, "rcdir")
    const extra = path.join(root, "extra.rc")
    const targets = [
      "outer.rc",
      "nested/final.rc",
      "xdg.rc",
      "windows.rc",
      "extra-include.rc",
      "directory-include.rc",
    ].map((file) => path.join(project, file))
    yield* Effect.promise(async () => {
      await Bun.write(path.join(root, "home", ".hgrc"), "%include ${ISOLATION_HG_INCLUDE}/outer.rc\n")
      await Bun.write(targets[0], "%include nested/final.rc\n")
      await Bun.write(targets[1], "[ui]\nusername = Synthetic\n")
      const xdg = path.join(root, "home", ".config", "hg", "hgrc")
      await Bun.write(xdg, `%include ${path.relative(path.dirname(xdg), targets[2])}\n`)
      await Bun.write(path.join(root, "home", "Mercurial.ini"), "%include ~/../project/windows.rc\n")
      await Bun.write(extra, "%include project/extra-include.rc\n")
      await Bun.write(path.join(rcDirectory, "one.rc"), "%include ../project/directory-include.rc\n")
      for (const file of targets.slice(2)) await Bun.write(file, "[ui]\nusername = Synthetic\n")
    })
    yield* withEnv(
      { ...environment(root), HGRCPATH: [extra, rcDirectory].join(path.delimiter), ISOLATION_HG_INCLUDE: project },
      () =>
        Effect.gen(function* () {
          const paths = yield* ProtectedPaths.Service
          const processes = yield* AppProcess.Service
          const files = Environment.makeFiles(Environment.makeLocalDriver(processes, paths))
          for (const file of targets) {
            expect(yield* paths.classify(file)).toBe("readonly")
            expect(yield* files.write(file, new TextEncoder().encode("overwritten")).pipe(Effect.isFailure)).toBe(true)
            expect(yield* Effect.promise(() => Bun.file(file).text())).not.toBe("overwritten")
          }
        }).pipe(provide(root)),
    )
  }),
)

it.live("protects both Desktop profile overrides and fixed dev-clone profiles", () =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped()).path
    const first = path.join(root, "custom-profile")
    const second = path.join(root, "other-profile")
    yield* withEnv(
      { ...environment(root), JOLLICODE_DESKTOP_USER_DATA: first, OPENCODE_DESKTOP_USER_DATA: second },
      () =>
        Effect.gen(function* () {
          const paths = yield* ProtectedPaths.Service
          for (const profile of [
            first,
            second,
            path.join(os.tmpdir(), "jollicode-desktop-dev-synthetic"),
            path.join(os.tmpdir(), "opencode-desktop-dev-synthetic"),
          ]) {
            expect(yield* paths.classify(path.join(profile, "session", "Cookies"))).toBe("secret")
            expect(yield* paths.classify(path.join(profile, "cli", "jollicode"))).toBe("readonly")
            expect(yield* paths.assert(profile, "write").pipe(Effect.isFailure)).toBe(true)
          }
          expect(yield* paths.excludes(root)).toContain("custom-profile/**")
          expect(yield* paths.excludes(os.tmpdir())).toContain("jollicode-desktop-dev-*/**")
        }).pipe(provide(root)),
    )
  }),
)

for (const value of ["$ISOLATION_UNSET_HG_PATH/hidden.rc", "~another-user/hidden.rc", "relative HGRCPATH"])
  it.live(`disables only Mercurial when its configuration cannot be protected (${value})`, () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped()).path
      const config = path.join(root, "home", ".hgrc")
      yield* Effect.promise(() => Bun.write(config, value === "relative HGRCPATH" ? "[ui]\n" : `%include ${value}\n`))
      const programs = Context.get(
        yield* Layer.build(
          AppNodeBuilder.build(HostPrograms.node, [Isolation.node.replace(Isolation.testLayer(true))]),
        ),
        HostPrograms.Service,
      )
      yield* withEnv(
        {
          ...environment(root),
          ISOLATION_UNSET_HG_PATH: undefined,
          HGRCPATH: value === "relative HGRCPATH" ? "relative.rc" : undefined,
        },
        () =>
          Effect.gen(function* () {
            const paths = yield* ProtectedPaths.Service
            const processes = yield* AppProcess.Service
            const host = yield* HostHg.Service
            const files = Environment.makeFiles(Environment.makeLocalDriver(processes, paths))
            const ordinary = path.join(root, "project", "ordinary.txt")
            yield* files.write(ordinary, new TextEncoder().encode("ordinary"))
            expect(new TextDecoder().decode((yield* files.read(ordinary)).bytes)).toBe("ordinary")
            expect(yield* paths.classify(config)).toBe("readonly")
            expect(yield* paths.assert(config, "write").pipe(Effect.isFailure)).toBe(true)
            expect(yield* paths.assertProgram("git").pipe(Effect.isSuccess)).toBe(true)
            expect((yield* host.run(["version"], { cwd: root }).pipe(Effect.flip)).message).toContain(
              "cannot safely use hg configuration",
            )
          }).pipe(
            provide(
              root,
              {},
              {
                programs: {
                  get: (name) => (name === "hg" ? process.execPath : programs.get(name)),
                  aliases: programs.aliases,
                },
              },
            ),
          ),
      )
    }),
  )

describe.skipIf(process.platform === "win32")("protected filesystem aliases", () => {
  it.live("resolves symlink/../ using the same path semantics as the kernel and Git includes", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped()).path
      const home = path.join(root, "home")
      const project = path.join(root, "project")
      const actual = path.join(root, "elsewhere", "global.gitconfig")
      const raw = `${project}/bridge/../global.gitconfig`
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(root, "elsewhere", "child"), { recursive: true })
        await fs.mkdir(project)
        await fs.symlink(path.join(root, "elsewhere", "child"), path.join(project, "bridge"))
        await Bun.write(actual, "[user]\nname = Synthetic\n")
        await Bun.write(path.join(home, ".gitconfig"), `[include]\npath = ${JSON.stringify(raw)}\n`)
      })
      yield* withEnv(environment(root), () =>
        Effect.gen(function* () {
          const paths = yield* ProtectedPaths.Service
          expect(yield* paths.canonical(raw)).toBe(actual)
          expect(yield* paths.classify(actual)).toBe("readonly")
          expect(yield* paths.assert(raw, "write").pipe(Effect.isFailure)).toBe(true)
        }).pipe(provide(root)),
      )
    }),
  )

  it.live("protects canonical app tmp and independently configured log, bin and repos roots", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped()).path
      const target = path.join(root, "external-tmp")
      const alias = path.join(root, "tmp-link")
      const log = path.join(root, "external-log")
      const bin = path.join(root, "external-bin")
      const repos = path.join(root, "external-repos")
      yield* Effect.promise(async () => {
        await fs.mkdir(target)
        await fs.symlink(target, alias)
        await Bun.write(path.join(log, "run.log"), "synthetic")
      })
      yield* withEnv(environment(root), () =>
        Effect.gen(function* () {
          const paths = yield* ProtectedPaths.Service
          for (const file of [
            path.join(target, "file"),
            path.join(alias, "file"),
            path.join(bin, "program"),
            path.join(repos, "repository"),
          ])
            expect(yield* paths.classify(file)).toBe("readonly")
          expect(yield* paths.classify(path.join(log, "run.log"))).toBe("secret")
          expect(yield* paths.assert(log, "read").pipe(Effect.isFailure)).toBe(true)
          expect(yield* paths.excludes(root)).toContain("external-log/**")
          expect(yield* paths.assert(root, "write").pipe(Effect.isFailure)).toBe(true)
        }).pipe(provide(root, { tmp: alias, log, bin, repos })),
      )
    }),
  )
})
