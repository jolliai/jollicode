export * as JolliCourseSourceEvidence from "./course-source-evidence.js"

import type { LLMRequest } from "@opencode/ai/effect"
import { JolliSources } from "@opencode/jolli/sources"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import { Tool } from "@opencode/schema/tool"
import { Hash } from "@opencode/util/hash"
import { and, asc, desc, eq, gt, inArray, lt } from "drizzle-orm"
import { Effect } from "effect"
import type { Database } from "../../database/database.js"
import { SessionAdmission } from "../../session/admission.js"
import { SessionHistory } from "../../session/history.js"
import { SessionMessageTable } from "../../session/sql.js"
import { projectedMessageBytes } from "./course-egress-history.js"
import { JolliCourseToolEvidence } from "./course-tool-evidence.js"
import type { JolliCourseToolReturns } from "./course-tool-returns.js"

/** Read only the settled part of this student turn hidden by ordinary compaction. */
export const beforeCheckpoint = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  sessionID: Session.ID,
  turnID: SessionMessage.ID,
  sequence: number,
  checkpointID: SessionMessage.ID,
  overflowAfter?: number,
) {
  return yield* db.transaction(() =>
    Effect.gen(function* () {
      const turn = yield* SessionAdmission.interactiveMessage(db, sessionID, turnID)
      const checkpoint = yield* SessionHistory.completedCheckpointSeq(db, sessionID, checkpointID)
      if (!turn || turn.sequence !== sequence || !checkpoint) return []
      const lower = Math.max(turn.projectedAt, overflowAfter ?? 0)
      if (lower >= checkpoint.seq) return []
      const window = yield* db
        .select({ id: SessionMessageTable.id, bytes: projectedMessageBytes })
        .from(SessionMessageTable)
        .where(
          and(
            eq(SessionMessageTable.session_id, sessionID),
            eq(SessionMessageTable.type, "assistant"),
            gt(SessionMessageTable.seq, lower),
            lt(SessionMessageTable.seq, checkpoint.seq),
          ),
        )
        .orderBy(desc(SessionMessageTable.seq))
        .limit(64)
        .all()
      const ids: SessionMessage.ID[] = []
      let remaining = 32 * 1024
      for (const row of window) {
        if (row.bytes > remaining) break
        remaining -= row.bytes
        ids.push(row.id)
      }
      if (ids.length === 0) return []
      const rows = yield* db
        .select()
        .from(SessionMessageTable)
        .where(inArray(SessionMessageTable.id, ids))
        .orderBy(asc(SessionMessageTable.seq))
        .all()
      const messages = yield* SessionHistory.decodeMessageRowsWithRefs(db, rows)
      return messages.filter(
        (message): message is SessionMessage.Assistant =>
          message.type === "assistant" && !message.error && message.time.completed !== undefined,
      )
    }),
  )
})

export function collect(input: {
  readonly turnID: string
  readonly checkpointID?: SessionMessage.ID
  readonly history: ReadonlyArray<SessionMessage.Info>
  readonly request: LLMRequest
  readonly final: SessionMessage.Assistant
  readonly compacted?: ReadonlyArray<SessionMessage.Assistant>
}) {
  const user = input.history.findLastIndex((message) => message.type === "user" && message.id === input.turnID)
  const start = input.request.messages.findLastIndex(
    (message) => message.role === "user" && message.id === input.turnID,
  )
  const checkpoint = input.history[0]
  const resumed =
    user < 0 &&
    start < 0 &&
    input.checkpointID !== undefined &&
    checkpoint?.id === input.checkpointID &&
    checkpoint.type === "compaction" &&
    checkpoint.status === "completed"
  if ((!resumed && (user < 0 || start < 0)) || input.final.error || input.final.time.completed === undefined) return
  if (input.final.finish !== "stop" && input.final.finish !== "tool-calls") return

  const seen = input.request.messages.slice(start + 1)
  const assistantIDs = new Set(seen.filter((message) => message.role === "assistant").map((message) => message.id))
  const results = new Map(
    seen.flatMap((message) =>
      message.content.flatMap((part) => {
        if (part.type !== "tool-result") return []
        const texts =
          part.result.type === "text" && typeof part.result.value === "string"
            ? [part.result.value]
            : part.result.type === "content"
              ? part.result.value.filter((item) => item.type === "text").map((item) => item.text)
              : []
        return texts.length > 0 ? [[part.id, { name: part.name, texts }] as const] : []
      }),
    ),
  )
  const prior = input.history
    .slice(resumed ? 1 : user + 1)
    .filter(
      (message): message is SessionMessage.Assistant =>
        message.type === "assistant" && message.time.completed !== undefined && assistantIDs.has(message.id),
    )
  const compacted = resumed ? (input.compacted ?? []) : []
  const answers = [...compacted, ...prior.filter((message) => !message.error), input.final].flatMap((message) =>
    message.content.flatMap((part, index) =>
      part.type === "text" && part.native?.phase !== "commentary" && part.text.trim()
        ? [{ part, index, messageID: message.id }]
        : [],
    ),
  )
  const target = answers.at(-1)
  if (!target) return
  const calls: JolliCourseToolReturns.Call[] = []
  const compactedIDs = new Set(compacted.map((message) => message.id))
  const evidence = [...compacted, ...prior].flatMap((message) =>
    message.content.flatMap((part): JolliSources.TurnPart[] => {
      if (part.type !== "tool" || part.state.status !== "completed") return []
      const result = results.get(part.id)
      const first = part.state.content.find((item) => item.type === "text")
      if (!first) return []
      if (!compactedIDs.has(message.id) && (!result || result.name !== part.name || !result.texts.includes(first.text)))
        return []
      if (part.name === "execute")
        calls.push({ messageID: message.id, id: Tool.CallID.make(part.id), hash: Hash.sha256(first.text) })
      return toolEvidence(part)
    }),
  )
  // A finished step with its own answer and no evidence can settle as an empty list.
  if (
    evidence.length === 0 &&
    calls.length === 0 &&
    (input.final.finish !== "stop" || target.messageID !== input.final.id)
  )
    return
  return {
    messageID: target.messageID,
    part: target.index,
    text: target.part.text,
    answer: JolliSources.turnAnswer(answers.map((answer) => answer.part)),
    evidence,
    calls,
  }
}

export function toolEvidence(part: SessionMessage.AssistantTool): JolliSources.TurnPart[] {
  if (part.state.status !== "completed") return []
  const first = part.state.content.find((item) => item.type === "text")
  if (!first) return []
  if (!JolliSources.isEvidenceTool(part.name) && !JolliSources.WEB_TOOLS.some((name) => name === part.name)) return []
  return [
    {
      type: "tool",
      tool: part.name,
      state: {
        status: "completed",
        input: part.state.input,
        output: first.text,
        metadata: {
          evidence: JolliCourseToolEvidence.read(part) ?? JolliSources.evidenceOf(part.name, { content: [first] }),
        },
      },
    },
  ]
}
