import { expect, test } from "bun:test"
import path from "node:path"
import { Effect } from "effect"
import { Global } from "@opencode/util/global"
import { Project } from "@opencode/schema/project"
import { Session } from "@opencode/schema/session"
import { AbsolutePath } from "@opencode/schema/schema"
import { Database } from "../../../src/database/database.js"
import { ProjectTable } from "../../../src/project/sql.js"
import { SessionTable } from "../../../src/session/sql.js"
import { JolliEgressState } from "../../../src/plugin/jolli/egress-state.js"
import { tmpdir } from "../../fixture/tmpdir.js"

const sessionID = Session.ID.make("ses_egress_watermarks")
const seed = Effect.gen(function* () {
  const database = yield* Database.Service
  yield* database.db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .run()
  yield* database.db
    .insert(SessionTable)
    .values({ id: sessionID, project_id: Project.ID.global, directory: "/project", slug: "egress", version: "test" })
    .run()
})

function run<A, E>(
  filename: string,
  check: (state: ReturnType<typeof JolliEgressState.make>) => Effect.Effect<A, E, Database.Service>,
) {
  return Effect.runPromise(
    Effect.gen(function* () {
      const database = yield* Database.Service
      return yield* check(JolliEgressState.make(database))
    }).pipe(
      Effect.provide(Database.layer({ path: filename })),
      Effect.provideService(Global.Service, Global.make({})),
      Effect.scoped,
    ),
  )
}

test("missing state stays unknown; closure cannot consume an unaccepted input", () =>
  run(":memory:", (state) =>
    Effect.gen(function* () {
      yield* seed
      expect(yield* state.read(sessionID)).toBeUndefined()
      expect(yield* state.close(sessionID, 1)).toBeUndefined()
      yield* state.markSeen(sessionID, { first: 1, through: 1 })
      expect(yield* state.close(sessionID, 2)).toBeUndefined()
      expect(yield* state.read(sessionID)).toEqual({ session_id: sessionID, first: 1, seen: 1, closed: 0 })
    }),
  ))

test("late responses and parallel closures never decrease accepted or closed watermarks", () =>
  run(":memory:", (state) =>
    Effect.gen(function* () {
      yield* seed
      yield* state.markSeen(sessionID, { first: 2, through: 7 })
      yield* Effect.all([state.close(sessionID, 7), state.close(sessionID, 2)], { concurrency: "unbounded" })
      yield* state.markSeen(sessionID, { first: 2, through: 3 })
      expect(yield* state.read(sessionID)).toEqual({ session_id: sessionID, first: 2, seen: 7, closed: 7 })
    }),
  ))

test("reopening the database retains closure; a later accepted input does not reopen the old step", async () => {
  await using dir = await tmpdir()
  const filename = path.join(dir.path, "egress.db")
  await run(filename, (state) =>
    Effect.gen(function* () {
      yield* seed
      yield* state.markSeen(sessionID, { first: 1, through: 4 })
      yield* state.close(sessionID, 4)
    }),
  )
  await run(filename, (state) =>
    Effect.gen(function* () {
      expect(yield* state.read(sessionID)).toMatchObject({ seen: 4, closed: 4 })
      yield* state.markSeen(sessionID, { first: 1, through: 9 })
      const current = yield* state.read(sessionID)
      expect(current).toEqual({ session_id: sessionID, first: 1, seen: 9, closed: 4 })
      expect(4 <= (current?.closed ?? 0)).toBe(true)
      expect(9 > (current?.closed ?? 0)).toBe(true)
    }),
  )
})

test("independent SQLite connections retain the greatest accepted and closed values", async () => {
  await using dir = await tmpdir()
  const filename = path.join(dir.path, "connections.db")
  await run(filename, (state) =>
    Effect.gen(function* () {
      yield* seed
      yield* state.markSeen(sessionID, { first: 1, through: 1 })
    }),
  )
  await Promise.all(
    [7, 3, 11].map((through) =>
      run(filename, (state) =>
        Effect.gen(function* () {
          yield* state.markSeen(sessionID, { first: 1, through })
          yield* state.close(sessionID, through)
        }),
      ),
    ),
  )
  expect(await run(filename, (state) => state.read(sessionID))).toEqual({
    session_id: sessionID,
    first: 1,
    seen: 11,
    closed: 11,
  })
})

test("only descendants inherit a branch closure and an unverified old link has no lineage", () =>
  run(":memory:", (state) =>
    Effect.gen(function* () {
      yield* seed
      const database = yield* Database.Service
      const branch = Session.ID.make("ses_egress_branch")
      const descendant = Session.ID.make("ses_egress_descendant")
      const sibling = Session.ID.make("ses_egress_sibling")
      const legacy = Session.ID.make("ses_egress_legacy")
      const defaults = { project_id: Project.ID.global, slug: "egress", directory: "/project", version: "test" }
      yield* database.db
        .insert(SessionTable)
        .values([
          { ...defaults, id: branch, parent_id: sessionID, source_session_id: sessionID },
          { ...defaults, id: descendant, parent_id: branch, source_session_id: branch },
          { ...defaults, id: sibling, parent_id: sessionID, source_session_id: sessionID },
          { ...defaults, id: legacy, parent_id: branch },
        ])
        .run()
      yield* state.markSeen(branch, { first: 2, through: 2 })
      yield* state.close(branch, 2)
      const closed = Effect.fnUntraced(function* (sessionID: Session.ID) {
        const lineage = yield* state.lineage(sessionID)
        if (lineage) return yield* state.ancestorClosed(lineage.map((source) => ({ ...source, through: 0 })))
      })
      expect(yield* closed(descendant)).toBe(true)
      expect(yield* closed(sibling)).toBe(false)
      expect(yield* closed(sessionID)).toBe(false)
      expect(yield* closed(legacy)).toBeUndefined()
      expect(yield* state.read(descendant)).toBeUndefined()
    }),
  ))
