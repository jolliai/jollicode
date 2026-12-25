import { isAgentPart } from "@opencode/jolli/assignment"
import { describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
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
  type StudentAssignmentPart,
} from "@opencode/core/plugin/jolli/api"
const REQUEST: GatewayRequest = { origin: "https://acme.jolli.ai", token: "jwt", identity: "student-a" }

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
    const previewToken = "a".repeat(43)
    const h = stub((request) =>
      request.url.endsWith("/preview") ? json({ ...preview, previewToken }) : json({ part: part(), owedCount: 0 }),
    )
    const ids = { courseId: 7, assignmentId: 40, partId: 42, publicSessionId: "ses_a", reflection: "why", project }
    const previewed = await Effect.runPromise(previewHandIn(REQUEST, ids).pipe(Effect.provide(h.layer)))
    expect(previewed.throughSeq).toBe(77)
    const handed = await Effect.runPromise(handIn(REQUEST, ids, previewed).pipe(Effect.provide(h.layer)))
    expect(handed.owedCount).toBe(0)
    expect(h.seen.map((request) => request.headers["x-jolli-assignment-participation"])).toEqual(["2", "2"])
    expect(bodyOf(h.seen[0])).toEqual({ publicSessionId: "ses_a", reflection: "why", project })
    expect(bodyOf(h.seen[1])).toEqual({
      publicSessionId: "ses_a",
      reflection: "why",
      project,
      throughSeq: 77,
      previewToken,
    })
  })

  test("a legacy preview can be read but never sends an unbound hand-in", async () => {
    const h = stub(() => json(preview))
    const ids = { courseId: 7, assignmentId: 40, partId: 42, publicSessionId: "ses_a" }
    const result = await Effect.runPromise(
      previewHandIn(REQUEST, ids).pipe(
        Effect.flatMap((approved) => handIn(REQUEST, ids, approved)),
        Effect.flip,
        Effect.provide(h.layer),
      ),
    )
    expect(result).toBeInstanceOf(JolliApiError)
    expect(h.seen.map((request) => new URL(request.url).pathname.split("/").at(-1))).toEqual(["preview"])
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
})
