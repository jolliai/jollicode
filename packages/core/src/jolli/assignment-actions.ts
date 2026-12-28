import type { Jolli } from "@opencode-ai/schema/jolli"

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

/** Whether submitting the task, as the student still can, hands in every chat started from it. */
export function goesInWhole(task: Pick<Jolli.AssignmentTask, "everyChat" | "owed" | "handedInAt" | "workBlocked">) {
  return task.everyChat === true && task.owed && task.handedInAt === null && !task.workBlocked
}

/** The required tasks still to submit that take every chat: whoever turns the assignment in, all the student's go in. */
export function everyChatTasks(assignment: Pick<Jolli.Assignment, "tasks">) {
  return assignment.tasks.filter(
    (task) => task.everyChat === true && task.owed && task.optional !== true && task.handedInAt === null,
  )
}

/** Whether a task that takes several chats, still to be submitted, has one to submit. */
export function holdsChats(
  task: Pick<ChatsTask, "handedInAt" | "chatsHandedIn" | "handedInChats" | "everyChat" | "chatsToSubmit">,
) {
  return task.handedInAt === null && task.chatsHandedIn === "several" && chatsToSubmitOf(task).length > 0
}

/**
 * Whether turning the assignment in submits the task with it: a required task that takes several chats, not yet
 * submitted, with a chat to submit. As the gateway's own list of them; an optional one is the student's to submit.
 */
export function submitsWithTurnIn(task: ChatsTask) {
  return task.owed && task.optional !== true && holdsChats(task)
}

/**
 * How far a submit takes one of the viewer's sessions as shared into the group's chat: all of it while a card of it is
 * live, else up to its latest freeze. A submit freezes every card and a reopen unfreezes none, so a chat goes on past
 * its freeze; shared again, it has a live card beside the frozen one. Undefined when it isn't shared.
 */
export function sharedAs(sessionID: string | null, cards: Jolli.AssignmentTask["sharedCards"]) {
  const own = (cards ?? []).filter((card) => card.sessionID === sessionID)
  if (own.length === 0) return undefined
  if (own.some((card) => card.state === "live")) return { live: true } as const
  return {
    live: false,
    frozenAt: own
      .flatMap((card) => card.frozenAt ?? [])
      .sort()
      .at(-1),
  } as const
}

/**
 * The viewer's chats a submit takes only as their group's copy was frozen: shared, not handed in, and with no live card.
 * What was written in one since the freeze stays out; how much that is isn't told. None at a task that takes every
 * chat, where each goes in as it stands.
 */
export function frozenShares(task: Pick<Jolli.AssignmentTask, "handedInChats" | "everyChat" | "sharedCards">) {
  if (task.everyChat) return []
  return [...new Set((task.sharedCards ?? []).map((card) => card.sessionID))].flatMap((sessionID) => {
    const shared = sharedAs(sessionID, task.sharedCards)
    if (!shared || shared.live || task.handedInChats?.some((chat) => chat.sessionID === sessionID)) return []
    return [{ sessionID, frozenAt: shared.frozenAt }]
  })
}

/**
 * What a turn-in submits of such a task: how many chats go in, how many messages written in them since stay out, and
 * how many of the student's chats there stay out whole.
 */
export function chatsWithTurnIn(
  task: Pick<
    Jolli.AssignmentTask,
    "handedInChats" | "everyChat" | "chatsToSubmit" | "chatsNotHandedIn" | "sharedCards"
  >,
) {
  const chats = chatsToSubmitOf(task)
  return {
    chats: chats.length,
    // A classmate's own chat says nothing of its messages, and one shared live goes in with them. A frozen one goes in
    // with those up to its freeze, but how many those are isn't told: all are counted, never fewer than are left out.
    newerMessages: chats
      .filter((chat) => !sharedAs(chat.sessionID, task.sharedCards)?.live)
      .reduce((total, chat) => total + (chat.newerMessages ?? 0), 0),
    notHandedIn: task.chatsNotHandedIn?.length ?? 0,
  }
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
  if (task.missed) return { kind: "missed", optional } as const
  if (!task.owed) return { kind: "not-owed", optional } as const
  // A task with its own session can be continued, so an order wait locks only one not yet begun.
  if (task.orderWait && !task.local) return { kind: "waiting", optional } as const
  if (task.place === "web") return { kind: "web", optional } as const
  if (task.local) return { kind: "in-progress", optional } as const
  if (task.elsewhere) return { kind: "elsewhere", optional } as const
  // At group work a classmate's chat may be handed in before the viewer began one: the task is under way.
  if (holdsChats(task)) return { kind: "in-progress", optional } as const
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

/**
 * A next step the student can take before the turn-in, where the list of tasks alone doesn't show it: a task that holds
 * chats waits for their reflection, or every task is optional and none is in. Omitted when it can't be worked, and while
 * others in the student's group still have to say they're ready: until then turning in needs nothing submitted.
 */
export function firstHandInAction(
  assignment: Jolli.Assignment,
): "reflect" | "submit" | "participate" | "hand-in" | undefined {
  if (assignment.turnedIn || assignment.group?.ready?.confirm.turnsIn === false) return undefined
  if (assignment.tasks.some((task) => needsReflectionFirst(task) && !task.workBlocked)) return "reflect"
  if (!needsFirstHandIn(assignment)) return undefined
  const available = openOptionalTasks(assignment).filter(
    (task) => !task.workBlocked && (!task.orderWait || !!task.local),
  )
  if (available.length === 0) return undefined
  // One with chats handed in is a step from done: it is submitted, not handed in again.
  if (available.some((task) => holdsChats(task) && (task.handedInChats?.length ?? 0) > 0)) return "submit"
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
