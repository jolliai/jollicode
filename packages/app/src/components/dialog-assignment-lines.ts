import type { Jolli } from "@opencode-ai/schema/jolli"
import {
  chatsToSubmitOf,
  chatsWithTurnIn,
  everyChatTasks,
  frozenShares,
  holdsChats,
  openOptionalTasks,
  type firstHandInAction,
  type TaskStandingKind,
} from "@opencode-ai/core/jolli/assignment-actions"
import { readyTooLate } from "@opencode-ai/core/jolli/group-ready"
import { groupChatRefusal } from "@/jolli/group-chat"

/** The words for each standing a task can be in, by translation key. */
export const STANDING = {
  submitted: "dialog.assignment.task.submitted",
  "handed-in": "dialog.assignment.task.handedIn",
  "not-owed": "dialog.assignment.task.notOwed",
  missed: "dialog.assignment.task.missed",
  web: "dialog.assignment.task.web",
  waiting: "dialog.assignment.task.waiting",
  "in-progress": "dialog.assignment.task.inProgress",
  elsewhere: "dialog.assignment.task.elsewhere",
  "not-started": "dialog.assignment.task.notStarted",
} as const satisfies Record<TaskStandingKind, string>

/**
 * The key for a task's standing. At group work, any member may hand a task in for the group: a classmate's hand-in
 * says who ("Handed in by Ben"), or that a classmate did when the gateway can't name them; the viewer's own carries no
 * name and reads as any hand-in does.
 */
export function standingKey(
  kind: TaskStandingKind,
  task: Pick<Jolli.AssignmentTask, "handedInByClassmate" | "handedInByName">,
) {
  if ((kind !== "handed-in" && kind !== "submitted") || !task.handedInByClassmate) return STANDING[kind]
  return task.handedInByName ? "dialog.assignment.task.handedInBy" : "dialog.assignment.task.handedInByMember"
}

/** Beginning another session beside a task's own: a new practice session, or one more chat where it takes several. */
export function anotherSessionKey(task: Pick<Jolli.AssignmentTask, "chatsHandedIn">) {
  return task.chatsHandedIn === "several" ? "dialog.assignment.task.newChat" : "dialog.assignment.task.restart"
}

/** Whose chats submitting a task that takes every chat hands in, by translation key: the viewer's, or their group's. */
export function everyChatKey(task: Pick<Jolli.AssignmentTask, "groupChatID">) {
  // A group's Jolli Code task carries its group chat, opened or not.
  return task.groupChatID === undefined ? "dialog.assignment.task.everyChat" : "dialog.assignment.task.everyChatGroup"
}

/** What the student does before the turn-in, where the list of tasks alone doesn't show it, by translation key. */
export const FIRST_HAND_IN = {
  reflect: "dialog.assignment.turnIn.reflectFirst",
  participate: "dialog.assignment.turnIn.firstParticipation",
  submit: "dialog.assignment.turnIn.firstSubmit",
  "hand-in": "dialog.assignment.turnIn.firstHandIn",
} as const satisfies Record<NonNullable<ReturnType<typeof firstHandInAction>>, string>

/**
 * The optional tasks a turn-in now leaves out, each with its place among the tasks, under the heading for how they
 * stand: one with chats handed in is not "not handed in", it was never submitted.
 */
export function optionalLeftOut(assignment: Pick<Jolli.Assignment, "tasks">) {
  const open = openOptionalTasks(assignment).map((task) => ({ task, index: assignment.tasks.indexOf(task) }))
  return [
    { key: "dialog.assignment.turnIn.optionalLeft" as const, tasks: open.filter((left) => !holdsChats(left.task)) },
    {
      key: "dialog.assignment.turnIn.optionalNotSubmitted" as const,
      tasks: open.filter((left) => holdsChats(left.task)),
    },
  ].filter((list) => list.tasks.length > 0)
}

/**
 * What a turn-in submits of a task that takes several chats: the chats that go in, then what of the student's doesn't.
 * Each count has its chats under it: one that goes in by its title, or whose it is, and when it was handed in; one left
 * out by its title, where this machine has it. A chat that goes in only as the group's copy was frozen has a line of its
 * own, in the share panel's words.
 *
 * At a task that takes every chat, all of them: each by its title, or whose it is, how much it holds, when it was last
 * active, and the project of the student's own that goes in with it.
 *
 * A chat with no title says so, and a classmate's whose name isn't known that it is a group member's.
 */
export function chatLists(
  task: Pick<
    Jolli.AssignmentTask,
    "handedInChats" | "chatsNotHandedIn" | "sharedCards" | "everyChat" | "chatsToSubmit" | "groupChatID"
  >,
  t: (
    key:
      | ReturnType<typeof everyChatKey>
      | "dialog.assignment.turnIn.messages"
      | "dialog.assignment.turnIn.untitledChat"
      | "dialog.assignment.turnIn.memberChat"
      | "dialog.assignment.task.chatsHandedIn"
      | "dialog.assignment.turnIn.newerLeftOut"
      | "dialog.assignment.turnIn.notHandedIn"
      | "session.groupShare.sharedAsOf"
      | "session.groupShare.sharedFrozen",
    params?: Record<string, string | number>,
  ) => string,
  shown: { when: (instant: string) => string; titleOf: (sessionID: string) => string | undefined },
): { text: string; chats: string[] }[] {
  const nameOf = (chat: Jolli.AssignmentHandedInChat) =>
    chat.title ||
    chat.byName ||
    t(chat.othersSession ? "dialog.assignment.turnIn.memberChat" : "dialog.assignment.turnIn.untitledChat")
  if (task.everyChat)
    return [
      {
        text: t(everyChatKey(task)),
        chats: chatsToSubmitOf(task).map((chat) =>
          [
            nameOf(chat),
            t("dialog.assignment.turnIn.messages", { count: chat.messageCount ?? 0 }),
            chat.lastActivityAt ? shown.when(chat.lastActivityAt) : undefined,
            chat.project,
          ]
            .filter(Boolean)
            .join(" · "),
        ),
      },
    ]
  const { chats, newerMessages, notHandedIn } = chatsWithTurnIn(task)
  return [
    {
      text: t("dialog.assignment.task.chatsHandedIn", { count: chats }),
      chats: (task.handedInChats ?? []).map((chat) => `${nameOf(chat)} · ${shown.when(chat.handedInAt)}`),
    },
    ...(newerMessages > 0
      ? [{ text: t("dialog.assignment.turnIn.newerLeftOut", { count: newerMessages }), chats: [] }]
      : []),
    ...(notHandedIn > 0
      ? [
          {
            text: t("dialog.assignment.turnIn.notHandedIn", { count: notHandedIn }),
            chats: (task.chatsNotHandedIn ?? []).flatMap((sessionID) => shown.titleOf(sessionID) ?? []),
          },
        ]
      : []),
    ...frozenShares(task).map((chat) => ({
      text: [
        shown.titleOf(chat.sessionID),
        chat.frozenAt
          ? t("session.groupShare.sharedAsOf", { time: shown.when(chat.frozenAt) })
          : t("session.groupShare.sharedFrozen"),
      ]
        .filter(Boolean)
        .join(" · "),
      chats: [],
    })),
  ]
}

/** The group line under the title, "Team 3: Ana, Ben"; the group's name alone when none of its members is named. */
export function groupLine(
  group: NonNullable<Jolli.Assignment["group"]>,
  t: (key: "dialog.assignment.group", params: { group: string; members: string }) => string,
) {
  return group.members.length > 0
    ? t("dialog.assignment.group", { group: group.name, members: group.members.join(", ") })
    : group.name
}

/** The student has said their group's work is ready, and others in it still have to while it can be turned in. */
export function waitsForGroup(assignment: Pick<Jolli.Assignment, "readyToTurnIn" | "group">) {
  const ready = assignment.group?.ready
  return assignment.readyToTurnIn && ready?.said === true && ready.waitingOn.length > 0
}

/** Whether the student can turn the assignment in now, or say they're ready: work left or a closed one takes it away. */
export function offersTurnIn(assignment: Pick<Jolli.Assignment, "readyToTurnIn" | "group">) {
  return assignment.readyToTurnIn && !waitsForGroup(assignment)
}

/**
 * Where a group's work is turned in once every member has said it's ready: who else has, who still has to, and that this
 * turns it in now, when it waits for nobody else — or that work still has to be submitted first, whoever is ready.
 */
export function readyLines(
  group: Jolli.Assignment["group"],
  t: (
    key:
      | "dialog.assignment.ready.names"
      | "dialog.assignment.ready.waitingOn"
      | "dialog.assignment.ready.last"
      | "dialog.assignment.ready.turnsIn"
      | "dialog.assignment.ready.workLeft",
    params?: Record<string, string>,
  ) => string,
) {
  if (!group?.ready) return []
  const { said, ready, waitingOn, workLeft } = group.ready
  const alone = ready.length === 0 && waitingOn.length === 0
  if (alone && workLeft) return []
  // The last one is told so; a student who said it before, or has no one else in the group, only what this does.
  const now = said || alone ? "dialog.assignment.ready.turnsIn" : "dialog.assignment.ready.last"
  return [
    ...(ready.length > 0 ? [t("dialog.assignment.ready.names", { names: ready.join(", ") })] : []),
    ...(waitingOn.length > 0 ? [t("dialog.assignment.ready.waitingOn", { names: waitingOn.join(", ") })] : []),
    ...(workLeft ? [t("dialog.assignment.ready.workLeft")] : []),
    ...(!workLeft && waitingOn.length === 0 ? [t(now, { group: group.name })] : []),
  ]
}

/**
 * What a student who only says they're ready is told of the tasks that take every chat: the last member's turn-in hands
 * all of theirs in without asking them again. Nothing for the last one, whose turn-in lists the chats.
 */
export function everyChatLater(
  assignment: Pick<Jolli.Assignment, "tasks" | "group">,
  t: (key: "dialog.assignment.ready.everyChat", params: { task: string }) => string,
  titleOf: (index: number) => string,
) {
  if (assignment.group?.ready?.confirm.turnsIn !== false) return []
  return everyChatTasks(assignment).map((task) =>
    t("dialog.assignment.ready.everyChat", { task: titleOf(assignment.tasks.indexOf(task)) }),
  )
}

/**
 * Why the last turn-in didn't go through, in the gateway's words when it gave any. Nothing once it is turned in or the
 * student is down as ready, as it went through after all. One that got no answer only says to try again, which can't be
 * done once it has closed on a ready student: {@link readyNotes} says what stands then.
 */
export function refusalNote(
  assignment: Pick<Jolli.Assignment, "turnedIn" | "readyToTurnIn" | "group">,
  refusal: { message?: string } | undefined,
  t: (key: "dialog.assignment.unreachable") => string,
) {
  if (!refusal || assignment.turnedIn || waitsForGroup(assignment)) return undefined
  if (refusal.message) return refusal.message
  return readyTooLate(assignment) ? undefined : t("dialog.assignment.unreachable")
}

/**
 * How a group's turn-in stands, said under the tasks while there is no turn-in to confirm: whom a student who is ready
 * waits for, that the others are ready when work holds the last member up, that it closed before everyone was, or that
 * who is ready couldn't be read.
 */
export function readyNotes(
  assignment: Pick<Jolli.Assignment, "turnedIn" | "readyToTurnIn" | "group">,
  t: (
    key:
      | Parameters<Parameters<typeof readyLines>[1]>[0]
      | "dialog.assignment.ready.said"
      | "dialog.assignment.ready.takeBack"
      | "dialog.assignment.ready.closed"
      | "dialog.assignment.ready.unknown",
    params?: Record<string, string>,
  ) => string,
) {
  const group = assignment.group
  if (group?.readyUnknown) return [t("dialog.assignment.ready.unknown")]
  if (readyTooLate(assignment)) return [t("dialog.assignment.ready.closed")]
  // "Until then" is until everyone is ready, so it follows that line.
  if (waitsForGroup(assignment))
    return [t("dialog.assignment.ready.said"), t("dialog.assignment.ready.takeBack"), ...readyLines(group, t)]
  return group?.ready?.workLeft && group.ready.waitingOn.length === 0 ? readyLines(group, t) : []
}

/** Opening a task chat uses the chat's localized refusals and a fallback for an unanswered request. */
export function taskGroupChatFailure(
  answer?: Pick<Jolli.GroupChatAnswer, "status" | "code" | "httpStatus" | "message">,
) {
  if (answer?.status === "revoked") {
    return { key: "groupChat.revoked", message: undefined } as const
  }
  if (answer?.status === "refused" && answer.httpStatus === 404 && !answer.code) {
    return { key: "dialog.assignment.task.groupChatNotAvailable", message: undefined } as const
  }
  if (answer) {
    const refusal = groupChatRefusal(answer, "open")
    if (refusal.key !== "groupChat.unavailable" || refusal.message) return refusal
  }
  return { key: "dialog.assignment.task.groupChatFailed", message: undefined } as const
}
