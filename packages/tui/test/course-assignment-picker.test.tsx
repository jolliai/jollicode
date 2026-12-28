import { expect, spyOn, test } from "bun:test"
import * as Open from "@opencode/util/open"
import { InputRenderable } from "@opentui/core"
import { Schema } from "effect"
import type { InteractiveCourseTask } from "../src/context/client"
import { createAppFixture } from "./fixture/app"
import { directory, json, worktree } from "./fixture/tui-client"

// The assignment picker belongs to the Jolli plugin, which offers it while course sessions are on.
function jolliFlags(url: URL) {
  const location = { directory, project: { id: "proj_test", directory: worktree, canonical: worktree } }
  if (url.pathname === "/api/experimental/flag")
    return json({ location, data: { jolli_login: true, jolli_session: true } })
  if (url.pathname === "/api/experimental/jolli/course")
    return json({ status: "unreachable", courses: [], assistants: [], modelTiers: {} })
  return undefined
}

test.each([
  { name: "the course flag is disabled", enabled: false, interactive: true },
  { name: "the course flag is not reported", enabled: undefined, interactive: true },
  { name: "the interactive channel is unavailable", enabled: true, interactive: false },
])("hides course assignments when $name", async (input) => {
  await using setup = await createAppFixture({
    width: 92,
    height: 28,
    interactiveCourseTask: input.interactive
      ? async () => {
          throw new Error("An unavailable assignment picker must not issue requests")
        }
      : undefined,
    fetch(url) {
      if (url.pathname === "/api/experimental/jolli/course")
        return json({ status: "unreachable", courses: [], assistants: [], modelTiers: {} })
      if (url.pathname !== "/api/experimental/flag") return
      return json({
        location: { directory },
        // Jolli login stays on, so each case differs only by the condition it names.
        data: input.enabled === undefined ? { jolli_login: true } : { jolli_login: true, jolli_session: input.enabled },
      })
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("ctrl+p commands"))
  setup.mockInput.pressKey("p", { ctrl: true })
  await setup.waitForFrame(
    (frame) => frame.includes("Commands") && setup.renderer.currentFocusedRenderable instanceof InputRenderable,
  )
  await setup.mockInput.typeText("Course assignments")
  await setup.waitForFrame((frame) => frame.includes("No results found"))
})

test("opens a course task through the private standalone assignment picker", async () => {
  const sent: Parameters<InteractiveCourseTask>[0][] = []
  const sessionReads = new Set<string>()
  let sessionLoaded = false
  const assignment = {
    id: "school:math:1",
    courseId: "school:math:1",
    courseCode: "Math",
    title: "Course fixture",
    dueAt: null,
    stopAtDue: false,
    tasksHandedIn: 0,
    tasksTotal: 1,
  }
  const task = {
    title: "Task 1 · Proof tutor",
    assistantId: "school:math:3",
    partId: "school:math:5",
    model: { providerID: "jolli-google", id: "course-model" },
  }
  await using setup = await createAppFixture({
    width: 92,
    height: 28,
    interactiveCourseTask: async (call) => {
      sent.push(call)
      if (sent.length === 1) throw new Error("RPC is unavailable: jolli.course-task")
      if (call.method === "list") return { output: { assignments: [assignment] } }
      if (call.method === "tasks")
        return {
          output: {
            tasks: [task],
            turnIn: { status: "blocked", message: "Required task still missing" },
          },
        }
      return { output: { sessionID: "ses_course_fixture" } }
    },
    fetch(url) {
      const flags = jolliFlags(url)
      if (flags) return flags
      const read = /^\/api\/session\/ses_course_fixture\/(message|inbox|permission)$/.exec(url.pathname)
      if (read) {
        sessionReads.add(read[1])
        return json({ data: [], cursor: {} })
      }
      if (url.pathname !== "/api/session/ses_course_fixture") return
      sessionLoaded = true
      return json({
        data: {
          id: "ses_course_fixture",
          projectID: "project",
          location: { directory },
          title: "Proof tutor",
          model: task.model,
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 0, updated: 0 },
        },
      })
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("ctrl+p commands"))
  setup.mockInput.pressKey("p", { ctrl: true })
  await setup.waitForFrame(
    (frame) => frame.includes("Commands") && setup.renderer.currentFocusedRenderable instanceof InputRenderable,
  )
  await setup.mockInput.typeText("Course assignments")
  await setup.waitForFrame((frame) => frame.includes("Course assignments"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame(
    (frame) => frame.includes("Course fixture") && setup.renderer.currentFocusedRenderable instanceof InputRenderable,
  )
  setup.mockInput.pressEnter()
  await setup.waitForFrame(
    (frame) => frame.includes("Proof tutor") && setup.renderer.currentFocusedRenderable instanceof InputRenderable,
  )
  setup.mockInput.pressEnter()
  await setup.waitFor(() => sent.length === 4)
  await setup.waitFor(() => sessionLoaded)
  await setup.waitFor(() => sessionReads.size === 3)
  await setup.renderOnce()
  expect(sent.map((call) => call.method)).toEqual(["list", "list", "tasks", "start"])
  expect(sent[3]?.input).toEqual({
    sessionID: expect.stringMatching(/^ses_/),
    courseId: assignment.courseId,
    assignmentId: assignment.id,
    assistantId: task.assistantId,
    partId: task.partId,
    model: task.model,
  })
  expect(sent.every((call) => call.location?.directory === sent[0]?.location?.directory)).toBe(true)
})

test("shows the missing tasks and requires an explicit choice to turn in an assignment", async () => {
  const sent: Parameters<InteractiveCourseTask>[0][] = []
  const courseId = "school:math:1"
  const missing = {
    id: "school:math:2",
    courseId,
    courseCode: "Math",
    title: "Missing proof",
    dueAt: null,
    stopAtDue: false,
    tasksHandedIn: 0,
    tasksTotal: 1,
  }
  const ready = { ...missing, id: "school:math:3", title: "Ready project", tasksHandedIn: 1 }
  const turnedInAt = "2026-12-03T09:00:00.000Z"
  const group = {
    id: 12,
    lines: ["Group: Lab partners", "Members (2): Alex, Sam"],
    submitted: ["Task 1 · Handed in by Alex"],
  }
  const select = Schema.decodeUnknownSync(Schema.Struct({ assignmentId: Schema.String }))
  const answer = Schema.decodeUnknownSync(Schema.Struct({ decision: Schema.Literals(["confirm", "reject"]) }))
  let preview = 0
  let submitted = false
  await using setup = await createAppFixture({
    width: 84,
    height: 25,
    interactiveCourseTask: async (call) => {
      sent.push(call)
      if (call.method === "list")
        return { output: { assignments: [missing, submitted ? { ...ready, turnedInAt } : ready] } }
      if (call.method === "tasks") {
        if (select(call.input).assignmentId === missing.id)
          return {
            output: {
              tasks: [],
              unavailable: [
                {
                  title: "Task 2 · Proof 2",
                  partId: "school:math:6",
                  standing: { kind: "waiting", optional: false, orderWait: { taskId: 1, taskName: "Proof 1" } },
                  readOnly: false,
                },
              ],
              turnIn: { status: "blocked", message: "Still to hand in: Proof 1" },
            },
          }
        return {
          output: {
            tasks: [],
            group,
            turnIn: submitted
              ? { status: "submitted", turnedInAt, groupName: "Lab partners" }
              : {
                  status: "ready",
                  confirmationID: `preview-${++preview}`,
                  lines: ["Ready project", "Send the completed work to Fixture teacher", ...group.lines],
                },
          },
        }
      }
      if (call.method === "turnIn") {
        if (answer(call.input).decision === "confirm") {
          submitted = true
          return { output: { status: "submitted", turnedInAt, groupName: "Lab partners" } }
        }
        return { output: { status: "rejected" } }
      }
      throw new Error("Unexpected task start")
    },
    fetch: jolliFlags,
  })
  const outcomes = () => sent.filter((call) => call.method === "turnIn")
  const waitForPicker = (label: string) =>
    setup.waitForFrame(
      (frame) => frame.includes(label) && setup.renderer.currentFocusedRenderable instanceof InputRenderable,
    )
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("ctrl+p commands"))
  setup.mockInput.pressKey("p", { ctrl: true })
  await waitForPicker("Commands")
  await setup.mockInput.typeText("Course assignments")
  await waitForPicker("Course assignments")
  setup.mockInput.pressEnter()
  await waitForPicker(missing.title)
  expect(setup.captureCharFrame()).toContain("Math · 0/1 tasks handed in")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Task 2 · Proof 2") && frame.includes("Submit Proof 1 first"))
  await waitForPicker("Still to hand in: Proof 1")
  setup.mockInput.pressEnter()
  expect(outcomes()).toHaveLength(0)
  setup.mockInput.pressEscape()
  await waitForPicker(ready.title)
  await setup.mockInput.typeText(ready.title)
  await waitForPicker(ready.title)
  setup.mockInput.pressEnter()
  await waitForPicker("Turn in assignment")
  await setup.waitForFrame((frame) => frame.includes("Handed in by Alex") && frame.includes("Members (2): Alex, Sam"))

  setup.mockInput.pressEnter()
  await setup.waitForFrame(
    (frame) => frame.includes("Send the completed work to Fixture teacher") && frame.includes("Members (2): Alex, Sam"),
  )
  setup.mockInput.pressEnter()
  await setup.waitFor(() => outcomes().length === 1 && preview === 2)
  expect(outcomes()[0]?.input).toEqual({
    courseId,
    assignmentId: ready.id,
    confirmationID: "preview-1",
    decision: "reject",
  })

  await waitForPicker("Turn in assignment")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Send the completed work to Fixture teacher"))
  setup.mockInput.pressArrow("right")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Turn-in receipt") && frame.includes("Group: Lab partners"))
  expect(outcomes()[1]?.input).toEqual({
    courseId,
    assignmentId: ready.id,
    confirmationID: "preview-2",
    decision: "confirm",
  })
  setup.mockInput.pressEscape()
  await waitForPicker("Turned in")
  await setup.mockInput.typeText(ready.title)
  await waitForPicker(ready.title)
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Turn-in receipt"))
  expect(outcomes()).toHaveLength(2)
})

test("a group member who says they're ready is told whom the turn-in waits for, with no turn-in left to choose", async () => {
  const project = {
    id: "school:math:3",
    courseId: "school:math:1",
    courseCode: "Math",
    title: "Ready project",
    dueAt: null,
    stopAtDue: false,
    tasksHandedIn: 1,
    tasksTotal: 1,
  }
  const waiting = { status: "waiting", message: "You're ready. Ready project is turned in once Sam says ready too." }
  let said = false
  await using setup = await createAppFixture({
    width: 92,
    height: 28,
    interactiveCourseTask: async (call) => {
      if (call.method === "list") return { output: { assignments: [project] } }
      if (call.method === "tasks")
        return {
          output: {
            tasks: [],
            turnIn: said
              ? waiting
              : { status: "ready", confirmationID: "preview-1", lines: ["Ready: Alex · Not yet: Sam"] },
          },
        }
      said = true
      return { output: waiting }
    },
    fetch: jolliFlags,
  })
  const waitForPicker = (label: string) =>
    setup.waitForFrame(
      (frame) => frame.includes(label) && setup.renderer.currentFocusedRenderable instanceof InputRenderable,
    )
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("ctrl+p commands"))
  setup.mockInput.pressKey("p", { ctrl: true })
  await waitForPicker("Commands")
  await setup.mockInput.typeText("Course assignments")
  await waitForPicker("Course assignments")
  setup.mockInput.pressEnter()
  await waitForPicker(project.title)
  setup.mockInput.pressEnter()
  await waitForPicker("Turn in assignment")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Ready: Alex · Not yet: Sam"))
  setup.mockInput.pressArrow("right")
  setup.mockInput.pressEnter()

  // The message wraps in the dialog.
  const frame = await setup.waitForFrame((frame) => frame.replace(/\s+/g, " ").includes(waiting.message.slice(0, 40)))
  expect(frame).not.toContain("Turn in assignment")
  expect(frame).not.toContain("Turn-in receipt")
})

test("a turn-in longer than a short terminal says there is more, and the keyboard reaches its last line", async () => {
  const ready = {
    id: "school:math:3",
    courseId: "school:math:1",
    courseCode: "Math",
    title: "Ready project",
    dueAt: null,
    stopAtDue: false,
    tasksHandedIn: 1,
    tasksTotal: 1,
  }
  const lines = Array.from({ length: 20 }, (_, index) => `“Chat ${index + 1}” · 42 messages`)
  await using setup = await createAppFixture({
    width: 80,
    height: 24,
    interactiveCourseTask: async (call) => {
      if (call.method === "list") return { output: { assignments: [ready] } }
      if (call.method === "tasks")
        return { output: { tasks: [], turnIn: { status: "ready", confirmationID: "preview-1", lines } } }
      return { output: { status: "rejected" } }
    },
    fetch: jolliFlags,
  })
  const waitForPicker = (label: string) =>
    setup.waitForFrame(
      (frame) => frame.includes(label) && setup.renderer.currentFocusedRenderable instanceof InputRenderable,
    )
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("ctrl+p commands"))
  setup.mockInput.pressKey("p", { ctrl: true })
  await waitForPicker("Commands")
  await setup.mockInput.typeText("Course assignments")
  await waitForPicker("Course assignments")
  setup.mockInput.pressEnter()
  await waitForPicker(ready.title)
  setup.mockInput.pressEnter()
  await waitForPicker("Turn in assignment")
  setup.mockInput.pressEnter()

  const first = await setup.waitForFrame((frame) => frame.includes("scroll ↑↓"))
  expect(first).toContain("“Chat 1” ·")
  expect(first).not.toContain("“Chat 20” ·")
  expect(first).toMatch(/Cancel +Turn In/)

  for (const _ of lines) setup.mockInput.pressArrow("down")
  const last = await setup.waitForFrame((frame) => frame.includes("“Chat 20” ·"))
  expect(last).toMatch(/Cancel +Turn In/)
  for (const _ of lines) setup.mockInput.pressArrow("up")
  await setup.waitForFrame((frame) => frame.includes("“Chat 1” ·"))
})

test("a long list of tasks that cannot start here is cut short and counted, so the choices stay on a short terminal", async () => {
  const courseId = "school:math:1"
  const assignment = {
    id: "school:math:2",
    courseId,
    courseCode: "Math",
    title: "Many tasks",
    dueAt: null,
    stopAtDue: false,
    tasksHandedIn: 0,
    tasksTotal: 15,
  }
  await using setup = await createAppFixture({
    width: 84,
    height: 25,
    interactiveCourseTask: async (call) => {
      if (call.method === "list") return { output: { assignments: [assignment] } }
      if (call.method === "tasks")
        return {
          output: {
            tasks: [
              {
                title: "Practice · Warm-up",
                assistantId: "7",
                partId: "school:math:9",
                model: { providerID: "jolli-anthropic", id: "opus" },
                standing: { kind: "not-started", optional: false },
              },
            ],
            unavailable: Array.from({ length: 15 }, (_, index) => ({
              title: `Task ${index + 1} · Proof ${index + 1}`,
              partId: `school:math:${index + 10}`,
              standing: { kind: "web", optional: false },
              readOnly: true,
            })),
            turnIn: { status: "blocked", message: "Still to hand in: every proof" },
          },
        }
      throw new Error("Unexpected course task call")
    },
    fetch: jolliFlags,
  })
  const waitForPicker = (label: string) =>
    setup.waitForFrame(
      (frame) => frame.includes(label) && setup.renderer.currentFocusedRenderable instanceof InputRenderable,
    )
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("ctrl+p commands"))
  setup.mockInput.pressKey("p", { ctrl: true })
  await waitForPicker("Commands")
  await setup.mockInput.typeText("Course assignments")
  await waitForPicker("Course assignments")
  setup.mockInput.pressEnter()
  await waitForPicker(assignment.title)
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Task 1 · Proof 1"))
  // At 25 rows the footer keeps four lines: three tasks and a count of the rest. The choices stay on screen.
  const frame = setup.captureCharFrame()
  expect(frame).toContain("Practice · Warm-up")
  expect(frame).toContain("Still to hand in: every proof")
  expect(frame).toContain("Task 3 · Proof 3")
  expect(frame).not.toContain("Task 4 · Proof 4")
  expect(frame).toContain("… 12 more")
})

// The dialog is 60 columns wide and cuts a row at its end: what a task says of its chats has a row of its own.
test("a task that takes every chat says so in full in the picker, on a row of its own", async () => {
  const assignment = {
    id: "school:cs:2",
    courseId: "school:cs:1",
    courseCode: "CS 310",
    title: "Lab 4",
    dueAt: null,
    stopAtDue: false,
    tasksHandedIn: 0,
    tasksTotal: 4,
  }
  const task = (index: number, standing: object) => ({
    title: `Task ${index} · CS 310 Lab Assistant`,
    assistantId: "7",
    partId: `school:cs:${index + 10}`,
    model: { providerID: "jolli-anthropic", id: "opus" },
    standing: { kind: "not-started", optional: false, ...standing },
  })
  await using setup = await createAppFixture({
    width: 60,
    height: 40,
    interactiveCourseTask: async (call) => {
      if (call.method === "list") return { output: { assignments: [assignment] } }
      if (call.method === "tasks")
        return {
          output: {
            tasks: [
              task(1, { chatsHandedIn: 0, everyChat: "own" }),
              task(2, { chatsHandedIn: 0, everyChat: "group" }),
              task(3, { chatsHandedIn: 2 }),
            ],
            unavailable: [{ ...task(4, { chatsHandedIn: 0, everyChat: "own" }), readOnly: false }],
            turnIn: { status: "blocked", message: "Still to hand in: every task" },
          },
        }
      throw new Error("Unexpected course task call")
    },
    fetch: jolliFlags,
  })
  const waitForPicker = (label: string) =>
    setup.waitForFrame(
      (frame) => frame.includes(label) && setup.renderer.currentFocusedRenderable instanceof InputRenderable,
    )
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("ctrl+p commands"))
  setup.mockInput.pressKey("p", { ctrl: true })
  await waitForPicker("Commands")
  await setup.mockInput.typeText("Course assignments")
  await waitForPicker("Course assignments")
  setup.mockInput.pressEnter()
  await waitForPicker(assignment.title)
  setup.mockInput.pressEnter()
  await waitForPicker("Still to hand in: every task")
  const lines = setup
    .captureCharFrame()
    .split("\n")
    .map((line) => line.trim())
  const row = (title: string) => lines.findIndex((line) => line.includes(title))
  const below = (title: string) => lines[row(title) + 1]
  expect(lines[row("Task 1 ·")]).toContain("Task 1 · CS 310 Lab Assistant Not started")
  expect(lines[row("Task 4 ·")]).toContain("Task 4 · CS 310 Lab Assistant · Not started")
  expect(below("Task 1 ·")).toContain("All your chats go in when you submit")
  expect(below("Task 2 ·")).toContain("The whole group's chats go in when one submits")
  expect(below("Task 3 ·")).toContain("2 chats handed in")
  expect(below("Task 4 ·")).toContain("All your chats go in when you submit")
})

// Group chat is on as well: a group's task rows then open its task chat in the browser.
function groupChatFlags(url: URL) {
  if (url.pathname === "/api/experimental/flag")
    return json({ location: { directory }, data: { jolli_login: true, jolli_session: true, jolli_group_chat: true } })
  return jolliFlags(url)
}

const groupAssignment = {
  id: "school:math:2",
  courseId: "school:math:1",
  courseCode: "Math",
  title: "Group proofs",
  dueAt: null,
  stopAtDue: false,
  tasksHandedIn: 0,
  tasksTotal: 3,
}

async function openGroupTasks(setup: Awaited<ReturnType<typeof createAppFixture>>) {
  const waitForPicker = (label: string) =>
    setup.waitForFrame(
      (frame) => frame.includes(label) && setup.renderer.currentFocusedRenderable instanceof InputRenderable,
    )
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("ctrl+p commands"))
  setup.mockInput.pressKey("p", { ctrl: true })
  await waitForPicker("Commands")
  await setup.mockInput.typeText("Course assignments")
  await waitForPicker("Course assignments")
  setup.mockInput.pressEnter()
  await waitForPicker(groupAssignment.title)
  setup.mockInput.pressEnter()
  await waitForPicker("Open group chat")
  return waitForPicker
}

test("a group's task opens its new task chat in the browser at the address the server gives", async () => {
  using opened = spyOn(Open, "openUrl").mockResolvedValue(undefined as never)
  const asked: string[] = []
  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    interactiveCourseTask: async (call) => {
      if (call.method === "list") return { output: { assignments: [groupAssignment] } }
      if (call.method === "tasks")
        return {
          output: {
            tasks: [
              {
                title: "Task 1 · Proof tutor",
                assistantId: "school:math:3",
                partId: "school:math:5",
                model: { providerID: "jolli-google", id: "course-model" },
                groupChatID: null,
              },
              {
                title: "Task 2 · Solo practice",
                assistantId: "school:math:3",
                partId: "school:math:6",
                model: { providerID: "jolli-google", id: "course-model" },
              },
            ],
            turnIn: { status: "blocked", message: "Required task still missing" },
          },
        }
      throw new Error("Unexpected course task call")
    },
    fetch(url) {
      if (url.pathname.endsWith("/group-chat")) {
        asked.push(url.pathname)
        return json({
          status: "ok",
          createdId: "school:math:chat5",
          createdUrl: "https://school.jolli.ai/t/school/o/math/chat/chat5",
        })
      }
      return groupChatFlags(url)
    },
  })
  const waitForPicker = await openGroupTasks(setup)
  const frame = setup.captureCharFrame()
  // The dialog's width cuts the description short: "Talk it over with your group in the browser".
  expect(frame).toContain("Open group chat · Task 1 · Proof tutor Talk it over")
  expect(frame).not.toContain("Open group chat · Task 2")
  await setup.mockInput.typeText("Open group chat")
  await waitForPicker("Open group chat · Task 1")
  setup.mockInput.pressEnter()
  await setup.waitFor(() => opened.mock.calls.length === 1)
  expect(asked).toEqual([
    "/api/experimental/jolli/course/school%3Amath%3A1/assignment/school%3Amath%3A2/task/school%3Amath%3A5/group-chat",
  ])
  expect(opened.mock.calls[0]).toEqual(["https://school.jolli.ai/t/school/o/math/chat/chat5"])
  await setup.waitForFrame((frame) => !frame.includes("Open group chat ·"))
})

test("a task chat at an address outside Jolli is never opened; an older server's web base is", async () => {
  using opened = spyOn(Open, "openUrl").mockResolvedValue(undefined as never)
  const read: string[] = []
  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    interactiveCourseTask: async (call) => {
      if (call.method === "list") return { output: { assignments: [groupAssignment] } }
      if (call.method === "tasks")
        return {
          output: {
            tasks: [],
            unavailable: [
              {
                title: "Task 1 · Moved proof",
                partId: "school:math:5",
                standing: { kind: "handed-in", optional: false },
                readOnly: true,
                groupChatID: "school:math:chat5",
                groupChatUrl: "https://jolli.ai.example.com/t/school/o/math/chat/chat5",
              },
              {
                title: "Task 2 · Older proof",
                partId: "school:math:6",
                standing: { kind: "handed-in", optional: false },
                readOnly: true,
                groupChatID: "school:math:chat6",
              },
            ],
            turnIn: { status: "blocked", message: "Required task still missing" },
          },
        }
      throw new Error("Unexpected course task call")
    },
    fetch(url) {
      if (url.pathname.endsWith("/group-chat")) throw new Error("A task that names its chat asks for no other")
      if (url.pathname.startsWith("/api/experimental/jolli/group-chat/")) {
        read.push(decodeURIComponent(url.pathname.split("/").at(-1) ?? ""))
        return json({
          status: "ok",
          chat: {
            id: "school:math:chat6",
            title: "Older proof",
            viewerId: 1,
            webBaseUrl: "https://school.jolli.ai/t/school/o/math",
            courseId: "school:math:1",
            access: "participant",
            processing: false,
            group: { participants: [], formerPeople: [], aliases: [] },
            messages: [],
          },
        })
      }
      return groupChatFlags(url)
    },
  })
  const waitForPicker = await openGroupTasks(setup)
  await setup.mockInput.typeText("Moved proof")
  await waitForPicker("Open group chat · Task 1 · Moved proof")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Couldn't open the group chat. Try again."))
  expect(opened).not.toHaveBeenCalled()

  for (let index = 0; index < "Moved proof".length; index++) setup.mockInput.pressBackspace()
  await setup.mockInput.typeText("Older proof")
  await waitForPicker("Open group chat · Task 2 · Older proof")
  setup.mockInput.pressEnter()
  await setup.waitFor(() => opened.mock.calls.length === 1)
  expect(read).toEqual(["school:math:chat6"])
  expect(opened.mock.calls[0]).toEqual(["https://school.jolli.ai/t/school/o/math/chat/chat6"])
})
