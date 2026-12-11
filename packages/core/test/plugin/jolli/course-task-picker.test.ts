import { describe, expect, test } from "bun:test"
import type { CatalogModel } from "@opencode/jolli/gateway-wire"
import type { Jolli } from "@opencode/schema/jolli"
import { courseTaskChoices, courseTaskListings } from "../../../src/plugin/jolli/course-task-picker"

const NOW = Date.parse("2026-10-13T12:00:00.000Z")

const task = (partId: string, input: Partial<Jolli.AssignmentTask> = {}): Jolli.AssignmentTask => ({
  partId,
  title: `Task ${partId}`,
  name: "Practice",
  assistantId: "7",
  assistantBlurb: null,
  place: "jolli_code",
  handedInAt: null,
  handedInSessionID: null,
  owed: true,
  local: null,
  elsewhere: false,
  ...input,
})

const assignment = (tasks: Jolli.AssignmentTask[]): Jolli.Assignment => ({
  id: "3",
  courseId: "42",
  courseCode: "CS",
  title: "Practice",
  description: "",
  dueAt: null,
  stopAtDue: false,
  authorName: null,
  tasksHandedIn: 0,
  tasksTotal: tasks.length,
  turnedIn: false,
  readyToTurnIn: false,
  tasks,
})

const catalog: Jolli.Catalog = {
  status: "ok",
  courses: [],
  assistants: [
    {
      id: "7",
      courseId: "42",
      name: "Tutor",
      kind: "code",
      blurb: "",
      icon: "Sparkles",
      accent: 1,
      instructions: "",
      allowedModelIds: [],
      guardrails: {
        neverGiveDirectAnswers: false,
        restrictToMaterials: false,
        showCitations: false,
        weeklyTokenCap: 0,
      },
      coaching: { coachTheQuestion: true, coachTheProcess: true, coachTheModelChoice: true, instructions: "" },
      skills: [],
      status: "live",
    },
  ],
  modelTiers: {},
}

// SAFETY: the picker reads only the id and protocol of a catalogue model.
const models = [{ id: "m1", protocol: "anthropic" }] as unknown as CatalogModel[]

describe("course task picker", () => {
  test("each startable task says where it stands, and a practice task with a session may restart", () => {
    const choices = courseTaskChoices(
      assignment([
        task("1", { optional: true }),
        task("2", { requiresExplicitSubmit: false, local: { sessionID: "ses_practice", directory: "/work" } }),
      ]),
      catalog,
      models,
      undefined,
      NOW,
    )
    expect(choices.map((choice) => [choice.standing, choice.restartable])).toEqual([
      [{ kind: "not-started", optional: true }, undefined],
      [{ kind: "in-progress", optional: false }, true],
    ])
  })

  test("a task the student began stays continuable after an order wait is added in front of it", () => {
    const value = assignment([
      task("2", {
        orderWait: { taskId: 1, taskName: "Task 1" },
        local: { sessionID: "ses_started", directory: "/work" },
      }),
    ])
    const choices = courseTaskChoices(value, catalog, models, undefined, NOW)
    expect(choices.map((choice) => [choice.partId, choice.sessionID, choice.standing?.kind])).toEqual([
      ["2", "ses_started", "in-progress"],
    ])
    expect(courseTaskListings(value, choices, { catalog, now: NOW, open: true })).toEqual([])
  })

  test("tasks that cannot start here are listed with the reason, not hidden", () => {
    const value = assignment([
      task("1"),
      task("2", { orderWait: { taskId: 1, taskName: "Task 1" } }),
      task("3", { place: "web" }),
      task("4", { handedInAt: "2026-10-12T10:00:00Z" }),
    ])
    const listings = courseTaskListings(value, courseTaskChoices(value, catalog, models, undefined, NOW), {
      catalog,
      now: NOW,
      open: true,
    })
    expect(listings).toEqual([
      {
        title: "Task 2 · Practice",
        partId: "2",
        standing: { kind: "waiting", optional: false, orderWait: { taskId: 1, taskName: "Task 1" } },
        readOnly: false,
      },
      { title: "Task 3 · Practice", partId: "3", standing: { kind: "web", optional: false }, readOnly: true },
      {
        title: "Task 4 · Practice",
        partId: "4",
        standing: { kind: "handed-in", optional: false, handedInAt: "2026-10-12T10:00:00Z" },
        readOnly: true,
      },
    ])
  })

  test("a started task left out only for now is not read-only, and every task of an ended course is", () => {
    const value = assignment([task("1", { local: { sessionID: "ses_started", directory: "/work" } })])
    // The assistant closed: the task is not offered, but the student can come back to it.
    const closed = {
      ...catalog,
      assistants: catalog.assistants.map((assistant) => ({ ...assistant, endsAt: "2026-10-13T11:00:00.000Z" })),
    }
    expect(
      courseTaskListings(value, courseTaskChoices(value, closed, models, undefined, NOW), {
        catalog: closed,
        now: NOW,
        open: true,
      }),
    ).toEqual([
      {
        title: "Task 1 · Practice",
        partId: "1",
        standing: { kind: "in-progress", optional: false },
        readOnly: false,
        reason: "assistant-closed",
      },
    ])
    expect(courseTaskListings(value, [], { catalog, now: NOW, open: false })).toEqual([
      { title: "Task 1 · Practice", partId: "1", standing: { kind: "in-progress", optional: false }, readOnly: true },
    ])
    const closedAssignment = { ...value, tasks: value.tasks.map((part) => ({ ...part, workBlocked: true })) }
    expect(
      courseTaskListings(closedAssignment, [], { catalog: closed, now: NOW, open: true, assignmentClosed: true }),
    ).toEqual([
      {
        title: "Task 1 · Practice",
        partId: "1",
        standing: { kind: "in-progress", optional: false },
        readOnly: true,
        reason: "assignment-closed",
      },
    ])
  })
})
