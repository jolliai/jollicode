// How tasks and assignments are worded in the terminal, ported from v1 `util/task-order.ts` and
// `component/dialog-assignment.tsx`. The decisions come from Core as a `CourseTaskStanding`.
import type { Jolli } from "@opencode/schema/jolli"

type Standing = typeof Jolli.CourseTaskStanding.Type

/** Order copy follows the terminal's process locale; the TUI has no shared UI dictionary. */
export function taskOrderCopy(
  task: string,
  locale = process.env.LC_ALL ||
    process.env.LC_MESSAGES ||
    process.env.LANGUAGE ||
    process.env.LANG ||
    Intl.DateTimeFormat().resolvedOptions().locale,
) {
  if (locale.split(/[_.:@-]/)[0]?.toLowerCase() === "es")
    return {
      submitFirst: `Envía primero ${task}`,
      optionalSubmitFirst: `Opcional · Envía primero ${task}`,
      refusal: `Los ejercicios de esta tarea se hacen en orden. Envía primero ${task}.`,
    }
  return {
    submitFirst: `Submit ${task} first`,
    optionalSubmitFirst: `Optional · Submit ${task} first`,
    refusal: `Tasks in this assignment go in order. Submit ${task} first.`,
  }
}

const STANDING = {
  submitted: "Submitted",
  "handed-in": "Handed in",
  "not-owed": "No longer needed",
  web: "Do this task on the web",
  waiting: "Waiting",
  "in-progress": "In progress",
  elsewhere: "Started on another computer",
  "not-started": "Not started",
} satisfies Record<Standing["kind"], string>

/** "Oct 24, 11:59 PM", in the terminal's own locale. */
export function shortTime(instant: string) {
  return new Date(instant).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  })
}

/** Where a task stands, as its row says it: "Optional · Not started" for an optional task not begun. */
export function standingLabel(standing: Standing, locale?: string, at = shortTime) {
  if (standing.missed) return "Closed · Not submitted"
  if (standing.kind === "waiting" && standing.orderWait) {
    const copy = taskOrderCopy(standing.orderWait.taskName, locale)
    return standing.optional ? copy.optionalSubmitFirst : copy.submitFirst
  }
  // At group work, any member may hand a task in for the group: a classmate's says who, or that a classmate did.
  const label = standing.handedInByClassmate
    ? `Handed in by ${standing.handedInByName ?? "a group member"}`
    : STANDING[standing.kind]
  const when = standing.handedInAt ? `${label} ${at(standing.handedInAt)}` : label
  // At a task that takes several chats: how many are handed in, which says the task is still to be submitted.
  const chats = standing.chatsHandedIn
  const words = chats ? `${when} · ${chats} ${chats === 1 ? "chat" : "chats"} handed in` : when
  return standing.optional ? `Optional · ${words}` : words
}

/**
 * What going on in a task's session, and beginning another beside it, are called: practice at a participation task,
 * and one more chat at a task that takes several.
 */
export function sessionWords(task: Pick<typeof Jolli.CourseTaskChoice.Type, "title" | "standing" | "restartable">) {
  if (task.standing?.chatsHandedIn !== undefined)
    return { resume: "Continue", again: `New chat · ${task.title}`, note: "Start another chat for this task" }
  return {
    resume: task.restartable ? "Continue practicing" : "Continue",
    again: `Restart ${task.title}`,
    note: "Start a new practice session",
  }
}

/** A task's line, under its title or around it: where it stands, and when it is due for this student. */
export function taskLine(
  task: { readonly standing?: Standing; readonly title?: string; readonly dueAt?: string | null },
  at = shortTime,
) {
  return [
    task.standing && standingLabel(task.standing, undefined, at),
    task.title,
    task.dueAt ? `Due ${at(task.dueAt)}` : undefined,
  ]
    .filter(Boolean)
    .join(" · ")
}

/** How much of an assignment is handed in: "1/2 tasks handed in · 0/1 optional", or "1/2 optional tasks handed in". */
export function taskCount(assignment: Jolli.AssignmentSummary) {
  const optional = assignment.optionalTotal
    ? `${assignment.optionalHandedIn ?? 0}/${assignment.optionalTotal} optional`
    : undefined
  if (assignment.tasksTotal === 0 && optional) return `${optional} tasks handed in`
  return [`${assignment.tasksHandedIn}/${assignment.tasksTotal} tasks handed in`, optional].filter(Boolean).join(" · ")
}

/** The row under an assignment's title: course, due date and progress. */
export function assignmentDescription(assignment: Jolli.AssignmentSummary, at = shortTime) {
  return [assignment.courseCode, assignment.dueAt ? `Due ${at(assignment.dueAt)}` : undefined, taskCount(assignment)]
    .filter(Boolean)
    .join(" · ")
}
