import { describe, expect, test } from "bun:test"
import type { InteractiveCourseTask } from "../../src/context/client"
import { readTaskHeading } from "../../src/feature-plugins/jolli/task-header"
import {
  assignmentDescription,
  sessionWords,
  standingLabel,
  taskLine,
  taskOrderCopy,
} from "../../src/feature-plugins/jolli/task-copy"

const location = { directory: "/work" }

function request(answers: { get: unknown; tasks?: unknown }) {
  const calls: string[] = []
  const call: InteractiveCourseTask = async (input) => {
    calls.push(input.method)
    if (input.method === "get") return { output: answers.get } as never
    return { output: answers.tasks } as never
  }
  return { call, calls }
}

describe("task header", () => {
  test("a task being worked on reads as its standing and title", async () => {
    const fixture = request({
      get: { assignmentId: "org:3", partId: "org:30" },
      tasks: {
        tasks: [
          {
            title: "Task 1 · Proof",
            assistantId: "7",
            partId: "org:30",
            model: { providerID: "jolli-anthropic", id: "m" },
            standing: { kind: "in-progress", optional: false },
          },
        ],
      },
    })
    const heading = await readTaskHeading({ request: fixture.call, sessionID: "ses_1", courseId: "org:42", location })
    expect(heading).toEqual({
      title: "Task 1 · Proof",
      standing: { kind: "in-progress", optional: false },
      access: "workable",
    })
    expect(taskLine(heading!)).toBe("In progress · Task 1 · Proof")
    expect(fixture.calls).toEqual(["get", "tasks"])
  })

  test("a handed-in task is read-only", async () => {
    const fixture = request({
      get: { assignmentId: "org:3", partId: "org:30" },
      tasks: {
        tasks: [],
        unavailable: [
          {
            title: "Task 1 · Proof",
            partId: "org:30",
            standing: { kind: "submitted", optional: false, handedInAt: "2026-10-12T10:00:00Z" },
            readOnly: true,
          },
        ],
      },
    })
    const heading = await readTaskHeading({ request: fixture.call, sessionID: "ses_1", courseId: "org:42", location })
    expect(heading?.access).toBe("read-only")
    expect(taskLine(heading!)).toStartWith("Submitted ")
  })

  test("a started task whose assistant closed is unavailable for now, not read-only", async () => {
    const fixture = request({
      get: { assignmentId: "org:3", partId: "org:30" },
      tasks: {
        tasks: [],
        unavailable: [
          {
            title: "Task 1 · Proof",
            partId: "org:30",
            standing: { kind: "in-progress", optional: false },
            readOnly: false,
          },
        ],
      },
    })
    const heading = await readTaskHeading({ request: fixture.call, sessionID: "ses_1", courseId: "org:42", location })
    expect(heading?.access).toBe("unavailable")
  })

  test("a session that is not a task has no header and asks nothing more", async () => {
    const fixture = request({ get: null })
    expect(
      await readTaskHeading({ request: fixture.call, sessionID: "ses_1", courseId: "org:42", location }),
    ).toBeNull()
    expect(fixture.calls).toEqual(["get"])
  })

  test("Core's error reply for a failed gateway is a failed read, not a session without a task", async () => {
    // Core answers a gateway failure with `{ error }` rather than rejecting; the header must keep what it showed.
    const fixture = request({ get: { assignmentId: "org:3", partId: "org:30" }, tasks: { error: "网关不可达" } })
    await expect(
      readTaskHeading({ request: fixture.call, sessionID: "ses_1", courseId: "org:42", location }),
    ).rejects.toThrow()
    await expect(
      readTaskHeading({
        request: request({ get: { error: "x" } }).call,
        sessionID: "ses_1",
        courseId: "org:42",
        location,
      }),
    ).rejects.toThrow()
  })
})

describe("task copy", () => {
  test("words each standing, optional tasks and order waits in English and Spanish", () => {
    expect(standingLabel({ kind: "web", optional: false })).toBe("Do this task on the web")
    expect(standingLabel({ kind: "not-started", optional: true })).toBe("Optional · Not started")
    expect(standingLabel({ kind: "not-owed", optional: false })).toBe("No longer needed")
    expect(standingLabel({ kind: "not-owed", optional: false, missed: true })).toBe("Closed · Not submitted")
    expect(
      standingLabel({ kind: "waiting", optional: false, orderWait: { taskId: 1, taskName: "Proof 1" } }, "en_US"),
    ).toBe("Submit Proof 1 first")
    expect(
      standingLabel({ kind: "waiting", optional: true, orderWait: { taskId: 1, taskName: "Proof 1" } }, "es_ES.UTF-8"),
    ).toBe("Opcional · Envía primero Proof 1")
    expect(standingLabel({ kind: "handed-in", optional: false, handedInAt: "x" }, "en", () => "Oct 12")).toBe(
      "Handed in Oct 12",
    )
    expect(taskOrderCopy("Proof 1", "en").refusal).toBe("Tasks in this assignment go in order. Submit Proof 1 first.")
  })

  test("another session beside a task's own is practice, or one more chat where the task takes several", () => {
    const task = { title: "Task 1", standing: { kind: "in-progress", optional: false } } as const
    expect(sessionWords(task).resume).toBe("Continue")
    expect(sessionWords({ ...task, restartable: true })).toEqual({
      resume: "Continue practicing",
      again: "Restart Task 1",
      note: "Start a new practice session",
    })
    expect(sessionWords({ ...task, restartable: true, standing: { ...task.standing, chatsHandedIn: 0 } })).toEqual({
      resume: "Continue",
      again: "New chat · Task 1",
      note: "Start another chat for this task",
    })
  })

  test("a task's line ends with its due date, and says none for a task without one", () => {
    const at = () => "Feb 12"
    const task = { standing: { kind: "in-progress", optional: false }, title: "Task 1 · Proof" } as const
    expect(taskLine({ ...task, dueAt: "x" }, at)).toBe("In progress · Task 1 · Proof · Due Feb 12")
    expect(taskLine({ ...task, dueAt: null }, at)).toBe("In progress · Task 1 · Proof")
    expect(taskLine({ dueAt: "x" }, at)).toBe("Due Feb 12")
  })

  // A dialog cuts the end of a long row: the date must not be behind what a line says of the task's chats.
  test("a task that takes several chats says how many are handed in after its due date", () => {
    const at = () => "Feb 12"
    const several = { kind: "in-progress", optional: false, chatsHandedIn: 2 } as const
    // The task itself is still to be submitted.
    expect(taskLine({ standing: several, title: "Task 1 · Proof", dueAt: "x" }, at)).toBe(
      "In progress · Task 1 · Proof · Due Feb 12 · 2 chats handed in",
    )
    expect(taskLine({ standing: { ...several, optional: true, chatsHandedIn: 1 } }, at)).toBe(
      "Optional · In progress · 1 chat handed in",
    )
    expect(taskLine({ standing: { ...several, kind: "not-started", chatsHandedIn: 0 } }, at)).toBe("Not started")
    expect(taskLine({ standing: { ...several, kind: "handed-in", handedInAt: "x" } }, at)).toBe(
      "Handed in Feb 12 · 2 chats handed in",
    )
    expect(taskLine({ standing: { ...several, kind: "not-owed", missed: true } }, at)).toBe("Closed · Not submitted")
  })

  test("a task that takes every chat says so after its due date, before the first is begun", () => {
    const at = () => "Feb 12"
    const own = { kind: "not-started", optional: false, chatsHandedIn: 0, everyChat: "own" } as const
    const group = { ...own, kind: "in-progress", optional: true, chatsHandedIn: 1, everyChat: "group" } as const
    expect(taskLine({ standing: own, dueAt: "x" }, at)).toBe(
      "Not started · Due Feb 12 · All your chats go in when you submit",
    )
    // It doesn't say how many are handed in: all of them go in.
    expect(taskLine({ standing: group, title: "Task 1 · Proof", dueAt: "x" }, at)).toBe(
      "Optional · In progress · Task 1 · Proof · Due Feb 12 · The whole group's chats go in when one submits",
    )
    expect(
      taskLine(
        { standing: { ...own, kind: "waiting", orderWait: { taskId: 1, taskName: "Proof 1" } }, dueAt: "x" },
        at,
      ),
    ).toEndWith(" · Due Feb 12")
  })

  test("at group work, says which classmate handed a task in, and the viewer's own reads plainly", () => {
    const at = () => "Oct 12"
    const handedIn = { kind: "handed-in", optional: false, handedInAt: "x" } as const
    expect(standingLabel({ ...handedIn, handedInByClassmate: true, handedInByName: "Ben" }, "en", at)).toBe(
      "Handed in by Ben Oct 12",
    )
    // A classmate the gateway can't name (deactivated, purged) is still never read as the viewer.
    expect(standingLabel({ ...handedIn, handedInByClassmate: true }, "en", at)).toBe(
      "Handed in by a group member Oct 12",
    )
    expect(standingLabel({ ...handedIn, kind: "submitted", handedInByClassmate: true }, "en", at)).toBe(
      "Handed in by a group member Oct 12",
    )
    expect(standingLabel(handedIn, "en", at)).toBe("Handed in Oct 12")
  })

  test("describes an assignment by course, due date and progress", () => {
    const summary = {
      id: "3",
      courseId: "42",
      courseCode: "CS",
      title: "Practice",
      dueAt: "2026-10-20T23:59:00Z",
      stopAtDue: false,
      tasksHandedIn: 1,
      tasksTotal: 2,
      optionalHandedIn: 0,
      optionalTotal: 1,
    }
    expect(assignmentDescription(summary, () => "Oct 20")).toBe("CS · Due Oct 20 · 1/2 tasks handed in · 0/1 optional")
    expect(assignmentDescription({ ...summary, dueAt: null, tasksTotal: 0, tasksHandedIn: 0 })).toBe(
      "CS · 0/1 optional tasks handed in",
    )
  })
})
