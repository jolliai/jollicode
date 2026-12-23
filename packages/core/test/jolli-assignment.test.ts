import { afterEach, describe, expect, test } from "bun:test"
import { Effect, Layer, Schema } from "effect"
import { Jolli } from "@opencode-ai/schema/jolli"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/unstable/http"
import {
  fetchStudentAssignment,
  fetchStudentAssignments,
  handIn,
  JolliApiError,
  previewHandIn,
  startTaskSession,
  turnInAssignment,
  type GatewayRequest,
  type HandInPreview,
  type StudentAssignment,
  type StudentAssignmentAgentPart,
  type StudentAssignmentList,
  type StudentAssignmentOtherPart,
  type StudentAssignmentPart,
} from "../src/jolli/api"
import {
  handedInBy,
  handInLines,
  isAgentPart,
  isNeverAutoApproved,
  projectAssignment,
  SUBMIT_TASK_PERMISSION,
  inTaskSession,
  taskApprovalKey,
  taskDraftOf,
  taskBindingOf,
  taskSessionIDs,
  todoAssignments,
  TURN_IN_PERMISSION,
  turnInBlocker,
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

  test("only the two hand-in permissions are never approved without the student", () => {
    expect(isNeverAutoApproved(SUBMIT_TASK_PERMISSION)).toBe(true)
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
