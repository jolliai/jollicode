import { expect } from "bun:test"
import { LLMClient, Message } from "@opencode/ai/effect"
import { AnthropicMessages } from "@opencode/ai/protocols"
import { Auth, RequestExecutor } from "@opencode/ai/route"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Credential } from "@opencode/core/credential"
import { Database } from "@opencode/core/database/database"
import { Flag } from "@opencode/core/flag"
import { Isolation } from "@opencode/core/isolation"
import { Location } from "@opencode/core/location"
import type { JolliCodingAttempts } from "@opencode/core/plugin/jolli/coding-attempt-stop"
import { JolliCourseOwner } from "@opencode/core/plugin/jolli/course-owner"
import { JolliCourseRequest } from "@opencode/core/plugin/jolli/course-request"
import { JolliRevertQueue } from "@opencode/core/plugin/jolli/revert-queue"
import { JolliTransport } from "@opencode/core/plugin/jolli/transport"
import { Session } from "@opencode/core/session"
import { SessionAdmission } from "@opencode/core/session/admission"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionModelTransport } from "@opencode/core/session/model-transport"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionStore } from "@opencode/core/session/store"
import { Model } from "@opencode/schema/model"
import { Money } from "@opencode/schema/money"
import { SessionMessage } from "@opencode/schema/session-message"
import { Effect, Layer } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import type { CatalogSnapshot } from "../../../src/plugin/jolli/cache.js"
import type { AccountIdentity, ManagedGatewayAuth } from "../../../src/plugin/jolli/gateway-auth.js"
import { testEffect } from "../../lib/effect.js"
import { makePluginTestLayer } from "../fixture.js"

const it = testEffect(makePluginTestLayer(undefined, undefined, [Isolation.node.replace(Isolation.testLayer(true))]))

const upstream = AnthropicMessages.route
  .with({ auth: Auth.none, endpoint: { baseURL: "https://school.jolli.ai/api/v1" } })
  .model({ id: "upstream" })
const binding = { courseId: "shared:math:7", assistantId: "shared:math:8" }
const identity: AccountIdentity = {
  cacheIdentity: "fixture-account",
  generation: "fixture-generation",
  deployment: "https://auth.jolli.ai",
  tenant: "https://school.jolli.ai",
  connection: { type: "credential", id: Credential.ID.make("cred_test"), label: "Student", method: "oauth" },
  source: "stored",
}
const authenticated = {
  identity,
  request: { origin: "https://school.jolli.ai", token: "fixture-token", identity: identity.cacheIdentity },
}
const auth: ManagedGatewayAuth = {
  current: () => Effect.succeed(identity),
  request: () => Effect.succeed(authenticated),
  localRequest: () => Effect.succeed(authenticated),
  assertCurrent: () => Effect.void,
  refused: () => Effect.succeed(undefined),
}
const catalog: CatalogSnapshot = {
  courses: [
    {
      id: 7,
      name: "Math",
      code: "M",
      description: null,
      status: "published",
      requiresCoding: true,
      endsOn: null,
      viewerRole: "course-student",
      isStaff: false,
      org: { tenantSlug: "shared", orgSlug: "math" },
    },
  ],
  home: { tenantSlug: "school", orgSlug: "home" },
  assistants: {
    [binding.courseId]: [
      {
        id: 8,
        name: "Tutor",
        blurb: "",
        icon: "Sparkles",
        accent: 0,
        worksThroughProblems: true,
        answersFromMaterialsOnly: false,
        showCitations: false,
        modelId: "grant",
        allowedModelIds: ["grant"],
      },
    ],
  },
  models: [{ id: "grant", name: "upstream", protocol: "anthropic", category: null, description: null, isActive: true }],
}
const answer = [
  { type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 0 } } },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
  { type: "message_stop" },
]
  .map((event) => `data: ${JSON.stringify(event)}\n\n`)
  .join("")
const courseRequests = SessionModelRequest.Service.pipe(
  Effect.provide(SessionModelRequest.layer),
  Effect.provideService(
    SessionModelTransport.Service,
    SessionModelTransport.Service.of({
      bind: () => ({ execute: () => Effect.die("Course requests must use HTTP") }),
      close: () => Effect.void,
      closeAll: Effect.void,
    }),
  ),
)
const results = (entries: ReadonlyArray<{ revision: string; status: string }>) => ({
  "x-jolli-revert-results": encodeURIComponent(JSON.stringify(entries)),
})

it.effect("carries each undo until its own receipt, whatever the reply's status or timing", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const sessions = yield* Session.Service
    const store = yield* SessionStore.Service
    const owners = yield* JolliCourseOwner.Service
    const inbox = yield* SessionInbox.Service
    const database = yield* Database.Service
    const bus = yield* Bus.Service
    const flags = { ...(yield* Flag.Service), enabled: () => Effect.succeed(true) }
    const ref = Model.Ref.parse("jolli-anthropic/grant")
    const session = yield* sessions.create({
      location: { directory: location.directory },
      metadata: { jolli: binding },
    })

    const prompt = Effect.fnUntraced(function* (id: SessionMessage.ID) {
      yield* SessionAdmission.withOrigin(
        "interactive",
        id,
        inbox.admit({ sessionID: session.id, id, item: { type: "user", payload: { text: id }, delivery: "steer" } }),
      )
      yield* inbox.promote(session.id, "input")
    })
    const reply = Effect.fnUntraced(function* (assistantMessageID: SessionMessage.ID) {
      yield* bus.publish(SessionEvent.Step.Started, {
        sessionID: session.id,
        assistantMessageID,
        agent: Agent.ID.make("build"),
        model: ref,
        started: 0,
      })
      yield* bus.publish(SessionEvent.Step.Ended, {
        sessionID: session.id,
        assistantMessageID,
        finish: "stop",
        cost: Money.USD.zero,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      })
    })
    const revert = Effect.fnUntraced(function* (to: SessionMessage.ID) {
      yield* bus.publish(SessionEvent.RevertEvent.Staged, { sessionID: session.id, revert: { messageID: to } })
      return (yield* bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: session.id, to })).id
    })
    const queued = JolliRevertQueue.pending(database.db, session.id).pipe(
      Effect.map((markers) => markers.map((marker) => marker.revision)),
    )

    const u1 = SessionMessage.ID.make("msg_sync_u1")
    const u2 = SessionMessage.ID.make("msg_sync_u2")
    const u3 = SessionMessage.ID.make("msg_sync_u3")
    const a1 = SessionMessage.ID.make("msg_sync_a1")
    const a2 = SessionMessage.ID.make("msg_sync_a2")
    const a3 = SessionMessage.ID.make("msg_sync_a3")
    yield* prompt(u1)
    yield* reply(a1)
    yield* prompt(u2)
    yield* reply(a2)
    const first = yield* revert(u2)
    yield* prompt(u3)

    const sent: HttpClientRequest.HttpClientRequest[] = []
    let respond: (request: HttpClientRequest.HttpClientRequest) => Effect.Effect<Response, Error> = () =>
      Effect.fail(new Error("Gateway connection dropped"))
    const client = yield* LLMClient.Service.pipe(
      Effect.provide(
        LLMClient.layer.pipe(
          Layer.provide(RequestExecutor.layer),
          Layer.provide(
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                Effect.gen(function* () {
                  sent.push(request)
                  return HttpClientResponse.fromWeb(request, yield* respond(request))
                }).pipe(Effect.orDie),
              ),
            ),
          ),
        ),
        { local: true },
      ),
    )
    const attempts: JolliCodingAttempts.Attempt[] = []
    const model = {
      ...SessionRunnerModel.resolved(upstream, {
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        cost: [],
        limit: { context: 20_000, output: 4_000 },
        transport: "http",
      }),
      ref,
      http: JolliTransport.middleware(auth, identity, {
        course: (request, baseURL) =>
          JolliCourseRequest.prepare(request, baseURL, {
            database: database.db,
            identity,
            store,
            owners,
            flags,
            host: { load: () => Effect.succeed({ identity, catalog, generation: "fixture" }) },
            recordAttempt: (attempt) => Effect.sync(() => void attempts.push(attempt)),
          }),
      }),
    }
    const requests = yield* courseRequests
    const step = Effect.gen(function* () {
      const prepared = yield* requests.primary({
        session,
        model,
        execution: { id: "execution" },
        assistantMessageID: SessionMessage.ID.create(),
        agent: Agent.ID.make("build"),
        system: [],
        messages: [Message.make({ id: u3, role: "user", content: u3 })],
      })
      const exit = yield* client.generate(prepared.request, prepared.options).pipe(Effect.exit)
      const request = sent.at(-1)
      if (!request) return yield* Effect.die("Expected the course request to be sent")
      return { exit, headers: request.headers }
    })
    const queueOf = (revision: string, anchors: ReadonlyArray<{ from: string; sourceTurnId?: string }>) =>
      encodeURIComponent(JSON.stringify([{ revision, anchors }]))

    // A dropped connection gives no receipt, so the undo stays queued for the next step.
    const lost = yield* step
    expect(lost.exit._tag).toBe("Failure")
    expect(lost.headers).toMatchObject({
      "x-jolli-turn-id": u3,
      "x-jolli-revert-queue": queueOf(first, [{ from: u2 }, { from: a2, sourceTurnId: u2 }]),
      "x-jolli-reverted-from": u2,
    })
    expect(yield* queued).toEqual([first])

    // While the next step is in flight the student undoes again. Its 503 still carries a receipt, read before the
    // failure, and that receipt settles only the batch this request carried.
    yield* reply(a3)
    let second = ""
    respond = () =>
      Effect.gen(function* () {
        second = yield* revert(a3)
        return new Response("{}", {
          status: 503,
          headers: results([
            { revision: first, status: "applied" },
            { revision: second, status: "applied" },
          ]),
        })
      }).pipe(Effect.orDie)
    const late = yield* step
    expect(late.exit._tag).toBe("Failure")
    expect(late.headers["x-jolli-revert-queue"]).toBe(lost.headers["x-jolli-revert-queue"])
    expect(yield* queued).toEqual([second])

    // An older gateway's acknowledgement settles the first carried marker of a successful reply.
    respond = () =>
      Effect.succeed(
        new Response(answer, { headers: { "content-type": "text/event-stream", "x-jolli-revert-applied": "1" } }),
      )
    const legacy = yield* step
    expect(legacy.exit._tag).toBe("Success")
    expect(legacy.headers).toMatchObject({
      "x-jolli-revert-queue": queueOf(second, [{ from: a3, sourceTurnId: u3 }]),
      "x-jolli-reverted-from": a3,
    })
    expect(yield* queued).toEqual([])

    const settled = yield* step
    expect(settled.headers["x-jolli-revert-queue"]).toBeUndefined()
    expect(settled.headers["x-jolli-reverted-from"]).toBeUndefined()

    // Each step recorded the exact attempt it ran as, for an explicit Stop to report.
    expect(attempts).toHaveLength(4)
    expect(attempts.at(-1)).toEqual({
      sessionID: session.id,
      executionID: "execution",
      org: { tenantSlug: "shared", orgSlug: "math" },
      turnId: u3,
      clientAttemptId: settled.headers["x-jolli-attempt-id"],
    })
  }),
)
