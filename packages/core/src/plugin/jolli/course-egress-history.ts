import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import { TypedText } from "@opencode/jolli/typed-text"
import { and, desc, eq, inArray, lt, sql } from "drizzle-orm"
import { Effect } from "effect"
import type { Database } from "../../database/database.js"
import { SessionAdmission } from "../../session/admission.js"
import { SessionHistory } from "../../session/history.js"
import { SessionAdmissionTable, SessionMessageTable, SessionPartTable } from "../../session/sql.js"

export const projectedMessageBytes = sql<number>`length(cast(${SessionMessageTable.data} as blob)) + (
  select coalesce(sum(length(cast(${SessionPartTable.data} as blob))), 0)
  from ${SessionPartTable} where ${SessionPartTable.message_id} = ${SessionMessageTable.id}
)`

export function settledToolTexts(message: SessionMessage.MediaInfo) {
  if (message.type !== "assistant" || message.error || message.time.completed === undefined) return []
  return message.content.flatMap((part) => {
    if (part.type !== "tool") return []
    if (part.state.status === "completed")
      return part.state.content.flatMap((item) => (item.type === "text" ? [item.text] : []))
    if (part.state.status === "error")
      return [
        part.state.error.message,
        ...(part.state.content ?? []).flatMap((item) => (item.type === "text" ? [item.text] : [])),
      ]
    return []
  })
}

/** Read a bounded sample before the checkpoint selected for this request. This evidence is always partial. */
export const compactedEvidence = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  sessionID: Session.ID,
  checkpointID: SessionMessage.ID,
) {
  return yield* db.transaction(() =>
    Effect.gen(function* () {
      const checkpoint = yield* SessionHistory.completedCheckpointSeq(db, sessionID, checkpointID)
      if (!checkpoint) return
      const window = yield* db
        .select({ id: SessionMessageTable.id, bytes: projectedMessageBytes })
        .from(SessionMessageTable)
        .where(
          and(
            eq(SessionMessageTable.session_id, sessionID),
            lt(SessionMessageTable.seq, checkpoint.seq),
            inArray(SessionMessageTable.type, ["user", "assistant"]),
          ),
        )
        .orderBy(desc(SessionMessageTable.seq))
        .limit(64)
        .all()
      let remaining = 32 * 1024
      const ids = []
      for (const row of window) {
        if (row.bytes > remaining) break
        remaining -= row.bytes
        ids.push(row.id)
      }
      if (ids.length === 0) return
      const admitted = yield* db
        .select({ id: SessionMessageTable.id, command: SessionAdmissionTable.command })
        .from(SessionMessageTable)
        .innerJoin(SessionAdmissionTable, eq(SessionMessageTable.admission_seq, SessionAdmissionTable.sequence))
        .where(
          and(
            inArray(SessionMessageTable.id, ids),
            eq(SessionAdmissionTable.session_id, sessionID),
            eq(SessionAdmissionTable.origin, "interactive"),
            eq(SessionAdmissionTable.message_id, SessionMessageTable.id),
          ),
        )
        .all()
      const provenance = new Map(admitted.map((row) => [row.id, row]))
      const rows = yield* db.select().from(SessionMessageTable).where(inArray(SessionMessageTable.id, ids)).all()
      const messages = yield* SessionHistory.decodeMessageRowsWithRefs(db, rows)
      const sources = messages.flatMap(settledToolTexts)
      const student = messages.flatMap((message) => {
        if (message.type !== "user") return []
        const admission = provenance.get(message.id)
        if (!admission) return []
        if (!admission.command) return [message.text]
        const ranges = SessionAdmission.commandRanges(admission.command, message.text)
        if (!ranges) return []
        sources.push(...TypedText.untyped({ text: message.text, ranges }))
        return ranges.map(([start, end]) => message.text.slice(start, end))
      })
      return { student, sources }
    }),
  )
})
