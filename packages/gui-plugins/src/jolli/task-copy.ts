// How tasks and assignments are worded, as the TUI words them (`tui/src/feature-plugins/jolli/task-copy.ts`). Core
// decides where a task stands; this only says it.
import type { Jolli } from "@opencode/schema/jolli"
import type en from "./i18n/en"

type Standing = typeof Jolli.CourseTaskStanding.Type

type Translate = (key: keyof typeof en, params?: Record<string, string | number>) => string

/** "Oct 24, 11:59 PM", in the app's locale. */
export function shortTime(instant: string) {
  return new Date(instant).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  })
}

/** Where a task stands, as its row says it: "Optional · Not started" for an optional task not begun. */
export function standingLabel(t: Translate, standing: Standing) {
  if (standing.missed) return t("task.standing.missed")

  // At group work, any member may hand a task in for the group: a classmate's says who, or that a classmate did.
  const kind = !standing.handedInByClassmate
    ? t(`task.standing.${standing.kind}`)
    : standing.handedInByName
      ? t("task.standing.handedInBy", { name: standing.handedInByName })
      : t("task.standing.handedInByMember")

  const at = standing.handedInAt ? `${kind} ${shortTime(standing.handedInAt)}` : kind

  const words =
    standing.kind === "waiting" && standing.orderWait
      ? t("task.submitFirst", { task: standing.orderWait.taskName })
      : at

  return standing.optional ? t("task.optional", { status: words }) : words
}

/**
 * What a task that takes more than one chat says of them: how many are handed in, which says the task is still to be
 * submitted, or, where it takes every chat, that submitting it hands in all of them, said before the first is begun.
 * A task that closed unsubmitted, or waits for another, says only that.
 */
function chatsLabel(t: Translate, standing: Standing) {
  if (standing.missed || standing.kind === "waiting") return undefined

  if (standing.everyChat)
    return t(standing.everyChat === "group" ? "task.standing.everyChatGroup" : "task.standing.everyChat")

  return standing.chatsHandedIn ? t("task.standing.chatsHandedIn", { count: standing.chatsHandedIn }) : undefined
}

/**
 * What going on in a task's session, and beginning another beside it, are called: practice at a participation task,
 * and one more chat at a task that takes several.
 */
export function sessionWords(t: Translate, task: Pick<typeof Jolli.CourseTaskChoice.Type, "standing" | "restartable">) {
  if (task.standing?.chatsHandedIn !== undefined) return { resume: t("task.continue"), again: t("task.newChat") }

  return { resume: t(task.restartable ? "task.continuePracticing" : "task.continue"), again: t("task.restart") }
}

/**
 * A task's line, under its title or around it: where it stands, when it is due for this student, and what it says of
 * its chats. The date comes before those and the title: the composer cuts a long pill at its end, and the title is the
 * part a student can do without.
 */
export function taskLine(
  t: Translate,
  task: { readonly standing?: Standing; readonly title?: string; readonly dueAt?: string | null },
) {
  return [
    task.standing && standingLabel(t, task.standing),
    task.dueAt ? t("assignments.due", { date: shortTime(task.dueAt) }) : undefined,
    task.standing && chatsLabel(t, task.standing),
    task.title,
  ]
    .filter(Boolean)
    .join(" · ")
}

export function taskAccessLabel(
  t: Translate,
  readOnly: boolean,
  reason?: (typeof Jolli.CourseTaskListing.Type)["reason"],
) {
  const access = t(readOnly ? "task.access.readOnly" : "task.access.unavailable")

  if (reason === "assignment-closed") return `${access} · ${t("task.access.assignmentClosed")}`

  if (reason === "assistant-closed") return `${access} · ${t("task.access.assistantClosed")}`

  return access
}

/** The line under an assignment's title: course, due date and how much is handed in. */
export function assignmentDescription(t: Translate, assignment: Jolli.AssignmentSummary) {
  return [
    assignment.courseCode,
    assignment.dueAt ? t("assignments.due", { date: shortTime(assignment.dueAt) }) : undefined,
    handedIn(t, assignment),
  ]
    .filter(Boolean)
    .join(" · ")
}

// "1/2 tasks handed in · 0/1 optional", or "1/2 optional tasks handed in" for an assignment of optional tasks only.
function handedIn(t: Translate, assignment: Jolli.AssignmentSummary) {
  const optional = { done: assignment.optionalHandedIn ?? 0, total: assignment.optionalTotal ?? 0 }

  if (assignment.tasksTotal === 0 && optional.total) return t("assignments.optionalOnly", optional)

  const required = t("assignments.taskCount", { done: assignment.tasksHandedIn, total: assignment.tasksTotal })

  return optional.total ? `${required} · ${t("assignments.optionalCount", optional)}` : required
}
