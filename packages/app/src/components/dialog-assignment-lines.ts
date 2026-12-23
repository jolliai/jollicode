import type { Jolli } from "@opencode-ai/schema/jolli"
import type { TaskStandingKind } from "@opencode-ai/core/jolli/assignment-actions"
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
