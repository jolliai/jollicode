import { expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { RipgrepBinary } from "@opencode-ai/core/ripgrep/binary"
import { tmpdir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(LayerNode.compile(RipgrepBinary.node))

async function executable(file: string, body: string) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, body, { mode: 0o755 })
}

it.live("never takes a ripgrep the working directory supplies", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    )
    const name = process.platform === "win32" ? "rg.exe" : "rg"
    const real = path.join(tmp.path, "elsewhere", name)
    const project = path.join(tmp.path, "project")
    yield* Effect.promise(async () => {
      await executable(real, "real")
      await executable(path.join(project, name), "planted")
      await executable(path.join(project, "tools", name), "planted")
    })
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const previous = { cwd: process.cwd(), path: process.env.PATH }
        process.chdir(project)
        process.env.PATH = ["", ".", "tools", path.dirname(real)].join(path.delimiter)
        return previous
      }),
      (previous) =>
        Effect.sync(() => {
          process.chdir(previous.cwd)
          process.env.PATH = previous.path
        }),
    )
    expect(yield* (yield* RipgrepBinary.Service).filepath).toBe(real)
  }),
)
