import { expect, test } from "bun:test"
import en from "./i18n/en"
import { assignmentDescription, sessionWords, shortTime, standingLabel, taskAccessLabel, taskLine } from "./task-copy"
import { readTaskHeading, type CourseTaskCall, type CourseTaskOutput } from "./task"

const t = (key: keyof typeof en, params: Record<string, string | number> = {}) =>
  en[key].replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(params[name]))

const model = { providerID: "jolli", id: "tutor" }

// Answers `get` with the session's task binding and `tasks` with the assignment's task lists.
const course =
  (bound: CourseTaskOutput, lists: CourseTaskOutput): CourseTaskCall =>
  async (method) =>
    method === "get" ? bound : lists

test("reads a workable task's standing, and an unlisted session as not a task", async () => {
  const call = course(
    { assignmentId: "a1", partId: "p1" },
    {
      tasks: [
        {
          title: "Proof",
          assistantId: "as1",
          partId: "p1",
          model,
          standing: { kind: "in-progress", optional: false },
        },
      ],
    },
  )

  expect(await readTaskHeading({ call, sessionID: "s1", courseId: "c1" })).toEqual({
    title: "Proof",
    standing: { kind: "in-progress", optional: false },
    access: "workable",
  })
  expect(await readTaskHeading({ call: course(null, {}), sessionID: "s1", courseId: "c1" })).toBeNull()
})

test("carries the task's due date to its line, and says none from a Core that sends none", async () => {
  const dueAt = "2026-12-20T09:00:00.000Z"
  const row = { title: "Proof", partId: "p1", standing: { kind: "in-progress", optional: false } }

  const read = (lists: CourseTaskOutput) =>
    readTaskHeading({ call: course({ assignmentId: "a1", partId: "p1" }, lists), sessionID: "s1", courseId: "c1" })

  const workable = await read({ tasks: [{ ...row, assistantId: "as1", model, dueAt }] })
  const listed = await read({ tasks: [], unavailable: [{ ...row, readOnly: true, dueAt }] })

  const missed = await read({
    tasks: [],
    unavailable: [{ ...row, standing: { kind: "not-owed", optional: false, missed: true }, readOnly: true, dueAt }],
  })

  const older = await read({ tasks: [{ ...row, assistantId: "as1", model }] })

  expect(workable && taskLine(t, workable)).toBe(`In progress · Due ${shortTime(dueAt)} · Proof`)
  expect(listed?.dueAt).toBe(dueAt)
  // A missed task is read-only, and its header still says it closed unsubmitted, and when: the date before the title,
  // which the composer cuts first.
  expect(missed).toMatchObject({ access: "read-only" })
  expect(missed && taskLine(t, missed)).toBe(`Closed · Not submitted · Due ${shortTime(dueAt)} · Proof`)
  expect(older && taskLine(t, older)).toBe("In progress · Proof")
})

// The composer cuts the end of a long pill: the date must not be behind what a line says of the task's chats.
test("a task that takes several chats says how many are handed in after its due date", () => {
  const dueAt = "2026-12-20T09:00:00.000Z"
  const task = { title: "Proof", dueAt }
  const several = { kind: "in-progress", optional: false, chatsHandedIn: 2 } as const

  // The task itself is still to be submitted.
  expect(taskLine(t, { ...task, standing: several })).toBe(
    `In progress · Due ${shortTime(dueAt)} · Chats handed in: 2 · Proof`,
  )
  expect(taskLine(t, { standing: { ...several, optional: true, chatsHandedIn: 1 } })).toBe(
    "Optional · In progress · Chats handed in: 1",
  )
  expect(taskLine(t, { standing: { ...several, kind: "not-started", chatsHandedIn: 0 } })).toBe("Not started")
  expect(taskLine(t, { standing: { ...several, kind: "not-owed", missed: true } })).toBe("Closed · Not submitted")
})

test("a task that takes every chat says so after its due date, before the first is begun", () => {
  const dueAt = "2026-12-20T09:00:00.000Z"
  const task = { title: "Proof", dueAt }
  const own = { kind: "not-started", optional: false, chatsHandedIn: 0, everyChat: "own" } as const
  const group = { ...own, kind: "in-progress", optional: true, chatsHandedIn: 1, everyChat: "group" } as const

  expect(taskLine(t, { ...task, standing: own })).toBe(
    `Not started · Due ${shortTime(dueAt)} · All your chats go in when you submit · Proof`,
  )
  // It doesn't say how many are handed in: all of them go in.
  expect(taskLine(t, { ...task, standing: group })).toBe(
    `Optional · In progress · Due ${shortTime(dueAt)} · The whole group's chats go in when one of you submits · Proof`,
  )
  expect(
    taskLine(t, { ...task, standing: { ...own, kind: "waiting", orderWait: { taskName: "Task 1", taskId: 1 } } }),
  ).toBe(`Submit Task 1 first · Due ${shortTime(dueAt)} · Proof`)
})

test("tells a read-only task from one unavailable for now, and rejects an unreadable reply", async () => {
  const listed = (readOnly: boolean) =>
    course(
      { assignmentId: "a1", partId: "p1" },
      {
        tasks: [],
        unavailable: [{ title: "Proof", partId: "p1", standing: { kind: "submitted", optional: false }, readOnly }],
      },
    )

  expect(await readTaskHeading({ call: listed(true), sessionID: "s1", courseId: "c1" })).toMatchObject({
    access: "read-only",
  })
  expect(await readTaskHeading({ call: listed(false), sessionID: "s1", courseId: "c1" })).toMatchObject({
    access: "unavailable",
  })
  expect(
    await readTaskHeading({
      call: course({ assignmentId: "a1", partId: "gone" }, { tasks: [] }),
      sessionID: "s1",
      courseId: "c1",
    }),
  ).toBeUndefined()
  await expect(
    readTaskHeading({
      call: course({ assignmentId: "a1", partId: "p1" }, { error: "x" }),
      sessionID: "s1",
      courseId: "c1",
    }),
  ).rejects.toThrow("Unreadable course task list")
})

test("keeps a closed assignment's target and explains its restriction", async () => {
  const assignment = {
    id: "a1",
    courseId: "c1",
    title: "Practice",
    courseCode: "MATH",
    dueAt: null,
    stopAtDue: false,
    tasksHandedIn: 0,
    tasksTotal: 1,
  }

  const call = course(
    { assignmentId: "a1", partId: "p1" },
    {
      assignment,
      tasks: [],
      unavailable: [
        {
          title: "Proof",
          partId: "p1",
          standing: { kind: "in-progress", optional: false },
          readOnly: true,
          reason: "assignment-closed",
        },
      ],
    },
  )

  expect(await readTaskHeading({ call, sessionID: "s1", courseId: "c1" })).toMatchObject({
    assignment,
    access: "read-only",
    reason: "assignment-closed",
  })
  expect(taskAccessLabel(t, true, "assignment-closed")).toBe("Read-only · Assignment closed")
  expect(taskAccessLabel(t, false, "assistant-closed")).toBe("Unavailable · Assistant closed")
})

test("words standings and progress as the TUI does", () => {
  expect(standingLabel(t, { kind: "not-started", optional: true })).toBe("Optional · Not started")
  expect(standingLabel(t, { kind: "not-owed", optional: false })).toBe("No longer needed")
  expect(standingLabel(t, { kind: "not-owed", optional: false, missed: true })).toBe("Closed · Not submitted")
  expect(
    standingLabel(t, {
      kind: "waiting",
      optional: false,
      orderWait: { taskName: "Task 1", taskId: 1 },
    }),
  ).toBe("Submit Task 1 first")
  // At group work a classmate's hand-in says who, or that a classmate did; the viewer's own reads plainly.
  const handedIn = { kind: "handed-in", optional: false } as const
  expect(standingLabel(t, { ...handedIn, handedInByClassmate: true, handedInByName: "Ben" })).toBe("Handed in by Ben")
  expect(standingLabel(t, { ...handedIn, handedInByClassmate: true })).toBe("Handed in by a group member")
  expect(standingLabel(t, handedIn)).toBe("Handed in")
  // Beside its own session, such a task takes one more chat; a participation task, a new practice session.
  const begun = { kind: "in-progress", optional: false } as const
  expect(sessionWords(t, { restartable: true, standing: { ...begun, chatsHandedIn: 0 } })).toEqual({
    resume: "Continue",
    again: "New chat",
  })
  expect(sessionWords(t, { restartable: true, standing: begun })).toEqual({
    resume: "Continue practicing",
    again: "Restart",
  })

  const summary = {
    id: "a1",
    courseId: "c1",
    courseCode: "MATH",
    title: "Week 1",
    dueAt: null,
    stopAtDue: false,
    tasksHandedIn: 1,
    tasksTotal: 2,
  }

  expect(assignmentDescription(t, { ...summary, optionalHandedIn: 0, optionalTotal: 1 })).toBe(
    "MATH · 1/2 tasks handed in · 0/1 optional",
  )
  expect(
    assignmentDescription(t, { ...summary, tasksTotal: 0, tasksHandedIn: 0, optionalTotal: 2, optionalHandedIn: 1 }),
  ).toBe("MATH · 1/2 optional tasks handed in")
})

// v1 `groupShareTarget`: a session is offered for its group's task chat only at a group's task with a chat, before the
// group hands the task in or turns the assignment in, and never at a participation. Unlike v1, only at a task that can
// be worked on now.
test("offers a group task's session for its task chat only while the group may still share it", async () => {
  const assignment = {
    id: "a1",
    courseId: "c1",
    title: "Group proofs",
    courseCode: "MATH",
    dueAt: "2026-12-20T09:00:00.000Z",
    stopAtDue: true,
    tasksHandedIn: 0,
    tasksTotal: 1,
  }

  const group = { id: 12, name: "Proof group", members: ["Ada", "Sam"], lines: [], submitted: [] }

  const row = {
    title: "Proof",
    assistantId: "as1",
    partId: "p1",
    model,
    groupChatID: null,
    sharedCards: [
      { sessionID: "s1", state: "frozen", frozenAt: "2026-12-18T09:00:00.000Z" },
      { sessionID: "s1", state: "frozen", frozenAt: "2026-12-19T09:00:00.000Z" },
      { sessionID: "other", state: "live" },
    ],
  }

  const read = (lists: CourseTaskOutput) =>
    readTaskHeading({ call: course({ assignmentId: "a1", partId: "p1" }, lists), sessionID: "s1", courseId: "c1" })

  expect((await read({ assignment, group, tasks: [row] }))?.share).toEqual({
    assignmentId: "a1",
    partId: "p1",
    groupChatID: null,
    groupName: "Proof group",
    members: ["Ada", "Sam"],
    closesAt: "2026-12-20T09:00:00.000Z",
    // The latest freeze of this session's own cards; a classmate's live card is not its standing.
    card: { state: "frozen", frozenAt: "2026-12-19T09:00:00.000Z" },
  })
  // One live card of the session makes it live, however many are frozen.
  expect(
    (
      await read({
        assignment,
        group,
        tasks: [{ ...row, sharedCards: [...row.sharedCards, { sessionID: "s1", state: "live" }] }],
      })
    )?.share?.card,
  ).toEqual({ state: "live" })

  const none = [
    { assignment, tasks: [row] },
    { assignment, group: { id: 12, lines: [], submitted: [] }, tasks: [row] },
    { assignment, group, tasks: [Object.fromEntries(Object.entries(row).filter(([key]) => key !== "groupChatID"))] },
    { assignment, group, tasks: [{ ...row, participation: true }] },
    { assignment: { ...assignment, turnedInAt: "2026-12-19T10:00:00.000Z" }, group, tasks: [row] },
    {
      assignment,
      group,
      tasks: [],
      unavailable: [
        {
          ...row,
          standing: { kind: "handed-in", optional: false, handedInAt: "2026-12-19T10:00:00.000Z" },
          readOnly: true,
        },
      ],
    },
    // A task that can't be worked on, for good or for now, is not offered even before a hand-in.
    ...[
      { readOnly: true, reason: "assignment-closed" },
      { readOnly: false, reason: "assistant-closed" },
    ].map((closed) => ({
      assignment,
      group,
      tasks: [],
      unavailable: [{ ...row, standing: { kind: "in-progress", optional: false }, ...closed }],
    })),
  ]

  expect(await Promise.all(none.map(async (lists) => (await read(lists))?.share))).toEqual(none.map(() => undefined))
})
