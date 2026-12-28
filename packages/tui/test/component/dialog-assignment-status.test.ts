import { expect, test } from "bun:test"
import type { Jolli } from "@opencode-ai/schema/jolli"
import {
  anotherSession,
  footerLine,
  submitsLine,
  taskCount,
  taskStatus,
  titleOf,
  turnInConfirmation,
  turnInDescription,
  turnInOutcome,
  waitingLine,
} from "../../src/component/dialog-assignment"

function task(overrides: Partial<Jolli.AssignmentTask> = {}): Jolli.AssignmentTask {
  return {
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
    ...overrides,
  }
}

const when = (instant: string) => instant.slice(0, 10)

test("says where a task stands", () => {
  expect(taskStatus(task(), when)).toBe("Not started")
  expect(taskStatus(task({ place: "web" }), when)).toBe("Do this task on the web")
  expect(taskStatus(task({ owed: false }), when)).toBe("No longer needed")
  expect(taskStatus(task({ handedInAt: "2026-10-21T10:00:00Z" }), when)).toBe("Handed in 2026-10-21")
})

test("puts the order blocker before a web-only task's generic standing", () => {
  const orderWait = { taskId: 40, taskName: "Review materials" }
  expect(taskStatus(task({ place: "web", orderWait }), when)).toBe("Submit Review materials first")
  expect(taskStatus(task({ place: "web", orderWait }), when, "es_MX.UTF-8")).toBe("Envía primero Review materials")
})

test("says an optional task is optional before where it stands", () => {
  expect(taskStatus(task({ optional: true }), when)).toBe("Optional · Not started")
  expect(taskStatus(task({ optional: true, place: "web" }), when)).toBe("Optional · Do this task on the web")
  expect(taskStatus(task({ optional: true, handedInAt: "2026-10-21T10:00:00Z" }), when)).toBe(
    "Optional · Handed in 2026-10-21",
  )
  expect(taskStatus(task({ optional: true, owed: false }), when)).toBe("No longer needed")
  expect(taskStatus(task({ owed: false, missed: true }), when)).toBe("Closed · Not submitted")
})

test("keeps optional status in complete localized waiting phrases", () => {
  const orderWait = { taskId: 40, taskName: "Review materials" }
  expect(taskStatus(task({ optional: true, orderWait }), when, "en_US.UTF-8")).toBe(
    "Optional · Submit Review materials first",
  )
  expect(taskStatus(task({ optional: true, orderWait, place: "web" }), when, "es_MX.UTF-8")).toBe(
    "Opcional · Envía primero Review materials",
  )
})

test("says how many chats are handed in at a task that takes several, and offers one more", () => {
  const chat = {
    sessionID: "ses_a",
    attemptId: 2,
    throughSeq: 20,
    handedInAt: "2026-10-20T10:00:00Z",
    title: null,
    messageCount: 4,
    newerMessages: 0,
  }
  const several = task({ chatsHandedIn: "several", handedInChats: [] })
  expect(taskStatus(several, when)).toBe("Not started")
  expect(taskStatus({ ...several, handedInChats: [chat] }, when)).toBe("In progress · 1 chat handed in")
  expect(taskStatus({ ...several, optional: true, handedInChats: [chat, chat] }, when)).toBe(
    "Optional · In progress · 2 chats handed in",
  )
  expect(taskStatus({ ...several, handedInChats: [chat, chat], handedInAt: "2026-10-21T10:00:00Z" }, when)).toBe(
    "Handed in 2026-10-21 · 2 chats handed in",
  )

  // One that takes every chat says so before the first is begun, and whose, not how many are handed in.
  const every = { ...several, everyChat: true as const }
  expect(taskStatus(every, when)).toBe("Not started · All your chats go in when you submit")
  expect(taskStatus({ ...every, handedInChats: [chat], groupChatID: null }, when)).toBe(
    "Not started · The whole group's chats go in when one of you submits",
  )
  expect(taskStatus({ ...every, handedInChats: [chat, chat], handedInAt: "2026-10-21T10:00:00Z" }, when)).toBe(
    "Handed in 2026-10-21 · 2 chats handed in",
  )

  expect(anotherSession(several)).toEqual({
    title: "New chat · Task 1 · CS 310 Lab Assistant",
    description: "Start another chat for this task",
  })
  expect(anotherSession(task()).title).toBe("Restart Task 1 · CS 310 Lab Assistant")
})

test("says which tasks turning in submits, and the messages it leaves out", () => {
  const chat = {
    sessionID: "ses_a",
    attemptId: 2,
    throughSeq: 20,
    handedInAt: "2026-10-20T10:00:00Z",
    title: null,
    messageCount: 4,
    newerMessages: 0,
  }
  const handed = task({ handedInAt: "2026-10-21T10:00:00Z" })
  const several = task({
    title: "Task 2",
    chatsHandedIn: "several",
    handedInChats: [chat, { ...chat, newerMessages: 12 }],
  })
  const optional = task({ title: "Task 3", optional: true })

  expect(turnInDescription({ tasks: [handed], tasksTotal: 1 })).toBe("Every task is handed in")
  expect(turnInDescription({ tasks: [handed, optional], tasksTotal: 1 })).toBe(
    "Every required task is handed in · 1 optional isn't handed in",
  )
  expect(turnInDescription({ tasks: [{ ...optional, handedInAt: handed.handedInAt }, optional], tasksTotal: 0 })).toBe(
    "No task is required · 1 optional isn't handed in",
  )
  // Not submitted yet, so never "handed in": the turn-in submits it.
  expect(turnInDescription({ tasks: [handed, several], tasksTotal: 2 })).toBe(
    "Also submits 1 task with the chats handed in",
  )
  expect(turnInDescription({ tasks: [several, several, optional, optional], tasksTotal: 2 })).toBe(
    "Also submits 2 tasks with the chats handed in · 2 optional aren't handed in",
  )
  // An optional one that holds chats was never submitted: its chats are handed in.
  expect(turnInDescription({ tasks: [handed, { ...several, optional: true }], tasksTotal: 1 })).toBe(
    "Every required task is handed in · 1 optional isn't submitted",
  )

  expect(submitsLine({ tasks: [handed, optional] })).toBeUndefined()
  expect(submitsLine({ tasks: [handed, several, { ...several, title: "Task 4", handedInChats: [chat] }] })).toBe(
    "This also submits Task 2 (CS 310 Lab Assistant) with 2 chats, leaving out 12 newer messages; Task 4 (CS 310 Lab Assistant) with 1 chat.",
  )
})

test("says that turning in submits every chat of a task that takes them all, and how much they hold", () => {
  const chat = {
    sessionID: "ses_a",
    attemptId: 2,
    throughSeq: 20,
    handedInAt: "2026-10-20T10:00:00Z",
    title: "Fix insert",
    messageCount: 4,
    newerMessages: 0,
  }
  const every = task({ chatsHandedIn: "several", everyChat: true, handedInChats: [], chatsToSubmit: [chat] })
  const bens = { ...chat, sessionID: null, title: null, othersSession: true as const, byName: "Ben", messageCount: 6 }

  expect(turnInDescription({ tasks: [every], tasksTotal: 1 })).toBe("Also submits 1 task with their chats")
  // The project of each, however many chats there are to name.
  const pull = (number: number) => ({ ...chat, project: `PR #${number} (github.com/cs310/lab4)` })
  expect(
    submitsLine({ tasks: [{ ...every, chatsToSubmit: [pull(12), chat, chat, { ...pull(15), title: null }] }] }),
  ).toEndWith(
    "The project of each chat of yours goes in with it: “Fix insert”, PR #12 (github.com/cs310/lab4); an untitled chat, PR #15 (github.com/cs310/lab4).",
  )
  expect(submitsLine({ tasks: [every] })).toBe(
    "This also submits Task 1 (CS 310 Lab Assistant) with every chat you started from it, handed in or not: 1 chat (“Fix insert”), 4 messages.",
  )
  expect(
    submitsLine({
      tasks: [
        {
          ...every,
          chatsToSubmit: [chat, bens],
          sharedCards: [{ sessionID: "ses_a", state: "frozen", frozenAt: "2026-10-22T09:30:00Z" }],
        },
      ],
      group: { name: "Team 5", members: ["Ana", "Ben"] },
    }),
  ).toBe(
    "This also submits Task 1 (CS 310 Lab Assistant) with every chat your group started from it, shared with the group or not: 2 chats (“Fix insert”, Ben's chat), 10 messages. What was written in the group chat, and the sessions shared there, go in too.",
  )
})

test("says which chats turning in leaves out, and what else goes in with a task it submits", () => {
  const chat = {
    sessionID: "ses_a",
    attemptId: 2,
    throughSeq: 20,
    handedInAt: "2026-10-20T10:00:00Z",
    title: null,
    messageCount: 4,
    newerMessages: 1,
  }
  const several = task({ chatsHandedIn: "several", handedInChats: [chat], chatsNotHandedIn: ["ses_b", "ses_c"] })
  const line =
    "This also submits Task 1 (CS 310 Lab Assistant) with 1 chat, leaving out 1 newer message and 2 of your chats not handed in."
  const group = { name: "Team 5", members: ["Ana", "Ben"] }

  expect(submitsLine({ tasks: [several] })).toBe(line)
  expect(submitsLine({ tasks: [{ ...several, submitMakesSummary: true }], group })).toBe(
    `${line} What was written in the group chat, and the sessions shared there, go in too. An AI summary of each chat is made afterwards.`,
  )
  // Each chat is named as far as it can be: by its title, a classmate's by whose it is, one not on this machine by none.
  const titled = {
    ...several,
    handedInChats: [
      { ...chat, title: "Fix insert" },
      { ...chat, sessionID: null, byName: "Ben" },
    ],
  }
  expect(submitsLine({ tasks: [titled] }, (id) => ({ ses_b: "Why does insert lose the tail of the list?" })[id])).toBe(
    "This also submits Task 1 (CS 310 Lab Assistant) with 2 chats (“Fix insert”, Ben's chat), leaving out 2 newer messages and 2 of your chats not handed in (“Why does insert lose the tail…” and 1 more).",
  )
  // A session shared and then frozen goes in only up to the freeze, so what came after is said to stay out.
  const frozen = (sessionID: string) => ({ sessionID, state: "frozen" as const, frozenAt: "2026-10-22T09:30:00Z" })
  const shared = { ...several, chatsNotHandedIn: undefined, sharedCards: [frozen("ses_b")] }
  const titles = (id: string) => ({ ses_b: "Plan" })[id]
  expect(submitsLine({ tasks: [shared], group }, titles)).toEndWith(
    "go in too. 1 of your sessions shared there is frozen (“Plan”): what you wrote in it since is left out unless you share it again or hand it in.",
  )
  expect(
    submitsLine({ tasks: [{ ...shared, sharedCards: [frozen("ses_b"), frozen("ses_c")] }], group }, titles),
  ).toEndWith(
    "2 of your sessions shared there are frozen (“Plan” and 1 more): what you wrote in them since is left out unless you share them again or hand them in.",
  )
  // Shared again since, it goes in whole.
  expect(
    submitsLine({
      tasks: [{ ...shared, sharedCards: [frozen("ses_b"), { sessionID: "ses_b", state: "live" }] }],
      group,
    }),
  ).toEndWith("go in too.")
  // Nothing is submitted by the turn-in, so nothing goes in with it.
  expect(submitsLine({ tasks: [task({ handedInAt: "2026-10-21T10:00:00Z" })], group })).toBeUndefined()
})

test("counts optional tasks apart from the ones to hand in", () => {
  const summary = {
    id: "40",
    courseId: "7",
    courseCode: "CS 310",
    title: "Lab 4",
    dueAt: null,
    stopAtDue: false,
    tasksHandedIn: 1,
    tasksTotal: 2,
  }
  expect(taskCount(summary)).toBe("1/2 tasks handed in")
  expect(taskCount({ ...summary, optionalHandedIn: 0, optionalTotal: 1 })).toBe("1/2 tasks handed in · 0/1 optional")
  expect(taskCount({ ...summary, tasksHandedIn: 0, tasksTotal: 0, optionalHandedIn: 1, optionalTotal: 2 })).toBe(
    "1/2 optional tasks handed in",
  )
})

test("at group work, says who handed a task in, and names the group in the title", () => {
  const handedIn = { handedInAt: "2026-10-21T10:00:00Z", handedInByClassmate: true as const }
  expect(taskStatus(task({ ...handedIn, handedInByName: "Ben" }), when)).toBe("Handed in by Ben 2026-10-21")
  // A classmate the gateway can't name (deactivated, purged) is still never read as the viewer.
  expect(taskStatus(task(handedIn), when)).toBe("Handed in by a group member 2026-10-21")
  expect(taskStatus(task({ handedInAt: "2026-10-21T10:00:00Z" }), when)).toBe("Handed in 2026-10-21")
  const assignment = {
    id: "40",
    courseId: "7",
    courseCode: "CS 310",
    title: "Lab 3",
    dueAt: null,
    stopAtDue: false,
    tasksHandedIn: 0,
    tasksTotal: 1,
    description: "",
    authorName: null,
    turnedIn: false,
    readyToTurnIn: false,
    tasks: [task()],
  } satisfies Jolli.Assignment
  expect(titleOf(assignment)).toBe("Lab 3")
  expect(titleOf({ ...assignment, group: { name: "Team 3", members: ["Ana", "Ben"] } })).toBe(
    "Lab 3 · Team 3: Ana, Ben",
  )
  expect(titleOf(undefined)).toBe("Assignment")
})

test("at a group's work that waits for every member, says whose word is left and what turning in does", () => {
  const team = (ready: { said: boolean; ready: string[]; waitingOn: string[] }): Jolli.Assignment => ({
    id: "40",
    courseId: "7",
    courseCode: "CS 310",
    title: "Lab 4",
    description: "",
    dueAt: null,
    stopAtDue: false,
    authorName: "Prof. Okafor",
    tasksHandedIn: 0,
    tasksTotal: 0,
    turnedIn: false,
    readyToTurnIn: true,
    tasks: [task({ optional: true })],
    group: {
      name: "Team 5",
      members: ["Ana", "Ben", "Cy"],
      ready: { ...ready, confirm: { id: 5, memberIds: [1, 2, 3], turnsIn: ready.waitingOn.length === 0 } },
    },
  })

  const first = team({ said: false, ready: ["Ben"], waitingOn: ["Cy"] })
  expect(turnInDescription(first)).toBe("Turns it in for your group once everyone is ready")
  // Nothing is submitted or left out by it, so nothing is said of the tasks.
  expect(turnInConfirmation(first)).toBe(
    "Ready: Ben · Not yet: Cy. This says you're ready. It's turned in for Team 5 once Cy says ready too.",
  )
  expect(waitingLine(first)).toBeUndefined()
  // But for the chats of theirs that go in when the last member turns it in, without them being asked again.
  const every = task({ chatsHandedIn: "several", everyChat: true, chatsToSubmit: [] })
  expect(turnInConfirmation({ ...first, tasks: [every] })).toEndWith(
    "once Cy says ready too. When it's turned in, every chat you started from Task 1 goes in too, handed in or not.",
  )

  const last = team({ said: false, ready: ["Ben", "Cy"], waitingOn: [] })
  expect(turnInConfirmation(last)).toStartWith(
    "Ready: Ben, Cy · you're the last one. This turns it in for Team 5 now. Prof. Okafor can review it once it's turned in.",
  )
  expect(turnInConfirmation(last)).toContain("Optional, not handed in: Task 1")

  const said = team({ said: true, ready: ["Ben"], waitingOn: ["Cy"] })
  expect(waitingLine(said)).toBe(
    "You're ready. Lab 4 is turned in once Cy says ready too. You can take that back on the web until then.",
  )
  expect(waitingLine({ ...said, readyToTurnIn: false })).toBeUndefined()

  // Only an assignment that reads as turned in is said to be.
  expect(turnInOutcome({ ...last, turnedIn: true, readyToTurnIn: false })).toEqual({
    message: "Turned in Lab 4.",
    variant: "success",
  })
  expect(turnInOutcome(said).message).toStartWith("You're ready. Lab 4 is turned in once Cy says ready too.")
  expect(turnInOutcome(said)).toMatchObject({ variant: "success", duration: 8000 })
  // It closed meanwhile: no one left can say they're ready.
  expect(turnInOutcome({ ...said, readyToTurnIn: false })).toMatchObject({
    message:
      "You're marked as ready, but Lab 4 isn't turned in, and it isn't taking submissions now. Ask your teacher.",
    variant: "warning",
  })
  // Or who the student is couldn't be read.
  expect(
    turnInOutcome({ ...said, readyToTurnIn: false, group: { name: "Team 5", members: ["Ana", "Ben", "Cy"] } }),
  ).toMatchObject({
    message: "You're marked as ready, but Lab 4 isn't turned in. Check on the web who still has to say so.",
    variant: "warning",
  })
})

test("under a group's tasks, says how the turn-in stands where no Turn in row does", () => {
  const team = (
    ready: { said: boolean; ready: string[]; waitingOn: string[]; workLeft?: true } | undefined,
    overrides: Partial<Jolli.Assignment> = {},
  ): Jolli.Assignment => ({
    id: "40",
    courseId: "7",
    courseCode: "CS 310",
    title: "Lab 4",
    description: "",
    dueAt: null,
    stopAtDue: false,
    authorName: null,
    tasksHandedIn: 0,
    tasksTotal: 1,
    turnedIn: false,
    readyToTurnIn: false,
    tasks: [task()],
    group: {
      name: "Team 5",
      members: ["Ana", "Ben", "Cy"],
      ...(ready
        ? { ready: { ...ready, confirm: { id: 5, memberIds: [1, 2, 3], turnsIn: ready.waitingOn.length === 0 } } }
        : { readyUnknown: true as const }),
    },
    ...overrides,
  })
  const left = "There is still work to submit before it can be turned in."

  // The others wait for the last member, whose Turn in row is gone until the work is in.
  const last = team({ said: false, ready: ["Ben", "Cy"], waitingOn: [], workLeft: true })
  expect(footerLine(last)).toBe(`Ready: Ben, Cy · you're the last one. ${left}`)
  // Where what to do first is known, that is said instead.
  expect(footerLine({ ...last, tasks: [task({ optional: true })] })).toBe(
    "Ready: Ben, Cy · you're the last one. Hand in at least one optional task before turning in this assignment.",
  )
  // With the work in, the Turn in row says the rest.
  expect(
    footerLine(team({ said: false, ready: ["Ben", "Cy"], waitingOn: [] }, { readyToTurnIn: true })),
  ).toBeUndefined()

  // An earlier member can say they're ready, so isn't asked for work first, but hears that some is left.
  const first = team({ said: false, ready: [], waitingOn: ["Ben", "Cy"], workLeft: true }, { readyToTurnIn: true })
  expect(footerLine({ ...first, tasks: [task({ optional: true })] })).toBeUndefined()
  expect(turnInConfirmation(first)).toEndWith(`once Ben and Cy say ready too. ${left}`)
  const said = team({ said: true, ready: [], waitingOn: ["Ben", "Cy"], workLeft: true }, { readyToTurnIn: true })
  expect(footerLine(said)).toBe(
    `You're ready. Lab 4 is turned in once Ben and Cy say ready too. You can take that back on the web until then. ${left}`,
  )

  // Closed before the others were ready, it no longer waits for them.
  expect(footerLine(team({ said: true, ready: [], waitingOn: ["Ben", "Cy"] }))).toBe(
    "You're marked as ready, but Lab 4 isn't turned in, and it isn't taking submissions now. Ask your teacher.",
  )

  expect(footerLine(team(undefined))).toBe(
    "Couldn't check who in your group is ready. Try again in a minute, or turn it in on the web.",
  )
})
