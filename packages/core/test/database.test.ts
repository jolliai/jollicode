import { describe, expect, test } from "bun:test"
import { chmod, mkdir, stat, symlink, writeFile } from "node:fs/promises"
import path from "path"
import { Effect, Exit, Layer, Scope } from "effect"
import { Database } from "@opencode/core/database/database"
import { Global } from "@opencode/util/global"
import { tmpdir } from "./fixture/tmpdir"

// Read while the connection is open: SQLite may remove the sidecars on close.
const openModes = (filename: string) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* Layer.build(Database.layer({ path: filename }))
      return yield* Effect.promise(() =>
        Promise.all(["", "-wal", "-shm"].map(async (suffix) => (await stat(filename + suffix)).mode & 0o777)),
      )
    }).pipe(Effect.scoped, Effect.provideService(Global.Service, Global.make({ data: path.dirname(filename) }))),
  )

describe.skipIf(process.platform === "win32")("Database file permissions", () => {
  test("creates the database and sidecars readable only by the owner", async () => {
    await using tmp = await tmpdir()

    expect(await openModes(path.join(tmp.path, "opencode.db"))).toEqual([0o600, 0o600, 0o600])
  })

  test("tightens an existing database and sidecars", async () => {
    await using tmp = await tmpdir()
    const filename = path.join(tmp.path, "opencode.db")
    await Promise.all(
      ["", "-wal", "-shm"].map(async (suffix) => {
        await writeFile(filename + suffix, "")
        await chmod(filename + suffix, 0o644)
      }),
    )

    expect(await openModes(filename)).toEqual([0o600, 0o600, 0o600])
  })
})

test("a canonical database has one server owner across path aliases and state directories, and can reopen after release", async () => {
  await using tmp = await tmpdir()
  const data = path.join(tmp.path, "data")
  const alias = path.join(tmp.path, "alias")
  await mkdir(data)
  await symlink(data, alias, process.platform === "win32" ? "junction" : "dir")
  const scope = await Effect.runPromise(Scope.make())
  try {
    await Effect.runPromise(
      Database.acquireOwner({ path: "store.db" }).pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.provideService(Global.Service, Global.make({ data, state: path.join(tmp.path, "state-a") })),
      ),
    )
    await expect(
      Effect.runPromise(
        Database.acquireOwner({ path: path.join(alias, "store.db") }).pipe(
          Effect.scoped,
          Effect.provideService(Global.Service, Global.make({ data: alias, state: path.join(tmp.path, "state-b") })),
        ),
      ),
    ).rejects.toThrow("Database already belongs to another service")
    // A separate database is safe to open concurrently, and in-memory servers never take a filesystem lease.
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* Database.acquireOwner({ path: path.join(data, "other.db") })
          yield* Database.acquireOwner({ path: ":memory:" })
        }),
      ),
    )
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.succeed(undefined)))
  }
  await Effect.runPromise(Database.acquireOwner({ path: path.join(data, "store.db") }).pipe(Effect.scoped))
})
