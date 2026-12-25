export * as JolliCourseAssignmentTurnIn from "./course-assignment-turn-in.js"

import { assignmentGroupLines, isAgentPart, turnInBlocker, turnInLines } from "@opencode/jolli/assignment"
import type { StudentAssignment } from "@opencode/jolli/gateway-wire"
import { parseOrgScopedId, sameOrg } from "@opencode/jolli/org-scoped-id"
import { Brand } from "@opencode/util/brand"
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

// JOLLI: shown as is in the assignments dialog and the TUI, in English like the course's other permission messages.
const reopen = "Open the assignment again, check where it stands, then confirm the turn-in."
const blocked = (message: string) => ({ status: "blocked" as const, message })

function receipt(assignment: StudentAssignment): typeof Jolli.CourseTurnInReceipt.Type | undefined {
  const turnedInAt = assignment.progress.turnedInAt
  if (turnedInAt)
    return { status: "submitted", turnedInAt, ...(assignment.group ? { groupName: assignment.group.name } : {}) }
}

function linesOf(read: Read) {
  return [
    ...turnInLines(read.projected, read.assignment.group !== undefined),
    ...(read.assignment.group ? assignmentGroupLines(read.assignment.group) : []),
  ]
}

function snapshot(read: Read) {
  return {
    lines: linesOf({ ...read, projected: settled(read.projected) }),
    groupID: read.assignment.group?.id,
    memberIDs: read.assignment.group?.members.map((member) => member.id).toSorted((left, right) => left - right),
    dueAt: read.assignment.dueAt,
    stopAtDue: read.assignment.stopAtDue,
    // Attempt activity may change while the student reads. Only the work being sent for review belongs in the confirmation.
    tasks: read.assignment.parts.map((part) => [
      part.id,
      part.owed,
      part.optional,
      submissionOf(part.submission),
      // The chats a task that takes several is submitted with by this turn-in: handed in again, or one more handed in,
      // the student reviews it again.
      isAgentPart(part) ? cutsOf(part.handedInChats) : undefined,
    ]),
  }
}

/**
 * What the lines say of a chat that moves as the student writes on in it, and of the chats that aren't handed in, left
 * out: a turn-in submits none of it.
 */
function settled(assignment: Jolli.Assignment): Jolli.Assignment {
  return {
    ...assignment,
    tasks: assignment.tasks.map((task) =>
      task.handedInChats
        ? {
            ...task,
            handedInChats: task.handedInChats.map((chat) => ({ ...chat, title: null, newerMessages: null })),
            chatsLeftOut: undefined,
          }
        : task,
    ),
  }
}

type Chats = ReadonlyArray<{ readonly attemptId: number; readonly throughSeq: number }> | undefined

/** Each chat by what a turn-in names it by: which, and where it was handed in. Never how much was written since. */
function cutsOf(chats: Chats) {
  return chats?.map((chat) => [chat.attemptId, chat.throughSeq])
}

/** A submission as the confirmation holds it: its chats by their cuts alone, since what is written after moves. */
function submissionOf(submission: StudentAssignment["parts"][number]["submission"]) {
  if (!submission || !("chats" in submission) || submission.chats === undefined) return submission
  return { ...submission, chats: cutsOf(submission.chats) }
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
      ? "This course can't check your group's members here. Turn the assignment in on the web."
      : !read.projected.readyToTurnIn
        ? "This assignment can't be turned in right now."
        : undefined)

  return {
    status: Effect.fn("JolliCourseAssignmentTurnIn.status")(function* (
      selection: Selection,
      read: Read,
    ): Effect.fn.Return<typeof Jolli.CourseTurnInStatus.Type> {
      const key = keyOf(selection)
      // Replaced in place, never removed first: a confirm running between a removal and the write back would be
      // refused although its confirmation is about to stand again.
      const existing = pending.get(key)
      const previous = receipt(read.assignment)
      if (previous) {
        pending.delete(key)
        return previous
      }
      const reason = description(read)
      if (reason) {
        pending.delete(key)
        return blocked(reason)
      }
      const now = yield* Clock.currentTimeMillis
      Array.from(pending)
        .filter(([other, confirmation]) => other !== key && confirmation.expiresAt <= now)
        .forEach(([other]) => pending.delete(other))
      if (!pending.has(key) && pending.size >= 64) {
        const oldest = pending.keys().next()
        if (!oldest.done) pending.delete(oldest.value)
      }
      const current = snapshot(read)
      // A read of the same state keeps the confirmation already handed out, and its expiry: the task header asks for the
      // tasks every 30 seconds, and another window may too, and a new id each time would refuse the click on the
      // dialog's preview, while a new expiry each time would keep a preview opened hours ago valid. A changed state,
      // another account or an expired confirmation gets a new id, so the student reviews it again.
      const kept =
        existing &&
        existing.expiresAt > now &&
        isDeepStrictEqual(existing.identity, read.identity) &&
        isDeepStrictEqual(existing.snapshot, current)
      const state = {
        id: kept ? existing.id : randomUUID(),
        identity: read.identity,
        snapshot: current,
        expiresAt: kept ? existing.expiresAt : now + 10 * 60 * 1000,
      }
      pending.set(key, state)
      return { status: "ready", confirmationID: state.id, lines: linesOf(read) }
    }),
    reply: Effect.fn("JolliCourseAssignmentTurnIn.reply")(function* (
      input: Reply,
    ): Effect.fn.Return<typeof Jolli.CourseTurnInAnswer.Type> {
      if (!(yield* options.enabled)) return blocked(`Confirm the turn-in in ${Brand.name} on this computer.`)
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
            blocked(
              description(after) ??
                "Couldn't confirm whether the assignment was turned in. Open it again to check for a receipt.",
            )
          )
        }),
      )
    }),
  }
})
