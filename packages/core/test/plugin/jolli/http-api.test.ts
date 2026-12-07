import { expect } from "bun:test"
import { orgScopeHeaders } from "@opencode/jolli/org-scoped-id"
import { openerTextOf } from "@opencode/jolli/opener"
import { Model } from "@opencode/schema/model"
import { Document, Info } from "@opencode/schema/config"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Context, Effect, Layer } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { Credential } from "../../../src/credential.js"
import { Flag } from "../../../src/flag.js"
import { Git } from "../../../src/git.js"
import { KV } from "../../../src/kv.js"
import { Location } from "../../../src/location.js"
import { ManagedCredential } from "../../../src/managed-credential.js"
import { Isolation } from "../../../src/isolation.js"
import { PermissionConstraints } from "../../../src/permission/constraints.js"
import { Rpc } from "../../../src/rpc.js"
import { Session } from "../../../src/session.js"
import { SessionStore } from "../../../src/session/store.js"
import { SessionInbox } from "../../../src/session/inbox.js"
import { SessionMessage } from "../../../src/session/message.js"
import { JolliAccountMemory } from "../../../src/plugin/jolli/account-memory.js"
import { JolliApi } from "../../../src/plugin/jolli/http-api.js"
import { JolliAuth } from "../../../src/plugin/jolli/auth.js"
import { JolliHost } from "../../../src/plugin/jolli/host.js"
import { JolliCourseOwner } from "../../../src/plugin/jolli/course-owner.js"
import { JolliCourseTaskBinding } from "../../../src/plugin/jolli/course-task-binding.js"
import { JolliCourseTaskEntry } from "../../../src/plugin/jolli/course-task-entry.js"
import { JolliCredentialIdentity } from "../../../src/plugin/jolli/credential-identity.js"
import { JolliSessionOpen } from "../../../src/plugin/jolli/session-open.js"
import type { AccountIdentity } from "../../../src/plugin/jolli/gateway-auth.js"
import type { CatalogSnapshot } from "../../../src/plugin/jolli/cache.js"
import { makePluginTestLayer } from "../fixture.js"
import { testEffect } from "../../lib/effect.js"

const it = testEffect(makePluginTestLayer(undefined, undefined, [Isolation.node.replace(Isolation.testLayer(true))]))
const binding = { courseId: "shared:math:7", assistantId: "shared:math:8" }
const identity: AccountIdentity = {
  cacheIdentity: "account-a",
  generation: "generation-a",
  deployment: "https://auth.jolli.ai",
  tenant: "https://school.jolli.ai",
  source: "stored",
  connection: { type: "credential", id: Credential.ID.make("cred_fixture"), label: "A", method: "oauth" },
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
        allowedModelIds: [],
      },
    ],
  },
  models: [],
}

const fixture = Effect.gen(function* () {
  const host = yield* JolliHost.Service
  const authentication = yield* JolliAuth.Service
  const memory = Context.get(yield* Layer.build(LayerNode.compile(JolliAccountMemory.node)), JolliAccountMemory.Service)
  const state: {
    identity?: AccountIdentity
    status: number
    opener?: string
    afterSend?: () => void
    onLoad?: () => void
    failLoad?: boolean
    catalog?: CatalogSnapshot
    response?: (request: HttpClientRequest.HttpClientRequest) => Response
    refusals: number
  } = { identity, status: 201, opener: "Hello, student A", refusals: 0 }
  const requests: HttpClientRequest.HttpClientRequest[] = []
  const loads: ({ readonly fresh?: boolean } | undefined)[] = []
  const auth: JolliAuth.Interface = {
    ...authentication,
    current: () => Effect.succeed(state.identity),
    request: (scope) =>
      Effect.succeed(
        state.identity
          ? {
              identity: state.identity,
              request: {
                origin: "https://school.jolli.ai",
                token: "token",
                identity: state.identity.cacheIdentity,
                scope,
                headers: orgScopeHeaders(scope),
              },
            }
          : undefined,
      ),
    assertCurrent: (expected) =>
      state.identity?.cacheIdentity === expected.cacheIdentity
        ? Effect.void
        : Effect.fail(new Error("Account changed")),
    refused: () =>
      Effect.sync(() => {
        state.refusals++
        return undefined
      }),
  }
  const api = yield* JolliApi.Service.pipe(
    Effect.provide(JolliApi.layer, { local: true }),
    Effect.provideService(JolliAuth.Service, auth),
    Effect.provideService(JolliAccountMemory.Service, memory),
    Effect.provideService(JolliHost.Service, {
      ...host,
      load: (input) => {
        loads.push(input)
        const current = state.identity
        state.onLoad?.()
        if (state.failLoad) return Effect.fail(new Error("Gateway unavailable"))
        return Effect.succeed(
          current ? { identity: current, generation: "fixture", catalog: state.catalog ?? catalog } : undefined,
        )
      },
    }),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => {
          requests.push(request)
          state.afterSend?.()
          return HttpClientResponse.fromWeb(
            request,
            state.response?.(request) ??
              Response.json(
                state.status >= 400
                  ? { error: "refused" }
                  : {
                      publicSessionId: "fixture",
                      config: state.opener === undefined ? {} : { opener: { text: state.opener } },
                      timeline: [],
                    },
                { status: state.status },
              ),
          )
        }),
      ),
    ),
  )
  return { api, auth, state, requests, loads }
})

it.live("requires isolation before opening a course or sending any gateway request", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const store = yield* SessionStore.Service
    const data = yield* fixture.pipe(Effect.provide(Isolation.testLayer(false)))
    const id = Session.ID.create()

    expect(yield* data.api.start({ ...binding, id, location }).pipe(Effect.flip)).toMatchObject({
      _tag: "JolliApi.InvalidRequest",
      message: Isolation.restartMessage,
    })
    expect(data.loads).toEqual([])
    expect(data.requests).toEqual([])
    expect(yield* store.get(id)).toBeUndefined()
  }),
)

it.live("requires isolation before creating a course-task Session through the interactive RPC", () =>
  Effect.gen(function* () {
    const host = yield* JolliHost.Service
    const store = yield* SessionStore.Service
    const data = yield* fixture
    const tasks = yield* JolliCourseTaskEntry.Service.pipe(
      Effect.provide(JolliCourseTaskEntry.layer, { local: true }),
      Effect.provide(LayerNode.compile(Git.node)),
      Effect.provide(
        Flag.testLayer([new Document({ type: "document", info: new Info({ experimental: { jolli_session: true } }) })]),
      ),
      Effect.provideService(JolliCourseTaskBinding.Service, () => Effect.succeed(undefined)),
      Effect.provideService(PermissionConstraints.ConfirmationChannel, true),
      Effect.provideService(JolliAuth.Service, data.auth),
      Effect.provideService(JolliHost.Service, {
        ...host,
        load: () => Effect.die("Course-task start must reject before loading the gateway catalogue"),
      }),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("Course-task start must reject before sending a gateway request")),
      ),
    )
    const sessionID = Session.ID.create()

    expect(
      yield* tasks
        .start({
          ...binding,
          sessionID,
          assignmentId: "shared:math:9",
          partId: "shared:math:10",
          model: Model.Ref.parse("jolli-openai/grant#default"),
        })
        .pipe(Effect.provideService(Rpc.Interactive, true)),
    ).toEqual({ error: Isolation.restartMessage })
    expect(yield* store.get(sessionID)).toBeUndefined()
  }),
)

const openerCases = [
  { name: "missing", text: undefined, expected: undefined },
  { name: "empty", text: "", expected: undefined },
  { name: "blank", text: " \t\n ", expected: undefined },
  { name: "padded", text: " \tHello, student A\n ", expected: "Hello, student A" },
] as const

openerCases.forEach((entry) => {
  it.live(`normalizes a ${entry.name} opener across the first HTTP start, retry and state`, () =>
    Effect.gen(function* () {
      const location = yield* Location.Service
      const kv = yield* KV.Service
      const data = yield* fixture
      data.state.opener = entry.text
      const input = { ...binding, id: Session.ID.create(), location }
      expect(yield* data.api.start(input)).toMatchObject({ status: "started", opener: entry.expected !== undefined })
      expect(yield* data.api.start(input)).toMatchObject({ status: "started", opener: entry.expected !== undefined })
      expect(yield* data.api.state(input.id)).toEqual({
        opened: true,
        ...(entry.expected === undefined ? {} : { opener: entry.expected }),
      })
      expect(yield* kv.get(JolliSessionOpen.key(input.id))).toEqual(
        entry.expected === undefined ? {} : { text: entry.expected },
      )
      expect(data.requests).toHaveLength(1)
    }),
  )

  it.live(`reads a historical ${entry.name} opener KV record consistently with legacy metadata`, () =>
    Effect.gen(function* () {
      const location = yield* Location.Service
      const sessions = yield* Session.Service
      const owners = yield* JolliCourseOwner.Service
      const kv = yield* KV.Service
      const data = yield* fixture
      const historical = yield* sessions.create({ location, metadata: { jolli: binding } })
      yield* kv.set(JolliSessionOpen.key(historical.id), entry.text === undefined ? {} : { text: entry.text })
      const legacyID = Session.ID.create()
      const legacy = yield* sessions.create({
        id: legacyID,
        location,
        metadata: {
          jolli: binding,
          jolliOpener: { sessionID: legacyID, ...(entry.text === undefined ? {} : { text: entry.text }) },
        },
      })
      expect(openerTextOf(legacy)).toBe(entry.expected)
      const expected = { opened: true, ...(entry.expected === undefined ? {} : { opener: entry.expected }) }
      expect(yield* data.api.state(historical.id)).toEqual(expected)
      expect(yield* data.api.state(legacy.id)).toEqual(expected)
      yield* Effect.forEach([historical, legacy], (session) =>
        Effect.gen(function* () {
          expect(yield* owners.allows(session.id, identity, true)).toBe(true)
          expect(yield* data.api.start({ ...binding, id: session.id, location })).toMatchObject({
            status: "started",
            opener: entry.expected !== undefined,
          })
        }),
      )
      expect(data.requests).toHaveLength(0)
      expect(yield* kv.get(JolliSessionOpen.key(legacy.id))).toBeUndefined()
    }),
  )

  it.live(`normalizes a ${entry.name} course-task RPC opener before returning and saving it`, () =>
    Effect.gen(function* () {
      const flags = yield* Flag.Service
      const host = yield* JolliHost.Service
      const kv = yield* KV.Service
      const data = yield* fixture
      const tasks = yield* JolliCourseTaskEntry.Service.pipe(
        Effect.provide(JolliCourseTaskEntry.layer, { local: true }),
        Effect.provide(LayerNode.compile(Git.node)),
        Effect.provideService(JolliCourseTaskBinding.Service, () => Effect.succeed(undefined)),
        Effect.provideService(PermissionConstraints.ConfirmationChannel, true),
        Effect.provideService(Flag.Service, { ...flags, enabled: () => Effect.succeed(true) }),
        Effect.provideService(JolliAuth.Service, data.auth),
        Effect.provideService(JolliHost.Service, {
          ...host,
          load: () =>
            Effect.succeed({
              identity,
              generation: "fixture",
              catalog: {
                ...catalog,
                models: [
                  {
                    id: "grant",
                    name: "Fixture model",
                    protocol: "openai",
                    category: null,
                    description: null,
                    isActive: true,
                  },
                ],
              },
            }),
        }),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({
                  courseId: 7,
                  courseAssistantId: 8,
                  config: entry.text === undefined ? {} : { opener: { text: entry.text } },
                }),
              ),
            ),
          ),
        ),
      )
      const input = {
        ...binding,
        sessionID: Session.ID.create(),
        assignmentId: "shared:math:9",
        partId: "shared:math:10",
        model: Model.Ref.parse("jolli-openai/grant#default"),
      }
      const expected = {
        sessionID: input.sessionID,
        ...(entry.expected === undefined ? {} : { opener: entry.expected }),
      }
      expect(yield* tasks.start(input).pipe(Effect.provideService(Rpc.Interactive, true))).toEqual(expected)
      expect(yield* tasks.start(input).pipe(Effect.provideService(Rpc.Interactive, true))).toEqual(expected)
      expect(yield* data.api.state(input.sessionID)).toEqual({
        opened: true,
        ...(entry.expected === undefined ? {} : { opener: entry.expected }),
      })
      expect(yield* kv.get(JolliSessionOpen.key(input.sessionID))).toEqual(
        entry.expected === undefined ? {} : { text: entry.expected },
      )
    }),
  )
})

it.live("opens once across retries, persists opener and owner, and refuses cross-account adoption", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const owners = yield* JolliCourseOwner.Service
    const kv = yield* KV.Service
    const data = yield* fixture
    const input = { ...binding, id: Session.ID.create(), location }
    const results = yield* Effect.all([data.api.start(input), data.api.start(input)], { concurrency: "unbounded" })
    expect(results.map((result) => result.status)).toEqual(["started", "started"])
    expect(data.requests).toHaveLength(1)
    expect(yield* owners.allows(input.id, identity)).toBe(true)
    expect(yield* kv.get(JolliSessionOpen.key(input.id))).toEqual({ text: "Hello, student A" })
    expect(yield* data.api.state(input.id)).toEqual({ opened: true, opener: "Hello, student A" })
    data.state.identity = { ...identity, cacheIdentity: "account-b", generation: "generation-b" }
    expect(yield* data.api.start(input)).toEqual({ status: "refused" })
    expect(yield* owners.allows(input.id, data.state.identity, true)).toBe(false)
    expect(data.requests).toHaveLength(1)
    data.state.identity = identity
    expect((yield* data.api.start(input)).status).toBe("started")
    expect(yield* data.api.start({ ...input, assistantId: "shared:math:9" }).pipe(Effect.flip)).toBeInstanceOf(
      JolliApi.InvalidRequest,
    )
  }),
)

Array.of<string | undefined>(undefined, "A different gateway opener").forEach((opener) => {
  it.live(`claims an unowned legacy opener without replacing its text with ${String(opener)}`, () =>
    Effect.gen(function* () {
      const location = yield* Location.Service
      const sessions = yield* Session.Service
      const owners = yield* JolliCourseOwner.Service
      const kv = yield* KV.Service
      const data = yield* fixture
      data.state.opener = opener
      const id = Session.ID.create()
      const session = yield* sessions.create({
        id,
        location,
        metadata: { jolli: binding, jolliOpener: { sessionID: id, text: "Legacy opener" } },
      })
      const input = { ...binding, id, location }
      const other = { ...identity, cacheIdentity: "account-b", generation: "generation-b" }
      data.state.failLoad = true
      data.state.identity = other
      data.state.response = () => Response.json({ code: "session_not_found" }, { status: 404 })
      expect(yield* data.api.start(input)).toEqual({ status: "refused", code: "session_not_found" })
      expect(yield* kv.get(`jolli:course-owner:${id}`)).toBeUndefined()
      expect(yield* kv.get(JolliSessionOpen.key(id))).toBeUndefined()
      expect(yield* data.api.state(id)).toEqual({ opened: true, opener: "Legacy opener" })

      data.state.identity = identity
      data.state.response = undefined
      data.state.status = 200
      expect(yield* data.api.start(input)).toEqual({ status: "started", session, opener: true })
      expect(yield* owners.allows(id, identity)).toBe(true)
      expect(yield* data.api.state(id)).toEqual({ opened: true, opener: "Legacy opener" })
      expect(yield* kv.get(JolliSessionOpen.key(id))).toBeUndefined()
      expect(yield* data.api.start(input)).toEqual({ status: "started", session, opener: true })
      expect(data.requests).toHaveLength(2)
      expect(data.loads).toEqual([])
      data.state.identity = other
      expect(yield* data.api.start(input)).toEqual({ status: "refused" })
      expect(yield* owners.allows(id, other)).toBe(false)
      expect(data.requests).toHaveLength(2)
    }),
  )
})

it.live("migrates an opened legacy Session after its assistant closes without repeating new admission", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const sessions = yield* Session.Service
    const owners = yield* JolliCourseOwner.Service
    const kv = yield* KV.Service
    const data = yield* fixture
    const id = Session.ID.create()
    yield* sessions.create({ id, location, metadata: { jolli: binding, jolliOpener: { sessionID: id } } })
    data.state.catalog = {
      ...catalog,
      assistants: {
        [binding.courseId]: catalog.assistants[binding.courseId].map((assistant) => ({
          ...assistant,
          endsAt: "1970-01-01T00:00:00.000Z",
        })),
      },
    }
    data.state.status = 200
    expect((yield* data.api.start({ ...binding, id, location })).status).toBe("started")
    expect(yield* owners.allows(id, identity)).toBe(true)
    expect(yield* data.api.state(id)).toEqual({ opened: true })
    expect(yield* kv.get(JolliSessionOpen.key(id))).toBeUndefined()
    expect(data.loads).toEqual([])
    expect(data.requests).toHaveLength(1)
    expect(yield* data.api.start({ ...binding, location })).toEqual({ status: "refused", code: "assistant_closed" })
    expect(data.requests).toHaveLength(1)
  }),
)

it.live("does not claim a legacy opener if the account changes during gateway confirmation", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const sessions = yield* Session.Service
    const kv = yield* KV.Service
    const data = yield* fixture
    const id = Session.ID.create()
    yield* sessions.create({
      id,
      location,
      metadata: { jolli: binding, jolliOpener: { sessionID: id, text: "Legacy opener" } },
    })
    data.state.afterSend = () => {
      data.state.identity = { ...identity, cacheIdentity: "account-b", generation: "generation-b" }
    }
    expect(yield* data.api.start({ ...binding, id, location })).toEqual({ status: "unreachable" })
    expect(data.requests).toHaveLength(1)
    expect(yield* kv.get(`jolli:course-owner:${id}`)).toBeUndefined()
    expect(yield* kv.get(JolliSessionOpen.key(id))).toBeUndefined()
    expect(yield* data.api.state(id)).toEqual({ opened: true, opener: "Legacy opener" })
  }),
)

it.live("metadata updates preserve bindings and cannot attach one after messages or a remote open", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const sessions = yield* Session.Service
    const store = yield* SessionStore.Service
    const inbox = yield* SessionInbox.Service
    const kv = yield* KV.Service
    const ordinary = yield* sessions.create({ location })
    yield* inbox.admit({
      sessionID: ordinary.id,
      id: SessionMessage.ID.create(),
      item: { type: "user", payload: { text: "An ordinary conversation" }, delivery: "steer" },
    })
    yield* inbox.promote(ordinary.id, "input")
    expect(
      yield* sessions
        .setMetadata({ sessionID: ordinary.id, metadata: { jolli: binding, label: "retained" } })
        .pipe(Effect.flip),
    ).toBeInstanceOf(Session.MetadataConflictError)
    expect((yield* store.get(ordinary.id))?.metadata).toBeUndefined()
    const opened = yield* sessions.create({ location })
    yield* JolliSessionOpen.write(kv, opened.id)
    expect(
      yield* sessions
        .setMetadata({ sessionID: opened.id, metadata: { jolli: binding, label: "opened" } })
        .pipe(Effect.flip),
    ).toBeInstanceOf(Session.MetadataConflictError)
    expect((yield* store.get(opened.id))?.metadata).toBeUndefined()
    const bound = yield* sessions.create({ location, metadata: { jolli: binding } })
    yield* sessions.setMetadata({
      sessionID: bound.id,
      metadata: { jolli: { ...binding, assistantId: "shared:math:99" } },
    })
    expect((yield* store.get(bound.id))?.metadata?.jolli).toEqual(binding)
    yield* sessions.setMetadata({ sessionID: bound.id, metadata: {} })
    expect((yield* store.get(bound.id))?.metadata?.jolli).toEqual(binding)
    const data = yield* fixture
    expect(yield* data.api.start({ ...binding, id: ordinary.id, location }).pipe(Effect.flip)).toBeInstanceOf(
      JolliApi.InvalidRequest,
    )
    const child = yield* sessions.create({ parentID: bound.id })
    expect(yield* data.api.start({ ...binding, id: child.id, location }).pipe(Effect.flip)).toBeInstanceOf(
      JolliApi.InvalidRequest,
    )
    expect(data.requests).toHaveLength(0)
  }),
)

it.live("deleting a Session clears its opener before the same ID can be opened again", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const sessions = yield* Session.Service
    const kv = yield* KV.Service
    const data = yield* fixture
    const input = { ...binding, id: Session.ID.create(), location }
    expect((yield* data.api.start(input)).status).toBe("started")
    yield* sessions.remove(input.id)
    expect(yield* kv.get(JolliSessionOpen.key(input.id))).toBeUndefined()
    yield* sessions.create({ id: input.id, location, metadata: { jolli: binding } })
    expect(yield* data.api.state(input.id)).toEqual({ opened: false })
    data.state.opener = "A new opening"
    expect((yield* data.api.start(input)).status).toBe("started")
    expect(yield* data.api.state(input.id)).toEqual({ opened: true, opener: "A new opening" })
    expect(data.requests).toHaveLength(2)
  }),
)

it.live("shares use the bound org, keep readers when roster fails, and reconcile 401 once", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const sessions = yield* Session.Service
    const data = yield* fixture
    const session = yield* sessions.create({ location, metadata: { jolli: binding } })
    const visibility = {
      courseId: 7,
      courseCode: "M",
      mayControl: true,
      shares: [{ subjectIsClass: true, classSize: 12, access: "view" }],
    }
    data.state.response = (request) =>
      request.url.endsWith("/members")
        ? Response.json({ error: "Unavailable" }, { status: 503 })
        : Response.json(
            request.method !== "GET" || request.url.endsWith("/shares")
              ? visibility
              : { publicSessionId: session.id, timeline: [], visibility },
          )
    const read = yield* data.api.share({ sessionID: session.id, operation: "get" })
    expect(read.status).toBe("ok")
    expect(read.courseId).toBe(binding.courseId)
    expect(read.readers).toEqual([{ kind: "class", classSize: 12, access: "view" }])
    expect(read.roster).toBe("unavailable")
    expect(data.requests.every((request) => request.headers["x-org-slug"] === "math")).toBe(true)
    expect((yield* data.api.share({ sessionID: session.id, operation: "add", subject: "everyone" })).status).toBe("ok")
    const sent = data.requests.at(-1)
    expect(sent?.method).toBe("POST")
    expect(sent?.body._tag === "Uint8Array" && JSON.parse(new TextDecoder().decode(sent.body.body))).toEqual({
      subjectUserId: "everyone",
      access: "view",
    })
    expect((yield* data.api.share({ sessionID: session.id, operation: "remove", subject: "everyone" })).status).toBe(
      "ok",
    )
    expect(data.requests.at(-1)?.method).toBe("DELETE")
    data.state.response = () => Response.json({ error: "Unauthorized" }, { status: 401 })
    expect((yield* data.api.share({ sessionID: session.id, operation: "readers" })).status).toBe("unreachable")
    expect(data.state.refusals).toBe(1)
    data.state.response = () => Response.json({ error: "Missing" }, { status: 404 })
    expect((yield* data.api.share({ sessionID: session.id, operation: "readers" })).status).toBe("unsynced")
  }),
)

it.live("catalog identity labels survive an outage but are discarded when the account changes during loading", () =>
  Effect.gen(function* () {
    const managed = yield* ManagedCredential.Service
    const auth = yield* JolliAuth.Service
    const token = `e30.${Buffer.from(JSON.stringify({ name: "学生 A", email: "a@example.com" })).toString("base64url")}.signature`
    yield* managed.preflight(JolliCredentialIdentity.integrationID)
    const ticket = yield* managed.begin(JolliCredentialIdentity.integrationID, "api-fixture")
    if (!ticket) return yield* Effect.die("Expected login ticket")
    yield* managed.oauth(
      JolliCredentialIdentity.integrationID,
      ticket,
      JolliCredentialIdentity.fromExchange(
        { token, subject: "student-a", email: "a@example.com", baseUrl: "https://school.jolli.ai" },
        "https://auth.jolli.ai",
        0,
      ),
    )
    const data = yield* fixture
    data.state.identity = yield* auth.current()
    const loaded = yield* data.api.catalog()
    expect(loaded.viewer?.name).toBe("学生 A")
    expect(loaded.account).toBe("student-a")
    data.state.failLoad = true
    const offline = yield* data.api.catalog()
    expect(offline.status).toBe("unreachable")
    expect(offline.viewer?.name).toBe("学生 A")
    expect(offline.account).toBe("student-a")
    data.state.failLoad = false
    data.state.onLoad = () => {
      data.state.identity = { ...identity, cacheIdentity: "account-b" }
    }
    expect(yield* data.api.catalog()).toEqual({ status: "unreachable", courses: [], assistants: [], modelTiers: {} })
    data.state.identity = undefined
    expect(yield* data.api.catalog()).toEqual({ status: "unreachable", courses: [], assistants: [], modelTiers: {} })
  }),
)

it.live("recovers an empty bound Session without a record, persists no-opener records, and reads legacy metadata", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const sessions = yield* Session.Service
    const kv = yield* KV.Service
    const data = yield* fixture
    data.state.opener = undefined
    const existing = yield* sessions.create({ location, metadata: { jolli: binding } })
    expect(yield* data.api.state(existing.id)).toEqual({ opened: false })
    expect((yield* data.api.start({ ...binding, id: existing.id, location })).status).toBe("started")
    expect(yield* data.api.state(existing.id)).toEqual({ opened: true })
    expect(yield* kv.get(JolliSessionOpen.key(existing.id))).toEqual({})
    const id = Session.ID.create()
    yield* sessions.create({
      id,
      location,
      metadata: { jolli: binding, jolliOpener: { sessionID: id, text: "Legacy opener" } },
    })
    expect(yield* data.api.state(id)).toEqual({ opened: true, opener: "Legacy opener" })
    expect(yield* kv.get(JolliSessionOpen.key(id))).toBeUndefined()
  }),
)

it.live("gateway failures preserve retry IDs and account changes prevent local creation", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const store = yield* SessionStore.Service
    const data = yield* fixture
    const input = { ...binding, id: Session.ID.create(), location }
    data.state.status = 503
    expect(yield* data.api.start(input)).toEqual({ status: "unreachable" })
    expect(yield* store.get(input.id)).toBeUndefined()
    data.state.status = 201
    data.state.afterSend = () => {
      data.state.identity = undefined
    }
    expect(yield* data.api.start(input)).toEqual({ status: "unreachable" })
    expect(yield* store.get(input.id)).toBeUndefined()
  }),
)

it.live("passes force-refresh through the directory boundary and rejects ordinary shares without sending", () =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const sessions = yield* Session.Service
    const data = yield* fixture
    expect((yield* data.api.catalog()).status).toBe("ok")
    expect((yield* data.api.catalog({ fresh: true })).status).toBe("ok")
    expect(data.loads).toEqual([undefined, { fresh: true }])
    const session = yield* sessions.create({ location })
    expect((yield* data.api.share({ sessionID: session.id, operation: "get" })).status).toBe("refused")
    expect((yield* data.api.share({ sessionID: session.id, operation: "add", subject: 0 })).refusal).toBe("unknown")
    expect(data.requests).toHaveLength(0)
  }),
)
