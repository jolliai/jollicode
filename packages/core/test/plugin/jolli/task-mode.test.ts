import { expect } from "bun:test"
import { Clock, Deferred, Effect, Fiber, Layer } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { createAssignmentCache } from "@opencode/jolli/assignment-cache"
import type { StudentAssignment } from "../../../src/plugin/jolli/api.js"
import { JolliTaskMode } from "../../../src/plugin/jolli/task-mode.js"
import { it } from "../../lib/effect.js"

const binding = { courseId: "acme:school:7", assistantId: "acme:school:13" }
const task = { assignmentId: "40", partId: "42" }
const assignment = (explicit = false): StudentAssignment => ({
  id: 40,
  courseId: 7,
  title: "Practice",
  description: "",
  opensAt: null,
  dueAt: null,
  stopAtDue: false,
  status: "published",
  authorName: null,
  progress: { state: "in_progress", partsSubmitted: 0, partsTotal: 1, turnedInAt: null },
  parts: [
    {
      id: 42,
      kind: "agent",
      assistantId: 13,
      assistantName: "Coach",
      assistantBlurb: "",
      assistantStatus: "live",
      turnIn: { transcript: explicit, summary: false, reflection: false },
      reflectionPrompt: null,
      workedIn: "jolli_code",
      attempts: [],
      submission: null,
      owed: true,
    },
  ],
})

function harness(response?: () => Effect.Effect<Response>) {
  const seen: HttpClientRequest.HttpClientRequest[] = []
  const state = { identity: "student-a", renewals: 0, explicit: false, status: 200 }
  const cache = createAssignmentCache()
  const request = () => ({ origin: "https://task-mode.jolli.dev", token: "jwt", identity: state.identity })
  const make = JolliTaskMode.make({
    auth: {
      localRequest: () => Effect.sync(request),
      request: () =>
        Effect.sync(() => {
          state.renewals++
          return request()
        }),
    },
    cache,
    http: Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) => {
        seen.push(request)
        return (
          response?.() ?? Effect.sync(() => Response.json(assignment(state.explicit), { status: state.status }))
        ).pipe(Effect.map((answer) => HttpClientResponse.fromWeb(request, answer)))
      }),
    ),
  })
  return { state, seen, cache, make }
}

it.effect("headless cold reads discover participation, coalesce, and refresh after TTL without UI", () =>
  Effect.gen(function* () {
    const refreshed = yield* Deferred.make<void>()
    const calls = { count: 0 }
    const h = harness(() =>
      Effect.sync(() => ++calls.count).pipe(
        Effect.andThen((count) => (count > 1 ? Deferred.succeed(refreshed, undefined) : Effect.void)),
        Effect.as(Response.json(assignment())),
      ),
    )
    const mode = yield* h.make
    expect(
      yield* Effect.all([mode.explicitSubmit(binding, task), mode.explicitSubmit(binding, task)], {
        concurrency: "unbounded",
      }),
    ).toEqual([false, false])
    expect(h.seen).toHaveLength(1)
    expect(new URL(h.seen[0].url).pathname).toBe("/api/courses/7/assignments/40/student-view")
    expect(h.seen[0].headers["x-org-slug"]).toBe("school")
    expect(yield* mode.explicitSubmit(binding, task)).toBe(false)
    expect(h.state.renewals).toBe(1)
    yield* TestClock.adjust("61 seconds")
    expect(yield* mode.explicitSubmit(binding, task)).toBe(false)
    yield* Deferred.await(refreshed)
    expect(h.seen).toHaveLength(2)
  }),
)

it.effect("failed refresh retains participation policy and throttles retries", () =>
  Effect.gen(function* () {
    const failed = yield* Deferred.make<void>()
    const state = { failed: false }
    const h = harness(() =>
      !state.failed
        ? Effect.succeed(Response.json(assignment()))
        : Deferred.succeed(failed, undefined).pipe(Effect.as(Response.json({}, { status: 503 }))),
    )
    const mode = yield* h.make
    expect(yield* mode.explicitSubmit(binding, task)).toBe(false)
    state.failed = true
    yield* TestClock.adjust("61 seconds")
    expect(yield* mode.explicitSubmit(binding, task)).toBe(false)
    yield* Deferred.await(failed)
    yield* TestClock.adjust("10 seconds")
    const attempts = h.seen.length
    expect(attempts).toBeGreaterThan(1)
    expect(yield* mode.explicitSubmit(binding, task)).toBe(false)
    expect(h.seen).toHaveLength(attempts)
  }),
)

it.effect("UI reads immediately update mode while identity and organization never share policy", () =>
  Effect.gen(function* () {
    const h = harness()
    h.state.explicit = true
    const mode = yield* h.make
    h.cache.keep("student-a", binding.courseId, assignment(), yield* Clock.currentTimeMillis)
    expect(yield* mode.explicitSubmit(binding, task)).toBe(false)
    expect(h.seen).toHaveLength(0)
    expect(yield* mode.explicitSubmit({ courseId: "acme:other:7", assistantId: "acme:other:13" }, task)).toBe(true)
    expect(h.seen).toHaveLength(1)
    h.state.identity = "student-b"
    expect(yield* mode.explicitSubmit(binding, task)).toBe(true)
    expect(h.seen).toHaveLength(2)
    h.state.identity = "student-a"
    h.cache.keep("student-a", binding.courseId, assignment(true), yield* Clock.currentTimeMillis)
    expect(yield* mode.explicitSubmit(binding, task)).toBe(true)
  }),
)

it.effect("an unknown mode preserves explicit submit when the gateway cannot answer", () =>
  Effect.gen(function* () {
    const h = harness()
    h.state.status = 503
    const mode = yield* h.make
    const initial = yield* mode.explicitSubmit(binding, task).pipe(Effect.forkChild)
    yield* TestClock.adjust("10 seconds")
    expect(yield* Fiber.join(initial)).toBe(true)
    const attempts = h.seen.length
    expect(attempts).toBeGreaterThan(0)
    expect(yield* mode.explicitSubmit(binding, task)).toBe(true)
    expect(h.seen).toHaveLength(attempts)
  }),
)

it.effect("a known mode answers a provider turn without waiting for a refresh that never returns", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>()
    const gate = yield* Deferred.make<void>()
    const state = { stalled: false }
    const h = harness(() =>
      state.stalled
        ? Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(gate)),
            Effect.as(Response.json(assignment(true))),
          )
        : Effect.succeed(Response.json(assignment())),
    )
    const mode = yield* h.make
    expect(yield* mode.explicitSubmit(binding, task)).toBe(false)
    state.stalled = true
    yield* TestClock.adjust("61 seconds")
    const immediate = yield* mode.explicitSubmit(binding, task).pipe(Effect.forkChild)
    yield* Deferred.await(started)
    expect(yield* Fiber.join(immediate)).toBe(false)
    expect(h.seen).toHaveLength(2)
    yield* Deferred.succeed(gate, undefined)
  }),
)
