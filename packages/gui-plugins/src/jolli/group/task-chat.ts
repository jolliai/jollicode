// A group's task chat at a Jolli Code task: opening it from a task row, and why it takes no messages. Ported from v1
// #93 (`dialog-assignment-chat.ts`, `taskGroupChatFailure`, `groupChatReadOnlyNotice`, `TASK_CHAT_REFUSALS`).
import type { GroupChat, GroupContext, GroupResult } from "./types"

type Key = Parameters<GroupContext["t"]>[0]

/** What to tell the student: the plugin's own words, or the gateway's sentence where it has none. */
export type TaskChatNotice = { readonly key: Key } | { readonly message: string }

/** The words for a gateway refusal that closes the task to this chat. */
function taskRefusal(code: string): Key | undefined {
  switch (code) {
    case "assignment_closed":
      return "groupChat.refusal.closed"
    case "assignment_not_open":
      return "groupChat.refusal.notOpen"
    case "submissions_stopped":
      return "groupChat.refusal.stopped"
    case "part_removed":
      return "groupChat.refusal.taskRemoved"
    case "part_submitted":
      return "groupChat.refusal.taskSubmitted"
    case "work_mode_changed":
      return "groupChat.refusal.workModeChanged"
    case "assistant_unavailable":
      return "groupChat.refusal.assistantGone"
    case "assistant_instructors_only":
      return "groupChat.refusal.instructorsOnly"
  }
}

/** The words for a gateway refusal that keeps this reader from writing. */
function writeRefusal(code: string): Key | undefined {
  switch (code) {
    case "not_allowed":
    case "not_task_session":
      return "groupChat.refusal.notAllowed"
    case "conversation_submitted":
      return "groupChat.locked"
  }
}

/**
 * Why the chat takes no messages, if it takes none: a submitted chat first, then the gateway's refusal to let this
 * reader write (a task closed or not yet open, say), then a chat only shared with them.
 */
export function readOnlyNotice(chat: Pick<GroupChat, "locked" | "access" | "group">): TaskChatNotice | undefined {
  if (chat.locked) return { key: "groupChat.locked" }
  const refusal = chat.group.assignmentChat?.writeRefusal

  if (refusal) {
    const key = taskRefusal(refusal.code) ?? writeRefusal(refusal.code)

    if (key) return { key }

    return refusal.error ? { message: refusal.error } : { key: "groupChat.refusal.notAllowed" }
  }

  if (chat.access === "reader") return { key: "groupChat.readOnly" }
}

/** Why a task chat did not open: the task's own refusals, the gateway's sentence, or a plain failure to try again. */
export function taskChatFailure(answer: GroupResult | undefined): TaskChatNotice {
  if (answer?.status === "revoked") return { key: "assignments.groupChatRevoked" }

  if (answer?.status === "refused") {
    if (answer.httpStatus === 404 && !answer.code) return { key: "assignments.groupChatNotAvailable" }
    const key = answer.code === undefined ? undefined : taskRefusal(answer.code)

    if (key) return { key }

    if (answer.message) return { message: answer.message }
  }

  return { key: "assignments.groupChatFailed" }
}

/** Opening one task's chat from the assignment dialog: one at a time, and a failure stays on its row to try again. */
export type TaskChatState =
  | { readonly type: "idle" }
  | { readonly type: "opening"; readonly partId: string }
  | { readonly type: "failed"; readonly partId: string; readonly notice: TaskChatNotice }

export type TaskChatEvent =
  | { readonly type: "open"; readonly partId: string }
  | { readonly type: "opened"; readonly partId: string }
  | { readonly type: "failed"; readonly partId: string; readonly notice: TaskChatNotice }

export const TASK_CHAT_IDLE: TaskChatState = Object.freeze({ type: "idle" })

export function transitionTaskChat(state: TaskChatState, event: TaskChatEvent): TaskChatState {
  if (event.type === "open") return state.type === "opening" ? state : { type: "opening", partId: event.partId }

  if (state.type !== "opening" || state.partId !== event.partId) return state

  if (event.type === "opened") return TASK_CHAT_IDLE

  return { type: "failed", partId: event.partId, notice: event.notice }
}
