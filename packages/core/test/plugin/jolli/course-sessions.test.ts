import { describe, expect, test } from "bun:test"
import { sql } from "drizzle-orm"
import { Effect } from "effect"
import { Database } from "@opencode/core/database/database"
import { JolliCourseSessions } from "@opencode/core/plugin/jolli/course-sessions"
import { JolliCourseOwner } from "@opencode/core/plugin/jolli/course-owner"
import { KVTable } from "@opencode/core/kv/sql"
import { SessionTable } from "@opencode/core/session/sql"
import { ProjectTable } from "@opencode/core/project/sql"
import { Project } from "@opencode/schema/project"
import { AbsolutePath } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import { TestDatabase } from "../../lib/database"

const run = <A, E>(body: (db: Database.Interface["db"]) => Effect.Effect<A, E>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const database = yield* Database.Service

      // Sessions belong to a project.
      yield* database.db
        .insert(ProjectTable)
        .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
        .run()
        .pipe(Effect.orDie)

      return yield* body(database.db)
    }).pipe(Effect.provide(TestDatabase.layer)),
  )

const row = (input: {
  id: string
  course?: string
  updated: number
  parent?: string
  archived?: number
  title?: string
}) => ({
  id: Session.ID.make(input.id),
  parent_id: input.parent ? Session.ID.make(input.parent) : undefined,
  project_id: Project.ID.global,
  directory: "/project",
  slug: input.id,
  version: "test",
  title: input.title ?? input.id,
  metadata: input.course ? { jolli: { courseId: input.course, assistantId: "1" } } : undefined,
  time_created: input.updated,
  time_updated: input.updated,
  time_archived: input.archived,
})

describe("course session list", () => {
  test("a quiet course's only session is listed however many newer sessions other courses have", async () => {
    const ids = await run((db) =>
      Effect.gen(function* () {
        yield* db
          .insert(SessionTable)
          .values([
            row({ id: "ses_b_old", course: "org:b:2", updated: 1 }),
            ...Array.from({ length: 70 }, (_, index) =>
              row({ id: `ses_a_${index}`, course: "org:a:1", updated: 100 + index }),
            ),
          ])
          .run()
          .pipe(Effect.orDie)

        return (yield* JolliCourseSessions.list(db, { courseId: "org:b:2" })).data.map((session) => String(session.id))
      }),
    )

    expect(ids).toEqual(["ses_b_old"])
  })

  test("filters other accounts and their forks before filling a page, keeping legacy sessions", async () => {
    const pages = await run((db) =>
      Effect.gen(function* () {
        const first = row({ id: "ses_first", course: "c", updated: 3 })
        const second = row({ id: "ses_second", course: "c", updated: 2 })
        const fork = row({ id: "ses_fork", course: "c", updated: 4 })
        yield* db
          .insert(SessionTable)
          .values([
            row({ id: "ses_legacy", course: "c", updated: 1 }),
            first,
            second,
            { ...fork, fork_session_id: first.id, source_session_id: first.id },
            {
              ...row({ id: "ses_nested", course: "c", updated: 5 }),
              fork_session_id: fork.id,
              source_session_id: fork.id,
            },
          ])
          .run()
          .pipe(Effect.orDie)
        yield* db
          .insert(KVTable)
          .values([
            { key: JolliCourseOwner.key(first.id), value: "first" },
            { key: JolliCourseOwner.key(second.id), value: "second" },
          ])
          .run()
          .pipe(Effect.orDie)
        return yield* Effect.forEach(["first", "second", undefined], (owner) =>
          JolliCourseSessions.list(db, { courseId: "c", limit: 2 }, owner).pipe(
            Effect.map((page) => page.data.map((session) => String(session.id))),
          ),
        )
      }),
    )

    expect(pages).toEqual([["ses_nested", "ses_fork"], ["ses_second", "ses_legacy"], ["ses_legacy"]])
  })

  test("pages newest first without gaps or repeats, skipping children, other courses and the other archive state", async () => {
    const pages = await run((db) =>
      Effect.gen(function* () {
        yield* db
          .insert(SessionTable)
          .values([
            row({ id: "ses_1", course: "c", updated: 10 }),
            // Two sessions updated at the same moment page by id.
            row({ id: "ses_2", course: "c", updated: 20 }),
            row({ id: "ses_3", course: "c", updated: 20 }),
            row({ id: "ses_4", course: "c", updated: 30 }),
            row({ id: "ses_child", course: "c", updated: 40, parent: "ses_4" }),
            row({ id: "ses_archived", course: "c", updated: 50, archived: 60 }),
            row({ id: "ses_other", course: "d", updated: 60 }),
            row({ id: "ses_plain", updated: 70 }),
          ])
          .run()
          .pipe(Effect.orDie)
        const first = yield* JolliCourseSessions.list(db, { courseId: "c", archived: false, limit: 2 })
        const second = yield* JolliCourseSessions.list(db, {
          courseId: "c",
          archived: false,
          limit: 2,
          cursor: first.next,
        })
        const archived = yield* JolliCourseSessions.list(db, { courseId: "c", archived: true })
        // SQLite reads a negative LIMIT as none; the page size never drops below one.
        const clamped = yield* JolliCourseSessions.list(db, { courseId: "c", archived: false, limit: -1 })

        return {
          first: first.data.map((session) => String(session.id)),
          second: second.data.map((session) => String(session.id)),
          end: second.next,
          archived: archived.data.map((session) => String(session.id)),
          clamped: clamped.data.map((session) => String(session.id)),
        }
      }),
    )

    expect(pages.first).toEqual(["ses_4", "ses_3"])
    expect(pages.second).toEqual(["ses_2", "ses_1"])
    // A full last page still offers a next cursor; the page after it is empty.
    expect(pages.end).toBeDefined()
    expect(pages.archived).toEqual(["ses_archived"])
    expect(pages.clamped).toEqual(["ses_4"])
  })

  test("searches titles case-insensitively within the course, and refuses a cursor it did not make", async () => {
    const result = await run((db) =>
      Effect.gen(function* () {
        yield* db
          .insert(SessionTable)
          .values([
            row({ id: "ses_x", course: "c", updated: 1, title: "Binary Search" }),
            row({ id: "ses_y", course: "c", updated: 2, title: "Sorting" }),
            row({ id: "ses_z", course: "d", updated: 3, title: "binary trees" }),
          ])
          .run()
          .pipe(Effect.orDie)
        const found = yield* JolliCourseSessions.list(db, { courseId: "c", search: "binary" })
        const refused = yield* JolliCourseSessions.list(db, { courseId: "c", cursor: "not-a-cursor" }).pipe(Effect.flip)

        return { found: found.data.map((session) => String(session.id)), refused: refused._tag }
      }),
    )

    expect(result.found).toEqual(["ses_x"])
    expect(result.refused).toBe("Session.InvalidListCursorError")
  })

  test("every filter combination reads the course index without a temporary sort", async () => {
    // The WHERE and ORDER BY of JolliCourseSessions.list, with each optional filter.
    const filters = [
      sql``,
      sql` AND time_archived IS NULL`,
      sql` AND time_archived IS NOT NULL`,
      sql` AND title GLOB '*[bB]*'`,
      sql` AND (time_updated < 5 OR (time_updated = 5 AND id < 'ses_m'))`,
    ]
    const plans = await run((db) =>
      Effect.forEach(filters, (filter) =>
        db.all<{ detail: string }>(
          sql`EXPLAIN QUERY PLAN SELECT * FROM session_v2 WHERE parent_id IS NULL AND json_extract(${SessionTable.metadata}, '$.jolli.courseId') = ${"c"}${filter} ORDER BY time_updated DESC, id DESC LIMIT 50`,
        ),
      ).pipe(Effect.orDie),
    )

    plans.forEach((plan) => {
      const details = plan.map((step) => step.detail).join("\n")

      expect(details).toContain("session_v2_jolli_course_idx")
      expect(details).not.toContain("TEMP B-TREE")
    })
  })
})
