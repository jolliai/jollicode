import { describe, expect, test } from "bun:test"
import type { Jolli } from "@opencode-ai/schema/jolli"
import {
  anotherSessionKey,
  chatLists,
  everyChatKey,
  everyChatLater,
  groupLine,
  offersTurnIn,
  optionalLeftOut,
  readyLines,
  readyNotes,
  refusalNote,
  STANDING,
  standingKey,
  taskGroupChatFailure,
  waitsForGroup,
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

test("at a group's work that waits for every member, lists who is ready and whom it still waits for", () => {
  const t = (key: string, params: Record<string, string> = {}) =>
    `${key.split(".").at(-1)}: ${Object.values(params).join()}`
  const team = (ready: { said: boolean; ready: string[]; waitingOn: string[]; workLeft?: true }) => ({
    name: "Team 5",
    members: ["Ana", "Ben", "Cy"],
    ready: { ...ready, confirm: { id: 5, memberIds: [1, 2, 3], turnsIn: ready.waitingOn.length === 0 } },
  })
  const first = team({ said: false, ready: ["Ben"], waitingOn: ["Cy"] })
  expect(readyLines(first, t)).toEqual(["names: Ben", "waitingOn: Cy"])
  expect(waitsForGroup({ readyToTurnIn: true, group: first })).toBe(false)

  const last = team({ said: false, ready: ["Ben", "Cy"], waitingOn: [] })
  expect(readyLines(last, t)).toEqual(["names: Ben, Cy", "last: Team 5"])

  const said = team({ said: true, ready: ["Ben"], waitingOn: ["Cy"] })
  expect(waitsForGroup({ readyToTurnIn: true, group: said })).toBe(true)
  expect(waitsForGroup({ readyToTurnIn: false, group: said })).toBe(false)
  // Everyone has said so, but it couldn't be turned in: it is for the student to do, as at any other assignment.
  const everyone = team({ said: true, ready: ["Ben", "Cy"], waitingOn: [] })
  expect(waitsForGroup({ readyToTurnIn: true, group: everyone })).toBe(false)
  expect(readyLines(everyone, t)).toEqual(["names: Ben, Cy", "turnsIn: Team 5"])
  // So it does with nobody else in the group to say it.
  expect(readyLines(team({ said: false, ready: [], waitingOn: [] }), t)).toEqual(["turnsIn: Team 5"])

  expect(readyLines({ name: "Team 5", members: [] }, t)).toEqual([])
  expect(waitsForGroup({ readyToTurnIn: true })).toBe(false)

  // Under the tasks, a student who is ready is also told how to take that back.
  expect(readyNotes({ turnedIn: false, readyToTurnIn: true, group: said }, t)).toEqual([
    "said: ",
    "takeBack: ",
    "names: Ben",
    "waitingOn: Cy",
  ])
  // "Until then" is until everyone is ready, never until the work is in.
  const saidWithWorkLeft = team({ said: true, ready: [], waitingOn: ["Ben", "Cy"], workLeft: true })
  expect(readyNotes({ turnedIn: false, readyToTurnIn: true, group: saidWithWorkLeft }, t)).toEqual([
    "said: ",
    "takeBack: ",
    "waitingOn: Ben, Cy",
    "workLeft: ",
  ])
  // Closed before the others were ready, it no longer waits for them; turned in, there is nothing to say.
  expect(readyNotes({ turnedIn: false, readyToTurnIn: false, group: said }, t)).toEqual(["closed: "])
  expect(readyNotes({ turnedIn: true, readyToTurnIn: false, group: said }, t)).toEqual([])
  // "Try again" isn't said beside it, with nothing left to press; the gateway's own words are.
  const closed = { turnedIn: false, readyToTurnIn: false, group: said }
  expect(refusalNote(closed, {}, t)).toBeUndefined()
  expect(refusalNote(closed, { message: "This assignment is closed." }, t)).toBe("This assignment is closed.")
  expect(refusalNote({ ...closed, readyToTurnIn: true, group: first }, {}, t)).toBe("unreachable: ")
  // It went through after all: the student is down as ready, or the work is turned in.
  expect(refusalNote({ ...closed, readyToTurnIn: true }, {}, t)).toBeUndefined()
  expect(refusalNote({ ...closed, turnedIn: true }, {}, t)).toBeUndefined()
  expect(refusalNote({ ...closed, readyToTurnIn: true, group: first }, undefined, t)).toBeUndefined()
  expect(offersTurnIn({ readyToTurnIn: true, group: said })).toBe(false)
  // The confirmation says these of one who can still turn it in, or say they're ready.
  expect(readyNotes({ turnedIn: false, readyToTurnIn: true, group: first }, t)).toEqual([])
  expect(readyNotes({ turnedIn: false, readyToTurnIn: true, group: last }, t)).toEqual([])
  expect(offersTurnIn({ readyToTurnIn: true, group: last })).toBe(true)

  // Work still to submit takes the last member's turn-in away: the others' word is said, never that this turns it in.
  const held = {
    turnedIn: false,
    readyToTurnIn: false,
    group: team({ said: false, ready: ["Ben", "Cy"], waitingOn: [], workLeft: true }),
  }
  expect(offersTurnIn(held)).toBe(false)
  expect(readyNotes(held, t)).toEqual(["names: Ben, Cy", "workLeft: "])
  // An earlier member can still say they're ready, and is told of it there.
  expect(readyLines(team({ said: false, ready: [], waitingOn: ["Ben", "Cy"], workLeft: true }), t)).toEqual([
    "waitingOn: Ben, Cy",
    "workLeft: ",
  ])
  // Alone in the group, there is nobody's word to tell of.
  expect(readyLines(team({ said: false, ready: [], waitingOn: [], workLeft: true }), t)).toEqual([])

  const unread = { name: "Team 5", members: ["Ana", "Ben"], readyUnknown: true as const }
  expect(readyNotes({ turnedIn: false, readyToTurnIn: false, group: unread }, t)).toEqual(["unknown: "])
  expect(readyNotes({ turnedIn: false, readyToTurnIn: true }, t)).toEqual([])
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
  // A chat without a title says so, and a classmate's is known by whose it is.
  expect(chatLists({ handedInChats: [{ ...chat, title: null, newerMessages: 5 }, bens] }, t, shown)).toEqual([
    {
      text: "dialog.assignment.task.chatsHandedIn=2",
      chats: ["dialog.assignment.turnIn.untitledChat= · 2026-10-20", "Ben · 2026-10-20"],
    },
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

test("a task that takes every chat lists them all, with how much each holds and when it was last active", () => {
  const t = (key: string, params?: Record<string, string | number>) => `${key}=${Object.values(params ?? {}).join()}`
  const shown = { when: (instant: string) => instant.slice(0, 10), titleOf: () => undefined }
  const chat = {
    sessionID: "ses_a",
    attemptId: 2,
    throughSeq: 20,
    handedInAt: "2026-10-20T10:00:00Z",
    title: "Fix insert",
    messageCount: 4,
    newerMessages: 0,
    lastActivityAt: "2026-10-22T10:00:00Z",
  }
  const bens = {
    ...chat,
    sessionID: null,
    title: null,
    newerMessages: null,
    othersSession: true as const,
    byName: "Ben",
    lastActivityAt: undefined,
  }
  const every = { everyChat: true as const, handedInChats: [chat] }

  const project = "github.com/ana/lab-4 · main · PR #7"
  expect(
    chatLists(
      {
        ...every,
        chatsToSubmit: [
          { ...chat, project },
          { ...chat, title: null },
        ],
      },
      t,
      shown,
    ),
  ).toEqual([
    {
      text: "dialog.assignment.task.everyChat=",
      chats: [
        "Fix insert · dialog.assignment.turnIn.messages=4 · 2026-10-22 · github.com/ana/lab-4 · main · PR #7",
        "dialog.assignment.turnIn.untitledChat= · dialog.assignment.turnIn.messages=4 · 2026-10-22",
      ],
    },
  ])
  // A classmate's goes in too, by whose it is alone; one shared and frozen has nothing left out of it to say.
  const sharedCards = [{ sessionID: "ses_a", state: "frozen" as const, frozenAt: "2026-10-22T09:30:00Z" }]
  const unnamed = { ...bens, byName: undefined }
  expect(chatLists({ ...every, groupChatID: null, sharedCards, chatsToSubmit: [bens, unnamed] }, t, shown)).toEqual([
    {
      text: "dialog.assignment.task.everyChatGroup=",
      chats: [
        "Ben · dialog.assignment.turnIn.messages=4",
        "dialog.assignment.turnIn.memberChat= · dialog.assignment.turnIn.messages=4",
      ],
    },
  ])
  expect(everyChatKey({ groupChatID: "gch_a" })).toBe("dialog.assignment.task.everyChatGroup")
  // The student's own begun since this device last read it has no session here yet, and is still theirs.
  const begun = { ...chat, sessionID: null, title: null, lastActivityAt: undefined }
  expect(chatLists({ ...every, groupChatID: "gch_a", chatsToSubmit: [begun] }, t, shown)[0]?.chats).toEqual([
    "dialog.assignment.turnIn.untitledChat= · dialog.assignment.turnIn.messages=4",
  ])
})

test("a member who only says they're ready is told which tasks take every chat once it is turned in", () => {
  const t = (key: string, params: { task: string }) => `${key.split(".").at(-1)}: ${params.task}`
  const titleOf = (index: number) => `Task ${index + 1}`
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
  const every = { ...task, everyChat: true as const }
  const tasks = [task, every, { ...every, optional: true }, { ...every, handedInAt: "2026-10-21T10:00:00Z" }]
  const team = (turnsIn: boolean) => ({
    name: "Team 5",
    members: ["Ana", "Ben"],
    ready: {
      said: false,
      ready: turnsIn ? ["Ben"] : [],
      waitingOn: turnsIn ? [] : ["Ben"],
      confirm: { id: 5, memberIds: [1, 2], turnsIn },
    },
  })

  expect(everyChatLater({ tasks, group: team(false) }, t, titleOf)).toEqual(["everyChat: Task 2"])
  // The last member's own turn-in lists the chats.
  expect(everyChatLater({ tasks, group: team(true) }, t, titleOf)).toEqual([])
  expect(everyChatLater({ tasks }, t, titleOf)).toEqual([])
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
