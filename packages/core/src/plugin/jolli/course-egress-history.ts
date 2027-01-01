import { randomUUID } from "node:crypto"
import { jolliInputTextHash } from "./coding-hash.js"
import { Hash } from "@opencode/util/hash"
import { SessionBlob } from "../../session/blob.js"
import { userAttachmentContent, userMediaCaption } from "../../session/runner/to-llm-message.js"
import { SessionFeedback } from "../../session/feedback.js"
import { promptEvidence, unrecorded } from "./course-egress-prompt.js"
import {
  type Evidence,
  backgroundExecution,
  binaryMedia,
  isSubagentReport,
  type Execution,
} from "./course-egress-evidence.js"
import { JolliSessionPromptTable, JolliSessionRevertedTable, JolliSessionTrackedTable } from "./sql.js"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import { TypedText } from "@opencode/jolli/typed-text"
import { and, desc, eq, gte, inArray, lt, ne, sql } from "drizzle-orm"
import { Cause, Effect } from "effect"
import { DatabaseBatch } from "../../database/batch.js"
import type { Database } from "../../database/database.js"
import { StorageFailure } from "../../database/storage-failure.js"
import { SessionAdmission } from "../../session/admission.js"
import { SessionHistory } from "../../session/history.js"
import { SessionRemovedMedia } from "../../session/removed-media.js"
import { SessionAdmissionTable, SessionMessageTable, SessionPartTable, SessionTable } from "../../session/sql.js"

export const projectedMessageBytes = sql<number>`length(cast(${SessionMessageTable.data} as blob)) + (
  select coalesce(sum(length(cast(${SessionPartTable.data} as blob))), 0)
  from ${SessionPartTable} where ${SessionPartTable.message_id} = ${SessionMessageTable.id}
)`

// Old admissions may identify only the parent, assistant message and call. Check that
// exact call in either storage layout without loading the launch's potentially large output.
const delegation = SessionAdmissionTable.delegation
const scriptAdmission = sql<number>`case
  when ${delegation} is null then 0
  when json_extract(${delegation}, '$.script') = 1
    or json_extract(${delegation}, '$.jobID') is not null
    or json_extract(${delegation}, '$.answerID') is not null then 1
  else exists (
    select 1 from ${SessionMessageTable} as launch
    where launch.id = json_extract(${delegation}, '$.assistantMessageID')
      and launch.session_id = json_extract(${delegation}, '$.parentSessionID')
      and launch.type = 'assistant'
      and (exists (
        select 1 from ${SessionPartTable} as part
        where part.message_id = launch.id and part.type = 'tool'
          and part.call_id = json_extract(${delegation}, '$.toolCallID')
          and json_extract(part.data, '$.name') = 'execute'
      ) or exists (
        select 1 from json_each(launch.data, '$.content') as part
        where json_extract(part.value, '$.type') = 'tool'
          and json_extract(part.value, '$.id') = json_extract(${delegation}, '$.toolCallID')
          and json_extract(part.value, '$.name') = 'execute'
      ))
  )
end`

/** Recover sources and verified typing from the delegated prompt's lineage. */
export const priorEvidence = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  sessionID: Session.ID,
  checkpointID: SessionMessage.ID | undefined,
  parents: ReadonlyArray<{ sessionID: Session.ID; childID: Session.ID; through: number }>,
) {
  return yield* db.transaction(() =>
    Effect.gen(function* () {
      const checkpoint = checkpointID && (yield* SessionHistory.completedCheckpointSeq(db, sessionID, checkpointID))
      if (checkpointID && !checkpoint) return
      const compacted = checkpoint && (yield* historyEvidence(db, sessionID, checkpoint.seq))
      const inherited = yield* Effect.forEach(parents, (parent) =>
        historyEvidence(db, parent.sessionID, Number.MAX_SAFE_INTEGER, parent),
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
 * What the subagents below these sessions have read so far, what the sessions a fork came from have read since, and what
 * reverts removed from any of them. They share the project's files, so a value can reach another session, or outlive its
 * source, through a file without a report.
 */
export const delegatedEvidence = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  sessions: ReadonlyArray<Session.ID>,
  forked: ReadonlyArray<Session.ID>,
  current?: Evidence["prompt"],
) {
  return yield* db.transaction(() =>
    Effect.gen(function* () {
      const seen = new Set(sessions)
      // A fork reuses the admission sequence but has its own message ID. Its original
      // prompt may no longer exist. This join only restricts calls, never grants authority.
      const copiedScript =
        sessions.length > 1
          ? yield* db
              .select({ id: SessionMessageTable.id })
              .from(SessionMessageTable)
              .innerJoin(SessionAdmissionTable, eq(SessionMessageTable.admission_seq, SessionAdmissionTable.sequence))
              .where(
                and(
                  inArray(SessionMessageTable.session_id, [...sessions]),
                  ne(SessionMessageTable.session_id, SessionAdmissionTable.session_id),
                  eq(SessionMessageTable.type, "user"),
                  eq(SessionAdmissionTable.origin, "agent"),
                  scriptAdmission,
                ),
              )
              .get()
          : undefined
      const delegated = new Set(forked)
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
          delegated.add(id)
        }
      }
      const prompts = yield* promptEvidence(db, [...seen])
      // The current session and non-fork parents already use the step's verified student
      // snapshot. Only a fork source or descendant can add typing local to its own history.
      const shared = new Set(current?.sources)
      let incomplete = current?.incomplete ?? false
      const found = []
      const typed = new Map<Session.ID, ReadonlyArray<string>>()
      for (const prompt of prompts) {
        if (!delegated.has(prompt.sessionID)) {
          for (const text of prompt.sources) shared.add(text)
          if (prompt.incomplete) incomplete = true
          continue
        }
        const history = yield* historyEvidence(db, prompt.sessionID, Number.MAX_SAFE_INTEGER)
        typed.set(prompt.sessionID, history.student)
        found.push({
          ...history,
          sources: [...history.sources, ...prompt.sources],
          incomplete: history.incomplete || prompt.incomplete,
        })
      }
      const reverted = yield* revertedEvidence(db, [...seen])
      // One undo may have removed the student's typing and another the result that repeats it.
      for (const row of reverted)
        typed.set(row.sessionID, [...(typed.get(row.sessionID) ?? []), ...row.evidence.student])
      return {
        children: [
          ...found,
          ...reverted.map((row) => ({
            ...row.evidence,
            student: typed.get(row.sessionID) ?? [],
            incomplete: false,
          })),
          { student: [], sources: [...shared], incomplete: incomplete || !(yield* isTracked(db, [...seen])) },
        ],
        sharedScript: !!copiedScript || found.some((child) => child.script),
      }
    }),
  )
})

/** See `JolliSessionTrackedTable`. */
export const trackSession = (db: Database.Interface["db"], sessionID: Session.ID) =>
  db.insert(JolliSessionTrackedTable).values({ session_id: sessionID }).run().pipe(Effect.orDie)

export const untrackSession = (db: Database.Interface["db"], sessionID: Session.ID) =>
  db.delete(JolliSessionTrackedTable).where(eq(JolliSessionTrackedTable.session_id, sessionID)).run().pipe(Effect.orDie)

const isTracked = Effect.fnUntraced(function* (db: Database.Interface["db"], sessions: ReadonlyArray<Session.ID>) {
  let found = 0
  for (const batch of DatabaseBatch.batches(sessions, 1))
    found += (yield* db
      .select()
      .from(JolliSessionTrackedTable)
      .where(inArray(JolliSessionTrackedTable.session_id, batch))
      .all()).length
  return found === sessions.length
})

/**
 * Keeps what a revert removes from `from` on, before the messages are deleted. Returns whether the Session's evidence is
 * still complete, and may be tracked again after the deletion. See `JolliSessionRevertedTable`.
 */
export const keepReverted = Effect.fnUntraced(
  function* (db: Database.Interface["db"], sessionID: Session.ID, from: number) {
    if (!(yield* isTracked(db, [sessionID]))) return false
    const missing = yield* db
      .select({ id: SessionMessageTable.id })
      .from(SessionMessageTable)
      .where(and(eq(SessionMessageTable.session_id, sessionID), gte(SessionMessageTable.seq, from), unrecorded))
      .limit(1)
      .get()
    if (missing) return false
    const recorded = yield* db
      .select({ hash: JolliSessionPromptTable.hash })
      .from(JolliSessionPromptTable)
      .where(and(eq(JolliSessionPromptTable.session_id, sessionID), eq(JolliSessionPromptTable.confirmed, true)))
      .limit(1)
      .get()
    // No model has answered here, so nothing that it read is lost.
    if (!recorded) return true
    const history = yield* historyEvidence(db, sessionID, Number.MAX_SAFE_INTEGER, undefined, from)
    if (history.incomplete) return false
    yield* db
      .insert(JolliSessionRevertedTable)
      .values({
        id: randomUUID(),
        session_id: sessionID,
        evidence: {
          student: history.student,
          sources: [...new Set(history.sources)],
          prompts: history.prompts,
          media: history.media,
        },
      })
      .run()
    return true
  },
  // Content that cannot be read, or is too large to store, must not block the revert. A full or failing disk must:
  // SQLite may have ended the transaction itself, and the deletes that follow would then run outside it.
  Effect.catchCauseIf(
    (cause) => !Cause.hasInterruptsOnly(cause) && !StorageFailure.message(cause),
    () => Effect.succeed(false),
  ),
  Effect.orDie,
)

/** What reverts removed from these sessions, checked as if it were still there. */
const revertedEvidence = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  sessions: ReadonlyArray<Session.ID>,
) {
  const rows = []
  for (const batch of DatabaseBatch.batches(sessions, 1))
    rows.push(
      ...(yield* db
        .select({ sessionID: JolliSessionRevertedTable.session_id, evidence: JolliSessionRevertedTable.evidence })
        .from(JolliSessionRevertedTable)
        .where(inArray(JolliSessionRevertedTable.session_id, batch))
        .all()),
    )
  return rows
})

/** Prompt snapshots are read separately for the outlets that require shared history. */
export const historyEvidence = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  sessionID: Session.ID,
  before: number,
  parent?: { childID: Session.ID; through: number },
  from = 0,
) {
  const feedback = new Map(
    (yield* SessionFeedback.read(db, sessionID)).map(
      (row) => [JSON.stringify([row.messageID, row.callID]), row.proof] as const,
    ),
  )
  // An answer closes the call, but cannot reconstruct a script's internal reads. Check the
  // child's admission even if the parent reverted the launch. Older rows can still identify
  // a script by the Code Mode job, recorded answer or the original execute call below.
  const delegated = parent ? yield* SessionAdmission.delegations(db, parent.childID) : []
  let incomplete = delegated.some(({ proof }) => proof.script || proof.jobID || proof.answerID)
  let script = false
  let media = false
  const student: string[] = []
  const sources: string[] = []
  /** What a parent model wrote itself, which may hold values it made up. A script's prompts count as sources. */
  const prompts: string[] = []
  const web: string[] = []
  const executions: (Execution & { sessionID: Session.ID })[] = []
  const reports: { sessionID: Session.ID; id: SessionMessage.ID; sequence: number; hash: string }[] = []
  for (;;) {
    const window = yield* db
      .select({
        id: SessionMessageTable.id,
        seq: SessionMessageTable.seq,
        bytes: projectedMessageBytes,
        missingText: SessionBlob.missingTextAttachment("keepRefs"),
      })
      .from(SessionMessageTable)
      .where(
        and(
          eq(SessionMessageTable.session_id, sessionID),
          gte(SessionMessageTable.seq, from),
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
      if (row.missingText) incomplete = true
      remaining -= row.bytes
      ids.push(row.id)
      before = row.seq
    }
    const admitted = yield* db
      .select({
        id: SessionMessageTable.id,
        command: SessionAdmissionTable.command,
        script: scriptAdmission,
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
          if (!incomplete && part.name === "execute") {
            incomplete = delegated.some(
              ({ proof }) => proof.assistantMessageID === message.id && proof.toolCallID === part.id,
            )
          }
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
        // A script can include unrecorded tool output, even just part of it.
        if (delegated && !admission.script) {
          prompts.push(message.text)
          continue
        }
        if (delegated) script = true
        sources.push(message.text)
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
      if (parent && admission.sequence > parent.through) continue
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
  return { student, sources, prompts, web, reports, executions, media, incomplete, script }
})
