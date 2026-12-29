export * as JolliCourseAssignmentTurnIn from "./course-assignment-turn-in.js"

import {
  assignmentGroupLines,
  isAgentPart,
  isRequired,
  turnInBlocker,
  turnInHandIn,
  turnInLines,
} from "@opencode/jolli/assignment"
import type { StudentAssignment } from "@opencode/jolli/gateway-wire"
import { groupReadyLines, groupReadyOf, READY_UNKNOWN, readyMessage, readyUnknown } from "@opencode/jolli/group-ready"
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
  /** The signed-in member, at group work; undefined when they couldn't be read. */
  readonly viewerId?: number
  /** The session the student asks the assistant to turn it in from; none in the assignments dialog. */
  readonly askedFrom?: string
}

export function target(input: Selection) {
  const course = parseOrgScopedId(input.courseId)
  const assignment = parseOrgScopedId(input.assignmentId)
  if (!course || !assignment || !sameOrg(course.org, assignment.org)) return
  return { org: course.org, courseId: course.id, assignmentId: assignment.id }
}

// JOLLI: shown as is in the assignments dialog and the TUI, in English like the course's other permission messages.
const DIALOG = {
  reopen: "Open the assignment again, check where it stands, then confirm the turn-in.",
  check: "Open the assignment again to see where it stands.",
}
const blocked = (message: string) => ({ status: "blocked" as const, message })

function receipt(assignment: StudentAssignment): typeof Jolli.CourseTurnInReceipt.Type | undefined {
  const turnedInAt = assignment.progress.turnedInAt
  if (turnedInAt)
    return { status: "submitted", turnedInAt, ...(assignment.group ? { groupName: assignment.group.name } : {}) }
}

/** The student has said their group's work is ready and others haven't, while it can still be turned in. */
function waiting(read: Read): { status: "waiting"; message: string } | undefined {
  const ready = groupReadyOf(read.assignment.group, read.viewerId)
  if (!read.projected.readyToTurnIn || !ready?.said || ready.waitingOn.length === 0) return undefined
  return {
    status: "waiting",
    message: `${readyMessage(read.assignment.title, ready.waitingOn)} You can take that back on the web until then.`,
  }
}

/** Whether the turn-in turns the work in; false when it only says the student is ready, which submits nothing. */
export function turnsIn(read: Read) {
  return !groupReadyOf(read.assignment.group, read.viewerId)?.waitingOn.length
}

function linesOf(read: Read) {
  const group = read.assignment.group
  return [
    ...turnInLines(read.projected, group !== undefined, undefined, turnsIn(read), read.askedFrom),
    ...(group ? assignmentGroupLines(group) : []),
  ]
}

/** Who is ready, beside the confirmation's own lines: another member saying so changes nothing the student agreed to. */
function readyLines(read: Read) {
  const ready = groupReadyOf(read.assignment.group, read.viewerId)
  if (!read.assignment.group || !ready) return []
  return groupReadyLines(
    read.assignment.group,
    ready,
    everyChatTasks(read).map((task) => task.title),
  )
}

/** The tasks still to submit whose chats all go in once the last member turns the work in. */
function everyChatTasks(read: Read) {
  return read.projected.tasks.filter((task) => task.everyChat && isRequired(task) && !task.handedInAt)
}

function snapshot(read: Read) {
  const agreed = {
    turnsIn: turnsIn(read),
    groupID: read.assignment.group?.id,
    memberIDs: read.assignment.group?.members.map((member) => member.id).toSorted((left, right) => left - right),
    dueAt: read.assignment.dueAt,
    stopAtDue: read.assignment.stopAtDue,
  }
  // The student's word alone submits nothing, so the group's work may go on while they read: a classmate's submit or new
  // chat changes nothing they agreed to.
  if (!agreed.turnsIn) return { ...agreed, everyChat: everyChatTasks(read).map((task) => task.partId) }
  return {
    ...agreed,
    lines: linesOf({ ...read, projected: settled(read.projected) }),
    // Attempt activity may change while the student reads. Only the work being sent for review belongs in the confirmation.
    tasks: read.assignment.parts.map((part) => [
      part.id,
      part.owed,
      part.optional,
      submissionOf(part.submission),
      // The chats a task that takes several is submitted with by this turn-in: handed in again, or one more handed in,
      // the student reviews it again.
      isAgentPart(part) ? cutsOf(part.handedInChats) : undefined,
      // At one that takes every chat, which go in, not where each ends: one in use moves by the second, and each goes in
      // up to where the confirmation showed it.
      isAgentPart(part) ? part.chatsToSubmit?.map((chat) => chat.attemptId) : undefined,
    ]),
  }
}

/**
 * Whether a confirmation still says what it would now. One for the student's word alone does while it names every task
 * their chats go in with: a classmate may have submitted one since, but a task it doesn't name would take chats they
 * were never told of.
 */
function stillStands(confirmed: ReturnType<typeof snapshot>, current: ReturnType<typeof snapshot>) {
  if (!("everyChat" in confirmed) || !("everyChat" in current)) return isDeepStrictEqual(confirmed, current)
  return (
    current.everyChat.every((partID) => confirmed.everyChat.includes(partID)) &&
    isDeepStrictEqual({ ...confirmed, everyChat: [] }, { ...current, everyChat: [] })
  )
}

/**
 * What the lines say of a chat that moves as anyone writes on in it, and of the chats that aren't handed in, left out: a
 * turn-in submits none of it.
 */
function settled(assignment: Jolli.Assignment): Jolli.Assignment {
  return {
    ...assignment,
    tasks: assignment.tasks.map((task) =>
      task.handedInChats
        ? {
            ...task,
            handedInChats: task.handedInChats.map((chat) => ({ ...chat, title: null, newerMessages: null })),
            chatsToSubmit: task.chatsToSubmit?.map((chat) => ({
              ...chat,
              title: null,
              messageCount: null,
              lastActivityAt: null,
              project: undefined,
            })),
            chatsLeftOut: undefined,
          }
        : task,
    ),
  }
}

type HandIn = ReturnType<typeof turnInHandIn>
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
  readonly send: (selection: Selection, read: Read, handIn: HandIn) => Effect.Effect<StudentAssignment | undefined>
  /**
   * Where to go from here, in the dialog's own words when left out: `reopen` once a confirmation no longer stands, before
   * anything is sent; `check` after a send whose outcome couldn't be read.
   */
  readonly words?: { readonly reopen: string; readonly check: string }
}) {
  const words = options.words ?? DIALOG
  const locks = yield* KeyedMutex.make<string>()
  const pending = new Map<
    string,
    {
      // Each confirmation handed out for this state, by its id, with the chats as its own lines showed them.
      shown: ReadonlyMap<string, HandIn>
      identity: AccountIdentity
      snapshot: ReturnType<typeof snapshot>
      expiresAt: number
    }
  >()
  const keyOf = (selection: Selection) => JSON.stringify([selection.courseId, selection.assignmentId])
  const description = (read: Read) =>
    (readyUnknown(read.assignment.group, read.viewerId) ? READY_UNKNOWN : undefined) ??
    (turnsIn(read) ? turnInBlocker(read.projected) : undefined) ??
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
      const previous = receipt(read.assignment) ?? waiting(read)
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
      // another account or an expired confirmation gets a new id, so the student reviews it again. A chat that only went
      // on gets one too, beside those already shown, which still turn in what they showed.
      // The assistant asks once for each approval, which the student may have declined before: that is no poll, and the
      // approval it opens now gets the whole ten minutes.
      const kept =
        existing &&
        existing.expiresAt > now &&
        isDeepStrictEqual(existing.identity, read.identity) &&
        stillStands(existing.snapshot, current)
      const shown = new Map(kept ? existing.shown : [])
      const handIn = turnsIn(read) ? turnInHandIn(read.projected) : []
      const id = Array.from(shown).find(([, chats]) => isDeepStrictEqual(chats, handIn))?.[0] ?? randomUUID()
      pending.set(key, {
        shown: shown.set(id, handIn),
        identity: read.identity,
        snapshot: current,
        expiresAt: kept && read.askedFrom === undefined ? existing.expiresAt : now + 10 * 60 * 1000,
      })
      // Whether this turns the work in or only says the student is ready comes first after the title: a long list scrolls.
      const [title, ...rest] = linesOf(read)
      return { status: "ready", confirmationID: id, lines: [title, ...readyLines(read), ...rest] }
    }),
    reply: Effect.fn("JolliCourseAssignmentTurnIn.reply")(function* (
      input: Reply,
    ): Effect.fn.Return<typeof Jolli.CourseTurnInAnswer.Type> {
      if (!(yield* options.enabled)) return blocked(`Confirm the turn-in in ${Brand.name} on this computer.`)
      const key = keyOf(input)
      return yield* locks.withLock(key)(
        Effect.gen(function* () {
          const confirmation = pending.get(key)
          const handIn = confirmation?.shown.get(input.confirmationID)
          if (!confirmation || !handIn) {
            if (input.decision === "reject") return blocked(words.reopen)
            // Confirmed from another window or task session meanwhile, it may be turned in already. Nothing is sent.
            const read = yield* options.read(input)
            return (read && (receipt(read.assignment) ?? waiting(read))) ?? blocked(words.reopen)
          }
          pending.delete(key)
          if (input.decision === "reject") return { status: "rejected" } as const
          if (confirmation.expiresAt <= (yield* Clock.currentTimeMillis)) return blocked(words.reopen)
          const current = yield* options.read(input)
          if (!current || !(yield* options.isCurrent(confirmation.identity))) return blocked(words.reopen)
          const previous = receipt(current.assignment) ?? waiting(current)
          if (previous && confirmation.snapshot.groupID === current.assignment.group?.id) return previous
          const reason = description(current)
          if (reason) return blocked(`Nothing was turned in. ${reason}`)
          if (!stillStands(confirmation.snapshot, snapshot(current)) || !(yield* options.enabled))
            return blocked(words.reopen)

          const result = yield* options.send(input, current, handIn)
          if (result) {
            const submitted = receipt(result) ?? waiting({ ...current, assignment: result })
            if (submitted) return submitted
          }
          const unconfirmed = blocked(
            `Couldn't confirm whether ${confirmation.snapshot.turnsIn ? "the assignment was turned in" : "you were marked as ready"}. ${words.check}`,
          )
          // A lost reply may have committed. Only re-read the receipt.
          const after = yield* options.read(input)
          if (
            !after ||
            confirmation.snapshot.groupID !== after.assignment.group?.id ||
            !(yield* options.isCurrent(confirmation.identity))
          )
            return unconfirmed
          const refused = description(after)
          return receipt(after.assignment) ?? waiting(after) ?? (refused ? blocked(refused) : unconfirmed)
        }),
      )
    }),
  }
})
