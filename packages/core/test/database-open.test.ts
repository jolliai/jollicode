import { expect } from "bun:test"
import { Database } from "@opencode-ai/core/database/database"
import { Effect, Layer } from "effect"
import path from "path"
import { tmpdir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(Layer.empty)

const holder = (file: string) => `
import { Database } from "bun:sqlite"
const db = new Database(${JSON.stringify(file)}, { create: true })
db.run("BEGIN EXCLUSIVE")
console.log("held")
setTimeout(() => db.run("COMMIT"), 500)
`

it.live("waits while another process holds the database, as when two windows open together", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    )
    const file = path.join(tmp.path, "test.db")
    const child = yield* Effect.acquireRelease(
      Effect.sync(() => Bun.spawn([process.execPath, "-e", holder(file)], { stdout: "pipe" })),
      (child) => Effect.promise(() => child.exited),
    )
    yield* Effect.promise(() => child.stdout.getReader().read())
    const { db } = yield* Database.Service.pipe(Effect.provide(Database.layerFromPath(file)))
    expect(db).toBeDefined()
  }),
)
