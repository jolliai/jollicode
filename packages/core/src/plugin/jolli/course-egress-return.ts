import type { CourseBinding } from "@opencode/jolli/binding"
import type { SessionRequestEnvelope } from "@opencode/plugin/effect/session"
import type { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { and, eq, isNotNull, sql } from "drizzle-orm"
import { alias } from "drizzle-orm/sqlite-core"
import { Effect } from "effect"
import type { Database } from "../../database/database.js"
import { SessionAdmission } from "../../session/admission.js"
import {
  SessionAdmissionTable,
  SessionInboxTable,
  SessionMessageTable,
  SessionPartTable,
  SessionTable,
} from "../../session/sql.js"
import type { SessionStore } from "../../session/store.js"
import { SubagentCompletion } from "../../session/subagent-completion.js"
import { jolliInputTextHash } from "./coding-hash.js"
import { isSubagentReport, type Evidence, type Execution, type ReturnedEvidence } from "./course-egress-evidence.js"
import { historyEvidence } from "./course-egress-history.js"
import type { JolliEgressSteps } from "./egress-step.js"
import { JolliSessionBinding } from "./session-binding.js"

export interface ReportInput {
  readonly id: SessionMessage.ID
  readonly sequence: number
  readonly hash: string
}

/** Retain a bounded reference to each report sent as verified agent text. */
export function reportInputs(
  envelope: SessionRequestEnvelope,
  texts: ReadonlyArray<string>,
): ReadonlyArray<ReportInput> {
  const sent = new Set(texts.filter(isSubagentReport))
  if (sent.size === 0) return []
  return envelope.sources
    .flatMap((source) => {
      const text = source.texts[0]
      if (
        source.role !== "user" ||
        source.origin !== "agent" ||
        !source.messageID ||
        source.sequence === undefined ||
        source.texts.length !== 1 ||
        !sent.has(text)
      )
        return []
      return [{ id: SessionMessage.ID.make(source.messageID), sequence: source.sequence, text }]
    })
    .map((sample) => ({ id: sample.id, sequence: sample.sequence, hash: jolliInputTextHash(sample.text) }))
}

interface Reader {
  readonly db: Database.Interface["db"]
  readonly store: Pick<SessionStore.Interface, "get" | "messageWithRefs">
  readonly course: CourseBinding
}

/** Read completed spans for reports sent at each link in a returned answer's chain. */
export const returnedEvidence = Effect.fnUntraced(function* (
  input: Reader & {
    readonly envelope: SessionRequestEnvelope
    readonly steps: Pick<JolliEgressSteps.Service["Service"], "forAnswer">
    readonly history?: ReadonlyArray<ReportInput & { sessionID: Session.ID }>
    readonly executions?: ReadonlyArray<Execution & { sessionID: Session.ID }>
    readonly evidence: Evidence
  },
) {
  const reports = [
    ...reportInputs(input.envelope, input.evidence.sources).map((report) => ({
      ...report,
      sessionID: input.envelope.session.id,
    })),
    ...(input.history ?? []),
  ]
  const executions = [
    ...(input.evidence.executions ?? []).map((call) => ({ ...call, sessionID: input.envelope.session.id })),
    ...(input.executions ?? []),
  ]
  if (!reports.length && !executions.length) return []
  return yield* input.db.transaction(() =>
    Effect.gen(function* () {
      const prompts: ExecutionPrompts = new Map()
      const returned: ReturnedEvidence[] = []
      const pending: {
        path: Session.ID[]
        output: ReturnedEvidence[]
        report?: ReportInput
        call?: Execution
      }[] = [
        ...reports.map((report) => ({ report, path: [report.sessionID], output: returned })),
        ...executions.map((call) => ({ call, path: [call.sessionID], output: returned })),
      ]
      while (pending.length) {
        const next = pending.pop()
        if (!next) break
        const parentID = next.path.at(-1)
        if (!parentID) continue
        const rows = next.call
          ? yield* readExecutions(input, parentID, next.call, prompts)
          : next.report
            ? [yield* readReturn(input, parentID, next.report)]
            : []
        for (const row of rows) {
          if (!row) continue
          if ("unverified" in row) {
            next.output.push({ execution: true, incomplete: true, text: row.text, tools: [], student: [] })
            continue
          }
          if (next.path.includes(row.childSessionID)) continue
          const children: ReturnedEvidence[] = []
          const proof = row.assistantMessageID && input.steps.forAnswer(row.childSessionID, row.assistantMessageID)
          // A final step can see only a suffix after compaction. It can add obligations, never remove them.
          const nested = new Map<SessionMessage.ID, ReportInput>(
            row.history.reports.map((report) => [report.id, report]),
          )
          if (proof && (yield* proof.current)) {
            for (const report of proof.reports) nested.set(report.id, report)
          }
          next.output.push({
            execution: !!next.call,
            text: row.text,
            tools: [...row.history.sources, ...row.history.prompts],
            student: row.history.student,
            incomplete: row.history.incomplete,
            media: row.history.media,
            returned: children,
            expected: nested.size,
          })
          const path = [...next.path, row.childSessionID]
          for (const report of nested.values()) pending.push({ report, path, output: children })
          for (const call of row.history.executions) pending.push({ call, path, output: children })
        }
      }
      return returned
    }),
  )
})

const executionPrompts = Effect.fnUntraced(function* (db: Reader["db"], parentID: Session.ID) {
  // Admissions survive deletion. Starting from live children would make a missing source
  // indistinguishable from a script that never called agent().
  const launch = alias(SessionMessageTable, "launch")
  const prompts = yield* db
    .select({
      admission: SessionAdmissionTable.sequence,
      launch: launch.id,
      pending: SessionInboxTable.id,
      child: SessionTable.id,
      delegation: SessionAdmissionTable.delegation,
      seq: SessionMessageTable.seq,
    })
    .from(SessionAdmissionTable)
    .leftJoin(launch, eq(launch.id, sql`json_extract(${SessionAdmissionTable.delegation}, '$.assistantMessageID')`))
    .leftJoin(
      SessionInboxTable,
      and(
        eq(SessionInboxTable.id, SessionAdmissionTable.message_id),
        eq(SessionInboxTable.admission_seq, SessionAdmissionTable.sequence),
      ),
    )
    .leftJoin(
      SessionTable,
      and(
        eq(SessionTable.id, SessionAdmissionTable.session_id),
        eq(SessionTable.parent_id, parentID),
        eq(SessionTable.source_session_id, parentID),
      ),
    )
    .leftJoin(
      SessionMessageTable,
      and(
        eq(SessionMessageTable.session_id, SessionTable.id),
        eq(SessionMessageTable.admission_seq, SessionAdmissionTable.sequence),
        eq(SessionMessageTable.type, "user"),
      ),
    )
    .where(
      and(
        eq(SessionAdmissionTable.origin, "agent"),
        isNotNull(SessionAdmissionTable.delegation),
        sql`json_extract(${SessionAdmissionTable.delegation}, '$.parentSessionID') = ${parentID}`,
      ),
    )
    .all()
  return {
    sequences: new Set(prompts.map((prompt) => prompt.delegation?.parentSeq)),
    calls: Map.groupBy(prompts, (prompt): string | undefined => prompt.delegation?.toolCallID),
    jobs: Map.groupBy(prompts, (prompt) => prompt.delegation?.jobID),
    // Only admissions survive child deletion and metadata replacement. Old records
    // contain just the parent, assistant and call IDs.
    legacy: prompts.filter(
      (prompt) =>
        !prompt.launch &&
        prompt.delegation?.jobID === undefined &&
        prompt.delegation?.parentSeq === undefined &&
        prompt.delegation?.answerID === undefined &&
        prompt.delegation?.watermarks === undefined,
    ),
  }
})

type ExecutionPrompts = Map<Session.ID, Effect.Success<ReturnType<typeof executionPrompts>>>
type ExecutionPrompt = Effect.Success<ReturnType<typeof executionPrompts>>["legacy"][number]

const promptsFor = Effect.fnUntraced(function* (db: Reader["db"], sessionID: Session.ID, cache: ExecutionPrompts) {
  const cached = cache.get(sessionID)
  if (cached) return cached
  const prompts = yield* executionPrompts(db, sessionID)
  cache.set(sessionID, prompts)
  return prompts
})

// A session may contain both inline and split messages after a part_rows configuration change.
const backgroundTool = Effect.fnUntraced(function* (db: Reader["db"], sessionID: Session.ID, jobID: string) {
  const split = yield* db
    .select({ messageID: SessionPartTable.message_id, callID: SessionPartTable.call_id })
    .from(SessionPartTable)
    .where(
      and(
        eq(SessionPartTable.session_id, sessionID),
        eq(SessionPartTable.type, "tool"),
        sql`json_extract(${SessionPartTable.data}, '$.name') = 'execute'`,
        sql`json_extract(${SessionPartTable.data}, '$.state.metadata.jobID') = ${jobID}`,
      ),
    )
    .get()
  if (split) return split
  return yield* db
    .select({ messageID: SessionMessageTable.id, callID: sql<string>`json_extract(part.value, '$.id')` })
    .from(SessionMessageTable)
    .innerJoin(sql`json_each(${SessionMessageTable.data}, '$.content') as part`, sql`true`)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        eq(SessionMessageTable.type, "assistant"),
        sql`json_extract(part.value, '$.type') = 'tool'`,
        sql`json_extract(part.value, '$.name') = 'execute'`,
        sql`json_extract(part.value, '$.state.metadata.jobID') = ${jobID}`,
      ),
    )
    .get()
})

const readExecutions = Effect.fnUntraced(function* (
  input: Reader,
  sessionID: Session.ID,
  call: Execution,
  cache: ExecutionPrompts,
) {
  const db = input.db
  const tool = "jobID" in call ? yield* backgroundTool(db, sessionID, call.jobID) : call
  const owner = tool && (yield* executionOwner(db, cache, sessionID, tool.callID, tool.messageID))
  // Forks retain the original notice admission even after the launching script was reverted.
  const notice =
    !tool && "jobID" in call
      ? yield* db
          .select({
            owner: SessionAdmissionTable.session_id,
            sequence: SessionAdmissionTable.sequence,
            launch: sql<string | null>`json_extract(${SessionMessageTable.data}, '$.metadata.assistantMessageID')`,
          })
          .from(SessionMessageTable)
          .innerJoin(SessionAdmissionTable, eq(SessionMessageTable.admission_seq, SessionAdmissionTable.sequence))
          .where(
            and(
              eq(SessionMessageTable.session_id, sessionID),
              eq(SessionMessageTable.type, "synthetic"),
              eq(SessionAdmissionTable.origin, "automation"),
              sql`json_extract(${SessionMessageTable.data}, '$.metadata.jobID') = ${call.jobID}`,
            ),
          )
          .get()
      : undefined
  const parentID = owner?.sessionID ?? notice?.owner ?? sessionID
  const prompts = yield* promptsFor(db, parentID, cache)
  const exact = tool?.callID
    ? prompts.calls.get(tool.callID)
    : "jobID" in call
      ? prompts.jobs.get(call.jobID)
      : undefined
  // A new notice identifies its launch even after a revert. Only old notices can
  // require checking multiple earlier delegations from the same owner.
  const candidates =
    exact ??
    (notice &&
      prompts.legacy.filter(
        (prompt) =>
          prompt.admission < notice.sequence &&
          (!notice.launch || prompt.delegation?.assistantMessageID === notice.launch),
      ))
  // Only a recorded delegation creates a child provenance obligation. A plain script
  // still contributes its own visible output when the originating message is gone.
  if (!candidates && !owner?.possible.length) return []
  const unverified = { unverified: true, text: call.text }
  const results = []
  const linked = (candidates ?? []).filter((prompt) => {
    // Older admissions and agents started after a revert lack the launch sequence.
    // The original session and copied tool call ID still identify candidate children.
    if (!owner) return true
    if (owner.messageID !== undefined) return prompt.delegation?.assistantMessageID === owner.messageID
    return prompt.delegation?.parentSeq !== undefined ? prompt.delegation.parentSeq === owner.seq : !prompt.launch
  })
  for (const prompt of [...linked, ...(owner?.possible ?? [])]) {
    const proof = prompt.delegation
    if (!proof || prompt.pending) continue
    if (!prompt.child || prompt.seq === null) {
      results.push(unverified)
      continue
    }
    const answer =
      proof.answerID &&
      (yield* db
        .select({ seq: SessionMessageTable.seq })
        .from(SessionMessageTable)
        .where(
          and(
            eq(SessionMessageTable.id, proof.answerID),
            eq(SessionMessageTable.session_id, prompt.child),
            eq(SessionMessageTable.type, "assistant"),
          ),
        )
        .get())
    const binding = yield* JolliSessionBinding.read(input.store, prompt.child)
    const history = yield* historyEvidence(db, prompt.child, answer?.seq ?? Number.MAX_SAFE_INTEGER)
    const valid =
      binding.type === "course" &&
      binding.selection.courseId === input.course.courseId &&
      binding.selection.assistantId === input.course.assistantId &&
      (!proof.answerID || (answer && answer.seq > prompt.seq))
    results.push({
      childSessionID: prompt.child,
      assistantMessageID: proof.answerID,
      text: call.text,
      history: { ...history, incomplete: history.incomplete || !valid },
    })
  }
  return results
})

/** Copied assistant IDs encode the original sequence. New admissions also retain it across reverts. */
const executionOwner = Effect.fnUntraced(function* (
  db: Reader["db"],
  cache: ExecutionPrompts,
  sessionID: Session.ID,
  callID: string | null,
  messageID: string | undefined,
  copiedSeq?: number,
  possible: ReadonlyArray<ExecutionPrompt> = [],
): Effect.fn.Return<
  { sessionID: Session.ID; messageID?: string; seq?: number; possible: ReadonlyArray<ExecutionPrompt> },
  Error
> {
  const fork = yield* db
    .select({ source: SessionTable.source_session_id, prefix: SessionTable.fork_message_prefix })
    .from(SessionTable)
    .where(and(eq(SessionTable.id, sessionID), eq(SessionTable.fork_session_id, SessionTable.source_session_id)))
    .get()
  if (!fork?.source || !fork.prefix || (messageID && !messageID.startsWith(fork.prefix)))
    return { sessionID, messageID, seq: copiedSeq, possible }
  const seq = messageID ? Number(messageID.slice(fork.prefix.length)) : copiedSeq
  if (seq === undefined) return { sessionID, possible }
  // A fork preserves sequence numbers. Even if an intermediate copy was reverted,
  // it may have native delegations of its own at this sequence.
  const local = messageID ? undefined : yield* promptsFor(db, sessionID, cache)
  if (local?.sequences.has(seq)) return { sessionID, seq, possible }
  // Older delegations lack the sequence, and providers can reuse a call ID. A match here is one more
  // possible source, never a reason to stop before the original session.
  const legacy = ((callID && local?.calls.get(callID)) || []).filter(
    (prompt) => !prompt.launch && prompt.delegation?.parentSeq === undefined,
  )
  const original = yield* db
    .select({ id: SessionMessageTable.id })
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, fork.source),
        eq(SessionMessageTable.seq, seq),
        eq(SessionMessageTable.type, "assistant"),
      ),
    )
    .get()
  return yield* executionOwner(db, cache, fork.source, callID, original?.id, seq, [...possible, ...legacy])
})

const readReturn = Effect.fnUntraced(function* (input: Reader, parentID: Session.ID, sent: ReportInput) {
  const db = input.db
  const recorded = yield* db
    .select({ report: SessionAdmissionTable.report, owner: SessionAdmissionTable.session_id })
    .from(SessionMessageTable)
    .innerJoin(SessionAdmissionTable, eq(SessionMessageTable.admission_seq, SessionAdmissionTable.sequence))
    .where(
      and(
        eq(SessionMessageTable.id, sent.id),
        eq(SessionMessageTable.session_id, parentID),
        eq(SessionMessageTable.type, "synthetic"),
        eq(SessionAdmissionTable.sequence, sent.sequence),
        eq(SessionAdmissionTable.origin, "agent"),
      ),
    )
    .get()
  // A fork copies the report and admission sequence. The child still belongs to the original recipient.
  if (!recorded?.report) return
  const report = recorded.report
  const result = recorded.report.result
  const child = yield* db
    .select({ id: SessionTable.id })
    .from(SessionTable)
    .where(
      and(
        eq(SessionTable.id, report.childSessionID),
        eq(SessionTable.parent_id, recorded.owner),
        eq(SessionTable.source_session_id, recorded.owner),
      ),
    )
    .get()
  if (!child) return
  const childBinding = yield* JolliSessionBinding.read(input.store, child.id)
  if (
    childBinding.type !== "course" ||
    childBinding.selection.courseId !== input.course.courseId ||
    childBinding.selection.assistantId !== input.course.assistantId
  )
    return
  const delivered = yield* input.store.messageWithRefs(sent.id)
  if (
    delivered?.message.type !== "synthetic" ||
    delivered.message.description === undefined ||
    jolliInputTextHash(delivered.message.text) !== sent.hash
  )
    return

  if (!result) {
    // Empty completions, failed, cancelled and still-running notices have no final answer ID. Only a native notice
    // with the original text and child link may use its delivery-time history.
    const text = delivered.message.text
    const notice = ["error", "cancelled", "running"].some((state) =>
      text.startsWith('<background-result kind="subagent" sessionID="' + child.id + '" state="' + state + '" '),
    )
    if (
      !notice &&
      text !==
        SubagentCompletion.render(child.id, "completed", delivered.message.description, SubagentCompletion.NO_TEXT)
    )
      return
    const history = yield* historyEvidence(
      db,
      child.id,
      report.through === undefined ? Number.MAX_SAFE_INTEGER : report.through + 1,
    )
    return { childSessionID: child.id, assistantMessageID: undefined, text, history }
  }
  const final = yield* db
    .select({ seq: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.id, result.assistantMessageID), eq(SessionMessageTable.session_id, child.id)))
    .get()
  if (!final || final.seq <= result.afterSeq) return
  // A restart or background wake starts a new execution without repeating the delegated prompt.
  const delegated = yield* SessionAdmission.delegations(db, child.id, final.seq)
  if (!delegated.some((item) => item.proof.parentSessionID === recorded.owner)) return
  const answer = (yield* input.store.messageWithRefs(result.assistantMessageID))?.message
  if (
    answer?.type !== "assistant" ||
    answer.id !== result.assistantMessageID ||
    answer.error ||
    answer.time.completed === undefined
  )
    return
  if (
    SubagentCompletion.render(child.id, "completed", delivered.message.description, SubagentCompletion.text(answer)) !==
    delivered.message.text
  )
    return

  const history = yield* historyEvidence(db, child.id, final.seq)
  return {
    childSessionID: child.id,
    assistantMessageID: answer.id,
    text: delivered.message.text,
    history,
  }
})
