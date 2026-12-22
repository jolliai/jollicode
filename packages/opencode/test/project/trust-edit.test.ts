import { describe, expect } from "bun:test"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ProjectTrust } from "@opencode-ai/core/project/trust"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { Effect } from "effect"
import fs from "fs/promises"
import path from "path"
import { TrustEdit } from "../../src/project/trust-edit"
import { tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([ProjectTrust.node, CrossSpawnSpawner.node])))
const server = (name: string) => JSON.stringify({ mcp: { [name]: { type: "local", command: ["node", name] } } })

const setup = Effect.fnUntraced(function* (files: Record<string, string>, decision?: ProjectTrust.Decision) {
  const directory = AbsolutePath.make(yield* tmpdirScoped({ git: true }))
  const target = { directory, worktree: directory }
  yield* Effect.promise(async () => {
    for (const [file, text] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(directory, file)), { recursive: true })
      await fs.writeFile(path.join(directory, file), text)
    }
  })
  const trust = yield* ProjectTrust.Service
  const report = yield* trust.inspect(target)
  if (decision && report.fingerprint) yield* trust.decide({ ...target, fingerprint: report.fingerprint, decision })
  return { target, state: trust.inspect(target).pipe(Effect.map((item) => item.state)) }
})

describe("TrustEdit", () => {
  it.live("trusts a plain project with the server that the user adds to it", () =>
    Effect.gen(function* () {
      const { target, state } = yield* setup({ "README.md": "x" })
      expect(yield* state).toBe("plain")
      const file = path.join(target.directory, "jollicode.json")
      const result = yield* TrustEdit.run(target, async (save) => {
        await save(file, server("a"))
        return "done"
      })
      expect(result).toBe("done")
      expect(yield* Effect.promise(() => Bun.file(file).text())).toBe(server("a"))
      expect(yield* state).toBe("trusted")
    }),
  )

  it.live("keeps a trusted project trusted, also with a file in a new directory", () =>
    Effect.gen(function* () {
      const { target, state } = yield* setup({ "jollicode.json": server("a") }, "trusted")
      yield* TrustEdit.run(target, async (save) => {
        await save(path.join(target.directory, "jollicode.json"), server("b"))
        await save(path.join(target.directory, ".jollicode/agents/helper.md"), "---\nmode: all\n---\nHelp.")
      })
      expect(yield* state).toBe("trusted")
    }),
  )

  it.live("does not trust the rest of a project that the user has not trusted", () =>
    Effect.gen(function* () {
      const { target, state } = yield* setup({ "jollicode.json": server("a") }, "declined")
      yield* TrustEdit.run(target, (save) => save(path.join(target.directory, "tui.json"), `{"theme":"system"}`))
      expect(yield* state).toBe("restricted")
    }),
  )

  it.live("asks again when anything else changed meanwhile", () =>
    Effect.gen(function* () {
      const { target, state } = yield* setup({ "jollicode.json": server("a") }, "trusted")
      yield* TrustEdit.run(target, async (save) => {
        await fs.mkdir(path.join(target.directory, ".jollicode/plugin"), { recursive: true })
        await fs.writeFile(path.join(target.directory, ".jollicode/plugin/other.ts"), "export default {}")
        await save(path.join(target.directory, "jollicode.json"), server("b"))
      })
      expect(yield* state).toBe("restricted")
    }),
  )

  it.live("passes on an error from the change", () =>
    Effect.gen(function* () {
      const { target } = yield* setup({})
      const error = yield* TrustEdit.run(target, async () => {
        throw new Error("disk full")
      }).pipe(Effect.flip)
      expect(String(error)).toContain("disk full")
    }),
  )
})
