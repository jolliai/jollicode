import { expect, test } from "bun:test"
import en from "./i18n/en"
import { assignmentDescription, standingLabel, taskAccessLabel } from "./task-copy"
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
