import { describe, expect } from "bun:test"
import { Deferred, Effect, Fiber, Layer, Schema } from "effect"
import { JolliUnavailable } from "@opencode/jolli/credential-error"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { CourseAssistantChoice, CourseListItem, type GatewayRequest } from "../../../src/plugin/jolli/api.js"
import type { CatalogSnapshot } from "../../../src/plugin/jolli/cache.js"
import { JolliCourseGuardrails } from "../../../src/plugin/jolli/course-guardrails.js"
import { it } from "../../lib/effect.js"

const binding = { courseId: "7", assistantId: "12" }
const REQUEST: GatewayRequest = { origin: "https://guardrails.jolli.dev", token: "jwt", identity: "student-a" }
const choice = (id = 12, includeAssignments = true) => ({
  id,
  name: "Pair programmer",
  blurb: "Works through the problem",
  icon: "Terminal",
  accent: 0,
  worksThroughProblems: true,
  answersFromMaterialsOnly: true,
  showCitations: true,
  opensConversation: id === 12,
  includeAssignments,
  modelId: "uuid-opus",
  allowedModelIds: ["uuid-opus"],
})
const snapshot = (assistantID = 12) =>
  ({
    schema: 4 as const,
    courses: [
      {
        ...Schema.decodeUnknownSync(CourseListItem)({
          id: 7,
          name: "Systems Programming",
          description: "From the catalogue",
          code: "CS 310",
          status: "published",
          requiresCoding: true,
          endsOn: null,
          viewerRole: "course-student",
          isStaff: false,
        }),
        org: undefined,
      },
    ],
    assistants: { "7": [Schema.decodeUnknownSync(CourseAssistantChoice)(choice(assistantID))] },
    models: [],
  }) satisfies CatalogSnapshot

function harness(catalog = snapshot(), response?: () => Effect.Effect<Response>) {
  const seen: HttpClientRequest.HttpClientRequest[] = []
  const state = {
    local: REQUEST as GatewayRequest | undefined,
    renewed: REQUEST as GatewayRequest | undefined,
    renewalFailed: false,
    renewals: 0,
    include: true,
    status: 200,
  }
  const make = JolliCourseGuardrails.make({
    auth: {
      localRequest: () => Effect.sync(() => state.local),
      request: () =>
        Effect.suspend(() => {
          state.renewals++
          return state.renewalFailed
            ? Effect.fail(new JolliUnavailable({ message: "offline" }))
            : Effect.succeed(state.renewed)
        }),
    },
    cache: {
      loadCatalog: () => Effect.succeed({ kind: "ok" as const, snapshot: catalog, error: undefined }),
      readCatalog: () => Effect.succeed(catalog),
    },
    http: Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) => {
        seen.push(request)
        return (
          response?.() ?? Effect.sync(() => Response.json([choice(12, state.include)], { status: state.status }))
        ).pipe(Effect.map((answer) => HttpClientResponse.fromWeb(request, answer)))
      }),
    ),
  })
  return { state, seen, make }
}

describe("JolliCourseGuardrails", () => {
  it.effect("resolves bound switches and refuses missing, mismatched or signed-out catalogue bindings", () =>
    Effect.gen(function* () {
      const guard = yield* harness().make
      expect(yield* guard.resolve({ request: REQUEST, binding })).toMatchObject({
        restrictToMaterials: true,
        showCitations: true,
      })
      expect(yield* guard.resolve({ request: REQUEST, binding: { ...binding, courseId: "8" } })).toBeUndefined()
      expect(yield* guard.resolve({ request: undefined, binding })).toBeUndefined()
      const unknown = yield* harness(snapshot(99)).make
      expect(yield* unknown.resolve({ request: REQUEST, binding })).toBeUndefined()
    }),
  )

  it.effect("reads switches with the current credential and degrades when renewal fails", () =>
    Effect.gen(function* () {
      const h = harness()
      const guard = yield* h.make
      expect(yield* guard.ofBinding(binding)).toMatchObject({ showCitations: true })
      h.state.renewalFailed = true
      expect(yield* guard.ofBinding(binding)).toBeUndefined()
    }),
  )

  it.effect("checks the local snapshot for opening behavior without requesting a fresh token", () =>
    Effect.gen(function* () {
      const h = harness()
      h.state.renewalFailed = true
      const guard = yield* h.make
      expect(yield* guard.opensConversation(binding)).toBe(true)
      expect(yield* guard.opensConversation({ ...binding, assistantId: "99" })).toBeUndefined()
      const other = yield* harness(snapshot(13)).make
      expect(yield* other.opensConversation({ ...binding, assistantId: "13" })).toBe(false)
      expect(h.state.renewals).toBe(0)
      expect(h.seen).toEqual([])
    }),
  )

  it.effect("reads the assignment switch once for repeated steps and refreshes when its TTL expires", () =>
    Effect.gen(function* () {
      const h = harness()
      const guard = yield* h.make
      expect(yield* guard.assignmentsIncluded(binding)).toBe(true)
      expect(yield* guard.assignmentsIncluded(binding)).toBe(true)
      expect(h.seen).toHaveLength(1)
      h.state.include = false
      yield* TestClock.adjust("31 seconds")
      expect(yield* guard.assignmentsIncluded(binding)).toBe(false)
      expect(h.seen).toHaveLength(2)
    }),
  )

  it.effect("keeps a recently accessed assignment switch when the cache is full", () =>
    Effect.gen(function* () {
      const h = harness()
      const guard = yield* h.make
      const others = Array.from({ length: 128 }, (_, index) => ({ ...binding, courseId: String(100 + index) }))
      expect(yield* guard.assignmentsIncluded(binding)).toBe(true)
      yield* Effect.forEach(others.slice(0, -1), guard.assignmentsIncluded, { discard: true })
      expect(yield* guard.assignmentsIncluded(binding)).toBe(true)
      yield* guard.assignmentsIncluded(others[127])
      expect(yield* guard.assignmentsIncluded(binding)).toBe(true)
      expect(h.seen).toHaveLength(129)
      expect(yield* guard.assignmentsIncluded(others[0])).toBe(true)
      expect(h.seen).toHaveLength(130)
    }),
  )

  it.effect("retains a known switch after gateway failure and withholds an unknown binding", () =>
    Effect.gen(function* () {
      const h = harness()
      const guard = yield* h.make
      expect(yield* guard.assignmentsIncluded(binding)).toBe(true)
      h.state.status = 403
      yield* TestClock.adjust("31 seconds")
      expect(yield* guard.assignmentsIncluded(binding)).toBe(true)
      expect(yield* guard.assignmentsIncluded({ ...binding, assistantId: "99" })).toBe(false)
      const reads = h.seen.length
      expect(yield* guard.assignmentsIncluded(binding)).toBe(true)
      expect(h.seen).toHaveLength(reads)
    }),
  )

  it.effect("finds the previous reading without token renewal when the auth service is unavailable", () =>
    Effect.gen(function* () {
      const h = harness()
      const guard = yield* h.make
      expect(yield* guard.assignmentsIncluded(binding)).toBe(true)
      yield* TestClock.adjust("31 seconds")
      h.state.renewalFailed = true
      expect(yield* guard.assignmentsIncluded(binding)).toBe(true)
      expect(h.seen).toHaveLength(1)
    }),
  )

  it.effect("shares a pending failed read and keeps its failure for the TTL", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>()
      const arrived = yield* Deferred.make<void>()
      const h = harness(snapshot(), () =>
        Deferred.succeed(arrived, undefined).pipe(
          Effect.andThen(Deferred.await(gate)),
          Effect.as(Response.json({}, { status: 403 })),
        ),
      )
      const guard = yield* h.make
      const readers = yield* Effect.all([guard.assignmentsIncluded(binding), guard.assignmentsIncluded(binding)], {
        concurrency: "unbounded",
      }).pipe(Effect.forkChild)
      yield* Deferred.await(arrived)
      yield* Deferred.succeed(gate, undefined)
      expect(yield* Fiber.join(readers)).toEqual([false, false])
      expect(h.seen).toHaveLength(1)
      expect(yield* guard.assignmentsIncluded(binding)).toBe(false)
      expect(h.seen).toHaveLength(1)
    }),
  )

  it.effect("isolates readings by tenant and account even when course IDs are the same", () =>
    Effect.gen(function* () {
      const h = harness()
      const guard = yield* h.make
      h.state.local = h.state.renewed = { ...REQUEST, tenantSlug: "north" }
      expect(yield* guard.assignmentsIncluded(binding)).toBe(true)
      h.state.local = h.state.renewed = { ...REQUEST, tenantSlug: "south" }
      expect(yield* guard.assignmentsIncluded(binding)).toBe(true)
      h.state.local = h.state.renewed = { ...REQUEST, tenantSlug: "south", identity: "student-b" }
      expect(yield* guard.assignmentsIncluded(binding)).toBe(true)
      expect(h.seen).toHaveLength(3)
    }),
  )

  it.effect("uses the organization in the binding and sends numeric course and assistant IDs", () =>
    Effect.gen(function* () {
      const h = harness()
      const guard = yield* h.make
      expect(yield* guard.assignmentsIncluded({ courseId: "acme:main:7", assistantId: "acme:main:12" })).toBe(true)
      expect(h.seen[0].url).toBe(`${REQUEST.origin}/api/courses/7/assistant-choices`)
      expect(h.seen[0].headers).toMatchObject({
        "x-jolli-org-scope": "1",
        "x-tenant-slug": "acme",
        "x-org-slug": "main",
      })
    }),
  )
})
