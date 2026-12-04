import type { CourseBinding } from "@opencode/jolli/binding"
import type { SessionRequestEnvelope } from "@opencode/plugin/effect/session"
import type { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { and, asc, eq, gt, inArray, lte } from "drizzle-orm"
import { Effect } from "effect"
import type { Database } from "../../database/database.js"
import { SessionAdmission } from "../../session/admission.js"
import { SessionHistory } from "../../session/history.js"
import { SessionAdmissionTable, SessionMessageTable, SessionTable } from "../../session/sql.js"
import type { SessionStore } from "../../session/store.js"
import { SubagentCompletion } from "../../session/subagent-completion.js"
import { jolliInputTextHash } from "./coding-hash.js"
import { isSubagentReport, type Evidence, type ReturnedEvidence } from "./course-egress-evidence.js"
import { projectedMessageBytes, settledToolTexts } from "./course-egress-history.js"
import type { JolliEgressSteps } from "./egress-step.js"
import { JolliSessionBinding } from "./session-binding.js"

const maxReports = 8
const maxRows = 64
const maxBytes = 32 * 1024
const maxDepth = 4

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
  const sent = new Set(texts.filter((text) => text.length <= maxBytes && isSubagentReport(text)))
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
    .slice(-maxReports)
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
    readonly evidence: Evidence
  },
) {
  const reports = reportInputs(input.envelope, input.evidence.sources)
  if (reports.length === 0) return []
  return yield* input.db.transaction(() =>
    Effect.gen(function* () {
      const returned: ReturnedEvidence[] = []
      const pending = reports.toReversed().map((report) => ({
        report,
        path: [input.envelope.session.id],
        output: returned,
      }))
      let remaining = maxBytes
      for (let budget = maxReports; budget > 0 && remaining > 0 && pending.length > 0; budget--) {
        const next = pending.pop()
        if (!next) break
        const parentID = next.path.at(-1)
        if (!parentID) continue
        const row = yield* readReturn(input, parentID, next.report, remaining)
        if (!row) continue
        remaining -= row.bytes
        if (next.path.includes(row.childSessionID)) continue
        const children: ReturnedEvidence[] = []
        next.output.push({ ...row.evidence, returned: children })
        if (next.path.length >= maxDepth || budget === 1 || remaining === 0) continue
        const proof = input.steps.forAnswer(row.childSessionID, row.assistantMessageID)
        if (!proof || !(yield* proof.current)) continue
        const path = [...next.path, row.childSessionID]
        for (const report of proof.reports.toReversed()) {
          if (row.messages.includes(report.id)) pending.push({ report, path, output: children })
        }
      }
      return returned
    }),
  )
})

const readReturn = Effect.fnUntraced(function* (
  input: Reader,
  parentID: Session.ID,
  sent: ReportInput,
  budget: number,
) {
  const db = input.db
  const recorded = yield* db
    .select({ report: SessionAdmissionTable.report })
    .from(SessionMessageTable)
    .innerJoin(SessionAdmissionTable, eq(SessionMessageTable.admission_seq, SessionAdmissionTable.sequence))
    .where(
      and(
        eq(SessionMessageTable.id, sent.id),
        eq(SessionMessageTable.session_id, parentID),
        eq(SessionMessageTable.type, "synthetic"),
        eq(SessionAdmissionTable.session_id, parentID),
        eq(SessionAdmissionTable.sequence, sent.sequence),
        eq(SessionAdmissionTable.origin, "agent"),
      ),
    )
    .get()
  const report = recorded?.report
  if (!report?.result) return
  const child = yield* db
    .select({ id: SessionTable.id })
    .from(SessionTable)
    .where(
      and(
        eq(SessionTable.id, report.childSessionID),
        eq(SessionTable.parent_id, parentID),
        eq(SessionTable.source_session_id, parentID),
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

  const final = yield* db
    .select({ seq: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(
      and(eq(SessionMessageTable.id, report.result.assistantMessageID), eq(SessionMessageTable.session_id, child.id)),
    )
    .get()
  if (!final || final.seq <= report.result.afterSeq) return
  // Check the size in SQLite before reading large tool results or media references into the host.
  const window = yield* db
    .select({
      id: SessionMessageTable.id,
      bytes: projectedMessageBytes,
    })
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, child.id),
        gt(SessionMessageTable.seq, report.result.afterSeq),
        lte(SessionMessageTable.seq, final.seq),
      ),
    )
    .orderBy(asc(SessionMessageTable.seq))
    .limit(maxRows + 1)
    .all()
  const bytes = window.reduce((sum, row) => sum + row.bytes, 0)
  if (window.length === 0 || window.length > maxRows || bytes > budget) return
  const ids = window.map((row) => row.id)
  const delegated = yield* SessionAdmission.delegations(db, child.id)
  if (!delegated.some((item) => item.proof.parentSessionID === parentID && ids.includes(item.messageID))) return
  const rows = yield* db
    .select()
    .from(SessionMessageTable)
    .where(inArray(SessionMessageTable.id, ids))
    .orderBy(asc(SessionMessageTable.seq))
    .all()
  const messages = yield* SessionHistory.decodeMessageRowsWithRefs(db, rows)
  const answer = messages.at(-1)
  if (
    answer?.type !== "assistant" ||
    answer.id !== report.result.assistantMessageID ||
    answer.error ||
    answer.time.completed === undefined
  )
    return
  if (
    SubagentCompletion.render(child.id, "completed", delivered.message.description, SubagentCompletion.text(answer)) !==
    delivered.message.text
  )
    return

  const studentIDs = new Set(
    (yield* db
      .select({ id: SessionMessageTable.id })
      .from(SessionMessageTable)
      .innerJoin(SessionAdmissionTable, eq(SessionMessageTable.admission_seq, SessionAdmissionTable.sequence))
      .where(and(inArray(SessionMessageTable.id, ids), eq(SessionAdmissionTable.origin, "interactive")))
      .all()).map((item) => item.id),
  )
  const tools = messages.slice(0, -1).flatMap(settledToolTexts)
  const student = messages.flatMap((message) =>
    message.type === "user" && studentIDs.has(message.id) ? [message.text] : [],
  )
  return {
    bytes,
    childSessionID: child.id,
    assistantMessageID: answer.id,
    messages: ids,
    evidence: { text: delivered.message.text, tools, student },
  }
})
