import { describe, expect } from "bun:test"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Npm } from "@opencode-ai/core/npm"
import { ProjectTrust } from "@opencode-ai/core/project/trust"
import { Effect } from "effect"
import fs from "fs/promises"
import path from "path"
import { GlobalBus, type GlobalEvent } from "../../src/bus/global"
import { TrustSetup } from "../../src/project/trust-setup"
import { tmpdir } from "../fixture/fixture"
import { registry } from "../fixture/registry"
import { testEffect } from "../lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([ProjectTrust.node, Npm.node])))
const plugin = "export default {}\n"

async function write(root: string, files: Record<string, string>) {
  for (const [file, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
    await fs.writeFile(path.join(root, file), text)
  }
}

async function snapshot(root: string) {
  const files = await Array.fromAsync(new Bun.Glob("**/*").scan({ cwd: root, dot: true }))
  return Object.fromEntries(
    await Promise.all(
      files
        .filter((file) => !file.startsWith(".git/"))
        .toSorted()
        .map(async (file) => [file, await Bun.file(path.join(root, file)).text()] as const),
    ),
  )
}

const project = (files: Record<string, string>) =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireRelease(
      Effect.promise(() => tmpdir({ git: true })),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    )
    yield* Effect.promise(() => write(tmp.path, files))
    return tmp.path
  })

const target = (root: string) => ({ directory: root, worktree: root })
const state = (root: string) =>
  ProjectTrust.Service.use((trust) => trust.inspect(target(root))).pipe(Effect.map((report) => report.state))
const decide = (root: string) =>
  Effect.gen(function* () {
    const trust = yield* ProjectTrust.Service
    const { fingerprint = "" } = yield* trust.inspect(target(root))
    yield* trust.decide({ ...target(root), fingerprint, decision: "trusted" })
  })

describe("TrustSetup", () => {
  it.live("moves terminal settings and adds the schema without losing trust", () =>
    Effect.gen(function* () {
      const config = `{\n  "theme": "nord",\n  "shell": "/bin/zsh"\n}`
      const root = yield* project({ "jollicode.json": config, ".jollicode/jollicode.json": `{"model":"a/b"}` })
      yield* decide(root)
      yield* TrustSetup.run(target(root))

      const files = yield* Effect.promise(() => snapshot(root))
      expect(JSON.parse(files["jollicode.json"])).toEqual({
        $schema: "https://jolli.ai/config.json",
        shell: "/bin/zsh",
      })
      expect(JSON.parse(files["tui.json"])).toMatchObject({ theme: "nord" })
      expect(files["jollicode.json.tui-migration.bak"]).toBe(config)
      expect(JSON.parse(files[".jollicode/jollicode.json"]).$schema).toBe("https://jolli.ai/config.json")
      expect(Object.keys(files).filter((file) => file.includes("package") || file.includes(".gitignore"))).toEqual([])
      expect(yield* state(root)).toBe("trusted")

      yield* TrustSetup.run(target(root))
      expect(yield* Effect.promise(() => snapshot(root))).toEqual(files)
    }),
  )

  it.live("writes nothing in a project that is not trusted", () =>
    Effect.gen(function* () {
      const plain = yield* project({ "jollicode.json": `{"model":"a/b"}`, ".jollicode/command/a.md": "hello" })
      const restricted = yield* project({ "jollicode.json": `{"theme":"nord"}`, ".jollicode/plugin/a.ts": plugin })
      for (const root of [plain, restricted]) {
        const before = yield* Effect.promise(() => snapshot(root))
        yield* TrustSetup.run(target(root))
        expect(yield* Effect.promise(() => snapshot(root))).toEqual(before)
      }
    }),
  )

  it.live("does not write through a link", () =>
    Effect.gen(function* () {
      const outside = yield* project({ "shared.json": `{"theme":"nord","shell":"/bin/zsh"}` })
      const root = yield* project({})
      yield* Effect.promise(() => fs.symlink(path.join(outside, "shared.json"), path.join(root, "jollicode.json")))
      yield* decide(root)
      const before = yield* Effect.promise(() => snapshot(outside))
      yield* TrustSetup.run(target(root))
      expect(yield* Effect.promise(() => snapshot(outside))).toEqual(before)
    }),
  )

  it.live("installs dependencies once and keeps the project trusted", () =>
    Effect.gen(function* () {
      const npm = yield* registry()
      const root = yield* project({ ".jollicode/plugin/a.ts": plugin, ".jollicode/.npmrc": npm.npmrc })
      yield* decide(root)
      yield* TrustSetup.run(target(root))

      const files = yield* Effect.promise(() => snapshot(root))
      expect(files[".jollicode/node_modules/@opencode-ai/plugin/index.js"]).toBe("module.exports = {}\n")
      expect(Object.keys(JSON.parse(files[".jollicode/package.json"]).dependencies)).toEqual(["@opencode-ai/plugin"])
      expect(JSON.parse(files[".jollicode/package-lock.json"]).name).toBe(".jollicode")
      expect(files[".jollicode/.gitignore"]).toContain("node_modules")
      expect(yield* state(root)).toBe("trusted")

      const requests = npm.requests.length
      yield* TrustSetup.run(target(root))
      expect(npm.requests).toHaveLength(requests)
      expect(yield* Effect.promise(() => snapshot(root))).toEqual(files)
    }),
  )

  it.live("says that it installs dependencies when that takes long", () =>
    Effect.gen(function* () {
      const steps: unknown[] = []
      const listen = (event: GlobalEvent) => {
        if (event.payload.type === "project.preparing") steps.push(event.payload.properties)
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => GlobalBus.on("event", listen)),
        () => Effect.sync(() => GlobalBus.off("event", listen)),
      )
      const quick = yield* project({ "jollicode.json": `{"shell":"/bin/zsh"}` })
      yield* decide(quick)
      yield* TrustSetup.run(target(quick))
      expect(steps).toEqual([])

      const npm = yield* registry(() => Bun.sleep(1200).then(() => true))
      const root = yield* project({ ".jollicode/plugin/a.ts": plugin, ".jollicode/.npmrc": npm.npmrc })
      yield* decide(root)
      yield* TrustSetup.run(target(root))
      expect(steps).toEqual([
        { directory: root, step: "installing" },
        { directory: root, step: "done" },
      ])
    }),
  )

  it.live("leaves the project alone and trusted when the install fails", () =>
    Effect.gen(function* () {
      const npm = yield* registry(async () => false)
      const root = yield* project({ ".jollicode/plugin/a.ts": plugin, ".jollicode/.npmrc": npm.npmrc })
      yield* decide(root)
      const before = yield* Effect.promise(() => snapshot(root))
      yield* TrustSetup.run(target(root))
      expect(npm.requests.length).toBeGreaterThan(0)
      expect(yield* Effect.promise(() => snapshot(root))).toEqual(before)
      expect(yield* state(root)).toBe("trusted")
    }),
  )

  it.live("asks again when something else changes during the install", () =>
    Effect.gen(function* () {
      const changed: { root?: string } = {}
      const npm = yield* registry(async () => {
        if (changed.root) await write(changed.root, { ".jollicode/plugin/b.ts": plugin })
        return true
      })
      const root = yield* project({ ".jollicode/plugin/a.ts": plugin, ".jollicode/.npmrc": npm.npmrc })
      yield* decide(root)
      changed.root = root
      yield* TrustSetup.run(target(root))
      expect(yield* state(root)).toBe("restricted")
    }),
  )

  it.live("installs a dependency on a local path in place, and asks about the result only once", () =>
    Effect.gen(function* () {
      const npm = yield* registry()
      const root = yield* project({
        "lib/package.json": JSON.stringify({ name: "lib", version: "1.0.0" }),
        ".jollicode/package.json": JSON.stringify({ dependencies: { lib: "file:../lib" } }),
        ".jollicode/.npmrc": npm.npmrc,
      })
      yield* decide(root)
      yield* TrustSetup.run(target(root))
      const files = yield* Effect.promise(() => fs.readdir(path.join(root, ".jollicode", "node_modules")))
      expect(files).toContain("lib")
      expect(yield* state(root)).toBe("restricted")

      yield* decide(root)
      yield* TrustSetup.run(target(root))
      expect(yield* state(root)).toBe("trusted")
    }),
  )
})
