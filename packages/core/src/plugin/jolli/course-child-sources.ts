import type { CourseBinding } from "@opencode/jolli/binding"
import type { JolliSources } from "@opencode/jolli/sources"
import type { Session } from "@opencode/schema/session"
import { Tool } from "@opencode/schema/tool"
import { Hash } from "@opencode/util/hash"
import { and, asc, eq, gt, lte } from "drizzle-orm"
import { Effect } from "effect"
import type { Database } from "../../database/database.js"
import { SessionAdmission } from "../../session/admission.js"
import { SessionHistory } from "../../session/history.js"
import { SessionMessageTable, SessionTable } from "../../session/sql.js"
import type { SessionStore } from "../../session/store.js"
import { projectedMessageBytes } from "./course-egress-history.js"
import { toolEvidence } from "./course-source-evidence.js"
import { JolliCourseToolReturns } from "./course-tool-returns.js"
import type { AccountIdentity } from "./gateway-auth.js"
import { JolliSessionBinding } from "./session-binding.js"

interface Input {
  readonly db: Database.Interface["db"]
  readonly store: Pick<SessionStore.Interface, "get">
  readonly course: CourseBinding
  readonly account: AccountIdentity
}

const maxBytes = 32 * 1024
const maxRows = 64
const maxChildren = 8
const maxDepth = 4

/** A foreground child contributes only through a completed result the caller actually returned. */
export const childSources = Effect.fnUntraced(function* (
  input: Input,
  sessionID: Session.ID,
  calls: ReadonlyArray<JolliCourseToolReturns.Call>,
) {
  if (calls.length === 0) return []
  return yield* input.db.transaction(() =>
    Effect.gen(function* () {
      const evidence: JolliSources.TurnPart[] = []
      const seen = new Set([sessionID])
      const pending = calls.slice(-maxChildren).map((call) => ({ sessionID, call, depth: 1 }))
      let remaining = maxBytes
      let children = maxChildren
      while (pending.length > 0 && remaining > 0 && children > 0) {
        const next = pending.shift()
        if (!next) break
        for (const span of JolliCourseToolReturns.find(next.sessionID, next.call, input.account)) {
          if (children === 0 || remaining === 0) break
          if (seen.has(span.childSessionID)) continue
          children--
          const child = yield* read(input, next.sessionID, next.call, span, remaining)
          if (!child) continue
          seen.add(span.childSessionID)
          remaining -= child.bytes
          for (const message of child.messages) {
            if (message.type !== "assistant" || message.error || message.time.completed === undefined) continue
            for (const part of message.content) {
              if (part.type !== "tool") continue
              evidence.push(...toolEvidence(part))
              if (next.depth >= maxDepth || part.name !== "execute" || part.state.status !== "completed") continue
              const text = part.state.content[0]
              if (text?.type === "text")
                pending.push({
                  sessionID: span.childSessionID,
                  call: { messageID: message.id, id: Tool.CallID.make(part.id), hash: Hash.sha256(text.text) },
                  depth: next.depth + 1,
                })
            }
          }
        }
      }
      return evidence
    }),
  )
})

const read = Effect.fnUntraced(function* (
  input: Input,
  parent: Session.ID,
  call: JolliCourseToolReturns.Call,
  span: JolliCourseToolReturns.Span,
  remaining: number,
) {
  const db = input.db
  const child = yield* db
    .select({ id: SessionTable.id })
    .from(SessionTable)
    .where(
      and(
        eq(SessionTable.id, span.childSessionID),
        eq(SessionTable.parent_id, parent),
        eq(SessionTable.source_session_id, parent),
      ),
    )
    .get()
  if (!child) return
  const binding = yield* JolliSessionBinding.read(input.store, child.id)
  if (
    binding.type !== "course" ||
    binding.selection.courseId !== input.course.courseId ||
    binding.selection.assistantId !== input.course.assistantId
  )
    return
  const delegated = yield* SessionAdmission.delegations(db, child.id)
  if (
    !delegated.some(
      (item) =>
        item.messageID === span.inputID &&
        item.proof.parentSessionID === parent &&
        item.proof.assistantMessageID === call.messageID &&
        item.proof.toolCallID === call.id,
    )
  )
    return
  const range = yield* db
    .select({ seq: SessionMessageTable.seq, id: SessionMessageTable.id })
    .from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.session_id, child.id), eq(SessionMessageTable.id, span.inputID)))
    .get()
  const end = yield* db
    .select({ seq: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.session_id, child.id), eq(SessionMessageTable.id, span.answerID)))
    .get()
  if (!range || !end || end.seq <= range.seq) return
  const where = and(
    eq(SessionMessageTable.session_id, child.id),
    gt(SessionMessageTable.seq, range.seq),
    lte(SessionMessageTable.seq, end.seq),
  )
  const sizes = yield* db
    .select({ bytes: projectedMessageBytes })
    .from(SessionMessageTable)
    .where(where)
    .limit(maxRows + 1)
    .all()
  const bytes = sizes.reduce((sum, row) => sum + row.bytes, 0)
  if (sizes.length === 0 || sizes.length > maxRows || bytes > remaining) return
  const rows = yield* db.select().from(SessionMessageTable).where(where).orderBy(asc(SessionMessageTable.seq)).all()
  const messages = yield* SessionHistory.decodeMessageRowsWithRefs(db, rows)
  const answer = messages.at(-1)
  if (
    answer?.type !== "assistant" ||
    answer.id !== span.answerID ||
    answer.error ||
    answer.time.completed === undefined
  )
    return
  return { bytes, messages }
})
