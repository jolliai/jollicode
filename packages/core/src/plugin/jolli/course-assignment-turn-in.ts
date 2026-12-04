export * as JolliCourseAssignmentTurnIn from "./course-assignment-turn-in.js"

import { assignmentGroupLines, turnInBlocker, turnInLines } from "@opencode/jolli/assignment"
import type { StudentAssignment } from "@opencode/jolli/gateway-wire"
import { parseOrgScopedId, sameOrg } from "@opencode/jolli/org-scoped-id"
import type { Jolli } from "@opencode/schema/jolli"
import { Clock, Effect } from "effect"
import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { KeyedMutex } from "../../effect/keyed-mutex.js"
import type { AccountIdentity } from "./gateway-auth.js"

export type Selection = { readonly courseId: string; readonly assignmentId: string }
export type Reply = Selection & { readonly confirmationID: string; readonly decision: "confirm" | "reject" }
export type Read = {
  readonly identity: AccountIdentity
  readonly assignment: StudentAssignment
  readonly projected: Jolli.Assignment
}

export function target(input: Selection) {
  const course = parseOrgScopedId(input.courseId)
  const assignment = parseOrgScopedId(input.assignmentId)
  if (!course || !assignment || !sameOrg(course.org, assignment.org)) return
  return { org: course.org, courseId: course.id, assignmentId: assignment.id }
}

const reopen = "请重新打开作业，核对当前状态后再确认送审。"
const blocked = (message: string) => ({ status: "blocked" as const, message })

function receipt(assignment: StudentAssignment): typeof Jolli.CourseTurnInReceipt.Type | undefined {
  const turnedInAt = assignment.progress.turnedInAt
  if (turnedInAt)
    return { status: "submitted", turnedInAt, ...(assignment.group ? { groupName: assignment.group.name } : {}) }
}

function snapshot(read: Read) {
  return {
    lines: [
      ...turnInLines(read.projected),
      ...(read.assignment.group ? assignmentGroupLines(read.assignment.group) : []),
    ],
    groupID: read.assignment.group?.id,
    memberIDs: read.assignment.group?.members.map((member) => member.id).toSorted((left, right) => left - right),
    dueAt: read.assignment.dueAt,
    stopAtDue: read.assignment.stopAtDue,
    // Attempt activity may change while the student reads. Only the work being sent for review belongs in the confirmation.
    tasks: read.assignment.parts.map((part) => [part.id, part.owed, part.optional, part.submission]),
  }
}

export const make = Effect.fn("JolliCourseAssignmentTurnIn.make")(function* (options: {
  readonly enabled: Effect.Effect<boolean>
  readonly read: (selection: Selection) => Effect.Effect<Read | undefined>
  readonly isCurrent: (identity: AccountIdentity) => Effect.Effect<boolean>
  readonly send: (selection: Selection, read: Read) => Effect.Effect<StudentAssignment | undefined>
}) {
  const locks = yield* KeyedMutex.make<string>()
  const pending = new Map<
    string,
    {
      id: string
      identity: AccountIdentity
      snapshot: ReturnType<typeof snapshot>
      expiresAt: number
    }
  >()
  const keyOf = (selection: Selection) => JSON.stringify([selection.courseId, selection.assignmentId])
  const description = (read: Read) =>
    turnInBlocker(read.projected) ??
    (read.assignment.group && !read.assignment.group.checksTurnInMembers
      ? "当前课程服务不支持核验小组成员，请在网页送审。"
      : !read.projected.readyToTurnIn
        ? "该作业当前不接受送审。"
        : undefined)

  return {
    status: Effect.fn("JolliCourseAssignmentTurnIn.status")(function* (
      selection: Selection,
      read: Read,
    ): Effect.fn.Return<typeof Jolli.CourseTurnInStatus.Type> {
      const key = keyOf(selection)
      pending.delete(key)
      const previous = receipt(read.assignment)
      if (previous) return previous
      const reason = description(read)
      if (reason) return blocked(reason)
      const now = yield* Clock.currentTimeMillis
      for (const [key, confirmation] of pending) if (confirmation.expiresAt <= now) pending.delete(key)
      if (pending.size >= 64) {
        const oldest = pending.keys().next()
        if (!oldest.done) pending.delete(oldest.value)
      }
      const state = {
        id: randomUUID(),
        identity: read.identity,
        snapshot: snapshot(read),
        expiresAt: now + 10 * 60 * 1000,
      }
      pending.set(key, state)
      return { status: "ready", confirmationID: state.id, lines: state.snapshot.lines }
    }),
    reply: Effect.fn("JolliCourseAssignmentTurnIn.reply")(function* (
      input: Reply,
    ): Effect.fn.Return<typeof Jolli.CourseTurnInAnswer.Type> {
      if (!(yield* options.enabled)) return blocked("请在本机可信交互会话中确认作业送审。")
      const key = keyOf(input)
      return yield* locks.withLock(key)(
        Effect.gen(function* () {
          const confirmation = pending.get(key)
          if (!confirmation || confirmation.id !== input.confirmationID) return blocked(reopen)
          pending.delete(key)
          if (input.decision === "reject") return { status: "rejected" } as const
          if (confirmation.expiresAt <= (yield* Clock.currentTimeMillis)) return blocked(reopen)
          const current = yield* options.read(input)
          if (!current || !(yield* options.isCurrent(confirmation.identity))) return blocked(reopen)
          const previous = receipt(current.assignment)
          if (previous && confirmation.snapshot.groupID === current.assignment.group?.id) return previous
          const reason = description(current)
          if (reason) return blocked(reason)
          if (!isDeepStrictEqual(snapshot(current), confirmation.snapshot) || !(yield* options.enabled))
            return blocked(reopen)

          const result = yield* options.send(input, current)
          if (result) {
            const submitted = receipt(result)
            if (submitted) return submitted
          }
          // A lost reply may have committed. Only re-read the receipt.
          const after = yield* options.read(input)
          if (
            !after ||
            confirmation.snapshot.groupID !== after.assignment.group?.id ||
            !(yield* options.isCurrent(confirmation.identity))
          )
            return blocked(reopen)
          return (
            receipt(after.assignment) ??
            blocked(description(after) ?? "无法确认作业是否已送审。请重新打开作业核对回执。")
          )
        }),
      )
    }),
  }
})
