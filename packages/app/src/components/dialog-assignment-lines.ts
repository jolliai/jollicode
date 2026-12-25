import type { Jolli } from "@opencode-ai/schema/jolli"
import {
  chatsWithTurnIn,
  frozenShares,
  holdsChats,
  openOptionalTasks,
  type firstHandInAction,
  type TaskStandingKind,
} from "@opencode-ai/core/jolli/assignment-actions"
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
 */
export function chatLists(
  task: Pick<Jolli.AssignmentTask, "handedInChats" | "chatsNotHandedIn" | "sharedCards">,
  t: (
    key:
      | "dialog.assignment.task.chatsHandedIn"
      | "dialog.assignment.turnIn.newerLeftOut"
      | "dialog.assignment.turnIn.notHandedIn"
      | "session.groupShare.sharedAsOf"
      | "session.groupShare.sharedFrozen",
    params?: Record<string, string | number>,
  ) => string,
  shown: { when: (instant: string) => string; titleOf: (sessionID: string) => string | undefined },
): { text: string; chats: string[] }[] {
  const { chats, newerMessages, notHandedIn } = chatsWithTurnIn(task)
  return [
    {
      text: t("dialog.assignment.task.chatsHandedIn", { count: chats }),
      chats: (task.handedInChats ?? []).map((chat) =>
        [chat.title ?? chat.byName, shown.when(chat.handedInAt)].filter(Boolean).join(" · "),
      ),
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
