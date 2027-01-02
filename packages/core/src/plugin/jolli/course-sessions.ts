export * as JolliCourseSessions from "./course-sessions.js"

import { and, desc, eq, isNotNull, isNull, lt, ne, notExists, or, sql, type SQL } from "drizzle-orm"
import { DateTime, Effect, Option, Schema } from "effect"
import { Session } from "@opencode/schema/session"
import type { Database } from "../../database/database.js"
import { KVTable } from "../../kv/sql.js"
import { InvalidListCursorError } from "../../session/error.js"
import { fromRow } from "../../session/info.js"
import { SessionTable } from "../../session/sql.js"
import { titlePattern } from "../../session/store.js"
import { JolliCourseOwnerKey } from "./course-owner-key.js"

export const DefaultLimit = 50

/** The most one page holds, whatever the caller asks: a course may have thousands of sessions. */
export const MaxLimit = 200

export type Input = {
  readonly courseId: string
  readonly archived?: boolean
  readonly search?: string
  readonly limit?: number
  readonly cursor?: string
}

// Where the previous page ended. The course and filters come with every request, so the cursor only holds the place.
const Anchor = Schema.Struct({ time: Schema.Finite, id: Session.ID })
const decodeAnchor = Schema.decodeUnknownOption(Schema.fromJsonString(Anchor))

const encode = (anchor: typeof Anchor.Type) => Buffer.from(JSON.stringify(anchor)).toString("base64url")

/**
 * One course's root sessions, newest first, a page at a time. The course is the binding in `metadata.jolli`, which
 * child sessions inherit, so only roots are listed. Reads through the `session_v2_jolli_course_idx` index.
 */
export const list = Effect.fn("JolliCourseSessions.list")(function* (
  db: Database.Interface["db"],
  input: Input,
  owner?: string,
) {
  const decoded =
    input.cursor === undefined ? Option.none() : decodeAnchor(Buffer.from(input.cursor, "base64url").toString())

  if (input.cursor !== undefined && Option.isNone(decoded)) return yield* new InvalidListCursorError()
  const anchor = Option.getOrUndefined(decoded)
  // Forks are listed as roots but inherit ownership from the original session, even across multiple forks.
  const root = sql`CASE WHEN ${SessionTable.source_session_id} IS NULL THEN ${SessionTable.id} ELSE (
    WITH RECURSIVE sources(id) AS (
      SELECT ${SessionTable.source_session_id}
      UNION
      SELECT parent.source_session_id FROM session_v2 AS parent
      JOIN sources ON parent.id = sources.id WHERE parent.source_session_id IS NOT NULL
    )
    SELECT parent.id FROM session_v2 AS parent JOIN sources ON parent.id = sources.id
    WHERE parent.source_session_id IS NULL
  ) END`
  // The same expression and condition as the index, so SQLite reads it.
  const conditions: SQL[] = [
    isNull(SessionTable.parent_id),
    // Filter before pagination. Legacy sessions without an owner keep their existing visibility.
    notExists(
      db
        .select({ key: KVTable.key })
        .from(KVTable)
        .where(
          and(
            eq(KVTable.key, sql`${JolliCourseOwnerKey.prefix} || ${root}`),
            owner === undefined ? undefined : ne(KVTable.value, owner),
          ),
        ),
    ),
    isNotNull(sql`json_extract(${SessionTable.metadata}, '$.jolli.courseId')`),
    eq(sql`json_extract(${SessionTable.metadata}, '$.jolli.courseId')`, input.courseId),
  ]

  if (input.archived !== undefined)
    conditions.push(input.archived ? isNotNull(SessionTable.time_archived) : isNull(SessionTable.time_archived))

  if (input.search) conditions.push(sql`${SessionTable.title} GLOB ${titlePattern(input.search)}`)

  if (anchor)
    conditions.push(
      or(
        lt(SessionTable.time_updated, anchor.time),
        and(eq(SessionTable.time_updated, anchor.time), lt(SessionTable.id, anchor.id)),
      )!,
    )

  const limit = Math.min(Math.max(input.limit ?? DefaultLimit, 1), MaxLimit)
  const rows = yield* db
    .select()
    .from(SessionTable)
    .where(and(...conditions))
    .orderBy(desc(SessionTable.time_updated), desc(SessionTable.id))
    .limit(limit)
    .all()
    .pipe(Effect.orDie)
  const data = rows.map((row) => fromRow(row))
  const last = data.at(-1)

  return {
    data,
    // A short page is the last one.
    next:
      last && data.length === limit
        ? encode({ time: DateTime.toEpochMillis(last.time.updated), id: last.id })
        : undefined,
  }
})
