import { jolliInputTextHash } from "./coding-hash.js"
import { Hash } from "@opencode/util/hash"
import { SessionBlob } from "../../session/blob.js"
import { userAttachmentContent, userMediaCaption } from "../../session/runner/to-llm-message.js"
import { SessionFeedback } from "../../session/feedback.js"
import { backgroundExecution, binaryMedia, isSubagentReport, type Execution } from "./course-egress-evidence.js"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import { TypedText } from "@opencode/jolli/typed-text"
import { and, desc, eq, inArray, lt, sql } from "drizzle-orm"
import { Effect } from "effect"
import type { Database } from "../../database/database.js"
import { SessionAdmission } from "../../session/admission.js"
import { SessionHistory } from "../../session/history.js"
import { SessionRemovedMedia } from "../../session/removed-media.js"
import { SessionAdmissionTable, SessionMessageTable, SessionPartTable, SessionTable } from "../../session/sql.js"

export const projectedMessageBytes = sql<number>`length(cast(${SessionMessageTable.data} as blob)) + (
  select coalesce(sum(length(cast(${SessionPartTable.data} as blob))), 0)
  from ${SessionPartTable} where ${SessionPartTable.message_id} = ${SessionMessageTable.id}
)`

/** Recover sources and verified typing from the delegated prompt's lineage. */
export const priorEvidence = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  sessionID: Session.ID,
  checkpointID: SessionMessage.ID | undefined,
  parents: ReadonlyArray<{ sessionID: Session.ID; through: number }>,
) {
  return yield* db.transaction(() =>
    Effect.gen(function* () {
      const checkpoint = checkpointID && (yield* SessionHistory.completedCheckpointSeq(db, sessionID, checkpointID))
      if (checkpointID && !checkpoint) return
      const compacted = checkpoint && (yield* historyEvidence(db, sessionID, checkpoint.seq))
      const inherited = yield* Effect.forEach(parents, (parent) =>
        historyEvidence(db, parent.sessionID, Number.MAX_SAFE_INTEGER, parent.through),
      )
      const history = compacted ? [compacted, ...inherited] : inherited
      return {
        student: history.flatMap((item) => item.student),
        sources: history.flatMap((item) => [...item.sources, ...item.prompts]),
        reports: history.flatMap((item) => item.reports),
        executions: history.flatMap((item) => item.executions),
        web: history.flatMap((item) => item.web),
        media: history.some((item) => item.media),
        incomplete: history.some((item) => item.incomplete),
      }
    }),
  )
})

/**
 * What the subagents below these sessions have read so far, and what the sessions a fork came from have read since.
 * They share the project's files, so a value can reach another session through a file without a report.
 */
export const delegatedEvidence = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  sessions: ReadonlyArray<Session.ID>,
  forked: ReadonlyArray<Session.ID>,
) {
  return yield* db.transaction(() =>
    Effect.gen(function* () {
      const seen = new Set(sessions)
      const found = yield* Effect.forEach(forked, (id) => historyEvidence(db, id, Number.MAX_SAFE_INTEGER))
      let parents = sessions
      while (parents.length) {
        const children = yield* db
          .select({ id: SessionTable.id })
          .from(SessionTable)
          .where(inArray(SessionTable.parent_id, [...parents]))
          .all()
        parents = children.flatMap((child) => (seen.has(child.id) ? [] : [child.id]))
        for (const id of parents) {
          seen.add(id)
          found.push(yield* historyEvidence(db, id, Number.MAX_SAFE_INTEGER))
        }
      }
      return found
    }),
  )
})

/**
 * Include everything the messages before the boundary showed the model, including prior executions. The system prompts
 * of those steps are not stored, so their text is missing here (JOLLI-3716).
 */
export const historyEvidence = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  sessionID: Session.ID,
  before: number,
  through = Number.MAX_SAFE_INTEGER,
) {
  const feedback = new Map(
    (yield* SessionFeedback.read(db, sessionID)).map(
      (row) => [JSON.stringify([row.messageID, row.callID]), row.proof] as const,
    ),
  )
  let incomplete = false
  let media = false
  const student: string[] = []
  const sources: string[] = []
  /** What a parent session wrote, which may hold values it made up as well as values a script read. */
  const prompts: string[] = []
  const web: string[] = []
  const executions: (Execution & { sessionID: Session.ID })[] = []
  const reports: { sessionID: Session.ID; id: SessionMessage.ID; sequence: number; hash: string }[] = []
  for (;;) {
    const window = yield* db
      .select({ id: SessionMessageTable.id, seq: SessionMessageTable.seq, bytes: projectedMessageBytes })
      .from(SessionMessageTable)
      .where(
        and(
          eq(SessionMessageTable.session_id, sessionID),
          lt(SessionMessageTable.seq, before),
          inArray(SessionMessageTable.type, ["user", "assistant", "synthetic", "system"]),
        ),
      )
      .orderBy(desc(SessionMessageTable.seq))
      .limit(64)
      .all()
    if (!window.length) break
    // Page by serialized size too, so large tool outputs do not all load at once.
    let remaining = 1024 * 1024
    const ids = []
    for (const row of window) {
      if (ids.length && row.bytes > remaining) break
      remaining -= row.bytes
      ids.push(row.id)
      before = row.seq
    }
    const admitted = yield* db
      .select({
        id: SessionMessageTable.id,
        command: SessionAdmissionTable.command,
        origin: SessionAdmissionTable.origin,
        sequence: SessionAdmissionTable.sequence,
      })
      .from(SessionMessageTable)
      .innerJoin(SessionAdmissionTable, eq(SessionMessageTable.admission_seq, SessionAdmissionTable.sequence))
      // Forks retain the native admission sequence but have new message IDs.
      .where(inArray(SessionMessageTable.id, ids))
      .all()
    const provenance = new Map(admitted.map((row) => [row.id, row]))
    const rows = yield* db.select().from(SessionMessageTable).where(inArray(SessionMessageTable.id, ids)).all()
    const messages = yield* SessionHistory.decodeMessageRowsWithRefs(db, rows)
    // Only textual attachments need bytes. Media captions use the path.
    const files = messages.flatMap((message) => (message.type === "user" ? (message.files ?? []) : []))
    const textFiles = files.filter((file) => file.mime === "text/plain" || file.mime === "application/x-directory")
    for (const part of userAttachmentContent(yield* SessionBlob.hydrateFiles(db, textFiles))) {
      if (part.type !== "text") continue
      if (SessionRemovedMedia.isLostText(part.text)) incomplete = true
      sources.push(part.text)
    }
    for (const file of files) {
      const caption = userMediaCaption(file)
      if (caption) sources.push(caption.text)
    }
    for (const message of messages) {
      // An interrupted step may already have delivered results. Inspect each tool independently.
      if (message.type === "assistant") {
        for (const part of message.content) {
          if (part.type !== "tool") continue
          const state = part.state
          if (state.status !== "completed" && state.status !== "error") continue
          const proof = feedback.get(JSON.stringify([message.id, part.id]))
          if (proof) {
            const text =
              state.status === "error"
                ? JSON.stringify({ error: state.error, content: state.content ?? [] })
                : state.content.length === 1 && state.content[0].type === "text"
                  ? state.content[0].text
                  : undefined
            if (text !== undefined && Hash.sha256(text) === proof.digest)
              student.push(...proof.ranges.map(([start, end]) => text.slice(start, end)))
          }
          if (state.status === "error") sources.push(state.error.message)
          const blocks = []
          for (const item of state.content ?? []) {
            if (item.type !== "text") {
              if (binaryMedia(item.mime)) media = true
              if (!binaryMedia(item.mime)) incomplete = true
              continue
            }
            if (SessionRemovedMedia.isRemoved(item.text)) media = true
            if (part.name === "websearch" && state.status === "completed") web.push(item.text)
            if (part.name === "execute")
              executions.push({ sessionID, messageID: message.id, callID: part.id, text: item.text })
            blocks.push(item.text)
            sources.push(item.text)
          }
          if (blocks.length > 1) sources.push(blocks.join(""))
        }
        continue
      }
      if (message.type === "system") sources.push(message.text)
      if (message.type !== "user" && message.type !== "synthetic") continue
      if (message.type === "user") sources.push(...(message.skills ?? []).flatMap((skill) => skill.text ?? []))
      const admission = provenance.get(message.id)
      if (message.type === "synthetic" || admission?.origin !== "interactive") {
        const delegated = message.type === "user" && admission?.origin === "agent"
        ;(delegated ? prompts : sources).push(message.text)
        if (message.type !== "synthetic") continue
        const call = backgroundExecution(message.text)
        if (call) executions.push({ sessionID, ...call })
        if (!isSubagentReport(message.text)) continue
        if (admission?.origin !== "agent") {
          incomplete = true
          continue
        }
        reports.push({
          sessionID,
          id: message.id,
          sequence: admission.sequence,
          hash: jolliInputTextHash(message.text),
        })
        continue
      }
      if (admission.sequence > through) continue
      if (!admission.command) {
        student.push(message.text)
        continue
      }
      const ranges = SessionAdmission.commandRanges(admission.command, message.text)
      if (!ranges) {
        sources.push(message.text)
        continue
      }
      sources.push(...TypedText.untyped({ text: message.text, ranges }))
      student.push(...ranges.map(([start, end]) => message.text.slice(start, end)))
    }
  }
  return { student, sources, prompts, web, reports, executions, media, incomplete }
})
