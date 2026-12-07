import { describe, expect, test } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, Layer, Stream } from "effect"
import { ChildProcess } from "effect/process"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Environment } from "@opencode/core/environment/index"
import { EnvironmentFiles } from "@opencode/core/environment/files"
import { Location } from "@opencode/core/location"
import { Ripgrep } from "@opencode/core/ripgrep"
import { RipgrepBinary } from "@opencode/core/ripgrep/binary"
import { RelativePath } from "@opencode/core/schema"
import { Isolation } from "@opencode/core/isolation"
import { Global } from "@opencode/util/global"
import { GrepTool } from "@opencode/core/tool/plugin/grep"
import { tmpdirScoped, withTempDir } from "./fixture/tmpdir"
import { childEnvFixture, withEnv } from "./fixture/env"
import { testEffect } from "./lib/effect"
import { tempLocationLayer } from "./fixture/location"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Ripgrep.node, Environment.node]), [Location.node.replace(tempLocationLayer)]),
)
const isolated = testEffect(Layer.empty)
const provideIsolation = (home: string) =>
  Effect.provide(
    AppNodeBuilder.build(LayerNode.group([Ripgrep.node, Environment.node]), [
      Location.node.replace(tempLocationLayer),
      Isolation.node.replace(Isolation.testLayer(true)),
      Global.node.replace(
        Global.layerWith({
          home,
          config: path.join(home, "config"),
          data: path.join(home, "data"),
          state: path.join(home, "state"),
          cache: path.join(home, "cache"),
          tmp: path.join(home, "tmp"),
        }),
      ),
    ]),
  )

describe("Ripgrep", () => {
  isolated.live("feeds verified streams to rg and preserves file scopes, regexes and the global match limit", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const cwd = path.join(tmp.path, "project")
      yield* Effect.promise(() =>
        Promise.all([
          Bun.write(path.join(cwd, "src", "match.ts"), "NeeDle\nneedle\n"),
          Bun.write(path.join(cwd, "src", ".hidden.ts"), "needle\nneedle\n"),
          Bun.write(path.join(cwd, "src", "skip.txt"), "needle\nneedle\n"),
          Bun.write(path.join(cwd, ".git", "config.ts"), "needle\n"),
        ]),
      )
      yield* Effect.gen(function* () {
        const original = yield* Environment.Service
        const ripgrep = yield* Ripgrep.Service
        const stream = original.files.stream
        if (!stream) return yield* Effect.die("Local file streaming is missing")
        const opened: string[] = []
        const environment = {
          ...original,
          spawner: {
            ...original.spawner,
            spawn: (command: ChildProcess.Command) => {
              if (command._tag === "StandardCommand" && !command.args.includes("--files")) {
                expect(command.args.at(-1)).toBe("-")
                expect(command.options.stdin).toBe("pipe")
              }
              return original.spawner.spawn(command)
            },
          },
          files: {
            ...original.files,
            stream: (file: string) => {
              opened.push(file)
              return stream(file)
            },
          },
        }
        const matches = yield* ripgrep.grep({
          environment,
          cwd,
          file: "src",
          include: "*.ts",
          pattern: "n(e+)dle",
          caseSensitive: false,
          limit: 10,
        })
        expect(matches.map((match) => match.entry.path).sort()).toEqual([
          RelativePath.make("src/.hidden.ts"),
          RelativePath.make("src/.hidden.ts"),
          RelativePath.make("src/match.ts"),
          RelativePath.make("src/match.ts"),
        ])
        expect(opened).toHaveLength(2)
        expect(matches.find((match) => match.entry.path === "src/match.ts")?.submatches[0]?.text).toBe("NeeDle")
        const file = yield* ripgrep.grep({
          environment,
          cwd,
          file: "src/match.ts",
          pattern: "NeeDle",
          literal: true,
          limit: 10,
        })
        expect(file.map((match) => match.entry.path)).toEqual([RelativePath.make("src/match.ts")])
        const absolute = yield* ripgrep.grep({
          environment,
          cwd,
          file: path.join(cwd, "src", "match.ts"),
          pattern: "NeeDle",
          literal: true,
          limit: 10,
        })
        expect(absolute.map((match) => match.entry.path)).toEqual([RelativePath.make("src/match.ts")])
        opened.splice(0)
        const limited = yield* ripgrep.grep({
          environment,
          cwd,
          include: "*.ts",
          pattern: "needle",
          caseSensitive: false,
          limit: 1,
        })
        expect(limited).toHaveLength(1)
        expect(opened).toHaveLength(1)
        expect(
          yield* ripgrep.grep({ environment, cwd, include: "*.missing", pattern: "(", limit: 10 }).pipe(Effect.flip),
        ).toBeInstanceOf(Ripgrep.InvalidPatternError)
      }).pipe(provideIsolation(tmp.path))
    }),
  )

  isolated.live("fails the entire grep when a verified input stream fails after emitting bytes", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const cwd = path.join(tmp.path, "project")
      yield* Effect.promise(() => Bun.write(path.join(cwd, "match.txt"), "needle\n"))
      yield* Effect.gen(function* () {
        const original = yield* Environment.Service
        const ripgrep = yield* Ripgrep.Service
        const stream = original.files.stream
        if (!stream) return yield* Effect.die("Local file streaming is missing")
        const environment = {
          ...original,
          files: {
            ...original.files,
            stream: (file: string) =>
              stream(file).pipe(
                Stream.concat(
                  Stream.fail(
                    new EnvironmentFiles.Failed({
                      path: file,
                      cause: new Error("synthetic verified read failure"),
                    }),
                  ),
                ),
              ),
          },
        }
        const error = yield* ripgrep.grep({ environment, cwd, pattern: "needle", limit: 10 }).pipe(Effect.flip)
        expect(error).toBeInstanceOf(Ripgrep.Error)
        expect(error.message).toBe("Unable to read a search candidate")
      }).pipe(provideIsolation(tmp.path))
    }),
  )

  isolated.live("skips candidates removed after listing", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const cwd = path.join(tmp.path, "project")
      yield* Effect.promise(() =>
        Promise.all([
          Bun.write(path.join(cwd, "match.txt"), "needle\n"),
          Bun.write(path.join(cwd, "removed.txt"), "needle\n"),
        ]),
      )
      yield* Effect.gen(function* () {
        const original = yield* Environment.Service
        const ripgrep = yield* Ripgrep.Service
        const stream = original.files.stream
        if (!stream) return yield* Effect.die("Local file streaming is missing")
        const environment = {
          ...original,
          files: {
            ...original.files,
            stream: (file: string) =>
              file.endsWith("removed.txt")
                ? Stream.unwrap(Effect.promise(() => fs.rm(file)).pipe(Effect.as(stream(file))))
                : stream(file),
          },
        }
        const matches = yield* ripgrep.grep({ environment, cwd, pattern: "needle", limit: 10 })
        expect(matches.map((match) => match.entry.path)).toEqual([RelativePath.make("match.txt")])
      }).pipe(provideIsolation(tmp.path))
    }),
  )

  describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)("unreadable candidates", () => {
    isolated.live("skips candidates the current user cannot read", () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        const cwd = path.join(tmp.path, "project")
        const locked = path.join(cwd, "locked.txt")
        yield* Effect.promise(async () => {
          await Bun.write(path.join(cwd, "match.txt"), "needle\n")
          await Bun.write(locked, "needle\n")
          await fs.chmod(locked, 0o000)
        })
        yield* Effect.addFinalizer(() => Effect.promise(() => fs.chmod(locked, 0o600)))
        yield* Effect.gen(function* () {
          const environment = yield* Environment.Service
          const ripgrep = yield* Ripgrep.Service
          const matches = yield* ripgrep.grep({ environment, cwd, pattern: "needle", limit: 10 })
          expect(matches.map((match) => match.entry.path)).toEqual([RelativePath.make("match.txt")])
        }).pipe(provideIsolation(tmp.path))
      }),
    )
  })

  isolated.live("excludes protected descendants of every search root before callbacks and limits", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const config = path.join(tmp.path, "config")
      yield* Effect.promise(async () => {
        await Bun.write(path.join(config, "service.json"), "needle SYNTHETIC_SECRET")
        await Bun.write(path.join(config, "ordinary.txt"), "needle ordinary")
      })
      return yield* Effect.gen(function* () {
        const environment = yield* Environment.Service
        const ripgrep = yield* Ripgrep.Service
        for (const cwd of [tmp.path, config]) {
          const expected = path.relative(cwd, path.join(config, "ordinary.txt")).replaceAll("\\", "/")
          const seen: string[] = []
          expect(
            (yield* ripgrep.find({
              environment,
              cwd,
              pattern: "**/*",
              hidden: true,
              limit: 1,
              onEntry: (entry) =>
                Effect.sync(() => {
                  seen.push(entry.path)
                }),
            })).map((entry) => entry.path),
          ).toEqual([RelativePath.make(expected)])
          expect(seen).toEqual([expected])
          expect(
            (yield* ripgrep.glob({ environment, cwd, pattern: "**/*", hidden: true, limit: 1 })).map(
              (entry) => entry.path,
            ),
          ).toEqual([RelativePath.make(expected)])
          const matches = yield* ripgrep.grep({ environment, cwd, pattern: "needle", include: "**/*", limit: 1 })
          expect(matches.map((match) => match.entry.path)).toEqual([RelativePath.make(expected)])
          expect(matches[0]?.text).not.toContain("SYNTHETIC_SECRET")
        }
        const error = yield* ripgrep
          .grep({ environment, cwd: config, file: "service.json", pattern: "needle", limit: 1 })
          .pipe(Effect.flip)
        expect(error).toBeInstanceOf(Ripgrep.Error)
      }).pipe(
        Effect.provide(
          AppNodeBuilder.build(LayerNode.group([Ripgrep.node, Environment.node]), [
            Location.node.replace(tempLocationLayer),
            Isolation.node.replace(Isolation.testLayer(true)),
            Global.node.replace(
              Global.layerWith({
                home: tmp.path,
                config,
                data: path.join(tmp.path, "data"),
                state: path.join(tmp.path, "state"),
                cache: path.join(tmp.path, "cache"),
                tmp: path.join(tmp.path, "tmp"),
              }),
            ),
          ]),
        ),
      )
    }),
  )

  // Creating file symlinks can require elevation on Windows.
  if (process.platform !== "win32")
    isolated.live("filters followed aliases by their real target before indexing", () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        const cwd = path.join(tmp.path, "project")
        const config = path.join(tmp.path, "config")
        yield* Effect.promise(async () => {
          await Bun.write(path.join(config, "service.json"), "needle SYNTHETIC_SECRET")
          await Bun.write(path.join(cwd, "ordinary.txt"), "needle ordinary")
          await fs.symlink(path.join(config, "service.json"), path.join(cwd, "alias.txt"))
        })
        return yield* Effect.gen(function* () {
          const environment = yield* Environment.Service
          const ripgrep = yield* Ripgrep.Service
          const seen: string[] = []
          expect(
            (yield* ripgrep.find({
              environment,
              cwd,
              pattern: "*",
              follow: true,
              limit: 1,
              onEntry: (entry) =>
                Effect.sync(() => {
                  seen.push(entry.path)
                }),
            })).map((entry) => entry.path),
          ).toEqual([RelativePath.make("ordinary.txt")])
          expect(seen).toEqual(["ordinary.txt"])
          expect(
            (yield* ripgrep.glob({ environment, cwd, pattern: "*.txt", follow: true, limit: 1 })).map(
              (entry) => entry.path,
            ),
          ).toEqual([RelativePath.make("ordinary.txt")])
          expect(
            yield* ripgrep
              .grep({ environment, cwd, file: "alias.txt", pattern: "needle", limit: 1 })
              .pipe(Effect.isFailure),
          ).toBe(true)
        }).pipe(
          Effect.provide(
            AppNodeBuilder.build(LayerNode.group([Ripgrep.node, Environment.node]), [
              Location.node.replace(tempLocationLayer),
              Isolation.node.replace(Isolation.testLayer(true)),
              Global.node.replace(Global.layerWith({ config })),
            ]),
          ),
        )
      }),
    )

  isolated.live("stops the isolated file listing once the match limit is reached", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const cwd = path.join(tmp.path, "project")
      yield* Effect.promise(() =>
        Promise.all(["a.ts", "b.ts", "c.ts"].map((name) => Bun.write(path.join(cwd, name), "needle\n"))),
      )
      yield* Effect.gen(function* () {
        const original = yield* Environment.Service
        const ripgrep = yield* Ripgrep.Service
        // The listing never ends after its names, like a huge tree: only a search that streams names can finish.
        const environment = {
          ...original,
          spawner: {
            ...original.spawner,
            spawn: (command: ChildProcess.Command) =>
              original.spawner
                .spawn(command)
                .pipe(
                  Effect.map((handle) =>
                    command._tag === "StandardCommand" && command.args.includes("--files")
                      ? { ...handle, stdout: Stream.concat(handle.stdout, Stream.never) }
                      : handle,
                  ),
                ),
          },
        }
        const matches = yield* ripgrep
          .grep({ environment, cwd, pattern: "needle", limit: 1 })
          .pipe(Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.die("listing was collected") }))
        expect(matches).toHaveLength(1)
      }).pipe(provideIsolation(tmp.path))
    }),
  )

  it.live("filters the local child environment and leaves remote inheritance to the remote spawner", () =>
    withEnv(childEnvFixture, () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        yield* Effect.promise(() => Bun.write(path.join(tmp.path, "match.txt"), "needle"))
        const local = yield* Environment.Service
        const ripgrep = yield* Ripgrep.Service
        const commands: ChildProcess.StandardCommand[] = []
        const spawner = {
          ...local.spawner,
          spawn: (command: ChildProcess.Command) => {
            if (command._tag === "StandardCommand") commands.push(command)
            return local.spawner.spawn(command)
          },
        }
        const search = (environment: Environment.Interface) =>
          ripgrep.glob({ environment, cwd: tmp.path, pattern: "*.txt", limit: 10 })
        const expected = [RelativePath.make("match.txt")]

        expect((yield* search({ ...local, spawner })).map((file) => file.path)).toEqual(expected)
        const command = commands[0]
        if (!command) throw new Error("Ripgrep did not spawn a local process")
        expect(command.options.extendEnv).toBe(false)
        expect(command.options.env?.CHILD_ENV_TEST_KEEP).toBe(childEnvFixture.CHILD_ENV_TEST_KEEP)
        expect(command.options.env?.JOLLICODE_PASSWORD).toBeUndefined()
        expect(command.options.env?.OPENCODE_SERVER_PASSWORD).toBeUndefined()
        expect(command.options.env?.JOLLICODE_JOLLI_TOKEN).toBeUndefined()

        const remote = { ...local, local: false, spawner, rg: Effect.succeed(command.command) }
        expect((yield* search(remote)).map((file) => file.path)).toEqual(expected)
        expect(commands[1]?.options.extendEnv).toBe(true)
        expect(commands[1]?.options.env).toBeUndefined()
      }),
    ),
  )

  // Creating a file symlink can require elevated privileges on Windows.
  describe.skipIf(process.platform === "win32")("partial results", () => {
    it.live("keeps matching files when an ignore glob is malformed and a symlink is broken", () =>
      withTempDir((tmp) =>
        Effect.gen(function* () {
          yield* Effect.promise(() => Bun.write(path.join(tmp.path, "visible.ts"), "needle\n"))
          yield* Effect.promise(() => Bun.write(path.join(tmp.path, ".ignore"), "[z-a]\n"))
          yield* Effect.promise(() => fs.symlink("missing", path.join(tmp.path, "broken")))
          const environment = yield* Environment.Service
          const ripgrep = yield* Ripgrep.Service
          const files = yield* ripgrep.glob({ environment, cwd: tmp.path, pattern: "*.ts", follow: true, limit: 10 })
          expect(files.map((file) => file.path)).toEqual([RelativePath.make("visible.ts")])
        }),
      ),
    )
  })

  for (const hidden of [undefined, false, true]) {
    for (const limit of hidden ? [10] : [1]) {
      it.live(`glob honors hidden=${hidden} before limit=${limit}`, () =>
        Effect.gen(function* () {
          const tmp = yield* tmpdirScoped()
          yield* Effect.promise(() =>
            Promise.all(
              ["src/visible.ts", ".hidden.ts", "src/.hidden.ts", ".hidden/nested.ts", ".git/config.ts"].map((file) =>
                Bun.write(path.join(tmp.path, file), "needle\n"),
              ),
            ),
          )
          const environment = yield* Environment.Service
          const ripgrep = yield* Ripgrep.Service
          const files = yield* ripgrep.glob({
            environment,
            cwd: tmp.path,
            pattern: "**/*.ts",
            limit,
            ...(hidden === undefined ? {} : { hidden }),
          })

          expect(files.map((item) => item.path).sort()).toEqual(
            (hidden ? [".hidden.ts", ".hidden/nested.ts", "src/.hidden.ts", "src/visible.ts"] : ["src/visible.ts"]).map(
              (file) => RelativePath.make(file),
            ),
          )
        }),
      )
    }
  }

  it.live("greps files with include filtering", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => fs.mkdir(path.join(tmp.path, "src")))
        yield* Effect.promise(() => fs.writeFile(path.join(tmp.path, "src", "match.ts"), "needle\n"))
        yield* Effect.promise(() => fs.writeFile(path.join(tmp.path, "src", "skip.txt"), "needle\n"))

        const environment = yield* Environment.Service
        const ripgrep = yield* Ripgrep.Service
        const result = yield* ripgrep.grep({
          environment,
          cwd: tmp.path,
          pattern: "needle",
          include: "*.ts",
          limit: 10,
        })
        expect(result).toHaveLength(1)
        expect(result[0]?.entry.path).toBe(RelativePath.make("src/match.ts"))
        expect(result[0]?.submatches[0]?.text).toBe("needle")
      }),
    ),
  )

  it.live("greps lines that are not valid UTF-8", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => fs.writeFile(path.join(tmp.path, "utf8.txt"), "needle\n"))
        yield* Effect.promise(() =>
          fs.writeFile(path.join(tmp.path, "latin1.txt"), Buffer.from("needle café\n", "latin1")),
        )

        const environment = yield* Environment.Service
        const ripgrep = yield* Ripgrep.Service
        const result = yield* ripgrep.grep({ environment, cwd: tmp.path, pattern: "needle", limit: 10 })
        expect(result.map((match) => [match.entry.path, match.text, match.submatches[0]?.text]).sort()).toEqual([
          [RelativePath.make("latin1.txt"), "needle caf\uFFFD\n", "needle"],
          [RelativePath.make("utf8.txt"), "needle\n", "needle"],
        ])
      }),
    ),
  )

  it.live("keeps ignored files out of catch-all find results", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => fs.mkdir(path.join(tmp.path, "node_modules", "pkg"), { recursive: true }))
        yield* Effect.promise(() => fs.mkdir(path.join(tmp.path, "src")))
        yield* Effect.promise(() => Bun.$`git init -q ${tmp.path}`)
        yield* Effect.promise(() => fs.writeFile(path.join(tmp.path, ".gitignore"), "node_modules/\n"))
        yield* Effect.promise(() => fs.writeFile(path.join(tmp.path, "node_modules", "pkg", "index.js"), "ignored\n"))
        yield* Effect.promise(() => fs.writeFile(path.join(tmp.path, "src", "index.js"), "included\n"))

        const environment = yield* Environment.Service
        const ripgrep = yield* Ripgrep.Service
        const files = yield* ripgrep.find({ environment, cwd: tmp.path, pattern: "*", limit: 10 })
        expect(files.map((item) => item.path)).toContain(RelativePath.make("src/index.js"))
        expect(files.map((item) => item.path)).not.toContain(RelativePath.make("node_modules/pkg/index.js"))
      }),
    ),
  )

  it.live("never includes git metadata", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => fs.mkdir(path.join(tmp.path, ".opencode")))
        yield* Effect.promise(() => fs.writeFile(path.join(tmp.path, ".opencode", "config"), "needle\n"))
        yield* Effect.promise(() => fs.mkdir(path.join(tmp.path, ".git")))
        yield* Effect.promise(() => fs.writeFile(path.join(tmp.path, ".git", "config"), "needle\n"))
        const environment = yield* Environment.Service
        const ripgrep = yield* Ripgrep.Service

        const files = yield* ripgrep.find({ environment, cwd: tmp.path, pattern: "**/*", limit: 10 })
        expect(files.map((item) => item.path)).toContain(RelativePath.make(".opencode/config"))
        expect(files.map((item) => item.path)).not.toContain(RelativePath.make(".git/config"))

        const observed: string[] = []
        const limited = yield* ripgrep.find({
          environment,
          cwd: tmp.path,
          pattern: "**/*",
          limit: 1,
          onEntry: (entry) => Effect.sync(() => observed.push(entry.path)),
        })
        expect(observed).toEqual(limited.map((item) => item.path))

        const matches = yield* ripgrep.grep({
          environment,
          cwd: tmp.path,
          pattern: "needle",
          include: "config",
          limit: 10,
        })
        expect(matches.map((item) => item.entry.path)).toContain(RelativePath.make(".opencode/config"))
        expect(matches.map((item) => item.entry.path)).not.toContain(RelativePath.make(".git/config"))
      }),
    ),
  )

  it.live("excludes protected directory trees from catch-all find results", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => fs.mkdir(path.join(tmp.path, "Pictures")))
        yield* Effect.promise(() => fs.writeFile(path.join(tmp.path, "Pictures", "private.jpg"), "private\n"))
        yield* Effect.promise(() => fs.writeFile(path.join(tmp.path, "visible.txt"), "visible\n"))

        const environment = yield* Environment.Service
        const ripgrep = yield* Ripgrep.Service
        const files = yield* ripgrep.find({
          environment,
          cwd: tmp.path,
          pattern: "*",
          limit: 10,
          exclude: ["Pictures/**"],
        })

        expect(files.map((item) => item.path)).toContain(RelativePath.make("visible.txt"))
        expect(files.map((item) => item.path)).not.toContain(RelativePath.make("Pictures/private.jpg"))
      }),
    ),
  )

  it.live("returns a bounded preview for matches on oversized lines", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          fs.writeFile(
            path.join(tmp.path, "generated.ts"),
            `Cloudflare${"x".repeat(70 * 1024)}\n${"y".repeat(35 * 1024)}Cloudflare${"y".repeat(35 * 1024)}Cloudflare\n${"z".repeat(35 * 1024)}Cloudflare\n`,
          ),
        )

        const environment = yield* Environment.Service
        const ripgrep = yield* Ripgrep.Service
        const matches = yield* ripgrep.grep({
          environment,
          cwd: tmp.path,
          pattern: "Cloudflare",
          limit: 10,
        })

        expect(matches).toHaveLength(3)
        expect(matches[0]?.entry.path).toBe(RelativePath.make("generated.ts"))
        expect(matches[0]?.text).toBe(`Cloudflare${"x".repeat(1_990)}...`)
        expect(matches[0]?.submatches).toEqual([{ text: "Cloudflare", start: 0, end: 10 }])
        expect(matches[1]?.text).toBe(`...${"y".repeat(1_000)}Cloudflare${"y".repeat(990)}...`)
        expect(matches[2]?.text).toBe(`...${"z".repeat(1_989)}Cloudflare\n`)
        expect(GrepTool.toModelContent(matches)).toContain(
          `  Line 2 (2 matches, showing the first): ...${"y".repeat(1_000)}Cloudflare`,
        )

        // Output stops at whole matches once it would pass the tool output byte limit.
        const capped = GrepTool.toModelContent(Array.from({ length: 100 }, () => matches[1]!))
        expect(Buffer.byteLength(capped)).toBeLessThanOrEqual(50 * 1024)
        expect(capped).toEndWith(
          "(Results are truncated: showing first 24 results. Consider using a more specific path or pattern.)",
        )
      }),
    ),
  )

  it.live("cuts oversized line previews on whole characters", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          fs.writeFile(
            path.join(tmp.path, "emoji.txt"),
            `${"x".repeat(1_999)}😀${"x".repeat(999)}tail${"x".repeat(2_000)}\n${"x".repeat(2_000)}tail${"x".repeat(995)}😀${"x".repeat(2_000)}\n`,
          ),
        )

        const environment = yield* Environment.Service
        const ripgrep = yield* Ripgrep.Service
        const matches = yield* ripgrep.grep({ environment, cwd: tmp.path, pattern: "tail", limit: 10 })

        expect(matches.map((match) => match.text)).toEqual([
          `...${"x".repeat(999)}tail${"x".repeat(997)}...`,
          `...${"x".repeat(1_000)}tail${"x".repeat(995)}...`,
        ])
      }),
    ),
  )
})

describe("RipgrepBinary.verify", () => {
  const bytes = new TextEncoder().encode("ripgrep archive")
  const hash = new Bun.CryptoHasher("sha256").update(bytes).digest("hex")

  test("accepts a download matching the pinned hash", () => {
    expect(() => RipgrepBinary.verify(bytes, "ripgrep.tar.gz", hash)).not.toThrow()
  })

  test("refuses a download whose hash does not match", () => {
    expect(() => RipgrepBinary.verify(bytes, "ripgrep.tar.gz", "0".repeat(64))).toThrow(
      "ripgrep download ripgrep.tar.gz failed SHA-256 verification",
    )
  })
})
