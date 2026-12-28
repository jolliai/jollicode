import type { Jolli } from "@opencode/schema/jolli"

/** Task completion and permission to keep practicing are independent. Older servers use hand-in rules. */
export function taskActionsOf(assignment: Jolli.Assignment, task: Jolli.AssignmentTask) {
  const participation = task.requiresExplicitSubmit === false
  const blocked = task.workBlocked ?? (!!task.handedInAt && (!participation || assignment.turnedIn))
  const workable = task.place === "jolli_code" && task.owed && !blocked
  // A task that takes several chats takes another beside the one already here, until it is submitted.
  const several = task.chatsHandedIn === "several"
  return {
    canStart: workable && !task.orderWait && !task.local && (participation || !task.handedInAt),
    canContinue: workable && !!task.local,
    canRestart: workable && !task.orderWait && (participation || several) && !!task.local,
    readOnly: !workable,
  }
}

type ChatsTask = Pick<
  Jolli.AssignmentTask,
  | "owed"
  | "optional"
  | "handedInAt"
  | "chatsHandedIn"
  | "handedInChats"
  | "everyChat"
  | "chatsToSubmit"
  | "submitNeedsReflection"
>

/**
 * The chats submitting a task that takes several hands in: those handed in, each as it was then, or at one that takes
 * every chat all of them, each as it stands.
 */
export function chatsToSubmitOf(task: Pick<ChatsTask, "everyChat" | "chatsToSubmit" | "handedInChats">) {
  return (task.everyChat ? task.chatsToSubmit : task.handedInChats) ?? []
}

/**
 * Whether turning the assignment in submits the task with it: a required task that takes several chats, not yet
 * submitted, with a chat to submit. As the gateway's own list of them; an optional one is the student's to submit.
 */
export function submitsWithTurnIn(task: ChatsTask) {
  return (
    task.owed &&
    task.optional !== true &&
    task.handedInAt === null &&
    task.chatsHandedIn === "several" &&
    chatsToSubmitOf(task).length > 0
  )
}

/**
 * How far a submit takes one of the viewer's sessions as shared into the group's chat: all of it while a card of it is
 * live, else up to its latest freeze. A submit freezes every card and a reopen unfreezes none, so a chat goes on past
 * its freeze; shared again, it has a live card beside the frozen one. Undefined when it isn't shared.
 */
export function sharedAs(sessionID: string, cards: Jolli.AssignmentTask["sharedCards"]) {
  const own = (cards ?? []).filter((card) => card.sessionID === sessionID)
  if (own.length === 0) return undefined
  if (own.some((card) => card.state === "live")) return { live: true } as const
  return {
    live: false,
    frozenAt: own
      .flatMap((card) => card.frozenAt ?? [])
      .toSorted()
      .at(-1),
  } as const
}

/**
 * Such a task that asks for a reflection: the reflection is the student's own words, which the gateway checks in the
 * task's own session, so it is submitted from there and never by a turn-in.
 */
export function needsReflectionFirst(task: ChatsTask) {
  return submitsWithTurnIn(task) && task.submitNeedsReflection === true
}

/**
 * Participation is a task completion, never a claim that the current session was handed in. The receipt
 * decides: a hand-in made before the teacher switched the task to participation is still a hand-in.
 */
export function participationSubmitted(task: Jolli.AssignmentTask | undefined) {
  return task?.completionKind === "participation" && !!task.handedInAt
}

/** Preserve ordinary Code hand-in continuation; new read-only rules apply to participation practice. */
export function participationWorkBlocked(assignment: Jolli.Assignment, task: Jolli.AssignmentTask) {
  return isParticipation(task) && taskActionsOf(assignment, task).readOnly
}

/** Recognize participation from current delivery settings or a prior participation receipt. */
export function isParticipation(task: Jolli.AssignmentTask | undefined) {
  return task?.requiresExplicitSubmit === false || task?.completionKind === "participation"
}

/**
 * WHERE A TASK STANDS, ONCE FOR EVERY SURFACE: the terminal's `/assignment` and the desktop dialog each
 * word `kind` their own way.
 *
 * ⚠ `optional` ONLY FOR A TASK STILL OWED. One nobody owes any more reads "No longer needed" alone.
 */
export function taskStandingOf(task: Jolli.AssignmentTask) {
  const optional = isOptional(task)
  if (task.handedInAt) return { kind: participationSubmitted(task) ? "submitted" : "handed-in", optional } as const
  if (!task.owed) return { kind: "not-owed", optional } as const
  // A task with its own session can be continued, so an order wait locks only one not yet begun.
  if (task.orderWait && !task.local) return { kind: "waiting", optional } as const
  if (task.place === "web") return { kind: "web", optional } as const
  if (task.local) return { kind: "in-progress", optional } as const
  if (task.elsewhere) return { kind: "elsewhere", optional } as const
  return { kind: "not-started", optional } as const
}

export type TaskStandingKind = ReturnType<typeof taskStandingOf>["kind"]

/** An optional task counts only while the student still owes it. */
export function isOptional(task: Pick<Jolli.AssignmentTask, "owed" | "optional">) {
  return task.owed && task.optional === true
}

/** The gateway needs one receipt when every owed task is optional; a reading with no tasks needs none. */
export function needsFirstHandIn(assignment: Pick<Jolli.Assignment, "tasks">) {
  const owed = assignment.tasks.filter((task) => task.owed)
  return owed.length > 0 && owed.every((task) => isOptional(task) && !task.handedInAt)
}

/** A next step the student can actually take, omitted when none of the optional tasks can be worked. */
export function firstHandInAction(assignment: Jolli.Assignment) {
  if (assignment.turnedIn || !needsFirstHandIn(assignment)) return undefined
  const available = openOptionalTasks(assignment).filter(
    (task) => !task.workBlocked && (!task.orderWait || !!task.local),
  )
  if (available.length === 0) return undefined
  return available.every(isParticipation) ? "participate" : "hand-in"
}

/** A task as a sentence names it: "Task 2 (Lab report)". */
export function taskMention(task: Pick<Jolli.AssignmentTask, "title" | "name">) {
  return `${task.title} (${task.name})`
}

/** The optional tasks still owed and not handed in: what turning the assignment in now leaves out. */
export function openOptionalTasks(assignment: Pick<Jolli.Assignment, "tasks">) {
  return assignment.tasks.filter((task) => isOptional(task) && !task.handedInAt)
}
