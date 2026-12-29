import { afterEach, describe, expect, test } from "bun:test"
import { Effect, Schema } from "effect"
import { Jolli } from "@opencode/schema/jolli"
import {
  StudentAssignment,
  type HandInChatPreview,
  type HandInPreview,
  type StudentHandedInChat,
  type SubmitChatsPreview,
  type StudentAssignmentAgentPart,
  type StudentAssignmentList,
  type StudentAssignmentOtherPart,
  type StudentAssignmentPart,
} from "../src/gateway-wire.js"
import {
  classmateHandIn,
  HAND_IN_CHAT_PERMISSION,
  handedInBy,
  handInChatLines,
  handInGroupLines,
  handInLines,
  isNeverAutoApproved,
  projectAssignment,
  SUBMIT_TASK_PERMISSION,
  CHAT_LEFT_OUT,
  CHAT_SHARED,
  ASKING_LEFT_OUT,
  GROUP_GOES_WITH,
  GROUP_CHAT_GOES_WITH,
  submitChatsLines,
  submitEveryChatLines,
  turnInHandIn,
  inTaskSession,
  taskApprovalKey,
  taskDraftOf,
  taskBindingOf,
  taskSessionIDs,
  todoAssignments,
  TURN_IN_PERMISSION,
  turnInBlocker,
  turnInLines,
} from "../src/assignment.js"
import { createAssignmentCache } from "../src/assignment-cache.js"

const JolliAssignmentCache = createAssignmentCache()
import { firstHandInAction } from "../src/assignment-actions.js"
import { assignmentRefusalOf } from "../src/refusal.js"

const NOW = Date.parse("2026-10-22T12:00:00Z")
const CS310 = { id: "7", code: "CS 310" }

afterEach(() => JolliAssignmentCache.reset())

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

  test("orders invalid deadlines with undated assignments and breaks title ties by assignment and course", () => {
    const invalid = listItem({ id: 12, title: "Lab", dueAt: "unknown" })
    const undated = listItem({ id: 9, title: "Lab", dueAt: null })
    const due = listItem({ id: 17, title: "Zebra" })
    const alpha = listItem({ id: 19, title: "Alpha", dueAt: null })
    const otherCourse = { id: "8", code: "CS 320" }
    const list = { todo: [invalid, undated, due, alpha], upcoming: [], completed: [] }
    const other = { ...list, todo: [undated] }
    const read = (lists: Parameters<typeof todoAssignments>[0]) =>
      todoAssignments(lists, NOW).map((item) => [item.courseId, item.id, item.dueAt])
    const expected = [
      ["7", "17", due.dueAt],
      ["7", "19", null],
      ["7", "9", null],
      ["8", "9", null],
      ["7", "12", null],
    ]
    expect(
      read([
        { course: CS310, list },
        { course: otherCourse, list: other },
      ]),
    ).toEqual(expected)
    expect(
      read([
        { course: otherCourse, list: other },
        { course: CS310, list: { ...list, todo: list.todo.toReversed() } },
      ]),
    ).toEqual(expected)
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
    submission: Partial<{ submittedBy: number | null; submittedByName: string | null; othersSession: boolean }> = {},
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

  /** Team 3's task handed in from Ana's own session. */
  const ownRead = assignment(
    [
      part({
        attempts: [{ id: 1, conversationId: "ses_ana", countedAt: null, startedBy: 1 }],
        submission: { attemptId: 1, submittedAt: "2026-10-22T10:00:00Z", submittedBy: 1, submittedByName: "Ana" },
      }),
    ],
    { group: TEAM_3 },
  )

  test("at group work, names the classmate who handed the task in, by the gateway's name", () => {
    const locals = new Map([["ses_ana", { directory: "/work/lab", updated: 1 }]])
    const projected = projectAssignment(CS310, groupRead(), locals, NOW, 1)
    expect(projected.tasks[0]).toMatchObject({
      local: { sessionID: "ses_ana", directory: "/work/lab" },
      elsewhere: false,
      handedInSessionID: null,
      handedInByClassmate: true,
      handedInByName: "Ben",
    })
    expect(taskSessionIDs(groupRead(), 1)).toEqual(["ses_ana"])
    expect(Schema.decodeUnknownSync(Jolli.Assignment)(projected).tasks[0]?.handedInByName).toBe("Ben")
  })

  test("carries the viewer's own shared cards by their session, an unknown state read as frozen", () => {
    const projected = projectAssignment(
      CS310,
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
      "https://school.jolli.ai",
    )
    expect(unopened.tasks[0]?.groupChatID).toBeNull()
    expect(unopened.tasks[0]).not.toHaveProperty("groupChatUrl")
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

  test("reads a task part's chat and cards from the gateway, and a part from a gateway that predates them", () => {
    const wire = part()
    const decode = Schema.decodeUnknownSync(StudentAssignment.fields.parts)
    expect(
      decode([{ ...wire, groupChatId: null, myCards: [{ publicSessionId: "ses_ana", state: "live" }] }])[0],
    ).toMatchObject({ groupChatId: null, myCards: [{ publicSessionId: "ses_ana", state: "live" }] })
    const older = decode([wire])[0]
    expect(older).not.toHaveProperty("groupChatId")
    expect(older).not.toHaveProperty("myCards")
  })

  // Ben handed in, then moved to another group: the gateway still names him; an older one leaves the group's list.
  test("names a submitter who left the group, and falls back to the group's list for an older gateway", () => {
    const left = projectAssignment(CS310, groupRead({ submittedBy: 9, submittedByName: "Chen" }), new Map(), NOW, 1)
    expect(left.tasks[0]).toMatchObject({ handedInByClassmate: true, handedInByName: "Chen" })
    const older = assignment(
      [part({ submission: { attemptId: 2, submittedAt: "2026-10-22T10:00:00Z", submittedBy: 2 } })],
      { group: TEAM_3 },
    )
    expect(projectAssignment(CS310, older, new Map(), NOW, 1).tasks[0]?.handedInByName).toBe("Ben")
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
    const projected = projectAssignment(CS310, ownRead, new Map(), NOW, 1)
    expect(projected.tasks[0]).toMatchObject({ handedInSessionID: "ses_ana" })
    expect(projected.tasks[0]).not.toHaveProperty("handedInByName")
    expect(projected.tasks[0]).not.toHaveProperty("handedInByClassmate")
  })

  // Ana's profile could not be read, so the viewer is unknown: only the gateway's othersSession names a classmate.
  test("with the viewer unknown, names the submitter only when the gateway says the session is another's", () => {
    expect(projectAssignment(CS310, ownRead, new Map(), NOW).tasks[0]).not.toHaveProperty("handedInByClassmate")
    expect(projectAssignment(CS310, groupRead(), new Map(), NOW).tasks[0]).not.toHaveProperty("handedInByClassmate")
    // `false` is read as the gateway saying nothing, never as a mark.
    const unmarked = projectAssignment(CS310, groupRead({ othersSession: false }), new Map(), NOW)
    expect(unmarked.tasks[0]).not.toHaveProperty("handedInByClassmate")
    const others = projectAssignment(CS310, groupRead({ othersSession: true }), new Map(), NOW)
    expect(others.tasks[0]).toMatchObject({ handedInByClassmate: true, handedInByName: "Ben" })
  })

  // Two members called Sam: only the id says which handed in.
  test("tells two members of the same name apart by id", () => {
    const sams = {
      id: 3,
      name: "Team 3",
      members: [
        { id: 2, name: "Sam" },
        { id: 4, name: "Sam" },
      ],
    }
    const read = (submittedBy: number) =>
      assignment(
        [
          part({
            attempts: [{ id: 1, conversationId: "ses_sam", countedAt: null, startedBy: 2 }],
            submission: { attemptId: 1, submittedAt: "2026-10-22T10:00:00Z", submittedBy, submittedByName: "Sam" },
          }),
        ],
        { group: sams },
      )
    expect(projectAssignment(CS310, read(2), new Map(), NOW, 2).tasks[0]).toMatchObject({
      handedInSessionID: "ses_sam",
    })
    expect(projectAssignment(CS310, read(2), new Map(), NOW, 2).tasks[0]).not.toHaveProperty("handedInByClassmate")
    expect(projectAssignment(CS310, read(4), new Map(), NOW, 2).tasks[0]).toMatchObject({
      handedInByClassmate: true,
      handedInByName: "Sam",
    })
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
    expect(individual.tasks[0]).not.toHaveProperty("handedInByName")
    expect(individual.tasks[0]).not.toHaveProperty("handedInByClassmate")
  })

  // Ana deleted her session here: it is still hers, started elsewhere, and Ben's never becomes hers to continue.
  test("a deleted own session reads as started elsewhere, never as a classmate's to continue", () => {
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
    const projected = projectAssignment(CS310, listed, new Map([["ses_ben", { directory: "/w", updated: 1 }]]), NOW, 1)
    expect(projected.tasks[0]).toMatchObject({ local: null, elsewhere: true })
  })

  test("a web task's hand-in is a classmate's only by id", () => {
    const web = (submittedBy: number) =>
      assignment(
        [filePart({ submission: { submittedAt: "2026-10-22T10:00:00Z", submittedBy, submittedByName: "Ben" } })],
        {
          group: TEAM_3,
        },
      )
    expect(projectAssignment(CS310, web(2), new Map(), NOW, 1).tasks[0]).toMatchObject({
      handedInByClassmate: true,
      handedInByName: "Ben",
    })
    expect(projectAssignment(CS310, web(1), new Map(), NOW, 1).tasks[0]).not.toHaveProperty("handedInByClassmate")
    expect(projectAssignment(CS310, web(2), new Map(), NOW).tasks[0]).not.toHaveProperty("handedInByClassmate")
  })

  test("reads an individual's submission as nobody else's", () => {
    expect(classmateHandIn(undefined, { submittedBy: 2, submittedByName: "Ben" }, 1)).toBeUndefined()
    expect(classmateHandIn(undefined, null, 1)).toBeUndefined()
  })

  test("retains ordered waits for Code and every web task kind through both schema layers", async () => {
    const orderWait = { taskId: 41, taskName: "Review materials" }
    const read = assignment([
      part({ orderWait }),
      ...["files", "quiz", "materials"].map((kind, index) => filePart({ id: 44 + index, kind, orderWait })),
    ])
    const decoded = Schema.decodeUnknownSync(StudentAssignment)(read)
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
    const decoded = Schema.decodeUnknownSync(StudentAssignment)(read)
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
    expect(turnInLines(projected, false, "en-US").slice(1)).toEqual([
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

  test("where a group waits for every member, turning in is open to one who isn't the last whatever is left", () => {
    const group = {
      id: 3,
      name: "Team 3",
      members: [
        { id: 1, name: "Ana" },
        { id: 2, name: "Ben" },
      ],
    }
    const open = part({ submission: null })
    const at = (readyAt: string | null, viewerId: number | undefined, settings = {}) =>
      projectAssignment(
        CS310,
        assignment([open], {
          group: {
            ...group,
            ready: [
              { id: 1, readyAt: null },
              { id: 2, readyAt },
            ],
          },
          ...settings,
        }),
        new Map(),
        NOW,
        viewerId,
      )
    const waiting = at(null, 1)
    expect(waiting.readyToTurnIn).toBe(true)
    // Said by one who isn't the last, it submits nothing.
    expect(turnInLines(waiting, true, "en-US", false)[1]).toBe("Task 1 · CS 310 Lab Assistant · not submitted")
    // The last one's turns the work in, which the task still to hand in stops.
    expect(at("2026-10-21T10:00:00Z", 1).readyToTurnIn).toBe(false)
    expect(at(null, undefined).readyToTurnIn).toBe(false)
    expect(at(null, 1, { dueAt: "2026-10-21T00:00:00Z", stopAtDue: true }).readyToTurnIn).toBe(false)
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

  test("a task is due on its own date, and with the assignment when the gateway sends none or null", () => {
    const projected = projectAssignment(
      CS310,
      assignment([part({ dueAt: due }), part({ id: 43 }), filePart({ dueAt: due }), filePart({ id: 45, dueAt: null })]),
      new Map(),
      Date.parse("2026-10-19T12:00:00Z"),
    )
    expect(projected.tasks.map((task) => task.dueAt)).toEqual([
      due,
      "2026-10-24T23:59:00Z",
      due,
      "2026-10-24T23:59:00Z",
    ])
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
    const lines = handInGroupLines({
      ...preview,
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
        // A state this client has not heard of reads as frozen.
        { ownerId: 2, ownerName: "Ben", title: "Notes", messageCount: 2, state: "paused" },
      ],
      notShared: [4],
    })
    expect(lines).toEqual([
      "Group: Team 3",
      "Members (3): Ana, Ben, Chen",
      "With it, as they stand when it is handed in: what was written in the group chat, and the sessions Ben shared",
      expect.stringMatching(
        /^Ben's session “Parser” goes in as it stood on .+: 12 newer messages are left out unless Ben shares it again$/,
      ),
      expect.stringMatching(
        /^Ben's session “Tests” goes in as it stood on .+: anything written in it after that is left out unless Ben shares it again$/,
      ),
      "Ben's session “Notes” goes in as it stood: anything written in it after that is left out unless Ben shares it again",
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
    const lines = handInGroupLines({
      ...preview,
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
    expect(lines.slice(2)).toEqual([
      "With it, as they stand when it is handed in: what was written in the group chat, and the sessions Sam, Sam and you shared",
      expect.stringMatching(
        /^Your session goes in as it stood on .+: 1 newer message is left out unless you share it again$/,
      ),
    ])
    expect(
      handInGroupLines({
        ...preview,
        group: team,
        sharedSessions: [{ ownerId: 2, ownerName: "Sam", title: "", messageCount: 3, state: "live" }],
        notShared: [],
      }),
    ).toContain(
      "With it, as they stand when it is handed in: what was written in the group chat, and the session Sam shared",
    )
  })

  // An empty list is a group whose chat goes in with no session shared into it; an absent one is an older gateway.
  test("tells of the group chat with no session shared, and only whom it is for when the gateway names no sharing", () => {
    expect(handInGroupLines({ ...preview, group: team, sharedSessions: [], notShared: [2, 4] })).toEqual([
      "Group: Team 3",
      "Members (3): Ana, Sam, Sam",
      "With it, as it stands when it is handed in: what was written in the group chat",
      "Not shared: Sam and Sam (only their messages in the group chat go with it)",
    ])
    expect(handInGroupLines({ ...preview, group: team })).toEqual(["Group: Team 3", "Members (3): Ana, Sam, Sam"])
  })

  test("adds nothing at an individual's task, or from a gateway that names no group", () => {
    expect(handInGroupLines({ ...preview, sharedSessions: [], notShared: [] })).toEqual([])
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
    const lines = turnInLines(projectAssignment(CS310, assignment([handed]), new Map(), NOW), false, "en-US")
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

  test("names a classmate's own session by whose it is alone, at group work", () => {
    const group = { id: 5, name: "Team 5", members: [{ id: 1, name: "Ana" }] }
    const projected = projectAssignment(
      CS310,
      assignment(
        [
          several({
            attempts: [{ ...attempts[0]!, startedBy: 1 }],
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
    expect(turnInLines(projected, false, "en-US")[1]).toBe(
      "Task 1 · CS 310 Lab Assistant · submitted with this turn-in, 2 chats as handed in:",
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

  test("a turn-in lists every chat it submits, what each leaves out, and at group work what goes in beside them", () => {
    const projected = projectAssignment(
      CS310,
      assignment([
        several({
          handedInChats: [
            chat({ newerMessages: 12 }),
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
        part({ id: 43, submission: { attemptId: 7, submittedAt: "2026-10-21T16:00:00Z" } }),
      ]),
      new Map(),
      NOW,
    )
    const listed = [
      "Task 1 · CS 310 Lab Assistant · submitted with this turn-in, 2 chats as handed in:",
      expect.stringMatching(
        /^“Fix insert” · 42 messages · handed in Oct 2[12] · 12 newer messages are left out unless you hand it in again$/,
      ),
      expect.stringMatching(/^Ben's chat · handed in Oct 2[12]$/),
      "1 chat of yours isn't handed in, so it's left out",
    ]
    const submitted = expect.stringMatching(/^Task 2 · CS 310 Lab Assistant · submitted Oct 2[12]$/)

    expect(turnInLines(projected, false, "en-US").slice(1)).toEqual([...listed, submitted])
    expect(turnInLines(projected, true, "en-US").slice(1)).toEqual([...listed, GROUP_GOES_WITH, submitted])
  })

  /** ⚠ THE MESSAGE THAT ASKS FOR IT IS WRITTEN AFTER THE CHAT WAS HANDED IN, and the gateway counts it as newer. */
  test("a turn-in asked for in a chat already handed in says that message stays out, apart from the others", () => {
    const linesOf = (newerMessages: number, askedFrom?: string, shared = false) => {
      const handedInChats = [chat({ newerMessages }), chat({ attemptId: 3, title: "Tests", newerMessages })]
      const projected = projectAssignment(CS310, assignment([several({ handedInChats })]), new Map(), NOW)
      const tasks = projected.tasks.map((task) => ({
        ...task,
        ...(shared && { sharedCards: [{ sessionID: "ses_a", state: "live" as const }] }),
      }))
      return turnInLines({ ...projected, tasks }, false, "en-US", true, askedFrom).slice(2)
    }

    // It may hold work, as an answer written above "turn it in" does: the student is told, right below that chat.
    expect(linesOf(1, "ses_a")).toEqual([
      expect.stringMatching(/^“Fix insert” · 42 messages · handed in Oct 2[12]$/),
      ASKING_LEFT_OUT,
      expect.stringMatching(/^“Tests” · .+ · 1 newer message is left out unless you hand it in again$/),
    ])
    expect(linesOf(3, "ses_a").slice(0, 2)).toEqual([
      expect.stringMatching(/ · 2 newer messages are left out unless you hand it in again$/),
      ASKING_LEFT_OUT,
    ])
    // Handed in with that very message, there is nothing to say of it.
    expect(linesOf(0, "ses_a").join()).not.toMatch(/newer|sent since/)
    // Shared with the group, it may go in with the session shared, as the others written since do.
    expect(linesOf(1, "ses_a", true)[0]).toEndWith(
      " · 1 newer message goes in only as far as the session you shared with your group holds them",
    )
    expect(linesOf(1, "ses_a", true)).not.toContain(ASKING_LEFT_OUT)
    // Asked for in the assignments dialog, or in a chat that isn't handed in, every one counted is work left out.
    for (const askedFrom of [undefined, "ses_other"]) {
      expect(linesOf(1, askedFrom)[0]).toEndWith(" · 1 newer message is left out unless you hand it in again")
      expect(linesOf(1, askedFrom)).not.toContain(ASKING_LEFT_OUT)
    }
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
    expect(turnInLines(optional, false, "en-US")[2]).toBe("Task 2 · CS 310 Lab Assistant · optional, not submitted")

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

  const heading = {
    previewToken: "a".repeat(43),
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

    const lines = handInChatLines(fresh, "en-US")

    expect(lines[0]).toMatch(/^Project 2: Key-value store · Task 1 · due Oct 2[45] · Prof\. Okafor and CS 310 staff$/)
    expect(lines.slice(1)).toEqual([
      "This chat up to now: 27 messages",
      "Already handed in: 2 chats",
      "This doesn't submit the task: submit it when you're done.",
    ])
  })

  test("handing in a chat at a group's task says whose work it is, and that any member can submit it", () => {
    const lines = handInChatLines(
      {
        ...heading,
        group: {
          id: 3,
          name: "Team 3",
          members: [
            { id: 1, name: "Ana" },
            { id: 2, name: "Ben" },
          ],
        },
        messageCount: 27,
        throughSeq: 30,
        project: null,
        replaces: null,
        alreadyHandedIn: [],
      },
      "en-US",
    )

    expect(lines.slice(1)).toEqual([
      "This chat up to now: 27 messages",
      "Group: Team 3",
      "Members (2): Ana, Ben",
      "This doesn't submit the task: any of you can submit it, with this chat in it.",
    ])
  })

  test("handing in a chat at a task that takes every chat says the others go in with the submit too", () => {
    const fresh: HandInChatPreview = {
      ...heading,
      messageCount: 27,
      throughSeq: 30,
      project: null,
      replaces: null,
      alreadyHandedIn: [],
    }
    const group = { id: 3, name: "Team 3", members: [{ id: 1, name: "Ana" }] }

    expect(handInChatLines(fresh, "en-US", true).slice(-2)).toEqual([
      "This doesn't submit the task: submit it when you're done.",
      "Submitting it hands in every chat you started from it, handed in before or not.",
    ])
    expect(handInChatLines({ ...fresh, group }, "en-US", true).at(-1)).toBe(
      "Submitting it hands in every chat your group started from it, handed in before or not.",
    )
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

    const lines = handInChatLines(again, "en-US")

    expect(lines[1]).toBe("This chat up to now: 58 messages")
    expect(lines[2]).toMatch(
      /^This chat was handed in Jan 2[78] with 42 messages\. Handing it in again replaces that copy with all 58\.$/,
    )
    expect(lines[3]).toBe("Already handed in: 1 chat")
    expect(lines[4]).toStartWith("Project: github.com/cs310-fall26/lab4-jordanlee · main · 3 commits")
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

    const lines = submitChatsLines(submit, { attempts }, "ses_a", "en-US")

    expect(lines[1]).toBe("3 chats go in, each as it was handed in:")
    expect(lines[2]).toMatch(
      /^“Fix insert” · 42 messages · handed in Oct 2[12] · 5 newer messages are left out unless you hand it in again$/,
    )
    expect(lines[3]).toMatch(
      /^Untitled chat · 1 message · handed in Oct 2[12] · 1 newer message is left out unless you hand it in again$/,
    )
    expect(lines[4]).toMatch(/^Ben's chat · handed in Oct 2[12]$/)
    expect(lines[5]).toBe("Your teacher can read each chat up to where it was handed in.")
    expect(lines[6]).toBe("An AI summary of each chat is made after you submit.")
    expect(lines).not.toContain(CHAT_LEFT_OUT)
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

    expect(submitChatsLines(submit, { attempts }, "ses_a", "en-US").slice(1)).toEqual([
      "1 chat goes in, each as it was handed in:",
      expect.stringMatching(/^“Fix insert” · 42 messages · handed in Oct 2[12]$/),
      "1 other chat of yours isn't handed in, so it's left out.",
      "Your teacher can read each chat up to where it was handed in.",
    ])
    // Without transcripts asked for, nothing says the teacher reads the chats.
    const kept = { ...submit, includes: { transcript: false, summary: false, reflection: false } }
    expect(submitChatsLines(kept, { attempts }, "ses_a", "en-US").at(-1)).toBe(
      "This task doesn't ask for the chats' transcripts.",
    )
  })

  test("submitting from a chat that isn't handed in says it is left out, before the reflection", () => {
    const submit: SubmitChatsPreview = {
      ...heading,
      includes: { transcript: true, summary: false, reflection: true },
      chats: [chat()],
      reflectionPrompt: "What was the hardest bug?",
      reflection: "the empty list",
    }

    expect(submitChatsLines(submit, { attempts }, "ses_b", "en-US").slice(3)).toEqual([
      CHAT_LEFT_OUT,
      "Your teacher can read each chat up to where it was handed in.",
      "Reflection: “the empty list”",
    ])
  })

  test("never says newer messages stay out of a chat the student also shared with their group", () => {
    const submit: SubmitChatsPreview = {
      ...heading,
      includes: { transcript: true, summary: false, reflection: false },
      chats: [chat({ newerMessages: 5 }), chat({ attemptId: 3, title: "Plan", newerMessages: 1 })],
      reflectionPrompt: null,
      reflection: null,
    }
    const card = { publicSessionId: "ses_a", state: "live" }
    const [shared, other] = submitChatsLines(submit, { attempts, myCards: [card] }, "ses_a", "en-US").slice(2)

    expect(shared).toEndWith(
      " · 5 newer messages go in only as far as the session you shared with your group holds them",
    )
    expect(other).toEndWith(" · 1 newer message is left out unless you hand it in again")

    // The turn-in, which reads the same task off the assignment, says the same.
    const projected = projectAssignment(
      CS310,
      assignment([several({ handedInChats: [...submit.chats], myCards: [card] })]),
      new Map(),
      NOW,
    )
    expect(turnInLines(projected, true, "en-US").slice(2, 4)).toEqual([shared, other])
  })

  describe("that takes every chat", () => {
    const lastActivityAt = "2026-10-22T12:00:00Z"
    const others = {
      othersSession: true,
      ownerId: 7,
      ownerName: "Ben",
      title: null,
      newerMessages: null,
      messageCount: 6,
    } as const
    const toSubmit = [
      chat({ throughSeq: 31, lastActivityAt }),
      chat({ attemptId: 3, throughSeq: 4, title: null, messageCount: 1, lastActivityAt }),
    ]
    const every = (overrides: Partial<StudentAssignmentAgentPart> = {}) =>
      several({ chatsHandedIn: "every", handedInChats: [chat()], chatsToSubmit: toSubmit, ...overrides })
    const projectedOf = (value: StudentAssignmentAgentPart) =>
      projectAssignment(CS310, assignment([value]), new Map(), NOW)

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
      expect(projected.tasks[0]).not.toHaveProperty("chatsLeftOut")
      expect(projected.readyToTurnIn).toBe(true)
      expect(projectedOf(every({ chatsToSubmit: [] })).readyToTurnIn).toBe(false)
      expect(projectedOf(several()).tasks[0]).not.toHaveProperty("everyChat")

      // Once submitted nothing is left to submit, and its sessions are handed in.
      const submission = { attemptId: null, submittedAt: "2026-10-23T10:00:00Z", chats: toSubmit }
      const submitted = projectedOf(every({ submission, chatsToSubmit: undefined }))
      expect(submitted.tasks[0]).not.toHaveProperty("chatsToSubmit")
      expect(handedInBy(submitted, TASK, "ses_b")).toBe(true)
    })

    test("a turn-in lists each chat as it stands, and names where each ends", () => {
      const projected = projectedOf(every())

      expect(turnInLines(projected, false, "en-US").slice(1)).toEqual([
        "Task 1 · CS 310 Lab Assistant · submitted with this turn-in. Every chat you started from this task goes in as it stands now: 2 chats",
        "“Fix insert” · 42 messages · last active Oct 22",
        "Untitled chat · 1 message · last active Oct 22",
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

    test("a group's turn-in says a classmate's chat goes in too, and never its title", () => {
      const projected = projectedOf(
        every({ chatsToSubmit: [chat({ lastActivityAt }), chat({ attemptId: 9, ...others })] }),
      )

      expect(turnInLines(projected, true, "en-US").slice(1)).toEqual([
        "Task 1 · CS 310 Lab Assistant · submitted with this turn-in. Every chat your group started from this task goes in as it stands now, shared with the group or not: 2 chats",
        "“Fix insert” · 42 messages · last active Oct 22",
        "Ben's chat · 6 messages",
        GROUP_CHAT_GOES_WITH,
      ])
    })

    test("a missing local session does not imply a classmate and every own chat shows its project", () => {
      const project = {
        remoteUrl: null,
        branch: "feature",
        commits: [],
        pullRequests: [{ url: "https://example.com/7", number: 7 }],
      }
      const chats = [
        chat({ lastActivityAt, project }),
        chat({ attemptId: 80, title: "Other machine", project: { ...project, branch: "other" } }),
        chat({ attemptId: 99, ...others, project: { ...project, branch: "hidden" } }),
      ]
      const projected = projectedOf(every({ chatsToSubmit: chats }))
      const preview = {
        ...heading,
        includes: { transcript: true, summary: true, reflection: false },
        chats,
        reflectionPrompt: null,
        reflection: null,
      }
      for (const lines of [
        turnInLines(projected, true, "en-US"),
        submitEveryChatLines(preview, { attempts }, "ses_a", "en-US"),
      ]) {
        expect(
          lines.filter((line) => line.includes("Its project:")).map((line) => line.split("Its project: ")[1]),
        ).toEqual(["feature · PR #7", "other · PR #7"])
        expect(lines.some((line) => line.includes("Other machine"))).toBe(true)
        expect(lines.some((line) => line.includes("Ben's chat"))).toBe(true)
        expect(lines.join(" ")).not.toContain("hidden")
      }
    })

    test("a submit lists every chat as it stands, the project this one reports, and the reflection last", () => {
      const project = {
        remoteUrl: "https://github.com/cs310/lab4.git",
        branch: "main",
        commits: [
          {
            sha: "a".repeat(40),
            shortSha: "aaaaaaa",
            subject: "Fix insert",
            committedAt: lastActivityAt,
            pushed: true,
          },
        ],
        pullRequests: [],
      }
      const submit: SubmitChatsPreview = {
        ...heading,
        includes: { transcript: true, summary: true, reflection: true },
        chats: [{ ...chat({ lastActivityAt }), project }, chat({ attemptId: 9, ...others })],
        reflectionPrompt: "What was the hardest bug?",
        reflection: "the empty list",
      }

      expect(submitEveryChatLines(submit, { attempts }, "ses_a", "en-US").slice(1)).toEqual([
        "Every chat you started from this task goes in as it stands now: 2 chats",
        "“Fix insert” · 42 messages · last active Oct 22",
        "- Its project: github.com/cs310/lab4 · main · 1 commit",
        "Ben's chat · 6 messages",
        "Your teacher can read each chat up to now.",
        "An AI summary of each chat is made after you submit.",
        "Reflection: “the empty list”",
      ])

      const group = { id: 3, name: "Team 3", members: [{ id: 7, name: "Ben" }] }
      const lines = submitEveryChatLines(
        { ...submit, group, sharedSessions: [], notShared: [], reflection: null },
        { attempts },
        "ses_a",
        "en-US",
      )
      expect(lines[1]).toBe(
        "Every chat your group started from this task goes in as it stands now, shared with the group or not: 2 chats",
      )
      expect(lines.slice(-3)).toEqual([
        "Group: Team 3",
        "Members (1): Ben",
        "With it, as it stands when it is handed in: what was written in the group chat",
      ])
    })
  })

  describe("a chat that isn't handed in", () => {
    const frozenAt = "2026-10-22T09:30:00Z"
    const live = (publicSessionId: string) => ({ publicSessionId, state: "live" })
    const frozen = (publicSessionId: string, at = frozenAt) => ({ publicSessionId, state: "frozen", frozenAt: at })
    const upToFreeze =
      /^(.+) isn't handed in on its own, and your group's copy goes in only as it stood when it was frozen on Oct 2[123], \d+:30 [AP]M\. To include what was written since, share it again or hand it in first\.$/

    function turnInLeaves(
      overrides: Partial<StudentAssignmentAgentPart>,
      titles: Record<string, string> = {},
      viewerId?: number,
    ) {
      const locals = new Map(
        Object.entries(titles).map(([id, title]) => [id, { directory: "/work", updated: 1, title }] as const),
      )
      const projected = projectAssignment(
        CS310,
        assignment([several({ handedInChats: [chat()], ...overrides })]),
        locals,
        NOW,
        viewerId,
      )
      return turnInLines(projected, true, "en-US").slice(3, -1)
    }

    test("is named at a turn-in as left out, by its title where it has one here", () => {
      const more = [4, 5, 6].map((id) => ({ id, conversationId: `ses_${id}`, countedAt: "2026-10-21T10:00:00Z" }))

      expect(turnInLeaves({}, { ses_b: "Plan" })).toEqual(["1 chat of yours isn't handed in, so it's left out: “Plan”"])
      expect(turnInLeaves({ attempts: [...attempts, more[0]!] }, { ses_b: "Plan" })).toEqual([
        "2 chats of yours aren't handed in, so they're left out: “Plan” and 1 more",
      ])
      expect(
        turnInLeaves(
          { attempts: [...attempts, ...more] },
          { ses_b: "Plan", ses_4: "Tests", ses_5: "Docs", ses_6: "Fix" },
        ),
      ).toEqual(["4 chats of yours aren't handed in, so they're left out: “Plan”, “Tests”, “Docs” and 1 more"])
    })

    test("with nothing of the student's in it, or a classmate's own, is not theirs to be told of", () => {
      expect(turnInLeaves({ attempts: [attempts[0]!, { ...attempts[1]!, countedAt: null }] })).toEqual([])
      const theirs = [
        { ...attempts[0]!, startedBy: 1 },
        { ...attempts[1]!, startedBy: 2 },
      ]
      expect(turnInLeaves({ attempts: theirs }, {}, 1)).toEqual([])
    })

    test("goes in whole while it is shared live, and only up to its latest freeze once frozen", () => {
      expect(turnInLeaves({ myCards: [live("ses_b")] })).toEqual([])
      expect(turnInLeaves({ myCards: [frozen("ses_b"), live("ses_b")] })).toEqual([])

      const [line, ...rest] = turnInLeaves(
        { myCards: [frozen("ses_b", "2026-10-20T09:00:00Z"), frozen("ses_b")] },
        { ses_b: "Plan" },
      )
      expect(line).toMatch(upToFreeze)
      expect(line).toStartWith("“Plan” isn't")
      expect(rest).toEqual([])
      expect(turnInLeaves({ myCards: [frozen("ses_b")] })[0]).toStartWith("A chat of yours isn't")
    })

    const submit: SubmitChatsPreview = {
      ...heading,
      includes: { transcript: true, summary: false, reflection: false },
      chats: [chat()],
      reflectionPrompt: null,
      reflection: null,
    }

    test("is said to go in where a submit is asked from it, as far as the group's copy does", () => {
      const from = (card: ReturnType<typeof live>) =>
        submitChatsLines(submit, { attempts, myCards: [card] }, "ses_b", "en-US")

      expect(from(live("ses_b"))[3]).toBe(CHAT_SHARED)
      expect(from(live("ses_b")).join()).not.toContain("left out")
      expect(from(frozen("ses_b"))[3]).toMatch(upToFreeze)
      expect(from(frozen("ses_b"))[3]).toStartWith("This chat isn't")
      expect(from(frozen("ses_b"))).not.toContain(CHAT_LEFT_OUT)
    })

    test("is counted at a submit asked from another, unless it is shared, which the group's lines cover", () => {
      const from = (...myCards: ReturnType<typeof live>[]) =>
        submitChatsLines(submit, { attempts, myCards }, "ses_a", "en-US").join()

      expect(from()).toContain("1 other chat of yours isn't handed in, so it's left out.")
      expect(from(live("ses_b"))).not.toContain("other chat of yours")
      expect(from(frozen("ses_b"))).not.toContain("other chat of yours")
    })

    test("of a member whose chat goes in never reads as if they shared nothing", () => {
      const group = {
        id: 5,
        name: "Team 5",
        members: [
          { id: 1, name: "Ana" },
          { id: 2, name: "Ben" },
          { id: 3, name: "Chen" },
        ],
      }
      const bens = chat({ attemptId: 9, othersSession: true, ownerId: 2, ownerName: "Ben", title: null })
      const lines = submitChatsLines(
        { ...submit, group, chats: [chat({ ownerId: 1 }), bens], sharedSessions: [], notShared: [1, 2, 3] },
        { attempts: [attempts[0]!] },
        "ses_a",
        "en-US",
      )

      expect(lines.at(-1)).toBe("Not shared: Chen (only their messages in the group chat go with it)")
    })
  })

  test("a long title is cut short, so what its line says of the chat is not", () => {
    const projected = projectAssignment(
      CS310,
      assignment([several({ handedInChats: [chat({ title: "x".repeat(320), newerMessages: 5 })] })]),
      new Map(),
      NOW,
    )
    expect(turnInLines(projected, false, "en-US")[2]).toMatch(
      /^“x{79}…” · 42 messages · .+ · 5 newer messages are left out unless you hand it in again$/,
    )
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
