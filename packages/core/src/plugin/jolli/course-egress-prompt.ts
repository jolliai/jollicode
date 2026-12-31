import { randomUUID } from "node:crypto"
import type { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { and, desc, eq, inArray, sql } from "drizzle-orm"
import { Cause, Context, Effect } from "effect"
import { DatabaseBatch } from "../../database/batch.js"
import type { Database } from "../../database/database.js"
import { Instructions } from "../../instructions/index.js"
import { InstructionState } from "../../session/instruction-state.js"
import { SessionMessageTable, SessionPartTable } from "../../session/sql.js"
import type { courseWireTools } from "./course-wire-json.js"
import { JolliSessionPromptTable } from "./sql.js"

type DB = Database.Interface["db"]
export type PromptAttempt = { confirm?: Effect.Effect<void> }
export const PromptAttempt = Context.Reference<PromptAttempt | undefined>("@opencode/JolliPromptAttempt", {
  defaultValue: () => undefined,
})

// An output-free retry can reuse the assistant ID with a different request. Only the
// stream that produces output may confirm its own snapshot, even after a failed write.
export const recordPrompt = Effect.fnUntraced(function* (
  db: DB,
  sessionID: Session.ID,
  messageID: SessionMessage.ID,
  system: readonly string[],
  tools: ReturnType<typeof courseWireTools>,
) {
  const current = yield* PromptAttempt
  if (current) current.confirm = undefined
  const attempt = randomUUID()
  const groups = [...system.map((text) => [text]), ...tools.definitions]
  const blobs = new Map((groups.length ? groups : [[]]).map((texts) => [Instructions.hash(texts), texts]))
  const rows = [...blobs.keys()].map((hash) => ({
    session_id: sessionID,
    message_id: messageID,
    attempt_id: attempt,
    hash,
    incomplete: tools.incomplete,
  }))
  const stored = yield* db
    .transaction(() =>
      Effect.gen(function* () {
        yield* InstructionState.insertBlobs(db, Object.fromEntries(blobs))
        for (const batch of DatabaseBatch.insertBatches(JolliSessionPromptTable, rows)) {
          yield* db.insert(JolliSessionPromptTable).values(batch).run()
        }
        return true
      }),
    )
    .pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        // The database error quotes the prompt, so it stays out of the log.
        () =>
          Effect.logWarning("failed to save the prompt of a course request", { sessionID, messageID }).pipe(
            Effect.as(false),
          ),
      ),
      Effect.orDie,
    )
  if (current && stored) {
    current.confirm = db
      .update(JolliSessionPromptTable)
      .set({
        confirmed: true,
        message_id: messageID === pendingSummary ? latestSummary(db, sessionID) : messageID,
      })
      .where(
        and(
          eq(JolliSessionPromptTable.session_id, sessionID),
          eq(JolliSessionPromptTable.message_id, messageID),
          eq(JolliSessionPromptTable.attempt_id, attempt),
        ),
      )
      .run()
      .pipe(
        Effect.asVoid,
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          () => Effect.logWarning("failed to confirm the prompt of a course request", { sessionID, messageID }),
        ),
        Effect.orDie,
      )
  }
  return { sources: [...new Set(tools.definitions.flat())], incomplete: !stored || tools.incomplete }
})

/**
 * Holds what a compaction request shows. A summary can be written in the background, long before its message exists, so
 * the compaction confirms the record of its own last request once the message is stored. Others stay unconfirmed.
 */
export const pendingSummary = SessionMessage.ID.make("msg_pending_summary")

export const copyPrompts = Effect.fnUntraced(function* (
  db: DB,
  sessionID: Session.ID,
  ids: ReadonlyMap<SessionMessage.ID, SessionMessage.ID>,
) {
  for (const batch of DatabaseBatch.batches([...ids.keys()], 1, 1)) {
    const rows = yield* db
      .select()
      .from(JolliSessionPromptTable)
      .where(and(inArray(JolliSessionPromptTable.message_id, batch), eq(JolliSessionPromptTable.confirmed, true)))
      .all()
      .pipe(Effect.orDie)
    const copies = rows.map((row) => ({ ...row, session_id: sessionID, message_id: ids.get(row.message_id)! }))
    for (const values of DatabaseBatch.insertBatches(JolliSessionPromptTable, copies)) {
      yield* db.insert(JolliSessionPromptTable).values(values).run().pipe(Effect.orDie)
    }
  }
})

const latestSummary = (db: DB, sessionID: Session.ID) =>
  sql`${db
    .select({ id: SessionMessageTable.id })
    .from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.type, "compaction")))
    .orderBy(desc(SessionMessageTable.seq))
    .limit(1)}`

/** Answers and summaries without a record. A failed stream can leave empty text or reasoning parts in either layout. */
export const unrecorded = sql`((${SessionMessageTable.type} = 'compaction' and json_extract(${SessionMessageTable.data}, '$.status') = 'completed')
  or ${SessionMessageTable.type} = 'assistant' and (exists (select 1 from ${SessionPartTable} where ${SessionPartTable.message_id} = ${SessionMessageTable.id}
  and (${SessionPartTable.type} = 'tool' or length(json_extract(${SessionPartTable.data}, '$.text')) > 0))
  or exists (select 1 from json_each(${SessionMessageTable.data}, '$.content') as part
    where json_extract(part.value, '$.type') = 'tool' or length(json_extract(part.value, '$.text')) > 0)))
  and not exists (select 1 from ${JolliSessionPromptTable}
    where ${JolliSessionPromptTable.session_id} = ${SessionMessageTable.session_id}
    and ${JolliSessionPromptTable.message_id} = ${SessionMessageTable.id}
    and ${JolliSessionPromptTable.confirmed} = 1)`

/**
 * Everything a session's confirmed requests showed. The records outlive a reverted answer, because a file it wrote may
 * remain. A surviving answer or summary can lack a record, such as one from before the upgrade.
 */
export const promptEvidence = Effect.fnUntraced(function* (db: DB, sessions: readonly Session.ID[]) {
  // A shared blob can have different student exemptions in each session that saw it.
  const groups = new Map(sessions.map((id) => [id, { hashes: new Set<Instructions.Hash>(), incomplete: false }]))
  for (const batch of DatabaseBatch.batches(sessions, 1, 1)) {
    const records = yield* db
      .selectDistinct({
        sessionID: JolliSessionPromptTable.session_id,
        hash: JolliSessionPromptTable.hash,
        incomplete: JolliSessionPromptTable.incomplete,
      })
      .from(JolliSessionPromptTable)
      .where(and(inArray(JolliSessionPromptTable.session_id, batch), eq(JolliSessionPromptTable.confirmed, true)))
      .all()
    for (const record of records) {
      const group = groups.get(record.sessionID)!
      group.hashes.add(record.hash)
      if (record.incomplete) group.incomplete = true
    }
    const missing = yield* db
      .selectDistinct({ sessionID: SessionMessageTable.session_id })
      .from(SessionMessageTable)
      .where(and(inArray(SessionMessageTable.session_id, batch), unrecorded))
      .all()
    for (const row of missing) groups.get(row.sessionID)!.incomplete = true
  }
  const blobs = yield* InstructionState.availableBlobs(db, [
    ...new Set([...groups.values()].flatMap((group) => [...group.hashes])),
  ])
  return Array.from(groups, ([sessionID, group]) => {
    const values = [...group.hashes].map((hash) => blobs.get(hash))
    const texts = values.flatMap((value) => (Array.isArray(value) ? value : []))
    const sources = texts.filter((text) => typeof text === "string")
    return {
      sessionID,
      sources: [...new Set(sources)],
      incomplete: group.incomplete || values.some((value) => !Array.isArray(value)) || sources.length !== texts.length,
    }
  })
})
