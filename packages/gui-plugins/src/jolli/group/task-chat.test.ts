import { describe, expect, test } from "bun:test"
import { readOnlyNotice, TASK_CHAT_IDLE, taskChatFailure, transitionTaskChat } from "./task-chat"
import type { GroupChat } from "./types"

function chat(
  input: Partial<Pick<GroupChat, "access" | "locked">> & { writeRefusal?: { code: string; error?: string } },
) {
  return {
    access: input.access ?? "participant",
    locked: input.locked,
    group: {
      participants: [],
      formerPeople: [],
      aliases: [],
      assignmentChat: input.writeRefusal ? { kind: "task", writeRefusal: input.writeRefusal } : undefined,
    },
  } satisfies Pick<GroupChat, "access" | "locked" | "group">
}

describe("why a task chat takes no messages", () => {
  test.each([
    ["a writable chat", chat({}), undefined],
    ["a reader", chat({ access: "reader" }), { key: "groupChat.readOnly" }],
    [
      "a submitted chat, before any refusal",
      chat({ locked: true, writeRefusal: { code: "assignment_closed" } }),
      {
        key: "groupChat.locked",
      },
    ],
    ["a closed task", chat({ writeRefusal: { code: "assignment_closed" } }), { key: "groupChat.refusal.closed" }],
    [
      "a task not open yet",
      chat({ writeRefusal: { code: "assignment_not_open" } }),
      { key: "groupChat.refusal.notOpen" },
    ],
    [
      "a session not at the task",
      chat({ writeRefusal: { code: "not_task_session" } }),
      {
        key: "groupChat.refusal.notAllowed",
      },
    ],
    [
      "a code the plugin has no words for",
      chat({ writeRefusal: { code: "new_rule", error: "Ask your teacher." } }),
      {
        message: "Ask your teacher.",
      },
    ],
    [
      "a bare unknown code",
      chat({ access: "reader", writeRefusal: { code: "" } }),
      {
        key: "groupChat.refusal.notAllowed",
      },
    ],
  ] as const)("%s", (_, value, expected) => {
    expect(readOnlyNotice(value)).toEqual(expected)
  })
})

describe("why a task chat did not open", () => {
  test.each([
    ["an unanswered request", undefined, { key: "assignments.groupChatFailed" }],
    ["lost access", { status: "revoked" }, { key: "assignments.groupChatRevoked" }],
    [
      "a group with no chat at the task",
      { status: "refused", httpStatus: 404 },
      {
        key: "assignments.groupChatNotAvailable",
      },
    ],
    [
      "an agent for instructors only",
      { status: "refused", httpStatus: 403, code: "assistant_instructors_only" },
      {
        key: "groupChat.refusal.instructorsOnly",
      },
    ],
    [
      "the gateway's own sentence",
      { status: "refused", httpStatus: 403, message: "Not in this group." },
      {
        message: "Not in this group.",
      },
    ],
    ["an unreachable gateway", { status: "unreachable" }, { key: "assignments.groupChatFailed" }],
  ] as const)("%s", (_, answer, expected) => {
    expect(taskChatFailure(answer)).toEqual(expected)
  })
})

describe("opening a task chat from its row", () => {
  test("one opens at a time; its failure stays on its row and the row tries again", () => {
    const opening = transitionTaskChat(TASK_CHAT_IDLE, { type: "open", partId: "a" })
    expect(opening).toEqual({ type: "opening", partId: "a" })
    expect(transitionTaskChat(opening, { type: "open", partId: "b" })).toBe(opening)
    // An answer for another row does not end this one.
    expect(transitionTaskChat(opening, { type: "opened", partId: "b" })).toBe(opening)

    const failed = transitionTaskChat(opening, {
      type: "failed",
      partId: "a",
      notice: { key: "assignments.groupChatFailed" },
    })

    expect(failed).toEqual({ type: "failed", partId: "a", notice: { key: "assignments.groupChatFailed" } })
    expect(transitionTaskChat(failed, { type: "opened", partId: "a" })).toBe(failed)

    const retry = transitionTaskChat(failed, { type: "open", partId: "a" })
    expect(retry).toEqual({ type: "opening", partId: "a" })
    expect(transitionTaskChat(retry, { type: "opened", partId: "a" })).toBe(TASK_CHAT_IDLE)
  })
})
