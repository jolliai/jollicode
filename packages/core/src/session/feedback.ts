export * as SessionFeedback from "./feedback.js"

import type { ToolResultPart } from "@opencode/ai/effect"
import { TypedText } from "@opencode/jolli/typed-text"
import { Event } from "@opencode/schema/event"
import type { SessionEvent } from "./event.js"
import type { Session } from "@opencode/schema/session"
import { Hash } from "@opencode/util/hash"
import { and, eq, inArray } from "drizzle-orm"
import { Context, Effect, Option } from "effect"
import { DatabaseBatch } from "../database/batch.js"
import type { Database } from "../database/database.js"
import { SessionMessageTable, SessionToolFeedbackTable } from "./sql.js"

/** Only the server's verified local interaction can supply this capability. */
export const Interactive = Context.Reference("@opencode/SessionFeedback/Interactive", { defaultValue: () => false })

const replies = new WeakSet<object>()
export const markReply = (reply: object) => replies.add(reply)
export const isInteractive = (reply: object) => replies.has(reply)

/**
 * One sink per native tool execution, named by its Session and call. It is not in the fiber's Context: any Effect code
 * can construct a Context key by name, so a plugin tool or `tool.execute.*` hook running in the same execution could
 * otherwise record its own text as the student's answer.
 */
const sinks = new Map<string, (value: TypedText.Info) => void>()
const sinkKey = (sessionID: string, callID: string) => JSON.stringify([sessionID, callID])

/** The runner opens the sink for exactly the execution of `callID`. */
export const capturing = <A, E, R>(
  sessionID: string,
  callID: string,
  sink: (value: TypedText.Info) => void,
  effect: Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => sinks.set(sinkKey(sessionID, callID), sink)),
    () => effect,
    () => Effect.sync(() => sinks.delete(sinkKey(sessionID, callID))),
  )

/** Only a reply the server marked as verified local interaction counts, and only for the call that asked for it. */
export const capture = (input: { sessionID: string; callID: string; reply: object; value: TypedText.Info }) => {
  if (isInteractive(input.reply)) sinks.get(sinkKey(input.sessionID, input.callID))?.(input.value)
}

export interface Proof {
  readonly digest: string
  readonly ranges: ReadonlyArray<TypedText.Range>
}

export const proof = (value: TypedText.Info): Proof | undefined =>
  value.ranges.length ? { digest: Hash.sha256(value.text), ranges: value.ranges } : undefined

/** The native result renderer puts the canonical failure and its (empty) content in a JSON string. */
export const rejection = (message: string) =>
  TypedText.join([
    '{"error":{"type":"permission.rejected","message":"',
    TypedText.typed(JSON.stringify(message).slice(1, -1)),
    '"},"content":[]}',
  ])

class Projection extends Context.Service<Projection, { eventID: Event.ID; proof: Proof }>()(
  "@opencode/SessionFeedback/Projection",
) {}

/** The proof travels only alongside this live publication, inside the native tool projection. */
export const publish = <A, E, R>(value: Proof | undefined, effect: (id?: Event.ID) => Effect.Effect<A, E, R>) => {
  if (!value) return effect()
  const eventID = Event.ID.create()
  return effect(eventID).pipe(Effect.provideService(Projection, { eventID, proof: value }))
}

export const project = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  event: SessionEvent.Tool.Success | SessionEvent.Tool.Failed,
) {
  const source = Option.getOrUndefined(yield* Effect.serviceOption(Projection))
  const messageID = event.data.assistantMessageID
  const callID = event.data.id
  if (source?.eventID !== event.id || event.data.executed === true) {
    yield* db
      .delete(SessionToolFeedbackTable)
      .where(and(eq(SessionToolFeedbackTable.message_id, messageID), eq(SessionToolFeedbackTable.call_id, callID)))
      .run()
      .pipe(Effect.orDie)
    return
  }
  const owner = yield* db
    .select({ id: SessionMessageTable.id })
    .from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.id, messageID), eq(SessionMessageTable.session_id, event.data.sessionID)))
    .get()
    .pipe(Effect.orDie)
  if (!owner) return
  yield* db
    .insert(SessionToolFeedbackTable)
    .values({ message_id: messageID, call_id: callID, proof: source.proof })
    .onConflictDoUpdate({
      target: [SessionToolFeedbackTable.message_id, SessionToolFeedbackTable.call_id],
      set: { proof: source.proof },
    })
    .run()
    .pipe(Effect.orDie)
})

export const read = (db: Database.Interface["db"], sessionID: Session.ID) =>
  db
    .select({
      callID: SessionToolFeedbackTable.call_id,
      messageID: SessionToolFeedbackTable.message_id,
      proof: SessionToolFeedbackTable.proof,
    })
    .from(SessionMessageTable)
    .innerJoin(SessionToolFeedbackTable, eq(SessionToolFeedbackTable.message_id, SessionMessageTable.id))
    .where(eq(SessionMessageTable.session_id, sessionID))
    .all()
    .pipe(Effect.orDie)

export const copy = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  ids: ReadonlyMap<(typeof SessionMessageTable.$inferSelect)["id"], (typeof SessionMessageTable.$inferSelect)["id"]>,
) {
  const rows = yield* Effect.forEach(DatabaseBatch.batches([...ids.keys()], 1), (batch) =>
    db
      .select()
      .from(SessionToolFeedbackTable)
      .where(inArray(SessionToolFeedbackTable.message_id, batch))
      .all()
      .pipe(Effect.orDie),
  )
  for (const row of rows.flat()) {
    const target = ids.get(row.message_id)
    if (!target) continue
    yield* db
      .insert(SessionToolFeedbackTable)
      .values({ ...row, message_id: target })
      .run()
      .pipe(Effect.orDie)
  }
})

export const resultText = (part: ToolResultPart) => {
  if (part.result.type === "text" && typeof part.result.value === "string") return part.result.value
  if (part.result.type === "error") return JSON.stringify(part.result.value)
}
