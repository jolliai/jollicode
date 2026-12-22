import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { describe, expect } from "bun:test"
import fs from "node:fs/promises"
import os from "os"
import path from "path"
import { Cause, Effect, Exit, Layer } from "effect"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Global } from "@opencode-ai/core/global"
import { InstanceState } from "@/effect/instance-state"
import type { Tool } from "@/tool/tool"
import { assertExternalDirectoryEffect } from "../../src/tool/external-directory"
import { Filesystem } from "@/util/filesystem"
import { provideInstance, testInstanceStoreLayer, TestInstance, tmpdirScoped } from "../fixture/fixture"
import { Permission } from "../../src/permission"
import { TRUNCATION_DIR } from "../../src/tool/truncation-dir"
import { SessionID, MessageID } from "../../src/session/schema"
import { testEffect } from "../lib/effect"
import { withEnv } from "../lib/with-env"

const it = testEffect(LayerNode.compile(CrossSpawnSpawner.node))

const opened = testEffect(Layer.mergeAll(LayerNode.compile(CrossSpawnSpawner.node), testInstanceStoreLayer))

const baseCtx: Omit<Tool.Context, "ask"> = {
  sessionID: SessionID.make("ses_test"),
  messageID: MessageID.make("msg_test"),
  callID: "",
  agent: "build",
  abort: AbortSignal.any([]),
  messages: [],
  metadata: () => Effect.void,
}

const glob = (p: string) =>
  process.platform === "win32" ? Filesystem.normalizePathPattern(p) : p.replaceAll("\\", "/")

function makeCtx() {
  const requests: Array<Omit<Permission.AskInput, "id" | "sessionID" | "tool" | "ruleset">> = []
  const ctx: Tool.Context = {
    ...baseCtx,
    ask: (req) =>
      Effect.sync(() => {
        requests.push(req)
      }),
  }
  return { requests, ctx }
}

describe("tool.assertExternalDirectory", () => {
  it.live("no-ops for empty target", () =>
    Effect.gen(function* () {
      const { requests, ctx } = makeCtx()

      yield* assertExternalDirectoryEffect(ctx)

      expect(requests.length).toBe(0)
    }),
  )

  it.instance("no-ops for paths inside the instance directory", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const { requests, ctx } = makeCtx()

      yield* assertExternalDirectoryEffect(ctx, path.join(test.directory, "file.txt"))

      expect(requests.length).toBe(0)
    }),
  )

  it.instance("asks for existing and missing paths under an external symlink in managed mode", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const outside = yield* tmpdirScoped()
      const { requests, ctx } = makeCtx()
      const link = path.join(test.directory, "linked")
      yield* Effect.promise(async () => {
        await fs.symlink(outside, link, "junction")
        await Bun.write(path.join(outside, "existing.txt"), "fixture")
      })

      const env = process.env["JOLLICODE_MANAGED_CLI"]
      process.env["JOLLICODE_MANAGED_CLI"] = "1"
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (env === undefined) delete process.env["JOLLICODE_MANAGED_CLI"]
          else process.env["JOLLICODE_MANAGED_CLI"] = env
        }),
      )
      expect(yield* assertExternalDirectoryEffect(ctx, path.join(link, "existing.txt"))).toBe(true)
      expect(yield* assertExternalDirectoryEffect(ctx, path.join(link, "missing", "new.txt"))).toBe(true)
      if (process.platform !== "win32") {
        const parentRelative = [link, "..", "new.txt"].join(path.sep)
        expect(yield* assertExternalDirectoryEffect(ctx, parentRelative)).toBe(true)
        expect(requests.pop()?.metadata.filepath).toBe(path.join(path.dirname(outside), "new.txt"))
      }
      expect(yield* assertExternalDirectoryEffect(ctx, path.join(test.directory, "new.txt"))).toBe(false)
      expect(requests.map((request) => request.metadata.filepath)).toEqual([
        path.join(outside, "existing.txt"),
        path.join(outside, "missing", "new.txt"),
      ])
    }),
  )

  it.instance("asks about the real directory when a link in the project leads out of it", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const outside = yield* Effect.flatMap(tmpdirScoped(), (dir) => Effect.promise(() => fs.realpath(dir)))
      const { requests, ctx } = makeCtx()
      const link = path.join(test.directory, "linked")
      yield* Effect.promise(async () => {
        await Bun.write(path.join(outside, "secret"), "outside")
        await fs.symlink(outside, link, "junction")
      })
      expect(yield* assertExternalDirectoryEffect(ctx, path.join(link, "secret"))).toBe(true)
      expect(yield* assertExternalDirectoryEffect(ctx, path.join(link, "missing", "new.txt"))).toBe(true)
      expect(yield* assertExternalDirectoryEffect(ctx, link, { kind: "directory" })).toBe(true)
      expect(requests.map((request) => request.patterns)).toEqual([
        [glob(path.join(outside, "*"))],
        [glob(path.join(outside, "missing", "*"))],
        [glob(path.join(outside, "*"))],
      ])
    }),
  )

  opened.live(
    "does not ask about links that stay in the project, or when the project itself is opened through one",
    () =>
      Effect.gen(function* () {
        const real = yield* tmpdirScoped({ git: true })
        const elsewhere = yield* tmpdirScoped()
        const { requests, ctx } = makeCtx()
        const alias = path.join(elsewhere, "project")
        yield* Effect.promise(async () => {
          await Bun.write(path.join(real, "src", "a.ts"), "a")
          await fs.symlink(path.join(real, "src"), path.join(real, "linked"), "junction")
          await fs.symlink(real, alias, "junction")
        })
        for (const directory of [real, alias, path.join(alias, "src")]) {
          yield* Effect.gen(function* () {
            const root = (yield* InstanceState.context).worktree
            for (const file of ["src/a.ts", "linked/a.ts", "linked/new.ts"])
              yield* assertExternalDirectoryEffect(ctx, path.join(root, file))
          }).pipe(provideInstance(directory))
        }
        expect(requests).toEqual([])
      }),
  )

  it.instance("asks about a link in the project that leads outside to something that is not there yet", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const outside = yield* Effect.promise(async () => fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "later-"))))
      yield* Effect.addFinalizer(() => Effect.promise(() => fs.rm(outside, { recursive: true })))
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(outside, "dir"))
        await fs.symlink(path.join(outside, "later"), path.join(test.directory, "direct"), "junction")
        await fs.symlink(path.join(test.directory, "direct"), path.join(test.directory, "chained"), "junction")
        await fs.symlink(path.join(outside, "dir"), path.join(test.directory, "linked"), "junction")
        // Its text alone names a file of the project.
        await fs.symlink(["linked", "..", "later"].join(path.sep), path.join(test.directory, "around"))
      })
      for (const name of ["direct", "chained", "around"]) {
        const { requests, ctx } = makeCtx()
        yield* assertExternalDirectoryEffect(ctx, path.join(test.directory, name))
        expect(requests.map((request) => request.patterns)).toEqual([[glob(path.join(outside, "*"))]])
        expect(requests[0].metadata.filepath).toBe(path.join(outside, "later"))
      }
    }),
  )

  it.instance("does not ask about a link that stays in the project or leads nowhere", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const { requests, ctx } = makeCtx()
      yield* Effect.promise(async () => {
        await fs.symlink(path.join("build", "out"), path.join(test.directory, "current"))
        await fs.symlink("loop-b", path.join(test.directory, "loop-a"))
        await fs.symlink("loop-a", path.join(test.directory, "loop-b"))
        await fs.writeFile(path.join(test.directory, "file"), "")
      })
      for (const name of ["current", "current/index.html", "loop-a", "file/below"])
        yield* assertExternalDirectoryEffect(ctx, path.join(test.directory, name))
      expect(requests).toEqual([])
    }),
  )

  it.instance("keeps a built-in directory grant within the canonical directory", () =>
    withEnv({ JOLLICODE_MANAGED_CLI: "1" }, () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        const { requests, ctx } = makeCtx()
        const link = path.join(TRUNCATION_DIR, path.basename(tmp))
        yield* Effect.promise(async () => {
          await fs.mkdir(TRUNCATION_DIR, { recursive: true })
          await fs.symlink(tmp, link, "junction")
        })
        yield* Effect.addFinalizer(() => Effect.promise(() => fs.unlink(link)))
        yield* assertExternalDirectoryEffect(ctx, path.join(TRUNCATION_DIR, "fixture.txt"))
        yield* assertExternalDirectoryEffect(ctx, path.join(link, "fixture.txt"))

        expect(requests[0][Permission.BuiltInExternalDirectory]?.grant).toBe(path.join(TRUNCATION_DIR, "*"))
        expect(requests[1][Permission.BuiltInExternalDirectory]).toBeUndefined()
        expect(requests[1].metadata.filepath).toBe(path.join(tmp, "fixture.txt"))

        const plans = path.join(Global.Path.data, "plans")
        yield* assertExternalDirectoryEffect(ctx, path.join(plans, "fixture.md"))
        yield* assertExternalDirectoryEffect({ ...ctx, agent: "plan" }, path.join(plans, "fixture.md"))
        yield* assertExternalDirectoryEffect(ctx, path.join(Global.Path.tmp, "fixture.txt"))
        expect(requests[2][Permission.BuiltInExternalDirectory]).toBeUndefined()
        expect(requests[3][Permission.BuiltInExternalDirectory]?.grant).toBe(path.join(plans, "*"))
        expect(requests[4][Permission.BuiltInExternalDirectory]?.grant).toBe(path.join(Global.Path.tmp, "*"))
      }),
    ),
  )

  it.instance("reports a contextual tool error when a path cannot be resolved", () =>
    withEnv({ JOLLICODE_MANAGED_CLI: "1" }, () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const { requests, ctx } = makeCtx()
        const link = path.join(test.directory, "unavailable")
        yield* Effect.promise(() => fs.symlink(path.join(test.directory, "missing"), link, "junction"))

        const result = yield* assertExternalDirectoryEffect(ctx, link).pipe(Effect.exit)
        expect(Exit.isFailure(result) && Cause.squash(result.cause)).toMatchObject({
          message: `Could not resolve ${link} for external-directory approval`,
        })
        expect(requests).toEqual([])
      }),
    ),
  )

  it.instance("asks with a single canonical glob", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const { requests, ctx } = makeCtx()

      const target = path.join(path.dirname(test.directory), "outside", "file.txt")
      const expected = glob(path.join(path.dirname(target), "*"))

      yield* assertExternalDirectoryEffect(ctx, target)

      const req = requests.find((r) => r.permission === "external_directory")
      expect(req).toBeDefined()
      expect(req!.patterns).toEqual([expected])
      expect(req!.always).toEqual([expected])
    }),
  )

  it.instance("uses target directory when kind=directory", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const { requests, ctx } = makeCtx()

      const target = path.join(path.dirname(test.directory), "outside")
      const expected = glob(path.join(target, "*"))

      yield* assertExternalDirectoryEffect(ctx, target, { kind: "directory" })

      const req = requests.find((r) => r.permission === "external_directory")
      expect(req).toBeDefined()
      expect(req!.patterns).toEqual([expected])
      expect(req!.always).toEqual([expected])
    }),
  )

  it.live("skips prompting when bypass=true", () =>
    Effect.gen(function* () {
      const { requests, ctx } = makeCtx()

      yield* assertExternalDirectoryEffect(ctx, "/tmp/outside/file.txt", { bypass: true })

      expect(requests.length).toBe(0)
    }),
  )

  if (process.platform === "win32") {
    it.instance(
      "normalizes Windows path variants to one glob",
      () =>
        Effect.gen(function* () {
          const { requests, ctx } = makeCtx()

          const outerTmp = yield* tmpdirScoped()
          yield* Effect.promise(() => Bun.write(path.join(outerTmp, "outside.txt"), "x"))

          const target = path.join(outerTmp, "outside.txt")
          const alt = target
            .replace(/^[A-Za-z]:/, "")
            .replaceAll("\\", "/")
            .toLowerCase()

          yield* assertExternalDirectoryEffect(ctx, alt)

          const req = requests.find((r) => r.permission === "external_directory")
          const expected = glob(path.join(outerTmp, "*"))
          expect(req).toBeDefined()
          expect(req!.patterns).toEqual([expected])
          expect(req!.always).toEqual([expected])
        }),
      { git: true },
    )

    it.instance(
      "uses drive root glob for root files",
      () =>
        Effect.gen(function* () {
          const { requests, ctx } = makeCtx()

          const tmp = yield* TestInstance
          const root = path.parse(tmp.directory).root
          const target = path.join(root, "boot.ini")

          yield* assertExternalDirectoryEffect(ctx, target)

          const req = requests.find((r) => r.permission === "external_directory")
          const expected = path.join(root, "*")
          expect(req).toBeDefined()
          expect(req!.patterns).toEqual([expected])
          expect(req!.always).toEqual([expected])
        }),
      { git: true },
    )
  }
})
