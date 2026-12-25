import { expect, test } from "bun:test"
import type { Jolli } from "@opencode-ai/schema/jolli"
import {
  anotherSession,
  submitsLine,
  taskCount,
  taskStatus,
  titleOf,
  turnInDescription,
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
