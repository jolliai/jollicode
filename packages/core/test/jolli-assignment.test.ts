import { afterEach, describe, expect, test } from "bun:test"
import { Effect, Layer, Schema } from "effect"
import { Jolli } from "@opencode-ai/schema/jolli"
import { TestClock } from "effect/testing"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/unstable/http"
import {
  fetchStudentAssignment,
  fetchStudentAssignments,
  handIn,
  handInChat,
  JolliApiError,
  previewHandIn,
  previewHandInChat,
  previewSubmitChats,
  startTaskSession,
  StudentAssignment,
  submitChats,
  turnInAssignment,
  type GatewayRequest,
  type HandInChatPreview,
  type HandInPreview,
  type StudentAssignmentAgentPart,
  type StudentAssignmentList,
  type StudentAssignmentOtherPart,
  type StudentAssignmentPart,
  type StudentHandedInChat,
  type SubmitChatsPreview,
} from "../src/jolli/api"
import {
  ASKING_LEFT_OUT,
  CHAT_LEFT_OUT,
  CHAT_SHARED,
  HAND_IN_CHAT_PERMISSION,
  handedInBy,
  handInChatLines,
  handInLines,
  handInPromptOf,
  isAgentPart,
  isNeverAutoApproved,
  projectAssignment,
  SUBMIT_TASK_PERMISSION,
  submitChatsLines,
  submitEveryChatLines,
  inTaskSession,
  taskApprovalKey,
  taskDraftOf,
  taskBindingOf,
  taskSessionIDs,
  todoAssignments,
  TURN_IN_PERMISSION,
  turnInBlocker,
  turnInGroup,
  turnInHandIn,
  turnInLines,
} from "../src/jolli/assignment"
import { JolliAssignmentCache } from "../src/jolli/assignment-cache"
import { firstHandInAction } from "../src/jolli/assignment-actions"
import { assignmentRefusalOf } from "../src/jolli/refusal"

const REQUEST: GatewayRequest = { origin: "https://acme.jolli.ai", token: "jwt", identity: "student-a" }
const NOW = Date.parse("2026-10-22T12:00:00Z")
const CS310 = { id: "7", code: "CS 310" }

afterEach(() => JolliAssignmentCache.reset())

function stub(handler: (request: HttpClientRequest.HttpClientRequest) => Response) {
  const seen: HttpClientRequest.HttpClientRequest[] = []
  const layer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      seen.push(request)
      return Effect.succeed(HttpClientResponse.fromWeb(request, handler(request)))
    }),
  )
  return { seen, layer }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

const bodyOf = (request: HttpClientRequest.HttpClientRequest | undefined) => {
  const body = request?.body
  return JSON.parse(new TextDecoder().decode(body?._tag === "Uint8Array" ? body.body : undefined))
}

const progress = { state: "in_progress", partsSubmitted: 0, partsTotal: 2, turnedInAt: null }

function listItem(overrides: Partial<StudentAssignmentList["todo"][number]> = {}) {
  return {
    id: 40,
    title: "Lab 4: Linked lists",
    description: "",
    status: "published",
    opensAt: null,
    dueAt: "2026-10-24T23:59:00Z",
    stopAtDue: true,
    progress,
    tasks: [
      { partId: 41, assistantId: 12, workedIn: "web_chat", submitted: true },
      { partId: 42, assistantId: 13, workedIn: "jolli_code", submitted: false },
    ],
    ...overrides,
  }
}

function part(overrides: Partial<StudentAssignmentAgentPart> = {}): StudentAssignmentAgentPart {
  return {
    id: 42,
    assistantId: 13,
    assistantName: "CS 310 Lab Assistant",
    assistantBlurb: "Helps with the lab",
    assistantStatus: "live",
    turnIn: { transcript: true, summary: true, reflection: true },
    reflectionPrompt: "What was the hardest bug?",
    workedIn: "jolli_code",
    attempts: [],
    submission: null,
    owed: true,
    ...overrides,
  }
}

/** A File upload task: a kind with no agent, worked on the web alone. */
function filePart(overrides: Partial<StudentAssignmentOtherPart> = {}): StudentAssignmentOtherPart {
  return { id: 44, kind: "files", name: "Lab report", submission: null, owed: true, ...overrides }
}

function assignment(parts: StudentAssignmentPart[], overrides: Partial<StudentAssignment> = {}): StudentAssignment {
  return {
    id: 40,
    courseId: 7,
    title: "Lab 4: Linked lists",
    description: "Implement a linked list",
    opensAt: null,
    dueAt: "2026-10-24T23:59:00Z",
    stopAtDue: true,
    status: "published",
    progress,
    authorName: "Prof. Okafor",
    parts,
    ...overrides,
  }
}

const preview: HandInPreview = {
  assignmentTitle: "Lab 4: Linked lists",
  taskTitle: "Task 2",
  staffLabel: "Prof. Okafor and CS 310 staff",
  messageCount: 38,
  throughSeq: 77,
  includes: { transcript: true, summary: true, reflection: true },
  summary: { kind: "ready", throughSeq: 77, summary: "Finished with all seven tests passing." },
  reflectionPrompt: "What was the hardest bug?",
  reflection: "the empty list. i kept fixing the loop",
  project: {
    remoteUrl: "https://github.com/cs310-fall26/lab4-jordanlee.git",
    branch: "main",
    commits: [
      { sha: "a".repeat(40), shortSha: "aaaaaaa", subject: "one", committedAt: "2026-10-21T10:00:00Z", pushed: true },
      { sha: "b".repeat(40), shortSha: "bbbbbbb", subject: "two", committedAt: "2026-10-21T11:00:00Z", pushed: true },
      {
        sha: "c".repeat(40),
        shortSha: "ccccccc",
        subject: "three",
        committedAt: "2026-10-21T12:00:00Z",
        pushed: false,
      },
    ],
    pullRequests: [{ url: "https://github.com/cs310-fall26/lab4-jordanlee/pull/3", number: 3 }],
  },
}

describe("taskBindingOf", () => {
  test("reads the task a session was started for", () => {
    const session = {
      id: "ses_a",
      metadata: { jolliTask: { sessionID: "ses_a", assignmentId: "40", partId: "42", startHead: "9f0c1aa" } },
    }
    expect(taskBindingOf(session)).toEqual({ assignmentId: "40", partId: "42", startHead: "9f0c1aa" })
  })

  /** ⚠ A FORK OR A CHILD CARRIES THE RECORD UNDER ANOTHER ID, AND IS A PLAIN SESSION. */
  test("a copy under another session's id, or a malformed record, is no task", () => {
    expect(
      taskBindingOf({
        id: "ses_fork",
        metadata: { jolliTask: { sessionID: "ses_a", assignmentId: "40", partId: "42" } },
      }),
    ).toBeUndefined()
    expect(
      taskBindingOf({ id: "ses_a", metadata: { jolliTask: { sessionID: "ses_a", assignmentId: 40 } } }),
    ).toBeUndefined()
    expect(taskBindingOf({ id: "ses_a", metadata: {} })).toBeUndefined()
    expect(taskBindingOf(undefined)).toBeUndefined()
  })
})

describe("inTaskSession", () => {
  const record = { sessionID: "ses_a", assignmentId: "40", partId: "42" }

  const root = { id: "ses_a", metadata: { jolliTask: record } }

  test("recognizes a task root and nested children without inherited metadata", async () => {
    const child = { id: "ses_child", parentID: root.id }
    const nested = { id: "ses_nested", parentID: child.id, metadata: { jolliTask: { partId: 42 } } }
    const sessions = new Map([root, child, nested].map((session) => [session.id, session]))
    const read = (id: string) => Effect.succeed(sessions.get(id))
    expect(await Effect.runPromise(inTaskSession(root, read))).toBe(true)
    expect(await Effect.runPromise(inTaskSession(child, read))).toBe(true)
    expect(await Effect.runPromise(inTaskSession(nested, read))).toBe(true)
  })

  test("rejects historical descendants of a fork despite copied task records", async () => {
    const fork = { ...root, id: "ses_fork" }
    const child = { ...root, id: "ses_child", parentID: fork.id }
    const nested = { ...root, id: "ses_nested", parentID: child.id }
    const sessions = new Map([fork, child, nested].map((session) => [session.id, session]))
    const read = (id: string) => Effect.succeed(sessions.get(id))
    for (const session of sessions.values()) {
      expect(await Effect.runPromise(inTaskSession(session, read))).toBe(false)
    }
  })

  test("ignores task records supplied on children of an ordinary root", async () => {
    const read = () => Effect.succeed({ id: "ses_plain" })
    for (const sessionID of [root.id, "ses_child", "ses_plain"]) {
      expect(
        await Effect.runPromise(
          inTaskSession(
            {
              id: "ses_child",
              parentID: "ses_plain",
              metadata: { jolliTask: { ...record, sessionID } },
            },
            read,
          ),
        ),
      ).toBe(false)
    }
  })

  test("fails closed for missing sessions, broken ancestry and cycles", async () => {
    const read = () => Effect.succeed(undefined)
    expect(await Effect.runPromise(inTaskSession(undefined, read))).toBe(false)
    expect(await Effect.runPromise(inTaskSession({ ...root, parentID: "ses_missing" }, read))).toBe(false)
    const child = { ...root, id: "ses_child", parentID: root.id }
    const cyclic = { ...root, parentID: child.id }
    expect(await Effect.runPromise(inTaskSession(child, (id) => Effect.succeed(id === root.id ? cyclic : child)))).toBe(
      false,
    )
  })

  test("does not accept an invalid binding on the root", async () => {
    expect(
      await Effect.runPromise(
        inTaskSession(
          {
            ...root,
            metadata: { jolliTask: { ...record, partId: 42 } },
          },
          () => Effect.succeed(undefined),
        ),
      ),
    ).toBe(false)
  })
})

describe("todoAssignments", () => {
  test("lists open assignments with a Jolli Code task, due soonest first, counting every kind's tasks", () => {
    const later = listItem({ id: 50, title: "Lab 5", dueAt: "2026-10-30T23:59:00Z" })
    // `tasks` holds the two agent tasks; the progress counts a File upload task beside them.
    const sooner = listItem({ progress: { ...progress, partsSubmitted: 1, partsTotal: 3 } })
    const undated = listItem({ id: 60, title: "Project", dueAt: null, stopAtDue: false })
    const list = { todo: [later, undated, sooner], upcoming: [], completed: [] }
    expect(todoAssignments([{ course: CS310, list }], NOW).map((item) => item.id)).toEqual(["40", "50", "60"])
    expect(todoAssignments([{ course: CS310, list }], NOW)[0]).toEqual({
      id: "40",
      courseId: "7",
      courseCode: "CS 310",
      title: "Lab 4: Linked lists",
      dueAt: "2026-10-24T23:59:00Z",
      stopAtDue: true,
      tasksHandedIn: 1,
      tasksTotal: 3,
    })
  })

  test("counts optional tasks apart, and none from a server that predates them", () => {
    const optional = listItem({ progress: { ...progress, partsTotal: 0, optionalSubmitted: 1, optionalTotal: 2 } })
    const list = { todo: [optional], upcoming: [], completed: [] }
    expect(todoAssignments([{ course: CS310, list }], NOW)[0]).toMatchObject({
      tasksHandedIn: 0,
      tasksTotal: 0,
      optionalHandedIn: 1,
      optionalTotal: 2,
    })
    const older = { todo: [listItem()], upcoming: [], completed: [] }
    expect(todoAssignments([{ course: CS310, list: older }], NOW)[0]).not.toHaveProperty("optionalTotal")
  })

  test("leaves out web-only, closed, and past-due assignments that stop at their due date", () => {
    const webOnly = listItem({
      id: 1,
      tasks: [{ partId: 41, assistantId: 12, workedIn: "web_chat", submitted: false }],
    })
    const older = listItem({ id: 2, tasks: undefined })
    const closed = listItem({ id: 3, status: "closed" })
    const stopped = listItem({ id: 4, dueAt: "2026-10-21T23:59:00Z" })
    const lateOk = listItem({ id: 5, dueAt: "2026-10-21T23:59:00Z", stopAtDue: false })
    const list = { todo: [webOnly, older, closed, stopped, lateOk], upcoming: [], completed: [] }
    expect(todoAssignments([{ course: CS310, list }], NOW).map((item) => item.id)).toEqual(["5"])
  })
})

describe("projectAssignment", () => {
  const TEAM_3 = {
    id: 3,
    name: "Team 3",
    members: [
      { id: 1, name: "Ana" },
      { id: 2, name: "Ben" },
      { id: 3, name: null },
    ],
  }

  /**
   * Team 3's task as the gateway answers Ana (1): her own session only, though Ben (2) handed in his, which is on his
   * machine and never listed to her.
   */
  function groupRead(
    submission: Partial<{ submittedBy: number | null; submittedByName: string | null; othersSession: true }> = {},
  ) {
    return assignment(
      [
        part({
          attempts: [{ id: 1, conversationId: "ses_ana", countedAt: null, startedBy: 1 }],
          submission: {
            attemptId: 2,
            submittedAt: "2026-10-22T10:00:00Z",
            submittedBy: 2,
            submittedByName: "Ben",
            ...submission,
          },
        }),
      ],
      { group: TEAM_3 },
    )
  }

  test("at group work, names the classmate who handed the task in, by the gateway's name", () => {
    const locals = new Map([["ses_ana", { directory: "/work/lab", updated: 1 }]])
    const projected = projectAssignment(CS310, groupRead(), locals, NOW, 1)
    expect(projected.group).toEqual({ name: "Team 3", members: ["Ana", "Ben"] })
    expect(projected.tasks[0]).toMatchObject({
      local: { sessionID: "ses_ana", directory: "/work/lab" },
      elsewhere: false,
      handedInSessionID: null,
      handedInByClassmate: true,
      handedInByName: "Ben",
    })
    expect(taskSessionIDs(groupRead(), 1)).toEqual(["ses_ana"])
    expect(Schema.decodeUnknownSync(Jolli.Assignment)(projected).group?.name).toBe("Team 3")
  })

  test("carries the viewer's own shared cards by their session, an unknown state read as frozen", () => {
    const projected = projectAssignment(
      { id: "7", code: "CS 310" },
      assignment(
        [
          part({
            groupChatId: "chat-9",
            myCards: [
              { publicSessionId: "ses_ana", state: "live" },
              { publicSessionId: "ses_old", state: "frozen", frozenAt: "2026-12-01T10:00:00Z" },
              { publicSessionId: "ses_new", state: "paused" },
            ],
          }),
          part({ id: 2 }),
        ],
        { group: TEAM_3 },
      ),
      new Map(),
      NOW,
      1,
    )
    expect(projected.tasks[0]?.sharedCards).toEqual([
      { sessionID: "ses_ana", state: "live" },
      { sessionID: "ses_old", state: "frozen", frozenAt: "2026-12-01T10:00:00Z" },
      { sessionID: "ses_new", state: "frozen" },
    ])
    expect(projected.tasks[1]).not.toHaveProperty("sharedCards")
    expect(Schema.decodeUnknownSync(Jolli.Assignment)(projected).tasks[0]?.sharedCards).toHaveLength(3)
  })

  // The group's task chat: named in the course's org once a member opened it, null until then, absent elsewhere.
  test("carries a group Jolli Code task's group chat, null until a member opens it", () => {
    const course = { id: "school:cs:7", code: "CS 310" }
    const opened = projectAssignment(
      course,
      assignment([part({ groupChatId: "chat-9" })], { group: TEAM_3 }),
      new Map(),
      NOW,
      1,
      "https://school.jolli.ai",
    )
    expect(opened.tasks[0]?.groupChatID).toBe("school:cs:chat-9")
    expect(opened.tasks[0]?.groupChatUrl).toBe("https://school.jolli.ai/t/school/o/cs/chat/chat-9")
    expect(Schema.decodeUnknownSync(Jolli.Assignment)(opened).tasks[0]?.groupChatID).toBe("school:cs:chat-9")
    const unopened = projectAssignment(
      course,
      assignment([part({ groupChatId: null })], { group: TEAM_3 }),
      new Map(),
      NOW,
      1,
    )
    expect(unopened.tasks[0]?.groupChatID).toBeNull()
    const malformed = projectAssignment(
      course,
      assignment([part({ groupChatId: "abc.def" }), part({ id: 2 })], { group: TEAM_3 }),
      new Map(),
      NOW,
      1,
    )
    expect(malformed.tasks).toHaveLength(2)
    expect(malformed.tasks[0]).toHaveProperty("groupChatID", null)
    // A course its org can't be read from: opening asks the gateway, which answers the chat that is there.
    const unscoped = projectAssignment(
      CS310,
      assignment([part({ groupChatId: "chat-9" })], { group: TEAM_3 }),
      new Map(),
      NOW,
      1,
    )
    expect(unscoped.tasks[0]?.groupChatID).toBeNull()
    // An individual's task, or a gateway that predates task chats, names none.
    expect(projectAssignment(course, assignment([part()]), new Map(), NOW).tasks[0]).not.toHaveProperty("groupChatID")
  })

  // Ben handed in, then moved to another group: the gateway still names him; an older one leaves the group's list.
  test("names a submitter who left the group, and falls back to the group's list for an older gateway", () => {
    const left = projectAssignment(CS310, groupRead({ submittedBy: 9, submittedByName: "Chen" }), new Map(), NOW, 1)
    expect(left.tasks[0]).toMatchObject({ handedInByClassmate: true, handedInByName: "Chen" })
    const older = projectAssignment(CS310, groupRead({ submittedByName: undefined }), new Map(), NOW, 1)
    expect(older.tasks[0]?.handedInByName).toBe("Ben")
    const nameless = projectAssignment(CS310, groupRead({ submittedBy: 3, submittedByName: null }), new Map(), NOW, 1)
    expect(nameless.tasks[0]).toMatchObject({ handedInByClassmate: true })
    // The gateway's null — a nameless or deactivated account — is its word, not a gap the group's list fills.
    expect(nameless.tasks[0]).not.toHaveProperty("handedInByName")
    const deactivated = projectAssignment(CS310, groupRead({ submittedByName: null }), new Map(), NOW, 1)
    expect(deactivated.tasks[0]).toMatchObject({ handedInByClassmate: true })
    expect(deactivated.tasks[0]).not.toHaveProperty("handedInByName")
  })

  // Ben was purged after handing in his own session: nobody is recorded, but it is still never read as Ana's.
  test("reads a purged classmate's hand-in as a classmate's, unnamed", () => {
    const purged = projectAssignment(
      CS310,
      groupRead({ submittedBy: null, submittedByName: null, othersSession: true }),
      new Map(),
      NOW,
      1,
    )
    expect(purged.tasks[0]).toMatchObject({ handedInByClassmate: true, handedInSessionID: null })
    expect(purged.tasks[0]).not.toHaveProperty("handedInByName")
  })

  test("names nobody for the viewer's own hand-in", () => {
    const own = assignment(
      [
        part({
          attempts: [{ id: 1, conversationId: "ses_ana", countedAt: null, startedBy: 1 }],
          submission: { attemptId: 1, submittedAt: "2026-10-22T10:00:00Z", submittedBy: 1, submittedByName: "Ana" },
        }),
      ],
      { group: TEAM_3 },
    )
    const projected = projectAssignment(CS310, own, new Map(), NOW, 1)
    expect(projected.tasks[0]).toMatchObject({ handedInSessionID: "ses_ana" })
    expect(projected.tasks[0]).not.toHaveProperty("handedInByName")
    expect(projected.tasks[0]).not.toHaveProperty("handedInByClassmate")
  })

  // Ana's profile could not be read, so the viewer is unknown: only the gateway's othersSession names a classmate.
  test("with the viewer unknown, names the submitter only when the gateway says the session is another's", () => {
    const own = assignment(
      [
        part({
          attempts: [{ id: 1, conversationId: "ses_ana", countedAt: null, startedBy: 1 }],
          submission: { attemptId: 1, submittedAt: "2026-10-22T10:00:00Z", submittedBy: 1, submittedByName: "Ana" },
        }),
      ],
      { group: TEAM_3 },
    )
    expect(projectAssignment(CS310, own, new Map(), NOW).tasks[0]).not.toHaveProperty("handedInByName")
    const others = projectAssignment(CS310, groupRead({ othersSession: true }), new Map(), NOW)
    expect(others.tasks[0]).toMatchObject({ handedInByName: "Ben" })
  })

  test("never names a classmate's listed session as the one handed in", () => {
    const listed = assignment(
      [
        part({
          attempts: [
            { id: 1, conversationId: "ses_ana", countedAt: null, startedBy: 1 },
            { id: 2, conversationId: "ses_ben", countedAt: null, startedBy: 2 },
          ],
          submission: { attemptId: 2, submittedAt: "2026-10-22T10:00:00Z", submittedBy: 2, submittedByName: "Ben" },
        }),
      ],
      { group: TEAM_3 },
    )
    expect(projectAssignment(CS310, listed, new Map(), NOW, 1).tasks[0]).toMatchObject({
      handedInSessionID: null,
      handedInByName: "Ben",
    })
  })

  // A second guard: a gateway that lists a classmate's session never has it counted as the viewer's.
  test("counts only the viewer's own sessions, and every one when the viewer is unknown", () => {
    const listed = assignment(
      [
        part({
          attempts: [
            { id: 1, conversationId: "ses_ana", countedAt: null, startedBy: 1 },
            { id: 2, conversationId: "ses_ben", countedAt: null, startedBy: 2 },
          ],
        }),
      ],
      { group: TEAM_3 },
    )
    expect(taskSessionIDs(listed, 1)).toEqual(["ses_ana"])
    expect(
      projectAssignment(CS310, listed, new Map([["ses_ana", { directory: "/w", updated: 1 }]]), NOW, 1).tasks[0],
    ).toMatchObject({ elsewhere: false })
    expect(taskSessionIDs(listed)).toEqual(["ses_ana", "ses_ben"])
    expect(projectAssignment(CS310, listed, new Map(), NOW).tasks[0]?.elsewhere).toBe(true)
    const individual = projectAssignment(CS310, assignment([part()]), new Map(), NOW, 1)
    expect(individual).not.toHaveProperty("group")
    expect(individual.tasks[0]).not.toHaveProperty("handedInByName")
    expect(individual.tasks[0]).not.toHaveProperty("handedInByClassmate")
  })

  test("retains ordered waits for Code and every web task kind through both schema layers", async () => {
    const orderWait = { taskId: 41, taskName: "Review materials" }
    const read = assignment([
      part({ orderWait }),
      ...["files", "quiz", "materials"].map((kind, index) => filePart({ id: 44 + index, kind, orderWait })),
    ])
    const http = stub(() => json(read))
    const decoded = await Effect.runPromise(fetchStudentAssignment(REQUEST, 7, 40).pipe(Effect.provide(http.layer)))
    expect(decoded.parts.map((task) => task.orderWait)).toEqual(Array(4).fill(orderWait))
    const projected = projectAssignment(CS310, decoded, new Map(), NOW)
    const publicRead = Schema.decodeUnknownSync(Jolli.Assignment)(projected)
    expect(publicRead.tasks.map((task) => task.orderWait)).toEqual(Array(4).fill(orderWait))
    expect(taskDraftOf(publicRead, publicRead.tasks[0])).toBeUndefined()
    expect(taskDraftOf({ ...publicRead }, { ...publicRead.tasks[0], orderWait: undefined })).toBeDefined()
    expect(
      Schema.encodeSync(Jolli.AssignmentTask)({ ...publicRead.tasks[0], orderWait: undefined }),
    ).not.toHaveProperty("orderWait")
  })

  test("reads a null wait as none and names a blank waited-on task by its place", async () => {
    const read = assignment([
      filePart({ id: 41 }),
      part({ orderWait: { taskId: 41, taskName: " " } }),
      filePart({ id: 44, orderWait: null }),
    ])
    const http = stub(() => json(read))
    const decoded = await Effect.runPromise(fetchStudentAssignment(REQUEST, 7, 40).pipe(Effect.provide(http.layer)))
    const projected = projectAssignment(CS310, decoded, new Map(), NOW)
    expect(projected.tasks.map((task) => task.orderWait)).toEqual([
      undefined,
      { taskId: 41, taskName: "Task 1" },
      undefined,
    ])
  })

  test("participation completion keeps the newest local session writable and does not make it a handed-in chat", () => {
    const practice = part({
      turnIn: { transcript: false, summary: false, reflection: false },
      submission: { attemptId: 2, submittedAt: "2026-10-22T10:00:00Z", completionKind: "participation" },
      attempts: [
        {
          id: 2,
          conversationId: "ses_completed",
          countedAt: "2026-10-20T10:00:00Z",
        },
        { id: 3, conversationId: "ses_restart", countedAt: null },
      ],
    })
    const locals = new Map([
      ["ses_completed", { directory: "/lab", updated: 9 }],
      ["ses_restart", { directory: "/restart", updated: 1 }],
    ])
    const read = assignment([practice], { progress: { ...progress, partsSubmitted: 1, partsTotal: 1 } })
    const projected = projectAssignment(CS310, read, locals, NOW)
    expect(projected.tasks[0]).toMatchObject({
      requiresExplicitSubmit: false,
      completionKind: "participation",
      workBlocked: false,
      handedInSessionID: null,
      local: { sessionID: "ses_completed" },
    })
    expect(projected.readyToTurnIn).toBe(true)
    expect(taskDraftOf(projected, projected.tasks[0])).toBeDefined()
    expect(handedInBy(projected, { assignmentId: "40", partId: "42" }, "ses_completed")).toBe(false)
    const turned = projectAssignment(
      CS310,
      { ...read, progress: { ...read.progress, turnedInAt: "2026-10-22T11:30:00Z" } },
      locals,
      NOW,
    )
    expect(turned.tasks[0]?.workBlocked).toBe(true)
    expect(taskDraftOf(turned, turned.tasks[0])).toBeUndefined()
    const added = projectAssignment(
      CS310,
      {
        ...read,
        parts: [{ ...practice, submission: null }],
        progress: { ...read.progress, turnedInAt: "2026-10-22T11:30:00Z" },
      },
      locals,
      NOW,
    )
    expect(added.tasks[0]?.workBlocked).toBe(false)
    expect(taskDraftOf(added, added.tasks[0])).toBeDefined()
  })

  test("a newer participation restart can be continued before its first message", () => {
    const projected = projectAssignment(
      CS310,
      assignment([
        part({
          turnIn: { transcript: false, summary: false, reflection: false },
          submission: { attemptId: 2, submittedAt: "2026-10-22T10:00:00Z", completionKind: "participation" },
          attempts: [
            {
              id: 2,
              conversationId: "ses_completed",
              countedAt: "2026-10-22T10:00:00Z",
            },
            { id: 3, conversationId: "ses_restart", countedAt: null },
          ],
        }),
      ]),
      new Map([
        ["ses_completed", { directory: "/lab", updated: Date.parse("2026-10-22T10:00:00Z") }],
        ["ses_restart", { directory: "/restart", updated: Date.parse("2026-10-22T11:00:00Z") }],
      ]),
      NOW,
    )
    expect(projected.tasks[0]?.local).toEqual({ sessionID: "ses_restart", directory: "/restart" })
  })

  test("a participation receipt never becomes a handed-in session after the task switches to manual mode", () => {
    const projected = projectAssignment(
      CS310,
      assignment([
        part({
          submission: { attemptId: 2, submittedAt: "2026-10-22T10:00:00Z", completionKind: "participation" },
          attempts: [{ id: 2, conversationId: "ses_a", countedAt: "2026-10-20T10:00:00Z" }],
        }),
      ]),
      new Map(),
      NOW,
    )
    expect(projected.tasks[0]).toMatchObject({
      completionKind: "participation",
      requiresExplicitSubmit: true,
      workBlocked: true,
      handedInSessionID: null,
    })
  })

  test("names tasks by place, and finds the newest of a task's sessions on this machine", () => {
    const read = assignment([
      part({
        id: 41,
        assistantId: 12,
        workedIn: "web_chat",
        attempts: [{ id: 1, conversationId: "web_1", countedAt: null }],
      }),
      part({
        attempts: [
          { id: 2, conversationId: "ses_old", countedAt: "2026-10-20T10:00:00Z" },
          { id: 3, conversationId: "ses_new", countedAt: null },
          { id: 4, conversationId: "ses_other_machine", countedAt: null },
        ],
      }),
    ])
    const locals = new Map([
      ["ses_old", { directory: "/home/jordan/lab4", updated: 1 }],
      ["ses_new", { directory: "/home/jordan/lab4-b", updated: 2 }],
      ["web_1", { directory: "/nowhere", updated: 9 }],
    ])
    const projected = projectAssignment(CS310, read, locals, NOW)
    expect(projected.tasks.map((task) => [task.title, task.place])).toEqual([
      ["Task 1", "web"],
      ["Task 2", "jolli_code"],
    ])
    // A web task's chat is never one to continue here.
    expect(projected.tasks[0]?.local).toBeNull()
    expect(projected.tasks[1]?.local).toEqual({ sessionID: "ses_new", directory: "/home/jordan/lab4-b" })
    expect(projected.tasks[1]?.elsewhere).toBe(true)
    expect(taskSessionIDs(read)).toEqual(["ses_old", "ses_new", "ses_other_machine"])
  })

  /**
   * ⚠ A TASK'S ASSISTANT IS IN ITS COURSE'S ORG. A bare assistant id beside an org-scoped course id
   * names two orgs, which the start route refuses as no binding at all.
   */
  test("names a task's assistant in the org its course names", () => {
    const read = assignment([part({ assistantId: 12 })])
    expect(projectAssignment({ id: "acme:bio:7", code: "BIO 7" }, read, new Map(), NOW).tasks[0]?.assistantId).toBe(
      "acme:bio:12",
    )
    expect(projectAssignment(CS310, read, new Map(), NOW).tasks[0]?.assistantId).toBe("12")
  })

  test("names the session handed in, and is ready to turn in once every owed task is in", () => {
    const handed = part({
      attempts: [{ id: 2, conversationId: "ses_a", countedAt: "2026-10-20T10:00:00Z" }],
      submission: { attemptId: 2, submittedAt: "2026-10-21T10:00:00Z" },
    })
    const gone = part({ id: 43, assistantStatus: "deleted", owed: false })
    const projected = projectAssignment(CS310, assignment([handed, gone]), new Map(), NOW)
    expect(projected.tasks[0]?.handedInSessionID).toBe("ses_a")
    expect(projected.readyToTurnIn).toBe(true)
    expect(projected.tasksTotal).toBe(1)
    expect(handedInBy(projected, { assignmentId: "40", partId: "42" }, "ses_a")).toBe(true)
    expect(handedInBy(projected, { assignmentId: "40", partId: "42" }, "ses_b")).toBe(false)
  })

  /** ⚠ A TASK OF ANOTHER KIND HAS NO AGENT: LISTED AS DONE ON THE WEB, NEVER STARTED HERE. */
  test("lists a File upload task as a web task under its own name, and owes it before turning in", () => {
    const handed = part({
      attempts: [{ id: 2, conversationId: "ses_a", countedAt: "2026-10-20T10:00:00Z" }],
      submission: { attemptId: 2, submittedAt: "2026-10-21T10:00:00Z" },
    })
    const read = assignment([handed, filePart()])
    const projected = projectAssignment(CS310, read, new Map(), NOW)
    expect(projected.tasks[1]).toEqual({
      partId: "44",
      title: "Task 2",
      name: "Lab report",
      assistantId: null,
      assistantBlurb: null,
      place: "web",
      dueAt: "2026-10-24T23:59:00Z",
      handedInAt: null,
      handedInSessionID: null,
      owed: true,
      local: null,
      elsewhere: false,
    })
    expect(taskDraftOf(projected, projected.tasks[1])).toBeUndefined()
    // The renderer names the task its own way, and the composer's label follows it.
    expect(taskDraftOf(projected, projected.tasks[0], "任务 1")?.label).toBe("Lab 4: Linked lists · 任务 1")
    expect(taskSessionIDs(read)).toEqual(["ses_a"])
    expect(projected).toMatchObject({ tasksHandedIn: 1, tasksTotal: 2, readyToTurnIn: false })
    const uploaded = filePart({ submission: { submittedAt: "2026-10-21T11:00:00Z" } })
    const done = projectAssignment(CS310, assignment([handed, uploaded]), new Map(), NOW)
    expect(done.tasks[1]?.handedInAt).toBe("2026-10-21T11:00:00Z")
    expect(done.readyToTurnIn).toBe(true)
  })

  /** An optional task is not needed to turn in: it counts apart from the tasks the student must hand in. */
  test("marks an optional task, and turns in without it", () => {
    const handed = part({
      attempts: [{ id: 2, conversationId: "ses_a", countedAt: "2026-10-20T10:00:00Z" }],
      submission: { attemptId: 2, submittedAt: "2026-10-21T10:00:00Z" },
    })
    const skipped = part({ id: 42, optional: true })
    const extra = filePart({ optional: true })
    const projected = projectAssignment(CS310, assignment([handed, skipped, extra]), new Map(), NOW)
    expect(projected.tasks.map((task) => task.optional)).toEqual([undefined, true, true])
    expect(projected).toMatchObject({
      tasksHandedIn: 1,
      tasksTotal: 1,
      optionalHandedIn: 0,
      optionalTotal: 2,
      readyToTurnIn: true,
    })
    expect(turnInBlocker(projected)).toBeUndefined()
    expect(turnInLines(projected, "en-US").slice(1)).toEqual([
      "Task 1 · CS 310 Lab Assistant · submitted Oct 21",
      "Task 2 · CS 310 Lab Assistant · optional, not submitted",
      "Task 3 · Lab report · optional, not submitted",
    ])
  })

  /** ⚠ THE GATEWAY REFUSES (`no_task_submitted`) TO TURN IN AN ASSIGNMENT OF OPTIONAL TASKS ALONE WITH NONE IN. */
  test("an assignment of optional tasks alone turns in only once one is handed in", () => {
    const skipped = part({ optional: true })
    const extra = filePart({ optional: true })
    const none = projectAssignment(CS310, assignment([skipped, extra]), new Map(), NOW)
    expect(none).toMatchObject({ tasksTotal: 0, optionalHandedIn: 0, optionalTotal: 2, readyToTurnIn: false })
    expect(turnInBlocker(none)).toBe(
      "Lab 4: Linked lists can't be turned in yet. Every task here is optional: hand at least one in first: Task 1 (CS 310 Lab Assistant); Task 2 (Lab report), which is done on the web.",
    )
    const handed = part({ optional: true, submission: { attemptId: 2, submittedAt: "2026-10-21T10:00:00Z" } })
    const one = projectAssignment(CS310, assignment([handed, extra]), new Map(), NOW)
    expect(one).toMatchObject({ optionalHandedIn: 1, readyToTurnIn: true })
    expect(turnInBlocker(one)).toBeUndefined()
  })

  test("is not ready to turn in with a task owed, once turned in, or past a due date it stops at", () => {
    const open = part()
    const handed = part({ submission: { attemptId: 2, submittedAt: "2026-10-21T10:00:00Z" } })
    expect(projectAssignment(CS310, assignment([open]), new Map(), NOW).readyToTurnIn).toBe(false)
    const turnedIn = assignment([handed], { progress: { ...progress, turnedInAt: "2026-10-22T10:00:00Z" } })
    expect(projectAssignment(CS310, turnedIn, new Map(), NOW)).toMatchObject({ turnedIn: true, readyToTurnIn: false })
    const stopped = assignment([handed], { dueAt: "2026-10-21T23:59:00Z" })
    expect(projectAssignment(CS310, stopped, new Map(), NOW).readyToTurnIn).toBe(false)
  })

  test("keeps the first-receipt rule when a required task is no longer owed, but permits task-free readings", () => {
    const projected = projectAssignment(
      CS310,
      assignment([part({ owed: false }), filePart({ optional: true })]),
      new Map(),
      NOW,
    )
    expect(projected.readyToTurnIn).toBe(false)
    expect(turnInBlocker(projected)).toContain("hand at least one in first")
    const reading = projectAssignment(CS310, assignment([part({ owed: false })]), new Map(), NOW)
    expect(reading.readyToTurnIn).toBe(true)
    expect(turnInBlocker(reading)).toBeUndefined()
  })

  test.each([
    { status: "draft" as const },
    { opensAt: "2026-10-23T00:00:00Z" },
    { dueAt: "2026-10-21T00:00:00Z", stopAtDue: true },
  ])("marks web and Code tasks blocked when the assignment is unavailable: %j", (settings) => {
    const projected = projectAssignment(
      CS310,
      assignment([part({ optional: true }), filePart({ optional: true })], settings),
      new Map(),
      NOW,
    )
    expect(projected.tasks.every((task) => task.workBlocked)).toBe(true)
    expect(firstHandInAction(projected)).toBeUndefined()
  })

  test("does not offer turn-in before the assignment opens even with every required receipt", () => {
    const projected = projectAssignment(
      CS310,
      assignment([part({ submission: { attemptId: 2, submittedAt: "2026-10-21T10:00:00Z" } })], {
        opensAt: "2026-10-23T00:00:00Z",
      }),
      new Map(),
      NOW,
    )
    expect(projected.readyToTurnIn).toBe(false)
  })

  test("asks for a first message when optional tasks accept participation instead of manual hand-in", () => {
    const projected = projectAssignment(
      CS310,
      assignment([part({ optional: true, turnIn: { transcript: false, summary: false, reflection: false } })]),
      new Map(),
      NOW,
    )
    expect(turnInBlocker(projected)).toContain("send a message")
    expect(turnInBlocker(projected)).not.toContain("hand at least one in")
    expect(firstHandInAction(projected)).toBe("participate")
  })
})

describe("task due dates", () => {
  const due = "2026-10-20T12:00:00Z"

  test("a task is due on its own date, and with the assignment when the gateway sends none", () => {
    const projected = projectAssignment(
      CS310,
      assignment([part({ dueAt: due }), part({ id: 43 }), filePart({ dueAt: due }), filePart({ id: 45, dueAt: null })]),
      new Map(),
      Date.parse("2026-10-19T12:00:00Z"),
    )
    expect(projected.tasks.map((task) => task.dueAt)).toEqual([due, "2026-10-24T23:59:00Z", due, null])
    expect(projected.dueAt).toBe("2026-10-24T23:59:00Z")
  })

  test("a missed task is carried through", () => {
    const tasks = projectAssignment(
      CS310,
      assignment([
        part({ dueAt: due, missed: true, owed: false }),
        filePart({ missed: true, owed: false }),
        part({ id: 43 }),
      ]),
      new Map(),
      Date.parse("2026-10-21T12:00:00Z"),
    ).tasks
    expect(tasks.map((task) => task.missed)).toEqual([true, true, undefined])
  })

  test("a task stops at its own date only where the assignment stops at its due date", () => {
    const after = Date.parse("2026-10-21T12:00:00Z")
    const blocked = (stopAtDue: boolean) =>
      projectAssignment(
        CS310,
        assignment([part({ dueAt: due }), part({ id: 43 }), filePart({ dueAt: due })], { stopAtDue }),
        new Map(),
        after,
      ).tasks.map((task) => task.workBlocked === true)
    expect(blocked(true)).toEqual([true, false, true])
    expect(blocked(false)).toEqual([false, false, false])
  })
})

describe("the hand-in permission", () => {
  test("lists what the gateway would keep, the reflection last and whole", () => {
    const reflection = `the empty list. ${"i kept fixing the loop ".repeat(30)}`
    const lines = handInLines({ ...preview, reflection })
    expect(lines).toEqual([
      "Lab 4: Linked lists · Task 2 · Prof. Okafor and CS 310 staff",
      "This chat up to now: 38 messages, with an AI summary",
      "Project: github.com/cs310-fall26/lab4-jordanlee · main · 3 commits (1 not pushed) · PR #3",
      `Reflection: “${reflection}”`,
    ])
  })

  test("says when the task is due for the student", () => {
    expect(handInLines({ ...preview, dueAt: "2026-10-12T12:00:00Z" }, "en-US")[0]).toBe(
      "Lab 4: Linked lists · Task 2 · due Oct 12 · Prof. Okafor and CS 310 staff",
    )
    expect(handInLines({ ...preview, dueAt: null })).toEqual(handInLines(preview))
  })

  test("says when the summary could not be written, and leaves out what the task does not ask for", () => {
    const lines = handInLines({
      ...preview,
      includes: { transcript: true, summary: true, reflection: false },
      summary: { kind: "failed", throughSeq: 77, reason: "timeout" },
      reflection: null,
      project: null,
    })
    expect(lines).toEqual([
      "Lab 4: Linked lists · Task 2 · Prof. Okafor and CS 310 staff",
      "This chat up to now: 38 messages, without an AI summary (it could not be written)",
    ])
  })

  test("at a group's task, names the group, what goes with the session, what is left out, and who shared none", () => {
    const lines = handInLines({
      ...preview,
      reflection: null,
      group: {
        id: 3,
        name: "Team 3",
        members: [
          { id: 1, name: "Ana" },
          { id: 2, name: "Ben" },
          { id: 4, name: "Chen" },
        ],
      },
      sharedSessions: [
        {
          ownerId: 2,
          ownerName: "Ben",
          title: "Parser",
          messageCount: 20,
          state: "frozen",
          frozenAt: "2026-12-01T10:00:00Z",
          newerMessages: 12,
        },
        { ownerId: 2, ownerName: "Ben", title: "Lexer", messageCount: 4, state: "live" },
        // Nothing written since its freeze yet: still told as it stood, since its owner may write before this is approved.
        {
          ownerId: 2,
          ownerName: "Ben",
          title: "Tests",
          messageCount: 6,
          state: "frozen",
          frozenAt: "2026-12-01T10:00:00Z",
          newerMessages: 0,
        },
      ],
      notShared: [4],
    })
    expect(lines.slice(3)).toEqual([
      "For your group: Team 3 (Ana, Ben, Chen)",
      "With it, as they stand when it is handed in: what was written in the group chat, and the sessions Ben shared",
      expect.stringMatching(
        /^Ben's session “Parser” goes in as it stood on .+: 12 newer messages are left out unless Ben shares it again$/,
      ),
      expect.stringMatching(
        /^Ben's session “Tests” goes in as it stood on .+: anything written in it after that is left out unless Ben shares it again$/,
      ),
      "Not shared: Chen (only their messages in the group chat go with it)",
    ])
  })

  const team = {
    id: 3,
    name: "Team 3",
    members: [
      { id: 1, name: "Ana" },
      { id: 2, name: "Sam" },
      { id: 4, name: "Sam" },
    ],
  }

  test("names one session as one, two people of the same name as two, and the student's own as theirs", () => {
    const lines = handInLines({
      ...preview,
      reflection: null,
      group: team,
      sharedSessions: [
        { ownerId: 2, ownerName: "Sam", title: "", messageCount: 3, state: "live" },
        { ownerId: 4, ownerName: "Sam", title: "", messageCount: 3, state: "live" },
        {
          ownerId: 1,
          ownerName: "Ana",
          title: "",
          messageCount: 5,
          state: "frozen",
          frozenAt: "2026-12-01T10:00:00Z",
          newerMessages: 1,
          yours: true,
        },
      ],
      notShared: [],
    })
    expect(lines.slice(4)).toEqual([
      "With it, as they stand when it is handed in: what was written in the group chat, and the sessions Sam, Sam and you shared",
      expect.stringMatching(
        /^Your session goes in as it stood on .+: 1 newer message is left out unless you share it again$/,
      ),
    ])
    expect(
      handInLines({
        ...preview,
        group: team,
        sharedSessions: [{ ownerId: 2, ownerName: "Sam", title: "", messageCount: 3, state: "live" }],
        notShared: [],
      }),
    ).toContain(
      "With it, as they stand when it is handed in: what was written in the group chat, and the session Sam shared",
    )
  })

  // A gateway from before hand-in snapshots names the group on its preview but hands in nothing beside the session.
  test("from a gateway that names the group but not what it shares, says only whom it is for", () => {
    expect(handInLines({ ...preview, reflection: null, group: team }).slice(3)).toEqual([
      "For your group: Team 3 (Ana, Sam, Sam)",
    ])
  })

  test("adds nothing at an individual's task, or from a gateway that names no group", () => {
    expect(handInLines({ ...preview, sharedSessions: [], notShared: [] })).toEqual(handInLines(preview))
  })

  /** ⚠ "ALLOW ALWAYS" REMEMBERS THE KEY, AND NO LINE OF A LATER REQUEST MAY EQUAL IT. */
  test("remembers one task by a key no line can match", () => {
    const key = taskApprovalKey("7", "40", "42")
    expect(key).not.toContain("*")
    expect(handInLines(preview)).not.toContain(key)
    expect(taskApprovalKey("7", "40", "43")).not.toBe(key)
  })

  test("only the hand-in permissions are never approved without the student", () => {
    expect(isNeverAutoApproved(SUBMIT_TASK_PERMISSION)).toBe(true)
    expect(isNeverAutoApproved(HAND_IN_CHAT_PERMISSION)).toBe(true)
    expect(isNeverAutoApproved(TURN_IN_PERMISSION)).toBe(true)
    expect(isNeverAutoApproved("bash")).toBe(false)
  })

  test("a turn-in lists the assignment, who reviews it, and each task owed", () => {
    const handed = part({ submission: { attemptId: 2, submittedAt: "2026-10-21T10:00:00Z" } })
    const lines = turnInLines(projectAssignment(CS310, assignment([handed]), new Map(), NOW), "en-US")
    // The due date and the day handed in are the reader's own; only their form is fixed here.
    expect(lines[0]).toMatch(/^Lab 4: Linked lists · due Oct 2[45] · Prof\. Okafor$/)
    expect(lines[1]).toBe("Task 1 · CS 310 Lab Assistant · submitted Oct 21")
  })
})

describe("a task that takes several chats", () => {
  const TASK = { assignmentId: "40", partId: "42" }
  const attempts = [
    { id: 2, conversationId: "ses_a", countedAt: "2026-10-20T10:00:00Z" },
    { id: 3, conversationId: "ses_b", countedAt: "2026-10-21T10:00:00Z" },
  ]

  function chat(overrides: Partial<StudentHandedInChat> = {}): StudentHandedInChat {
    return {
      attemptId: 2,
      throughSeq: 20,
      handedInAt: "2026-10-21T16:10:00Z",
      title: "Fix insert",
      messageCount: 42,
      newerMessages: 0,
      ...overrides,
    }
  }

  function several(overrides: Partial<StudentAssignmentAgentPart> = {}) {
    return part({
      chatsHandedIn: "several",
      turnIn: { transcript: true, summary: true, reflection: false },
      reflectionPrompt: null,
      attempts,
      handedInChats: [],
      ...overrides,
    })
  }

  test("reads the chats handed in by their sessions, and the task as not handed in until it is submitted", () => {
    const projected = projectAssignment(
      CS310,
      assignment([several({ handedInChats: [chat(), chat({ attemptId: 3, throughSeq: 8, title: null })] })]),
      new Map(),
      NOW,
    )
    const task = projected.tasks[0]

    expect(task).toMatchObject({
      chatsHandedIn: "several",
      handedInAt: null,
      handedInSessionID: null,
      handedInChats: [
        { sessionID: "ses_a", attemptId: 2, throughSeq: 20, title: "Fix insert", messageCount: 42 },
        { sessionID: "ses_b", attemptId: 3, throughSeq: 8, title: null },
      ],
    })
    expect(task).not.toHaveProperty("submitNeedsReflection")
    expect(task).not.toHaveProperty("chatsNotHandedIn")
    // Handing in a chat does not hand the task in: no session of it reads as handed in yet.
    expect(handedInBy(projected, TASK, "ses_a")).toBe(false)
    expect(projected.tasksHandedIn).toBe(0)
  })

  test("once submitted, every session the submission holds is handed in, and no other", () => {
    const projected = projectAssignment(
      CS310,
      assignment([
        several({
          handedInChats: [chat()],
          submission: { attemptId: null, submittedAt: "2026-10-22T10:00:00Z", chats: [chat()] },
        }),
      ]),
      new Map(),
      NOW,
    )

    expect(projected.tasks[0]).toMatchObject({ handedInAt: "2026-10-22T10:00:00Z", handedInSessionID: null })
    expect(handedInBy(projected, TASK, "ses_a")).toBe(true)
    expect(handedInBy(projected, TASK, "ses_b")).toBe(false)
    expect(projected.tasksHandedIn).toBe(1)
  })

  test("names the student's chats that aren't handed in until it is submitted, and says whether summaries follow", () => {
    const empty = { id: 4, conversationId: "ses_c", countedAt: null }
    const taskOf = (overrides: Partial<StudentAssignmentAgentPart>) =>
      projectAssignment(CS310, assignment([several({ handedInChats: [chat()], ...overrides })]), new Map(), NOW)
        .tasks[0]

    // A chat with nothing of the student's in it is not work left out.
    expect(taskOf({ attempts: [...attempts, empty] })).toMatchObject({
      chatsNotHandedIn: ["ses_b"],
      submitMakesSummary: true,
    })
    expect(taskOf({ turnIn: { transcript: true, summary: false, reflection: false } })).not.toHaveProperty(
      "submitMakesSummary",
    )
    expect(
      taskOf({ submission: { attemptId: null, submittedAt: "2026-10-22T10:00:00Z", chats: [chat()] } }),
    ).not.toHaveProperty("chatsNotHandedIn")
  })

  test("names a classmate's own session by whose it is alone, at group work", () => {
    const group = { id: 5, name: "Team 5", members: [{ id: 1, name: "Ana" }] }
    const projected = projectAssignment(
      CS310,
      assignment(
        [
          several({
            attempts: [{ ...attempts[0], startedBy: 1 }],
            handedInChats: [
              chat(),
              chat({
                attemptId: 9,
                othersSession: true,
                ownerId: 2,
                ownerName: "Ben",
                title: null,
                messageCount: null,
                newerMessages: null,
              }),
            ],
          }),
        ],
        { group },
      ),
      new Map(),
      NOW,
      1,
    )

    expect(projected.tasks[0]?.handedInChats).toEqual([
      expect.objectContaining({ sessionID: "ses_a", title: "Fix insert" }),
      {
        sessionID: null,
        attemptId: 9,
        throughSeq: 20,
        handedInAt: "2026-10-21T16:10:00Z",
        title: null,
        messageCount: null,
        newerMessages: null,
        othersSession: true,
        byName: "Ben",
      },
    ])
  })

  test("is ready to turn in with chats handed in, which the turn-in submits, naming each where it was handed in", () => {
    const projected = projectAssignment(
      CS310,
      assignment([several({ handedInChats: [chat(), chat({ attemptId: 3, throughSeq: 8 })] })]),
      new Map(),
      NOW,
    )

    expect(projected.readyToTurnIn).toBe(true)
    expect(turnInBlocker(projected)).toBeUndefined()
    expect(turnInLines(projected, "en-US")[1]).toBe(
      "Task 1 · CS 310 Lab Assistant · 2 chats handed in, submitted with this turn-in",
    )
    expect(turnInHandIn(projected)).toEqual([
      {
        partId: 42,
        chats: [
          { attemptId: 2, throughSeq: 20 },
          { attemptId: 3, throughSeq: 8 },
        ],
      },
    ])
  })

  test("a turn-in lists every chat a task it submits takes, and what was written since that stays out", () => {
    const projected = projectAssignment(
      CS310,
      assignment([
        several({
          handedInChats: [
            chat({ newerMessages: 5 }),
            chat({ attemptId: 3, title: null, messageCount: 1, newerMessages: 1 }),
            chat({
              attemptId: 9,
              othersSession: true,
              ownerName: "Ben",
              title: null,
              messageCount: null,
              newerMessages: null,
            }),
          ],
        }),
      ]),
      new Map(),
      NOW,
    )

    expect(turnInLines(projected, "en-US").slice(1, 5)).toEqual([
      "Task 1 · CS 310 Lab Assistant · 3 chats handed in, submitted with this turn-in",
      expect.stringMatching(/^- “Fix insert” · 42 messages · handed in Oct 2[12] · 5 newer messages aren't included$/),
      expect.stringMatching(/^- Untitled chat · 1 message · handed in Oct 2[12] · 1 newer message isn't included$/),
      expect.stringMatching(/^- Ben's chat · handed in Oct 2[12]$/),
    ])
  })

  test("a turn-in says what else goes in with a task it submits: the group's own, and the summaries after", () => {
    const group = {
      id: 5,
      name: "Team 5",
      members: [
        { id: 1, name: "Ana" },
        { id: 2, name: "Ben" },
      ],
    }
    const linesOf = (task: StudentAssignmentAgentPart, overrides = {}) =>
      turnInLines(projectAssignment(CS310, assignment([task], overrides), new Map(), NOW), "en-US")
        .slice(2)
        .filter((line) => !line.startsWith("- "))
    const holding = several({ handedInChats: [chat(), chat({ attemptId: 3 })] })
    const summaries = "An AI summary of each chat is made after you turn in."

    expect(linesOf(holding)).toEqual([summaries])
    expect(linesOf(holding, { group })).toEqual([
      summaries,
      "For your group: Team 5 (Ana, Ben)",
      "With each task submitted with this turn-in: what was written in its group chat, and the sessions shared there, a frozen one only as it stood when it was frozen",
    ])
    expect(linesOf({ ...holding, turnIn: { transcript: true, summary: false, reflection: false } })).toEqual([])
    // Submitted already, the turn-in brings nothing more of it.
    const submission = { attemptId: null, submittedAt: "2026-10-22T10:00:00Z", chats: [chat()] }
    expect(linesOf({ ...holding, submission }, { group })).toEqual([])
  })

  test("asks for a submit, not another hand-in, where every task is optional and one holds chats", () => {
    const projected = projectAssignment(
      CS310,
      assignment([several({ optional: true, handedInChats: [chat()] }), filePart({ optional: true })]),
      new Map(),
      NOW,
    )

    expect(turnInBlocker(projected)).toStartWith(
      "Lab 4: Linked lists can't be turned in yet. Every task here is optional: submit at least one first: Task 1 (CS 310 Lab Assistant), which has chats handed in and only needs submitting; Task 2",
    )
    expect(firstHandInAction(projected)).toBe("submit")
  })

  test("a turn-in says of the chat it is asked from whether it goes in, and counts it once", () => {
    const linesOf = (sessionID: string, overrides: Partial<StudentAssignmentAgentPart> = {}, partId = "42") =>
      turnInLines(
        projectAssignment(CS310, assignment([several({ handedInChats: [chat()], ...overrides })]), new Map(), NOW),
        "en-US",
        { partId, sessionID },
      )
    const task = "Task 1 · CS 310 Lab Assistant · 1 chat handed in, submitted with this turn-in"
    const third = { id: 4, conversationId: "ses_c", countedAt: "2026-10-21T10:00:00Z" }

    expect(linesOf("ses_a")[1]).toBe(`${task} · 1 other chat of yours isn't handed in and is left out`)
    expect(linesOf("ses_a")).not.toContain(CHAT_LEFT_OUT)

    // Said of it at the end, it isn't among the ones counted.
    expect(linesOf("ses_b")[1]).toBe(task)
    expect(linesOf("ses_b").at(-1)).toBe(CHAT_LEFT_OUT)
    expect(linesOf("ses_b", { attempts: [...attempts, third] })[1]).toBe(
      `${task} · 1 other chat of yours isn't handed in and is left out`,
    )
    // One the student has written nothing in yet is not counted, but they ask from it.
    expect(linesOf("ses_c", { attempts: [...attempts, { ...third, countedAt: null }] }).at(-1)).toBe(CHAT_LEFT_OUT)

    // Asked from another task's chat, or where the turn-in submits nothing, there is nothing to say of it.
    expect(linesOf("ses_z", {}, "43")[1]).toBe(`${task} · 1 chat of yours isn't handed in and is left out`)
    expect(linesOf("ses_z", {}, "43")).not.toContain(CHAT_LEFT_OUT)
    expect(linesOf("ses_b", { optional: true })).not.toContain(CHAT_LEFT_OUT)
  })

  test("a turn-in doesn't count the message that asked for it as work left out", () => {
    const linesOf = (newerMessages: number, sessionID: string) =>
      turnInLines(
        projectAssignment(CS310, assignment([several({ handedInChats: [chat({ newerMessages })] })]), new Map(), NOW),
        "en-US",
        { partId: "42", sessionID },
      )[2]

    expect(linesOf(1, "ses_a")).toMatch(/^- “Fix insert” · 42 messages · handed in Oct 2[12]$/)
    expect(linesOf(3, "ses_a")).toEndWith(" · 2 newer messages aren't included")
    expect(linesOf(0, "ses_a")).toMatch(/^- “Fix insert” · 42 messages · handed in Oct 2[12]$/)
    // Asked from another chat, what was written in this one is all the student's work.
    expect(linesOf(1, "ses_b")).toEndWith(" · 1 newer message isn't included")
  })

  test("a turn-in says what was sent since the asking chat was handed in isn't included", () => {
    const linesOf = (part: Partial<StudentAssignmentAgentPart>, sessionID = "ses_a") =>
      turnInLines(projectAssignment(CS310, assignment([several(part)]), new Map(), NOW), "en-US", {
        partId: "42",
        sessionID,
      })
    const asks = { handedInChats: [chat({ newerMessages: 1 })] }

    expect(linesOf(asks).at(-1)).toBe(ASKING_LEFT_OUT)
    // Handed in with that very message, or asked from another chat, there is nothing to say of it.
    expect(linesOf({ handedInChats: [chat({ newerMessages: 0 })] })).not.toContain(ASKING_LEFT_OUT)
    expect(linesOf(asks, "ses_b")).not.toContain(ASKING_LEFT_OUT)
    // Shared with the group, it goes in up to where the group's copy was frozen, or as it stands while that is live.
    const shared = (state: "live" | "frozen", frozenAt?: string) =>
      linesOf({ ...asks, groupChatId: "gch_a", myCards: [{ publicSessionId: "ses_a", state, frozenAt }] })
    const frozenLater = shared("frozen", "2026-10-22T09:30:00Z")
    expect(frozenLater).not.toContain(ASKING_LEFT_OUT)
    expect(frozenLater.at(-1)).toMatch(
      /^This chat goes in only up to Oct 2[123], \d+:\d\d [AP]M, when your group's copy was frozen\. A message sent since, like one asking for this turn-in, isn't included\.$/,
    )
    // Frozen before it was handed in, the copy holds nothing more than the hand-in does.
    expect(shared("frozen", "2026-10-21T09:00:00Z").at(-1)).toBe(ASKING_LEFT_OUT)
    expect(shared("live").join()).not.toContain("A message sent since")
    // Where every chat goes in as it stands, so does the message.
    expect(linesOf({ ...asks, chatsHandedIn: "every", chatsToSubmit: asks.handedInChats })).not.toContain(
      ASKING_LEFT_OUT,
    )
  })

  describe("and every one of them", () => {
    const lastActivityAt = "2026-10-22T12:00:00Z"
    const bens = chat({
      attemptId: 9,
      othersSession: true,
      ownerId: 7,
      ownerName: "Ben",
      title: null,
      messageCount: 6,
      newerMessages: null,
    })
    const toSubmit = [
      chat({ throughSeq: 31, lastActivityAt }),
      chat({ attemptId: 3, throughSeq: 4, title: null, messageCount: 1, lastActivityAt }),
    ]
    const every = (overrides: Partial<StudentAssignmentAgentPart> = {}) =>
      several({ chatsHandedIn: "every", handedInChats: [chat()], chatsToSubmit: toSubmit, ...overrides })
    const projectedOf = (part: StudentAssignmentAgentPart, overrides = {}) =>
      projectAssignment(CS310, assignment([part], overrides), new Map(), NOW)

    test("reads as one that takes several, with every chat a submit would take, and none left out", () => {
      const projected = projectedOf(every())

      expect(projected.tasks[0]).toMatchObject({
        chatsHandedIn: "several",
        everyChat: true,
        handedInChats: [{ attemptId: 2, throughSeq: 20 }],
        chatsToSubmit: [
          { sessionID: "ses_a", attemptId: 2, throughSeq: 31, lastActivityAt },
          { sessionID: "ses_b", attemptId: 3, throughSeq: 4 },
        ],
      })
      expect(projected.tasks[0]).not.toHaveProperty("chatsNotHandedIn")
      expect(projected.readyToTurnIn).toBe(true)
      expect(turnInBlocker(projectedOf(every({ chatsToSubmit: [] })))).toContain("Still to hand in: Task 1")
      expect(projectedOf(several()).tasks[0]).not.toHaveProperty("everyChat")

      // Once submitted nothing is left to submit, and its sessions are handed in.
      const submission = { attemptId: null, submittedAt: "2026-10-23T10:00:00Z", chats: toSubmit }
      const submitted = projectedOf(every({ submission, chatsToSubmit: undefined }))
      expect(submitted.tasks[0]).not.toHaveProperty("chatsToSubmit")
      expect(handedInBy(submitted, TASK, "ses_b")).toBe(true)
    })

    test("reads what a submit would take through the gateway's schema", async () => {
      const decoded = await Effect.runPromise(
        Schema.decodeUnknownEffect(StudentAssignment)(assignment([every({ chatsToSubmit: [...toSubmit, bens] })])),
      )

      expect(decoded.parts[0]).toMatchObject({
        chatsHandedIn: "every",
        chatsToSubmit: [{ throughSeq: 31, lastActivityAt }, { throughSeq: 4 }, { ownerName: "Ben" }],
      })
    })

    test("a turn-in lists each as it stands, and names where each ends", () => {
      const projected = projectedOf(every())

      // Asked from one of them, there is nothing more to say of it: it goes in with the rest.
      expect(turnInLines(projected, "en-US", { partId: "42", sessionID: "ses_b" }).slice(1)).toEqual([
        "Task 1 · CS 310 Lab Assistant · submitted with this turn-in. Every chat you started from this task goes in as it stands now: 2 chats",
        "- “Fix insert” · 42 messages · last active Oct 22",
        "- Untitled chat · 1 message · last active Oct 22",
        "An AI summary of each chat is made after you turn in.",
      ])
      expect(turnInHandIn(projected)).toEqual([
        {
          partId: 42,
          chats: [
            { attemptId: 2, throughSeq: 31 },
            { attemptId: 3, throughSeq: 4 },
          ],
        },
      ])
    })

    test("a turn-in names the project of each of the student's own chats, and never a classmate's", () => {
      const project = {
        remoteUrl: null,
        branch: null,
        commits: [],
        pullRequests: [{ number: 12, url: "https://github.com/cs310/lab4/pull/12" }],
      }
      const nothing = { ...project, pullRequests: [] }
      const projected = projectedOf(
        every({
          chatsToSubmit: [
            { ...chat({ lastActivityAt }), project },
            { ...chat({ attemptId: 3, title: null, messageCount: 1 }), project: nothing },
            { ...bens, project },
          ],
        }),
      )

      expect(turnInLines(projected, "en-US").slice(2, 6)).toEqual([
        "- “Fix insert” · 42 messages · last active Oct 22",
        "  Its project: PR #12 (github.com/cs310/lab4)",
        "- Untitled chat · 1 message",
        "- Ben's chat · 6 messages",
      ])
      expect(projected.tasks[0]?.chatsToSubmit?.[2]).not.toHaveProperty("project")
    })

    test("a chat of the student's own begun since the read is never listed as a classmate's", () => {
      const begun = chat({ attemptId: 77, title: null, messageCount: 1 })
      expect(turnInLines(projectedOf(every({ chatsToSubmit: [begun] })), "en-US")[2]).toBe(
        "- Untitled chat · 1 message",
      )
      expect(
        turnInLines(projectedOf(several({ handedInChats: [{ ...begun, messageCount: null }] })), "en-US")[2],
      ).toMatch(/^- Untitled chat · handed in/)
    })

    test("a group's turn-in says a classmate's chat goes in too, and never its title", () => {
      const group = { id: 5, name: "Team 5", members: [{ id: 7, name: "Ben" }] }
      const projected = projectedOf(every({ chatsToSubmit: [chat({ lastActivityAt }), bens] }), { group })

      expect(turnInLines(projected, "en-US").slice(1)).toEqual([
        "Task 1 · CS 310 Lab Assistant · submitted with this turn-in. Every chat your group started from this task goes in as it stands now, shared with the group or not: 2 chats",
        "- “Fix insert” · 42 messages · last active Oct 22",
        "- Ben's chat · 6 messages",
        "An AI summary of each chat is made after you turn in.",
        "For your group: Team 5 (Ben)",
        "With each task submitted with this turn-in: what was written in its group chat",
      ])
    })

    test("a submit names the pull requests of the student's other chats, one never handed in among them", () => {
      const pull = (number: number) => ({
        remoteUrl: null,
        branch: null,
        commits: [],
        pullRequests: [{ number, url: `https://github.com/cs310/lab4/pull/${number}` }],
      })
      const lines = submitEveryChatLines(
        {
          ...heading,
          includes: { transcript: true, summary: false, reflection: false },
          chats: [
            { ...chat({ lastActivityAt }), project: pull(12) },
            { ...chat({ attemptId: 3, title: null }), project: pull(15) },
            { ...bens, project: null },
          ],
          reflectionPrompt: null,
          reflection: null,
        },
        every(),
        "en-US",
      )
      // Each is under its own chat, titled or not, and in the repository its link names.
      expect(lines.slice(2, 7)).toEqual([
        "“Fix insert” · 42 messages · last active Oct 22",
        "- Its project: PR #12 (github.com/cs310/lab4)",
        expect.stringMatching(/^Untitled chat · /),
        "- Its project: PR #15 (github.com/cs310/lab4)",
        "Ben's chat · 6 messages",
      ])
    })

    test("a submit names every pull request of a chat, however many, with each repository once", () => {
      const pulls = (repository: string, numbers: number[]) =>
        numbers.map((number) => ({ number, url: `https://github.com/${repository}/pull/${number}` }))
      const projectOf = (remoteUrl: string | null, pullRequests: ReturnType<typeof pulls>) =>
        submitEveryChatLines(
          {
            ...heading,
            includes: { transcript: true, summary: false, reflection: false },
            chats: [{ ...chat({ lastActivityAt }), project: { remoteUrl, branch: null, commits: [], pullRequests } }],
            reflectionPrompt: null,
            reflection: null,
          },
          every(),
          "en-US",
        )[3]
      const lab = "cs310-fall26/lab4-jordanlee"
      const many = Array.from({ length: 20 }, (_, index) => index + 101)

      expect(projectOf(null, pulls(lab, many))).toBe(
        `- Its project: PR ${many.map((number) => `#${number}`).join(", ")} (github.com/${lab})`,
      )
      expect(projectOf(null, [...pulls(lab, [12]), ...pulls("cs310/notes", [3]), ...pulls(lab, [13])])).toBe(
        `- Its project: PR #12, #13 (github.com/${lab}) · PR #3 (github.com/cs310/notes)`,
      )
      expect(projectOf(`https://github.com/${lab}.git`, pulls(lab, [12, 13]))).toBe(
        `- Its project: github.com/${lab} · PR #12, #13`,
      )
    })

    test("a submit lists every one as it stands, the project this one reports, and the reflection last", () => {
      const project = {
        remoteUrl: "https://github.com/cs310/lab4.git",
        branch: "main",
        commits: [],
        pullRequests: [],
      }
      const submit: SubmitChatsPreview = {
        ...heading,
        includes: { transcript: true, summary: true, reflection: true },
        chats: [{ ...chat({ lastActivityAt }), project }, bens],
        reflectionPrompt: "What was the hardest bug?",
        reflection: "the empty list",
      }

      expect(submitEveryChatLines(submit, every(), "en-US").slice(1)).toEqual([
        "Every chat you started from this task goes in as it stands now: 2 chats",
        "“Fix insert” · 42 messages · last active Oct 22",
        "- Its project: github.com/cs310/lab4 · main",
        "Ben's chat · 6 messages",
        "Your teacher can read each chat up to now.",
        "An AI summary of each chat is made after you submit.",
        "Reflection: “the empty list”",
      ])

      const group = { id: 5, name: "Team 5", members: [{ id: 7, name: "Ben" }] }
      const lines = submitEveryChatLines(
        { ...submit, group, sharedSessions: [], notShared: [], reflection: null },
        every(),
        "en-US",
      )
      expect(lines[1]).toBe(
        "Every chat your group started from this task goes in as it stands now, shared with the group or not: 2 chats",
      )
      expect(lines.slice(-2)).toEqual([
        "For your group: Team 5 (Ben)",
        "With it, as it stands when it is handed in: what was written in the group chat",
      ])
    })
  })

  describe("a chat shared into the group's chat", () => {
    const group = { id: 5, name: "Team 5", members: [{ id: 1, name: "Ana" }] }
    const live = (publicSessionId: string) => ({ publicSessionId, state: "live" as const })
    const frozen = (publicSessionId: string, frozenAt: string) => ({
      publicSessionId,
      state: "frozen" as const,
      frozenAt,
    })
    const cardsOf = (...myCards: NonNullable<StudentAssignmentAgentPart["myCards"]>) =>
      several({ groupChatId: "gch_a", handedInChats: [chat({ newerMessages: 5 })], myCards })
    const project = (part: StudentAssignmentAgentPart) =>
      projectAssignment(CS310, assignment([part], { group }), new Map(), NOW)
    const submit: SubmitChatsPreview = {
      ...heading,
      includes: { transcript: true, summary: false, reflection: false },
      chats: [chat({ newerMessages: 5 })],
      reflectionPrompt: null,
      reflection: null,
    }

    test("is never counted as left out, live or frozen, since the submit takes it", () => {
      expect(project(cardsOf()).tasks[0]?.chatsNotHandedIn).toEqual(["ses_b"])
      expect(project(cardsOf(live("ses_b"))).tasks[0]).not.toHaveProperty("chatsNotHandedIn")
      expect(project(cardsOf(frozen("ses_b", "2026-10-20T10:00:00Z"))).tasks[0]).not.toHaveProperty("chatsNotHandedIn")
    })

    test("is said to go in where the submit or the turn-in is asked from it", () => {
      const shared = cardsOf(live("ses_b"))
      const submitting = submitChatsLines(submit, shared, "ses_b", "en-US")
      const turningIn = turnInLines(project(shared), "en-US", { partId: "42", sessionID: "ses_b" })

      expect(submitting).toContain(CHAT_SHARED)
      expect(turningIn.at(-1)).toBe(CHAT_SHARED)
      expect([...submitting, ...turningIn].join()).not.toContain("left out")
      // Asked from the one handed in, there is nothing left out to say either.
      expect(submitChatsLines(submit, shared, "ses_a", "en-US").join()).not.toContain("left out")
    })

    test("frozen, is said to go in only up to its freeze where it is asked from", () => {
      const kept = cardsOf(frozen("ses_b", "2026-10-20T09:00:00Z"), frozen("ses_b", "2026-10-22T09:30:00Z"))
      const submitting = submitChatsLines(submit, kept, "ses_b", "en-US")
      const turningIn = turnInLines(project(kept), "en-US", { partId: "42", sessionID: "ses_b" })

      const said = turningIn.at(-1)
      // Of two freezes, the later one.
      expect(said).toMatch(/goes in only as it stood when it was frozen on Oct 2[123], \d+:30 [AP]M\./)
      expect(said).toEndWith("To include what was written since, hand it in first.")
      expect(submitting).toContain(said!)
      expect([...submitting, ...turningIn]).not.toContain(CHAT_SHARED)
    })

    test("goes in past where it was handed in: live as it stands, frozen since then up to the freeze", () => {
      const lineOf = (...myCards: NonNullable<StudentAssignmentAgentPart["myCards"]>) => {
        const task = cardsOf(...myCards)
        const line = submitChatsLines(submit, task, "ses_a", "en-US")[2]
        // The turn-in says the same of it.
        expect(turnInLines(project(task), "en-US")[2]).toBe(`- ${line}`)
        return line
      }

      expect(lineOf()).toEndWith(" · 5 newer messages aren't included")
      expect(lineOf(live("ses_b"))).toEndWith(" · 5 newer messages aren't included")
      expect(lineOf(live("ses_a"))).toEndWith(" · what was written since goes in too, as it's shared with your group")
      const upTo = /goes in only up to Oct 2[123], \d+:\d\d [AP]M, when your group's copy was frozen$/
      expect(lineOf(frozen("ses_a", "2026-10-22T09:00:00Z"))).toMatch(upTo)
      // Shared again after a freeze, it goes in whole.
      expect(lineOf(frozen("ses_a", "2026-10-22T09:00:00Z"), live("ses_a"))).toEndWith("as it's shared with your group")
      // Frozen before it was handed in, the copy handed in is the later one.
      expect(lineOf(frozen("ses_a", "2026-10-21T09:00:00Z"))).toEndWith(" · 5 newer messages aren't included")
    })
  })

  test("a submit names a member as sharing nothing only when no chat of theirs goes in", () => {
    const members = [
      { id: 1, name: "Ana" },
      { id: 2, name: "Ben" },
      { id: 3, name: "Cy" },
    ]
    const submit: SubmitChatsPreview = {
      ...heading,
      includes: { transcript: true, summary: false, reflection: false },
      chats: [chat({ ownerId: 1 }), chat({ attemptId: 9, othersSession: true, ownerId: 2, ownerName: "Ben" })],
      reflectionPrompt: null,
      reflection: null,
      group: { id: 5, name: "Team 5", members },
      sharedSessions: [],
      notShared: [1, 2, 3],
    }

    const lines = submitChatsLines(submit, several(), "ses_a", "en-US")
    const notShared = lines.filter((line) => line.startsWith("Not shared"))
    expect(notShared).toHaveLength(1)
    expect(notShared[0]).toContain("Cy")
    expect(notShared[0]).not.toMatch(/Ana|Ben/)
    expect(submitChatsLines({ ...submit, notShared: [1, 2] }, several(), "ses_a", "en-US").join()).not.toContain(
      "Not shared",
    )
  })

  test("a long title leaves room for what its line says of the chat", () => {
    const title = "Why does insert lose the tail? ".repeat(20)
    const submit: SubmitChatsPreview = {
      ...heading,
      includes: { transcript: true, summary: false, reflection: false },
      chats: [chat({ title, newerMessages: 5 })],
      reflectionPrompt: null,
      reflection: null,
    }
    const line = submitChatsLines(submit, several(), "ses_a", "en-US")[2]

    expect(line).toStartWith("“Why does insert lose the tail? ")
    expect(line).toMatch(/…” · 42 messages · handed in Oct 2[12] · 5 newer messages aren't included$/)
  })

  test("waits for the student at one with no chat handed in, an optional one, and one that asks for a reflection", () => {
    const none = projectAssignment(CS310, assignment([several()]), new Map(), NOW)
    expect(none.readyToTurnIn).toBe(false)
    expect(turnInBlocker(none)).toContain("Still to hand in: Task 1 (CS 310 Lab Assistant)")
    expect(turnInHandIn(none)).toEqual([])

    // Optional, it is the student's to submit: the turn-in neither waits for it nor submits it.
    const handed = part({ id: 41, submission: { attemptId: 7, submittedAt: "2026-10-21T10:00:00Z" } })
    const optional = projectAssignment(
      CS310,
      assignment([handed, several({ optional: true, handedInChats: [chat()] })]),
      new Map(),
      NOW,
    )
    expect(optional.readyToTurnIn).toBe(true)
    expect(turnInHandIn(optional)).toEqual([])
    expect(turnInLines(optional, "en-US")[2]).toBe("Task 2 · CS 310 Lab Assistant · optional, not submitted")

    // The reflection is the student's own words, checked in the task's session: a turn-in brings none.
    const reflecting = projectAssignment(
      CS310,
      assignment([
        several({
          handedInChats: [chat()],
          turnIn: { transcript: true, summary: false, reflection: true },
          reflectionPrompt: "What was the hardest bug?",
        }),
      ]),
      new Map(),
      NOW,
    )
    expect(reflecting.tasks[0]?.submitNeedsReflection).toBe(true)
    expect(reflecting.readyToTurnIn).toBe(false)
    expect(firstHandInAction(reflecting)).toBe("reflect")
    expect(turnInBlocker(reflecting)).toBe(
      "Lab 4: Linked lists can't be turned in yet. Submit these from their own sessions first, since each asks for your reflection: Task 1 (CS 310 Lab Assistant).",
    )
  })

  test("reads a submission of several chats and a part's chats through the gateway's schema", async () => {
    const wire = assignment([
      several({
        handedInChats: [chat()],
        submission: { attemptId: null, submittedAt: "2026-10-22T10:00:00Z", chats: [chat()] },
      }),
    ])

    const decoded = await Effect.runPromise(Schema.decodeUnknownEffect(StudentAssignment)(wire))

    expect(decoded.parts[0]).toMatchObject({
      chatsHandedIn: "several",
      handedInChats: [{ attemptId: 2, throughSeq: 20 }],
      submission: { attemptId: null, chats: [{ attemptId: 2 }] },
    })
  })

  const TOKEN = "a".repeat(43)
  const heading = {
    previewToken: TOKEN,
    assignmentTitle: "Project 2: Key-value store",
    taskTitle: "Task 1",
    staffLabel: "Prof. Okafor and CS 310 staff",
    dueAt: "2026-10-24T23:59:00Z",
  }

  test("handing in a chat lists this chat up to now, what is already in, and that the task is not submitted", () => {
    const fresh: HandInChatPreview = {
      ...heading,
      messageCount: 27,
      throughSeq: 30,
      project: null,
      replaces: null,
      alreadyHandedIn: [chat(), chat({ attemptId: 3 })],
    }

    const lines = handInChatLines(fresh, { transcript: true, summary: true }, "en-US")

    expect(lines[0]).toMatch(/^Project 2: Key-value store · Task 1 · due Oct 2[45] · Prof\. Okafor and CS 310 staff$/)
    expect(lines.slice(1)).toEqual([
      "This chat up to now: 27 messages",
      "Your teacher can read it up to here.",
      "Already handed in: 2 chats",
      "This doesn't submit the task: submit it when you're done.",
    ])
  })

  test("handing in a chat never says the teacher can read it at a task that doesn't ask for the chat", () => {
    const fresh: HandInChatPreview = {
      ...heading,
      messageCount: 27,
      throughSeq: 30,
      project: null,
      replaces: null,
      alreadyHandedIn: [],
    }

    expect(handInChatLines(fresh, { transcript: false, summary: true }, "en-US")[2]).toBe(
      "This task doesn't ask for the chat itself, so handing it in doesn't show it to your teacher. An AI summary of it is made for them once the task is submitted.",
    )
    expect(handInChatLines(fresh, { transcript: false, summary: false }, "en-US")[2]).toBe(
      "This task doesn't ask for the chat itself, so handing it in doesn't show it to your teacher.",
    )
  })

  test("handing in a chat at group work says whom it is for, whose chats are in, and that anyone may submit", () => {
    const forGroup: HandInChatPreview = {
      ...heading,
      messageCount: 27,
      throughSeq: 30,
      project: null,
      replaces: null,
      alreadyHandedIn: [chat(), chat({ attemptId: 9, othersSession: true, ownerName: "Ben" })],
      group: {
        id: 5,
        name: "Team 5",
        members: [
          { id: 1, name: "Ana" },
          { id: 2, name: "Ben" },
        ],
      },
    }

    expect(handInChatLines(forGroup, { transcript: true, summary: false }, "en-US").slice(3)).toEqual([
      "Already handed in: 2 chats, 1 of them by others in your group",
      "For your group: Team 5 (Ana, Ben)",
      "This doesn't submit the task: any of you can submit it, with this chat in it.",
    ])
  })

  test("handing the same chat in again says it replaces the earlier copy, and with what", () => {
    const again: HandInChatPreview = {
      ...heading,
      messageCount: 58,
      throughSeq: 90,
      project: preview.project,
      replaces: chat({ handedInAt: "2026-01-27T16:10:00Z" }),
      alreadyHandedIn: [chat({ attemptId: 3 })],
    }

    const lines = handInChatLines(again, { transcript: true, summary: false }, "en-US")

    expect(lines[1]).toBe("This chat up to now: 58 messages")
    expect(lines[3]).toMatch(
      /^This chat was handed in Jan 2[78] with 42 messages\. Handing it in again replaces that copy with all 58\.$/,
    )
    expect(lines[4]).toBe("Already handed in: 1 chat")
    expect(lines[5]).toStartWith("Project: github.com/cs310-fall26/lab4-jordanlee · main · 3 commits")
  })

  test("submitting lists every chat that goes in, what each leaves out, the summaries, and the reflection last", () => {
    const submit: SubmitChatsPreview = {
      ...heading,
      includes: { transcript: true, summary: true, reflection: true },
      chats: [
        chat({ newerMessages: 5 }),
        chat({ attemptId: 3, title: null, messageCount: 1, newerMessages: 1 }),
        chat({
          attemptId: 9,
          othersSession: true,
          ownerName: "Ben",
          title: null,
          messageCount: null,
          newerMessages: null,
        }),
      ],
      reflectionPrompt: "What was the hardest bug?",
      reflection: "the empty list",
    }

    const lines = submitChatsLines(submit, several(), "ses_a", "en-US")

    expect(lines[1]).toBe("3 chats go in, each as it was handed in:")
    expect(lines[2]).toMatch(/^“Fix insert” · 42 messages · handed in Oct 2[12] · 5 newer messages aren't included$/)
    expect(lines[3]).toMatch(/^Untitled chat · 1 message · handed in Oct 2[12] · 1 newer message isn't included$/)
    expect(lines[4]).toMatch(/^Ben's chat · handed in Oct 2[12]$/)
    expect(lines[5]).toBe("An AI summary of each chat is made after you submit.")
    expect(lines.at(-1)).toBe("Reflection: “the empty list”")
  })

  test("submitting one chat with no summary or reflection asked says only what goes in", () => {
    const submit: SubmitChatsPreview = {
      ...heading,
      includes: { transcript: true, summary: false, reflection: false },
      chats: [chat()],
      reflectionPrompt: null,
      reflection: null,
    }

    const only = several({ attempts: [attempts[0]] })
    expect(submitChatsLines(submit, only, "ses_a", "en-US").slice(1)).toEqual([
      "1 chat goes in, each as it was handed in:",
      expect.stringMatching(/^“Fix insert” · 42 messages · handed in Oct 2[12]$/),
    ])
  })

  test("submitting says which of the student's chats are left out, before the reflection", () => {
    const submit: SubmitChatsPreview = {
      ...heading,
      includes: { transcript: true, summary: false, reflection: true },
      chats: [chat()],
      reflectionPrompt: "What was the hardest bug?",
      reflection: "the empty list",
    }

    const third = { id: 4, conversationId: "ses_c", countedAt: "2026-10-21T10:00:00Z" }
    const empty = { id: 5, conversationId: "ses_d", countedAt: null }
    const after = (sessionID: string, ...more: StudentAssignmentAgentPart["attempts"]) => {
      const lines = submitChatsLines(submit, several({ attempts: [...attempts, ...more] }), sessionID, "en-US")
      expect(lines.at(-1)).toBe("Reflection: “the empty list”")
      return lines.slice(3, -1)
    }
    expect(after("ses_b")).toEqual([CHAT_LEFT_OUT])
    // A chat with nothing of the student's in it is not work left out.
    expect(after("ses_a", empty)).toEqual(["1 other chat of yours isn't handed in, so it's left out."])
    expect(after("ses_unknown", third)).toEqual([
      CHAT_LEFT_OUT,
      "2 other chats of yours aren't handed in, so they're left out.",
    ])
  })

  test("submitting says the teacher isn't shown the chats at a task that doesn't ask for them", () => {
    const submit: SubmitChatsPreview = {
      ...heading,
      includes: { transcript: false, summary: true, reflection: false },
      chats: [chat()],
      reflectionPrompt: null,
      reflection: null,
    }

    const only = several({ attempts: [attempts[0]] })
    expect(submitChatsLines(submit, only, "ses_a", "en-US").slice(3)).toEqual([
      "This task doesn't ask for the chats themselves, so submitting it doesn't show them to your teacher.",
      "An AI summary of each chat is made after you submit.",
    ])
  })

  test("previews and sends one chat, then the task, each with the token its preview gave", async () => {
    const chatPreview: HandInChatPreview = {
      ...heading,
      messageCount: 27,
      throughSeq: 30,
      project: null,
      replaces: null,
      alreadyHandedIn: [],
    }
    const submitPreview: SubmitChatsPreview = {
      ...heading,
      includes: { transcript: true, summary: true, reflection: true },
      chats: [chat()],
      reflectionPrompt: "What was the hardest bug?",
      reflection: "the empty list",
    }
    const { seen, layer } = stub((request) => {
      if (request.url.endsWith("/chats/preview")) return json(chatPreview)
      if (request.url.endsWith("/submit/preview")) return json(submitPreview)
      return json({ part: several({ handedInChats: [chat()] }), owedCount: 1 })
    })
    const ids = { courseId: 7, assignmentId: 40, partId: 42, publicSessionId: "ses_a" }
    const reflecting = { ...ids, reflection: "the empty list" }

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* handInChat(REQUEST, ids, yield* previewHandInChat(REQUEST, ids))
        return yield* submitChats(REQUEST, reflecting, yield* previewSubmitChats(REQUEST, reflecting))
      }).pipe(Effect.provide(layer)),
    )

    const base = "https://acme.jolli.ai/api/courses/7/assignments/40/parts/42/jolli-code"
    expect(seen.map((request) => [request.url.replace(base, ""), bodyOf(request)])).toEqual([
      ["/chats/preview", { publicSessionId: "ses_a" }],
      ["/chats", { publicSessionId: "ses_a", throughSeq: 30, previewToken: TOKEN }],
      ["/submit/preview", { publicSessionId: "ses_a", reflection: "the empty list" }],
      ["/submit", { publicSessionId: "ses_a", reflection: "the empty list", previewToken: TOKEN }],
    ])
    expect(result.part.handedInChats).toEqual([chat()])
  })

  test("a turn-in names the tasks it submits, and sends no body when there is none", async () => {
    const { seen, layer } = stub(() => json(assignment([several()])))
    const handIn = [{ partId: 42, chats: [{ attemptId: 2, throughSeq: 20 }] }]

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* turnInAssignment(REQUEST, { courseId: 7, assignmentId: 40, handIn })
        yield* turnInAssignment(REQUEST, { courseId: 7, assignmentId: 40, handIn: [] })
      }).pipe(Effect.provide(layer)),
    )

    expect(bodyOf(seen[0])).toEqual({ handIn })
    expect(seen[1]?.body._tag).toBe("Empty")
  })

  test("a turn-in where every member says they're ready sends what the student was shown", async () => {
    const { seen, layer } = stub(() => json(assignment([several()])))
    const expectedGroup = { id: 5, memberIds: [1, 2], turnsIn: false }

    await Effect.runPromise(
      turnInAssignment(REQUEST, { courseId: 7, assignmentId: 40, handIn: [], expectedGroup }).pipe(
        Effect.provide(layer),
      ),
    )

    expect(bodyOf(seen[0])).toEqual({ expectedGroup })
  })

  test("a turn-in that submits tasks has as long to answer as a submit does", async () => {
    const silent = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.never),
    )
    const answered = (handIn: { partId: number; chats: { attemptId: number; throughSeq: number }[] }[]) =>
      Effect.gen(function* () {
        const call = yield* turnInAssignment(REQUEST, { courseId: 7, assignmentId: 40, handIn }).pipe(
          Effect.exit,
          Effect.forkChild,
        )
        yield* TestClock.adjust("16 seconds")
        const early = call.pollUnsafe() !== undefined
        yield* TestClock.adjust("15 seconds")
        return { early, late: call.pollUnsafe() !== undefined }
      }).pipe(Effect.provide(Layer.merge(silent, TestClock.layer())), Effect.runPromise)

    expect(await answered([])).toEqual({ early: true, late: true })
    expect(await answered([{ partId: 42, chats: [{ attemptId: 2, throughSeq: 20 }] }])).toEqual({
      early: false,
      late: true,
    })
  })

  test("a terminal words handing in a chat, submitting the chats and submitting one chat apart", () => {
    expect(handInPromptOf({ permission: HAND_IN_CHAT_PERMISSION })?.title).toBe(
      "Hand in chat — doesn't submit the task.",
    )
    expect(handInPromptOf({ permission: SUBMIT_TASK_PERMISSION, metadata: { chats: {} } })?.title).toBe(
      "Submit task — submits the chats handed in. Final unless your teacher reopens it.",
    )
    expect(
      handInPromptOf({ permission: SUBMIT_TASK_PERMISSION, metadata: { chats: {}, everyChat: true } })?.title,
    ).toBe("Submit task — submits every chat started from it. Final unless your teacher reopens it.")
    expect(handInPromptOf({ permission: SUBMIT_TASK_PERMISSION, metadata: { preview: {} } })?.title).toBe(
      "Submit task — final unless your teacher reopens it.",
    )
    expect(handInPromptOf({ permission: TURN_IN_PERMISSION })?.title).toBe(
      "Turn in assignment — your teacher can review it once it's turned in.",
    )
    expect(handInPromptOf({ permission: TURN_IN_PERMISSION, metadata: { groupReady: true } })?.title).toBe(
      "Turn in assignment — turns it in for your group once everyone is ready.",
    )
    expect(handInPromptOf({ permission: "bash", metadata: { chats: {} } })).toBeUndefined()
  })
})

describe("JolliAssignmentCache", () => {
  test("keeps a read for a minute, per student", () => {
    const read = assignment([part()])
    JolliAssignmentCache.keep("student-a", "7", read, NOW)
    expect(JolliAssignmentCache.assignment("student-a", "7", "40", NOW + 30_000)).toBe(read)
    expect(JolliAssignmentCache.assignment("student-b", "7", "40", NOW)).toBeUndefined()
    expect(JolliAssignmentCache.assignment("student-a", "7", "40", NOW + 61_000)).toBeUndefined()
  })

  /** ⚠ THE "HANDED IN" LABEL MUST CHANGE THE MOMENT THE STUDENT'S APPROVAL LANDS. */
  test("a hand-in replaces the part at once and drops the list", () => {
    JolliAssignmentCache.keep("student-a", "7", assignment([part()]), NOW)
    JolliAssignmentCache.putList("student-a", [], NOW)
    const handed = part({ submission: { attemptId: 2, submittedAt: "2026-10-22T11:00:00Z" } })
    JolliAssignmentCache.handedIn("student-a", "7", "40", handed, NOW)
    expect(JolliAssignmentCache.assignment("student-a", "7", "40", NOW)?.parts[0]?.submission).toEqual(
      handed.submission,
    )
    expect(JolliAssignmentCache.list("student-a", NOW)).toBeUndefined()
  })
})

describe("the assignment calls", () => {
  test("keeps a structured ordering refusal and never retries a refused Start", async () => {
    const refusal = {
      code: "task_order_waiting",
      error: "Tasks in this assignment go in order. Submit Review materials first.",
      taskId: 41,
      taskName: "Review materials",
    }
    const http = stub(() => json(refusal, 409))
    const error = await Effect.runPromise(
      startTaskSession(REQUEST, { courseId: 7, assignmentId: 40, partId: 42, publicSessionId: "ses_a" }).pipe(
        Effect.provide(http.layer),
        Effect.flip,
      ),
    )
    expect(error).toMatchObject({
      status: 409,
      code: refusal.code,
      explanation: refusal.error,
      orderWait: { taskId: 41, taskName: "Review materials" },
    })
    expect(http.seen).toHaveLength(1)
  })

  test("falls back to the server sentence when structured ordering details are malformed", async () => {
    const http = stub(() => json({ code: "task_order_waiting", error: "Submit Task 1 first.", taskId: "41" }, 409))
    const error = await Effect.runPromise(
      startTaskSession(REQUEST, { courseId: 7, assignmentId: 40, partId: 42, publicSessionId: "ses_a" }).pipe(
        Effect.provide(http.layer),
        Effect.flip,
      ),
    )
    expect(error.explanation).toBe("Submit Task 1 first.")
    expect(error.orderWait).toBeUndefined()
  })

  test("falls back to the server sentence when the waited-on task has no name", async () => {
    const http = stub(() =>
      json({ code: "task_order_waiting", error: "Submit Task 1 first.", taskId: 41, taskName: "" }, 409),
    )
    const error = await Effect.runPromise(
      startTaskSession(REQUEST, { courseId: 7, assignmentId: 40, partId: 42, publicSessionId: "ses_a" }).pipe(
        Effect.provide(http.layer),
        Effect.flip,
      ),
    )
    expect(error.explanation).toBe("Submit Task 1 first.")
    expect(error.orderWait).toBeUndefined()
  })

  test("read a course's list and one assignment from the student's paths", async () => {
    const list = { todo: [listItem()], upcoming: [], completed: [] }
    const h = stub((request) =>
      request.url.endsWith("/assignments/student-view") ? json(list) : json(assignment([part()])),
    )
    const read = await Effect.runPromise(fetchStudentAssignments(REQUEST, 7).pipe(Effect.provide(h.layer)))
    expect(read.todo[0]?.tasks?.[1]?.workedIn).toBe("jolli_code")
    const one = await Effect.runPromise(fetchStudentAssignment(REQUEST, 7, 40).pipe(Effect.provide(h.layer)))
    expect(one.parts[0]).toMatchObject({ workedIn: "jolli_code" })
    expect(h.seen.map((request) => request.url)).toEqual([
      "https://acme.jolli.ai/api/courses/7/assignments/student-view",
      "https://acme.jolli.ai/api/courses/7/assignments/40/student-view",
    ])
  })

  /** ⚠ A PART WITH NO AGENT MUST NOT FAIL THE WHOLE ASSIGNMENT: ITS DIALOG, THE HAND-IN AND THE TURN-IN READ IT. */
  test("read an assignment with a File upload task, as the gateway sends one", async () => {
    const files = {
      id: 44,
      kind: "files",
      name: "Lab report",
      cardKey: "files-1",
      position: 1,
      reflectionPrompt: null,
      owed: true,
      fileTypes: null,
      maxFiles: 5,
      turnIn: { reflection: false },
      files: [],
      submission: null,
    }
    const h = stub(() => json({ ...assignment([]), parts: [part({ kind: "agent" }), files] }))
    const one = await Effect.runPromise(fetchStudentAssignment(REQUEST, 7, 40).pipe(Effect.provide(h.layer)))
    expect(one.parts.map((item) => (isAgentPart(item) ? "agent" : item.kind))).toEqual(["agent", "files"])
    expect(one.parts[1]).toMatchObject({ id: 44, name: "Lab report", submission: null, owed: true })
  })

  test("reads a task's optional flag, and none from a server that predates optional tasks", async () => {
    const files = { id: 44, kind: "files", name: "Lab report", submission: null, owed: true, optional: true }
    const h = stub(() => json({ ...assignment([]), parts: [part({ kind: "agent" }), files] }))
    const one = await Effect.runPromise(fetchStudentAssignment(REQUEST, 7, 40).pipe(Effect.provide(h.layer)))
    expect(one.parts[0]).not.toHaveProperty("optional")
    expect(one.parts[1]).toMatchObject({ optional: true })
  })

  /** ⚠ BUT AN AGENT PART THAT FAILS ITS OWN SCHEMA FAILS THE READ, rather than pass for a web task. */
  test("an agent part missing an agent field fails the read instead of reading as another kind", async () => {
    // Every kind carries `name` on the wire, an agent part as well, so only its kind keeps it from the other.
    const broken = { ...part({ kind: "agent" }), name: "CS 310 Lab Assistant", assistantBlurb: null }
    const h = stub(() => json({ ...assignment([]), parts: [broken] }))
    await expect(
      Effect.runPromise(fetchStudentAssignment(REQUEST, 7, 40).pipe(Effect.provide(h.layer))),
    ).rejects.toBeDefined()
  })

  test("start a task's session under the client's id and read the opener", async () => {
    const h = stub(() => json({ config: { opener: { text: "Hi Jordan." } }, courseId: 7, courseAssistantId: 13 }, 201))
    const started = await Effect.runPromise(
      startTaskSession(REQUEST, { courseId: 7, assignmentId: 40, partId: 42, publicSessionId: "ses_a" }).pipe(
        Effect.provide(h.layer),
      ),
    )
    expect(started).toEqual({ opener: "Hi Jordan.", binding: { courseId: "7", assistantId: "13" } })
    expect(h.seen[0]?.url).toBe("https://acme.jolli.ai/api/courses/7/assignments/40/parts/42/jolli-code/sessions")
    expect(bodyOf(h.seen[0])).toEqual({ publicSessionId: "ses_a" })
    expect(h.seen[0]?.headers["x-jolli-assignment-participation"]).toBe("2")
  })

  test("preview and hand in send the same session, reflection and project; the hand-in names where to stop", async () => {
    const project = { remoteUrl: null, branch: "main", commits: [] }
    const h = stub((request) =>
      request.url.endsWith("/preview") ? json(preview) : json({ part: part(), owedCount: 0 }),
    )
    const ids = { courseId: 7, assignmentId: 40, partId: 42, publicSessionId: "ses_a", reflection: "why", project }
    const previewed = await Effect.runPromise(previewHandIn(REQUEST, ids).pipe(Effect.provide(h.layer)))
    expect(previewed.throughSeq).toBe(77)
    const handed = await Effect.runPromise(handIn(REQUEST, { ...ids, throughSeq: 77 }).pipe(Effect.provide(h.layer)))
    expect(handed.owedCount).toBe(0)
    expect(bodyOf(h.seen[0])).toEqual({ publicSessionId: "ses_a", reflection: "why", project })
    expect(bodyOf(h.seen[1])).toEqual({ publicSessionId: "ses_a", reflection: "why", project, throughSeq: 77 })
    // A group task's preview and hand-in are refused to a client that doesn't say it knows group tasks.
    expect(h.seen[0]?.headers["x-jolli-assignment-participation"]).toBe("2")
    expect(h.seen[1]?.headers["x-jolli-assignment-participation"]).toBe("2")
  })

  test("a group's preview reads the group, the sessions shared and who shared none; an older one reads without", async () => {
    const sharing = {
      group: { id: 3, name: "Team 3", members: [{ id: 1, name: "Ana" }] },
      sharedSessions: [{ ownerId: 2, ownerName: "Ben", title: "Parser", messageCount: 4, state: "live" }],
      notShared: [4],
    }
    const h = stub(() => json({ ...preview, ...sharing }))
    const ids = { courseId: 7, assignmentId: 40, partId: 42, publicSessionId: "ses_a" }
    const previewed = await Effect.runPromise(previewHandIn(REQUEST, ids).pipe(Effect.provide(h.layer)))
    expect(previewed).toMatchObject(sharing)
    const older = stub(() => json(preview))
    const plain = await Effect.runPromise(previewHandIn(REQUEST, ids).pipe(Effect.provide(older.layer)))
    expect(plain.sharedSessions).toBeUndefined()
  })

  /** ⚠ THE SENTENCE IS THE GATEWAY'S, WITH ITS NEXT STEP; THE TOOL PASSES IT ON AS IT IS. */
  test("a refusal carries the gateway's code and its sentence", async () => {
    const sentence = "Your reflection has to be in your own words. Type it in the chat."
    const h = stub(() => json({ code: "reflection_not_students", error: sentence }, 400))
    const failed = await Effect.runPromise(
      Effect.flip(
        previewHandIn(REQUEST, { courseId: 7, assignmentId: 40, partId: 42, publicSessionId: "ses_a" }).pipe(
          Effect.provide(h.layer),
        ),
      ),
    )
    expect(failed).toBeInstanceOf(JolliApiError)
    expect(failed).toMatchObject({ status: 400, code: "reflection_not_students", explanation: sentence })
  })

  test("turn the assignment in at its own path", async () => {
    const h = stub(() => json(assignment([part()])))
    await Effect.runPromise(turnInAssignment(REQUEST, { courseId: 7, assignmentId: 40 }).pipe(Effect.provide(h.layer)))
    expect(h.seen[0]?.url).toBe("https://acme.jolli.ai/api/courses/7/assignments/40/turn-in")
    expect(h.seen[0]?.method).toBe("POST")
  })
})

describe("assignmentRefusalOf", () => {
  test("reads the gateway's sentence for an assignment's refused turn, and nothing else", () => {
    const sentence = "Lab 4 stopped taking work at its due date."
    expect(assignmentRefusalOf(JSON.stringify({ code: "assignment_turn_refused", error: sentence }))).toBe(sentence)
    expect(assignmentRefusalOf(JSON.stringify({ code: "assistant_closed", error: "x" }))).toBeUndefined()
    expect(assignmentRefusalOf("not json")).toBeUndefined()
  })
})

describe("turnInBlocker", () => {
  /** ⚠ THE STUDENT IS NOT ASKED TO APPROVE A TURN-IN THE GATEWAY WILL REFUSE. */
  test("names the tasks still to hand in, and where a web one is done", () => {
    const web = part({ id: 41, workedIn: "web_chat" })
    const handed = part({ submission: { attemptId: 2, submittedAt: "2026-10-21T10:00:00Z" } })
    const projected = projectAssignment(CS310, assignment([web, handed]), new Map(), NOW)
    expect(turnInBlocker(projected)).toBe(
      "Lab 4: Linked lists can't be turned in yet. Still to hand in: Task 1 (CS 310 Lab Assistant), which is done on the web.",
    )
  })

  test("says nothing once every owed task is in, and says so once it is turned in", () => {
    const handed = part({ submission: { attemptId: 2, submittedAt: "2026-10-21T10:00:00Z" } })
    expect(turnInBlocker(projectAssignment(CS310, assignment([handed]), new Map(), NOW))).toBeUndefined()
    const turned = assignment([handed], { progress: { ...progress, turnedInAt: "2026-10-22T10:00:00Z" } })
    expect(turnInBlocker(projectAssignment(CS310, turned, new Map(), NOW))).toBe(
      "Lab 4: Linked lists is already turned in.",
    )
  })
})

describe("a group's work that waits for every member to say it's ready", () => {
  const AT = "2026-10-21T10:00:00Z"
  const handed = part({ submission: { attemptId: 2, submittedAt: AT } })
  const ready = (said: { ana?: boolean; ben?: boolean }, parts = [handed], viewer: { id?: number } = { id: 1 }) =>
    projectAssignment(
      CS310,
      assignment(parts, {
        group: {
          id: 5,
          name: "Team 5",
          members: [
            { id: 1, name: "Ana" },
            { id: 2, name: "Ben" },
          ],
          ready: [
            { id: 1, readyAt: said.ana ? AT : null },
            { id: 2, readyAt: said.ben ? AT : null },
          ],
        },
      }),
      new Map(),
      NOW,
      viewer.id,
    )

  test("the last member's turn-in turns it in, and needs every required task as any other does", () => {
    const last = ready({ ben: true })
    expect(last.group?.ready).toEqual({
      said: false,
      ready: ["Ben"],
      waitingOn: [],
      confirm: { id: 5, memberIds: [1, 2], turnsIn: true },
    })
    expect(last.readyToTurnIn).toBe(true)
    expect(turnInGroup(last)).toEqual({ id: 5, memberIds: [1, 2], turnsIn: true })
    expect(turnInLines(last, "en-US").slice(-2)).toEqual([
      "Ready: Ben · you're the last one",
      "This turns it in for Team 5 now.",
    ])

    const left = ready({ ben: true }, [part()])
    expect(left.readyToTurnIn).toBe(false)
    expect(turnInBlocker(left)).toContain("Still to hand in: Task 1")
    // So the last member can be told that the others wait for them, and what for.
    expect(left.group?.ready).toMatchObject({ ready: ["Ben"], waitingOn: [], workLeft: true })
  })

  test("says work is left to an earlier member too, and never once nothing can be submitted any more", () => {
    expect(ready({}, [part()]).group?.ready?.workLeft).toBe(true)
    expect(ready({}, [part({ optional: true })]).group?.ready?.workLeft).toBe(true)
    expect(ready({}).group?.ready).not.toHaveProperty("workLeft")
    const closed = projectAssignment(
      CS310,
      assignment([part()], {
        status: "closed",
        group: { id: 5, name: "Team 5", members: [{ id: 1, name: "Ana" }], ready: [{ id: 1, readyAt: null }] },
      }),
      new Map(),
      NOW,
      1,
    )
    expect(closed.group?.ready).not.toHaveProperty("workLeft")
  })

  test("one who isn't the last only says they're ready: whatever is left, and submitting nothing", () => {
    const chat = { attemptId: 2, throughSeq: 20, handedInAt: AT, title: "Plan", messageCount: 4, newerMessages: 0 }
    const first = ready({}, [part({ chatsHandedIn: "several", handedInChats: [chat] }), part({ id: 43 })])
    expect(first.readyToTurnIn).toBe(true)
    expect(turnInBlocker(first)).toBeUndefined()
    expect(turnInHandIn(first)).toEqual([])
    expect(turnInGroup(first)?.turnsIn).toBe(false)
    expect(turnInLines(first, "en-US").slice(1)).toEqual([
      "Task 1 · CS 310 Lab Assistant · not submitted",
      "Task 2 · CS 310 Lab Assistant · not submitted",
      "Not yet: Ben",
      "This says you're ready. It's turned in for Team 5 once Ben says ready too.",
      "There is still work to submit before it can be turned in.",
    ])
  })

  test("nothing is offered when whose word it is can't be told", () => {
    const unknown = ready({ ben: true }, [handed], {})
    expect(unknown.group).toEqual({ name: "Team 5", members: ["Ana", "Ben"], readyUnknown: true })
    expect(unknown.readyToTurnIn).toBe(false)
  })
})
