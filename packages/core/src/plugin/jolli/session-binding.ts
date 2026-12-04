export * as JolliSessionBinding from "./session-binding.js"

import { courseBindingOf, type CourseBinding } from "@opencode/jolli/binding"
import { parseCourseBinding } from "@opencode/jolli/org-scoped-id"
import type { Session } from "@opencode/schema/session"
import { openedOnGateway } from "@opencode/jolli/opener"
import { eq, inArray, or, sql } from "drizzle-orm"
import { Effect } from "effect"
import type { Database } from "../../database/database.js"
import { KVTable } from "../../kv/sql.js"
import { MetadataConflictError } from "../../session/error.js"
import { SessionMessageTable, SessionTable } from "../../session/sql.js"
import type { SessionStore } from "../../session/store.js"
import { JolliSessionOpen } from "./session-open.js"
import { JolliCourseOwnerKey } from "./course-owner-key.js"

export function marked(metadata: Session.Metadata | null | undefined) {
  return metadata != null && Object.hasOwn(metadata, "jolli")
}

export const taskProofKey = (sessionID: Session.ID) => `jolli:verified-task:${sessionID}`
/** Course source results and turn pointers carry their Session in the key, so deleting it removes them. */
export const courseSourcesPrefix = (sessionID: string) => `jolli:course-sources:${sessionID}:`
export const courseSourcesTurnPrefix = (sessionID: string) => `jolli:course-sources-turn:${sessionID}:`

/** A replacement Session can reuse the ID, so nothing recorded under a deleted one may carry over to it. */
export function removeSessionKeys(db: Database.Interface["db"], sessionID: Session.ID) {
  const prefixes = [
    `jolli:course-skill-fork:${sessionID}:`,
    courseSourcesPrefix(sessionID),
    courseSourcesTurnPrefix(sessionID),
  ]
  return db
    .delete(KVTable)
    .where(
      or(
        inArray(KVTable.key, [
          taskProofKey(sessionID),
          JolliCourseOwnerKey.key(sessionID),
          `jolli:course-title-admission:${sessionID}`,
          JolliSessionOpen.key(sessionID),
        ]),
        ...prefixes.map((prefix) => sql`substr(${KVTable.key}, 1, ${prefix.length}) = ${prefix}`),
      ),
    )
    .run()
    .pipe(Effect.orDie)
}

/** Projection owns the binding after it is attached. A child inherits the parent's binding. */
export function preserve(incoming: Session.Metadata | null | undefined, existing: Session.Metadata | null | undefined) {
  const binding = existing?.jolli
  return binding === undefined ? incoming : { ...incoming, jolli: binding }
}

/** JOLLI: metadata updates cannot reinterpret a conversation that already contains messages or was opened remotely. */
export const assertUpdate = Effect.fn("JolliSessionBinding.assertUpdate")(function* (
  db: Database.Interface["db"],
  sessionID: Session.ID,
  incoming: Session.Metadata,
  existing: Session.Metadata | null | undefined,
) {
  if (marked(existing) || !marked(incoming)) return
  const record = yield* db
    .select({ key: KVTable.key })
    .from(KVTable)
    .where(eq(KVTable.key, JolliSessionOpen.key(sessionID)))
    .get()
    .pipe(Effect.orDie)
  const message = yield* db
    .select({ id: SessionMessageTable.id })
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.session_id, sessionID))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  if (!record && !message && !openedOnGateway({ id: sessionID, metadata: existing ?? undefined })) return
  return yield* new MetadataConflictError({
    sessionID,
    message: "Cannot attach a course binding after a session contains messages or has been opened remotely",
  })
})

const lineage = (sessionID: Session.ID) => sql`
  lineage(id, parent_id, marked) AS (
    SELECT id, parent_id, json_type(metadata, '$.jolli') IS NOT NULL
    FROM session_v2 WHERE id = ${sessionID}
    UNION
    SELECT parent.id, parent.parent_id, json_type(parent.metadata, '$.jolli') IS NOT NULL
    FROM session_v2 AS parent JOIN lineage AS child ON parent.id = child.parent_id
    WHERE child.marked = 0
  )
`

const protectedLineage = sql`
  EXISTS(SELECT 1 FROM lineage WHERE marked = 1) OR (
    EXISTS(SELECT 1 FROM lineage) AND NOT EXISTS(
      SELECT 1 FROM lineage LEFT JOIN session_v2 AS parent ON parent.id = lineage.parent_id
      WHERE lineage.parent_id IS NULL OR parent.id IS NULL
    )
  )
`

/** The binding of the nearest bound ancestor, for a copy that leaves its lineage, such as a fork. */
export const inherited = Effect.fn("JolliSessionBinding.inherited")(function* (
  db: Database.Interface["db"],
  sessionID: Session.ID,
) {
  const row = yield* db
    .select({ metadata: SessionTable.metadata })
    .from(SessionTable)
    .where(
      sql`${SessionTable.id} = (WITH RECURSIVE ${lineage(sessionID)} SELECT id FROM lineage WHERE marked = 1 LIMIT 1)`,
    )
    .get()
    .pipe(Effect.orDie)
  return row?.metadata?.jolli
})

/** Include the live transport check in the same statement as request provenance. */
export const transportRequired = (sessionID: Session.ID) => sql<number>`COALESCE((
  SELECT CASE
    WHEN json_type(metadata, '$.jolli') IS NOT NULL THEN 1
    WHEN parent_id IS NULL THEN 0
    ELSE (WITH RECURSIVE ${lineage(sessionID)} SELECT ${protectedLineage})
  END
  FROM session_v2 WHERE id = ${sessionID}
), 0)`

/** Check ancestry without loading every Session projection on the permission path. */
export const isProtected = Effect.fn("JolliSessionBinding.isProtected")(function* (
  db: Database.Interface["db"],
  sessionID: Session.ID,
) {
  const row = yield* db
    .get<{ protected: number }>(sql`SELECT ${transportRequired(sessionID)} AS protected`)
    .pipe(Effect.orDie)
  return row?.protected === 1
})

/** A direct binding or one inherited from an ancestor requires trusted Session input. */
export const inputProtected = (
  db: Database.Interface["db"],
  session: Pick<Session.Info, "id" | "parentID" | "metadata">,
) =>
  marked(session.metadata)
    ? Effect.succeed(true)
    : session.parentID === undefined
      ? Effect.succeed(false)
      : isProtected(db, session.id)

type Binding =
  | { readonly type: "ordinary" }
  | { readonly type: "missing" }
  | { readonly type: "unavailable" }
  | {
      readonly type: "course"
      readonly selection: CourseBinding
      readonly target: NonNullable<ReturnType<typeof parseCourseBinding>>
    }

export const read = Effect.fn("JolliSessionBinding.read")(function* (
  store: Pick<SessionStore.Interface, "get">,
  sessionID: Session.ID,
): Effect.fn.Return<Binding> {
  const visited = new Set<Session.ID>()
  let next: Session.ID | undefined = sessionID
  while (next !== undefined) {
    if (visited.has(next)) return { type: "unavailable" }
    visited.add(next)
    const session: Session.Info | undefined = yield* store.get(next)
    if (!session) return { type: "missing" }
    if (marked(session.metadata)) {
      const selection = courseBindingOf(session)
      const target = parseCourseBinding(selection)
      return selection && target ? { type: "course", selection, target } : { type: "unavailable" }
    }
    next = session.parentID
  }
  return { type: "ordinary" }
})
