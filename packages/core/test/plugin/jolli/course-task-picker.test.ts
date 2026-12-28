import { describe, expect, test } from "bun:test"
import type { CatalogModel, StudentAssignment } from "@opencode/jolli/gateway-wire"
import type { Jolli } from "@opencode/schema/jolli"
import { DateTime, Effect } from "effect"
import type { VerifiedTask } from "../../../src/plugin/jolli/course-task-binding"
import {
  assignmentFromGateway,
  courseTaskChoices,
  courseTaskListings,
} from "../../../src/plugin/jolli/course-task-picker"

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
  // A gateway that lists a classmate's session at a group's task never has it offered as the viewer's to continue.
  test("looks up only the viewer's own sessions of a group's task, and every listed one when the viewer is unknown", async () => {
    const read: StudentAssignment = {
      id: 3,
      courseId: 42,
      title: "Practice",
      description: "",
      opensAt: null,
      dueAt: null,
      stopAtDue: false,
      status: "published",
      progress: { state: "in_progress", partsSubmitted: 0, partsTotal: 1, turnedInAt: null },
      authorName: null,
      group: {
        id: 9,
        name: "Team 9",
        members: [
          { id: 1, name: "Ana" },
          { id: 2, name: "Ben" },
        ],
      },
      parts: [
        {
          id: 5,
          assistantId: 7,
          assistantName: "Tutor",
          assistantBlurb: "",
          assistantStatus: "live",
          turnIn: { transcript: true, summary: false, reflection: false },
          reflectionPrompt: null,
          workedIn: "jolli_code",
          attempts: [
            { id: 1, conversationId: "ses_ana", countedAt: null, startedBy: 1 },
            { id: 2, conversationId: "ses_ben", countedAt: null, startedBy: 2 },
          ],
          submission: null,
          owed: true,
        },
      ],
    }
    const course: Jolli.Course = {
      id: "42",
      code: "CS",
      title: "Practice",
      kind: "code",
      accent: 1,
      assistantIds: ["7"],
      status: "published",
      entryState: "open",
      endsOn: null,
    }
    const asked = async (viewerId?: number) => {
      const ids: string[] = []
      const verified = (id: string) => Effect.sync(() => void ids.push(id))
      await Effect.runPromise(assignmentFromGateway(read, course, NOW, verified, viewerId))
      return ids
    }
    expect(await asked(1)).toEqual(["ses_ana"])
    expect(await asked()).toEqual(["ses_ana", "ses_ben"])
  })

  test("names a chat left out by its session's own title, never by the one it was created with", async () => {
    const read: StudentAssignment = {
      id: 3,
      courseId: 42,
      title: "Practice",
      description: "",
      opensAt: null,
      dueAt: null,
      stopAtDue: false,
      status: "published",
      progress: { state: "in_progress", partsSubmitted: 0, partsTotal: 1, turnedInAt: null },
      authorName: null,
      parts: [
        {
          id: 5,
          assistantId: 7,
          assistantName: "Tutor",
          assistantBlurb: "",
          assistantStatus: "live",
          turnIn: { transcript: true, summary: false, reflection: false },
          reflectionPrompt: null,
          workedIn: "jolli_code",
          chatsHandedIn: "several",
          handedInChats: [],
          attempts: ["ses_named", "ses_unnamed", "ses_elsewhere"].map((conversationId, index) => ({
            id: index + 1,
            conversationId,
            countedAt: "2026-10-12T10:00:00Z",
          })),
          submission: null,
          owed: true,
        },
      ],
    }
    const course: Jolli.Course = {
      id: "42",
      code: "CS",
      title: "Practice",
      kind: "code",
      accent: 1,
      assistantIds: ["7"],
      status: "published",
      entryState: "open",
      endsOn: null,
    }
    const titles: Record<string, string> = {
      ses_named: "Plan",
      ses_unnamed: "New session - 2026-10-12T10:00:00.000Z",
    }
    const verified = (id: string) =>
      Effect.succeed(
        titles[id] === undefined
          ? undefined
          : // SAFETY: the projection reads only these fields of a verified session.
            ({
              proof: { courseId: "42" },
              target: { courseId: 42, assignmentId: 3, partId: 5 },
              session: {
                location: { directory: "/work" },
                time: { updated: DateTime.makeUnsafe(NOW) },
                title: titles[id],
              },
            } as unknown as VerifiedTask),
      )

    const projected = await Effect.runPromise(assignmentFromGateway(read, course, NOW, verified))

    expect(projected.tasks[0]?.chatsLeftOut).toEqual([
      { sessionID: "ses_named", title: "Plan" },
      { sessionID: "ses_unnamed" },
      { sessionID: "ses_elsewhere" },
    ])
  })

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

  test("a task that takes every chat says whose go in until it is submitted, closed or no longer owed", () => {
    const every = { chatsHandedIn: "several" as const, everyChat: true as const, handedInChats: [], chatsToSubmit: [] }
    const value = assignment([
      task("1", every),
      task("2", { ...every, groupChatID: null }),
      task("3", { ...every, handedInAt: "2026-10-13T09:00:00.000Z", workBlocked: true }),
      task("4", { ...every, workBlocked: true }),
      task("5", { ...every, owed: false }),
    ])
    const choices = courseTaskChoices(value, catalog, models, undefined, NOW)
    const listings = courseTaskListings(value, choices, { catalog, now: NOW, open: true })

    expect(choices.map((choice) => choice.standing?.everyChat)).toEqual(["own", "group"])
    expect(listings.map((listing) => listing.standing.everyChat)).toEqual([undefined, undefined, undefined])
  })

  test("a task that takes every chat says nothing of a submit once the course ended or the assignment is turned in", () => {
    const every = { chatsHandedIn: "several" as const, everyChat: true as const, handedInChats: [], chatsToSubmit: [] }
    const value = assignment([task("1", every), task("2", { ...every, optional: true })])
    const everyChatOf = (listings: ReturnType<typeof courseTaskListings>) =>
      listings.map((listing) => [listing.readOnly, listing.standing.everyChat])

    expect(everyChatOf(courseTaskListings(value, [], { catalog, now: NOW, open: false }))).toEqual([
      [true, undefined],
      [true, undefined],
    ])
    expect(
      everyChatOf(courseTaskListings({ ...value, turnedIn: true }, [], { catalog, now: NOW, open: true })),
    ).toEqual([
      [true, undefined],
      [true, undefined],
    ])
    // One that only can't be started for now, as with no model granted, still takes every chat.
    expect(everyChatOf(courseTaskListings(value, [], { catalog, now: NOW, open: true }))).toEqual([
      [false, "own"],
      [false, "own"],
    ])
  })

  test("a task that takes several chats says how many are handed in, and may start another session", () => {
    const handedIn = {
      sessionID: "ses_a",
      attemptId: 2,
      throughSeq: 20,
      handedInAt: "2026-10-12T16:10:00.000Z",
      title: "Fix insert",
      messageCount: 42,
      newerMessages: 0,
    }
    const value = assignment([
      task("1", {
        chatsHandedIn: "several",
        handedInChats: [handedIn, { ...handedIn, sessionID: null, attemptId: 3 }],
        local: { sessionID: "ses_a", directory: "/work" },
      }),
      task("2", { chatsHandedIn: "several", handedInChats: [] }),
      task("3", {
        chatsHandedIn: "several",
        handedInChats: [handedIn],
        handedInAt: "2026-10-13T09:00:00.000Z",
        workBlocked: true,
      }),
    ])
    const choices = courseTaskChoices(value, catalog, models, undefined, NOW)

    expect(choices.map((choice) => [choice.standing, choice.restartable])).toEqual([
      [{ kind: "in-progress", optional: false, chatsHandedIn: 2 }, true],
      [{ kind: "not-started", optional: false, chatsHandedIn: 0 }, undefined],
    ])
    // Submitted, it is listed with the chats it was submitted with and can no longer be worked on.
    expect(courseTaskListings(value, choices, { catalog, now: NOW, open: true })).toMatchObject([
      {
        standing: { kind: "handed-in", handedInAt: "2026-10-13T09:00:00.000Z", chatsHandedIn: 1 },
        readOnly: true,
      },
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

  test("a missed task is listed as missed, apart from one no longer needed", () => {
    const value = assignment([task("1", { owed: false, missed: true }), task("2", { owed: false })])
    expect(
      courseTaskListings(value, [], { catalog, now: NOW, open: true }).map((listing) => [
        listing.standing,
        listing.readOnly,
      ]),
    ).toEqual([
      [{ kind: "not-owed", optional: false, missed: true }, true],
      [{ kind: "not-owed", optional: false }, true],
    ])
  })

  test("startable and listed tasks carry the student's due date on them", () => {
    const value = assignment([
      task("1", { dueAt: "2026-10-20T23:59:00Z" }),
      task("2", { place: "web", dueAt: "2026-10-21T23:59:00Z" }),
    ])
    const choices = courseTaskChoices(value, catalog, models, undefined, NOW)
    expect(choices.map((choice) => choice.dueAt)).toEqual(["2026-10-20T23:59:00Z"])
    expect(
      courseTaskListings(value, choices, { catalog, now: NOW, open: true }).map((listing) => listing.dueAt),
    ).toEqual(["2026-10-21T23:59:00Z"])
  })

  test("startable and listed tasks carry the group's task chat and the viewer's cards in it", () => {
    const chat = {
      groupChatID: "school:cs:chat-9",
      groupChatUrl: "https://school.jolli.ai/t/school/o/cs/chat/chat-9",
      sharedCards: [
        { sessionID: "ses_ana", state: "live" as const },
        { sessionID: "ses_old", state: "frozen" as const, frozenAt: "2026-10-12T10:00:00Z" },
      ],
    }
    const value = assignment([
      task("1", chat),
      task("2", { ...chat, handedInAt: "2026-10-12T10:00:00Z" }),
      task("3", { groupChatID: null }),
      task("4", { place: "web" }),
    ])
    const choices = courseTaskChoices(value, catalog, models, undefined, NOW)
    expect(
      choices.map((choice) => [choice.partId, choice.groupChatID, choice.groupChatUrl, choice.sharedCards]),
    ).toEqual([
      ["1", chat.groupChatID, chat.groupChatUrl, chat.sharedCards],
      ["3", null, undefined, undefined],
    ])
    expect(choices[1]).not.toHaveProperty("groupChatUrl")
    // A handed-in task's chat still opens: the group talks over work that is done.
    const listings = courseTaskListings(value, choices, { catalog, now: NOW, open: true })
    expect(listings.map((listing) => [listing.partId, listing.groupChatID, listing.sharedCards])).toEqual([
      ["2", chat.groupChatID, chat.sharedCards],
      ["4", undefined, undefined],
    ])
    expect(listings[1]).not.toHaveProperty("groupChatID")
  })

  // A participation task's session is not shared into the group's task chat (v1 `groupShareTarget`).
  test("a task whose receipt is a participation is marked on its row, whether startable or listed", () => {
    const value = assignment([
      task("1", { completionKind: "participation", requiresExplicitSubmit: false, workBlocked: false }),
      task("2", { completionKind: "participation", handedInAt: "2026-10-12T10:00:00Z" }),
      task("3"),
    ])
    const choices = courseTaskChoices(value, catalog, models, undefined, NOW)
    const listings = courseTaskListings(value, choices, { catalog, now: NOW, open: true })
    expect([...choices, ...listings].map((row) => [row.partId, row.participation])).toEqual([
      ["1", true],
      ["3", undefined],
      ["2", true],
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
