export * as JolliRevertQueue from "./revert-queue.js"

import { removedAnchors, revertMarker, type RevertMarker } from "@opencode/jolli/reverted-from"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { and, asc, desc, eq, gte, inArray, isNull, lt, sql } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { Bus } from "../../bus.js"
import { Database } from "../../database/database.js"
import { SessionEvent } from "../../session/event.js"
import { SessionHistory } from "../../session/history.js"
import type { SessionMessage } from "../../session/message.js"
import type { SessionSchema } from "../../session/schema.js"
import { SessionMessageTable } from "../../session/sql.js"
import { JolliSessionBinding } from "./session-binding.js"
import { JolliRevertAckTable, JolliRevertPendingTable, JolliRevertStagedTable } from "./sql.js"

type DatabaseService = Database.Interface["db"]

/**
 * Keeps a course Session's committed undos queued for the gateway. The projectors run inside each revert event's
 * transaction, so a rolled-back revert leaves neither history nor queue changed. They read nothing the core revert
 * projector writes, so either may run first: anchors are computed at staging, while the removed messages exist.
 */
const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const db = (yield* Database.Service).db
    yield* bus.project(SessionEvent.RevertEvent.Staged, (event) =>
      stage(db, event.data.sessionID, event.data.revert.messageID),
    )
    yield* bus.project(SessionEvent.RevertEvent.Cleared, (event) => unstage(db, event.data.sessionID))
    yield* bus.project(SessionEvent.RevertEvent.Committed, (event) =>
      Effect.gen(function* () {
        const staged = yield* db
          .select()
          .from(JolliRevertStagedTable)
          .where(eq(JolliRevertStagedTable.session_id, event.data.sessionID))
          .get()
          .pipe(Effect.orDie)
        yield* unstage(db, event.data.sessionID)
        // An ordinary Session, a cut that removed no Jolli turn, or a revert staged before this projection existed.
        if (staged?.boundary !== event.data.to)
          return yield* Effect.logDebug("No Jolli undo anchors for a committed revert", {
            sessionID: event.data.sessionID,
          })
        const marker = revertMarker(event.id, staged.anchors)
        if (!marker) return
        yield* db
          .insert(JolliRevertPendingTable)
          .values({
            session_id: event.data.sessionID,
            revision: marker.revision,
            seq: event.durable.seq,
            anchors: marker.anchors,
          })
          .onConflictDoNothing()
          .run()
          .pipe(Effect.orDie)
      }),
    )
  }),
)

export const node = makeGlobalNode({ name: "jolli-revert-queue", layer, deps: [Bus.node, Database.node] })

/** Committed undos the gateway has not settled, oldest first. */
export const pending = Effect.fn("JolliRevertQueue.pending")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  return yield* db
    .select({ revision: JolliRevertPendingTable.revision, anchors: JolliRevertPendingTable.anchors })
    .from(JolliRevertPendingTable)
    .leftJoin(
      JolliRevertAckTable,
      and(
        eq(JolliRevertAckTable.session_id, JolliRevertPendingTable.session_id),
        eq(JolliRevertAckTable.revision, JolliRevertPendingTable.revision),
      ),
    )
    .where(and(eq(JolliRevertPendingTable.session_id, sessionID), isNull(JolliRevertAckTable.revision)))
    .orderBy(asc(JolliRevertPendingTable.seq))
    .all()
    .pipe(
      Effect.orDie,
      Effect.map((rows): ReadonlyArray<RevertMarker> => rows),
    )
})

/**
 * Records the revisions one reply settled and drops their queued markers, in one transaction outside any event. The
 * acknowledgement stays as the tombstone: a replay of the committed event queues the marker again, and the
 * acknowledgement keeps it settled.
 */
export const acknowledge = Effect.fn("JolliRevertQueue.acknowledge")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  revisions: ReadonlySet<string>,
) {
  if (revisions.size === 0) return
  yield* db
    .transaction(() =>
      Effect.gen(function* () {
        yield* db
          .insert(JolliRevertAckTable)
          .values([...revisions].map((revision) => ({ session_id: sessionID, revision })))
          .onConflictDoNothing()
          .run()
        yield* db
          .delete(JolliRevertPendingTable)
          .where(
            and(
              eq(JolliRevertPendingTable.session_id, sessionID),
              inArray(JolliRevertPendingTable.revision, [...revisions]),
            ),
          )
          .run()
      }),
    )
    .pipe(Effect.orDie)
})

const stage = Effect.fnUntraced(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  boundaryID: SessionMessage.ID,
) {
  yield* unstage(db, sessionID)
  if (!(yield* JolliSessionBinding.isProtected(db, sessionID))) return
  const prefix = yield* SessionHistory.forkMessagePrefix(db, sessionID)
  const anchors = removedAnchors(yield* transcript(db, sessionID, boundaryID), boundaryID, prefix)
  if (anchors.length === 0) return
  yield* db
    .insert(JolliRevertStagedTable)
    .values({ session_id: sessionID, boundary: boundaryID, anchors })
    .run()
    .pipe(Effect.orDie)
})

const unstage = (db: DatabaseService, sessionID: SessionSchema.ID) =>
  db.delete(JolliRevertStagedTable).where(eq(JolliRevertStagedTable.session_id, sessionID)).run().pipe(Effect.orDie)

/**
 * The messages a revert to `boundaryID` removes (core deletes `seq >= boundary`), preceded by the latest user
 * message before them, which names the turn of a removed reply that precedes any removed user message.
 */
const transcript = Effect.fnUntraced(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  boundaryID: SessionMessage.ID,
) {
  const boundary = yield* db
    .select({ seq: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.id, boundaryID)))
    .get()
    .pipe(Effect.orDie)
  if (!boundary) return []
  const columns = {
    id: SessionMessageTable.id,
    type: SessionMessageTable.type,
    providerID: sql<string | null>`json_extract(${SessionMessageTable.data}, '$.model.providerID')`,
    finish: sql<string | null>`json_extract(${SessionMessageTable.data}, '$.finish')`,
    failed: sql<number>`json_type(${SessionMessageTable.data}, '$.error') IS NOT NULL`,
  }
  const previous = yield* db
    .select(columns)
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        eq(SessionMessageTable.type, "user"),
        lt(SessionMessageTable.seq, boundary.seq),
      ),
    )
    .orderBy(desc(SessionMessageTable.seq))
    .limit(1)
    .all()
    .pipe(Effect.orDie)
  const removed = yield* db
    .select(columns)
    .from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.session_id, sessionID), gte(SessionMessageTable.seq, boundary.seq)))
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)
  return [...previous, ...removed].map((row) => ({ ...row, failed: row.failed === 1 }))
})
