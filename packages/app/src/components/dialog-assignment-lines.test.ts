import { describe, expect, test } from "bun:test"
import type { Jolli } from "@opencode-ai/schema/jolli"
import {
  anotherSessionKey,
  chatLists,
  groupLine,
  optionalLeftOut,
  STANDING,
  standingKey,
  taskGroupChatFailure,
} from "./dialog-assignment-lines"

describe("standingKey", () => {
  test("says which classmate handed a group's task in, on Jolli Code and on the web", () => {
    const ben = { handedInByClassmate: true as const, handedInByName: "Ben" }
    expect(standingKey("handed-in", ben)).toBe("dialog.assignment.task.handedInBy")
    expect(standingKey("submitted", ben)).toBe("dialog.assignment.task.handedInBy")
  })

  // A deactivated or purged classmate can't be named, but their hand-in must never read as the viewer's own.
  test("says a classmate handed it in when the gateway can't name them", () => {
    expect(standingKey("handed-in", { handedInByClassmate: true })).toBe("dialog.assignment.task.handedInByMember")
  })

  test("reads the viewer's own hand-in, and every other standing, as before", () => {
    expect(standingKey("handed-in", {})).toBe(STANDING["handed-in"])
    expect(standingKey("submitted", {})).toBe(STANDING.submitted)
    expect(standingKey("in-progress", { handedInByClassmate: true, handedInByName: "Ben" })).toBe(
      STANDING["in-progress"],
    )
  })
})

test("another session beside a task's own is one more chat where the task takes several, and practice elsewhere", () => {
  expect(anotherSessionKey({ chatsHandedIn: "several" })).toBe("dialog.assignment.task.newChat")
  expect(anotherSessionKey({})).toBe("dialog.assignment.task.restart")
})

test("a task a turn-in submits lists the chats that go in, and what of the student's doesn't", () => {
  const t = (key: string, params?: Record<string, string | number>) => `${key}=${Object.values(params ?? {}).join()}`
  const shown = {
    when: (instant: string) => instant.slice(0, 10),
    titleOf: (sessionID: string) => ({ ses_b: "Plan" })[sessionID],
  }
  const chat = {
    sessionID: "ses_a",
    attemptId: 2,
    throughSeq: 20,
    handedInAt: "2026-10-20T10:00:00Z",
    title: "Fix insert",
    messageCount: 4,
    newerMessages: 0,
  }
  const bens = { ...chat, sessionID: null, title: null, messageCount: null, newerMessages: null, byName: "Ben" }

  expect(chatLists({ handedInChats: [chat] }, t, shown)).toEqual([
    { text: "dialog.assignment.task.chatsHandedIn=1", chats: ["Fix insert · 2026-10-20"] },
  ])
  // Without a title, a chat is known by when it was handed in, and a classmate's by whose it is.
  expect(chatLists({ handedInChats: [{ ...chat, title: null, newerMessages: 5 }, bens] }, t, shown)).toEqual([
    { text: "dialog.assignment.task.chatsHandedIn=2", chats: ["2026-10-20", "Ben · 2026-10-20"] },
    { text: "dialog.assignment.turnIn.newerLeftOut=5", chats: [] },
  ])
  // One started on another computer has no title here: the count still says it.
  expect(chatLists({ handedInChats: [chat], chatsNotHandedIn: ["ses_b", "ses_c"] }, t, shown)[1]).toEqual({
    text: "dialog.assignment.turnIn.notHandedIn=2",
    chats: ["Plan"],
  })
  // One shared into the group's chat goes in with what was written since.
  const sharedCards = [{ sessionID: "ses_a", state: "live" as const }]
  expect(chatLists({ handedInChats: [{ ...chat, newerMessages: 5 }], sharedCards }, t, shown)).toHaveLength(1)
  // One not handed in, whose shared copy was frozen, goes in no further than that: it is never passed over.
  const frozen = [
    { sessionID: "ses_b", state: "frozen" as const, frozenAt: "2026-10-22T09:30:00Z" },
    { sessionID: "ses_c", state: "frozen" as const },
  ]
  expect(chatLists({ handedInChats: [chat], sharedCards: frozen }, t, shown).slice(1)).toEqual([
    { text: "Plan · session.groupShare.sharedAsOf=2026-10-22", chats: [] },
    { text: "session.groupShare.sharedFrozen=", chats: [] },
  ])
})

test("optional tasks a turn-in leaves out are told apart by whether they hold chats, each with its place", () => {
  const task: Jolli.AssignmentTask = {
    partId: "41",
    title: "Task 1",
    name: "CS 310 Lab Assistant",
    assistantId: null,
    assistantBlurb: null,
    place: "jolli_code",
    handedInAt: null,
    handedInSessionID: null,
    owed: true,
    local: null,
    elsewhere: false,
  }
  const untouched = { ...task, optional: true }
  const holding: Jolli.AssignmentTask = {
    ...untouched,
    chatsHandedIn: "several",
    handedInChats: [
      {
        sessionID: "ses_a",
        attemptId: 2,
        throughSeq: 20,
        handedInAt: "2026-10-20T10:00:00Z",
        title: null,
        messageCount: 4,
        newerMessages: 0,
      },
    ],
  }

  expect(optionalLeftOut({ tasks: [task, holding, untouched] })).toEqual([
    { key: "dialog.assignment.turnIn.optionalLeft", tasks: [{ task: untouched, index: 2 }] },
    { key: "dialog.assignment.turnIn.optionalNotSubmitted", tasks: [{ task: holding, index: 1 }] },
  ])
  expect(optionalLeftOut({ tasks: [task, { ...holding, handedInAt: "2026-10-21T10:00:00Z" }] })).toEqual([])
})

describe("groupLine", () => {
  const t = (_key: "dialog.assignment.group", params: { group: string; members: string }) =>
    `${params.group}: ${params.members}`

  test("names the group and its members", () => {
    expect(groupLine({ name: "Team 3", members: ["Ana", "Ben"] }, t)).toBe("Team 3: Ana, Ben")
  })

  test("names the group alone when none of its members is named", () => {
    expect(groupLine({ name: "Team 3", members: [] }, t)).toBe("Team 3")
  })
})

describe("taskGroupChatFailure", () => {
  test("explains an instructor-only refusal when opening a task's group chat", () => {
    expect(taskGroupChatFailure({ status: "refused", code: "assistant_instructors_only" }).key).toBe(
      "dialog.assignment.task.groupChatInstructorsOnly",
    )
  })

  test("keeps the gateway's reason for denying the open request", () => {
    expect(taskGroupChatFailure({ status: "refused", code: "new_reason", message: "The group changed." }).message).toBe(
      "The group changed.",
    )
  })

  test("uses shared localized wording for known refusals", () => {
    expect(taskGroupChatFailure({ status: "refused", code: "sso_required", message: "Sign in again." })).toEqual({
      key: "groupChat.refusal.sso",
    })
    expect(
      taskGroupChatFailure({ status: "refused", code: "assignment_closed", message: "The assignment is closed." }),
    ).toEqual({ key: "dialog.assignment.refusal.closed" })
  })

  test("distinguishes an unavailable task chat from revoked access", () => {
    expect(taskGroupChatFailure({ status: "refused", httpStatus: 404, message: "Not found." })).toEqual({
      key: "dialog.assignment.task.groupChatNotAvailable",
      message: undefined,
    })
    expect(taskGroupChatFailure({ status: "refused", httpStatus: 404, code: "part_removed" })).toEqual({
      key: "dialog.assignment.refusal.taskRemoved",
    })
    expect(taskGroupChatFailure({ status: "revoked" }).key).toBe("groupChat.revoked")
  })

  test("keeps the generic failure for unanswered requests", () => {
    expect(taskGroupChatFailure({ status: "refused" }).key).toBe("dialog.assignment.task.groupChatFailed")
    expect(taskGroupChatFailure({ status: "unreachable" }).key).toBe("dialog.assignment.task.groupChatFailed")
    expect(taskGroupChatFailure().key).toBe("dialog.assignment.task.groupChatFailed")
  })
})
