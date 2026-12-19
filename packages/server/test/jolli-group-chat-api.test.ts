import path from "node:path"
import { expect } from "bun:test"
import { OpenCode } from "@opencode/client"
import { Bus } from "@opencode/core/bus"
import { JolliAuth } from "@opencode/core/plugin/jolli/auth"
import { JolliHost } from "@opencode/core/plugin/jolli/host"
import { JolliGroupChatApi } from "@opencode/core/plugin/jolli/group-chat-api"
import { JolliGroupChatCache } from "@opencode/core/plugin/jolli/group-chat-cache"
import { JolliGroupChatFeed } from "@opencode/core/plugin/jolli/group-chat-feed"
import type { CatalogSnapshot } from "@opencode/core/plugin/jolli/cache"
import { Context, Deferred, Effect, Exit, Fiber, Layer, Schema, Scope, Stream } from "effect"
import { id, layer, make, org, until } from "../../core/test/fixture/jolli-group-feed"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { testEffect } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const it = testEffect(layer)
const authorization = `Basic ${btoa("jolli:secret")}`
const group = {
  ownerId: 1,
  participants: [{ userId: 1, name: "Student", role: "staff", creator: true }],
  formerPeople: [],
  aliases: [],
  mentionable: [],
  turns: [],
  composerTargetAssistantId: null,
}
const opened = { access: "owner", detail: { title: "Study group", spaceId: 7, kind: "group", group, timeline: [] } }
const catalog: CatalogSnapshot = {
  fetchedAt: 0,
  home: org,
  courses: [
    {
      id: 7,
      code: "MATH",
      name: "Math",
      description: null,
      status: "published",
      requiresCoding: true,
      endsOn: null,
      viewerRole: "course-student",
      isStaff: false,
      org,
    },
  ],
  assistants: {},
  models: [],
}

const isTask = Schema.is(Schema.Struct({ assignmentId: Schema.Number, partId: Schema.Number }))
const isCard = Schema.is(Schema.Struct({ clientRequestId: Schema.String, sharedSessionId: Schema.String }))

const fixture = Effect.fn(function* (setup: { readonly cachedOnly?: boolean } = {}) {
  const account = yield* make()
  const bus = yield* Bus.Service
  const directory = (yield* tmpdirScoped("jolli-group-api-")).path
  const channels = new Map<string, Set<ReadableStreamDefaultController<Uint8Array>>>()
  const loadStarted = yield* Deferred.make<void>()
  const loadReleased = yield* Deferred.make<void>()
  const state = {
    unavailable: false,
    homeUnavailable: false,
    cachedFailure: false,
    revoked: false,
    active: 0,
    loads: 0,
    loadStopped: 0,
    loadFailure: false,
    notificationFailures: 0,
    feed: undefined as JolliGroupChatFeed.Interface | undefined,
    host: undefined as JolliHost.Service["Service"] | undefined,
    snapshot: undefined as JolliHost.Snapshot | undefined,
    refreshed: undefined as JolliHost.Snapshot | undefined,
    hold: undefined as Promise<Response> | undefined,
    arrived: Promise.withResolvers<void>(),
    requests: [] as { method: string; path: string; org: string | null; body: unknown }[],
    /** Task chats the gateway made, by assignment and task: it makes one the first time a member opens it. */
    taskChats: new Map<string, string>(),
    /** Cards posted to chat-1, by the request id they were posted with. */
    cards: new Map<string, number>(),
  }
  const gateway = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        idleTimeout: 0,
        async fetch(request) {
          const url = new URL(request.url)
          const route = url.pathname
          state.requests.push({
            method: request.method,
            path: route,
            org: request.headers.get("x-org-slug"),
            body: request.headers.get("content-type")?.includes("application/json") ? await request.json() : null,
          })
          if (route === "/api/me/courses")
            return state.homeUnavailable
              ? Response.json({}, { status: 503 })
              : Response.json({ home: org, courses: [{ id: 7, org }] })
          if (route === "/api/auth/session-config")
            return Response.json({ groupChatsEnabled: true, voice: { input: true, readAloud: true } })
          if (route === "/api/profile") return Response.json({ userId: 1 })
          if (route === "/api/mercure/config") return Response.json({ enabled: false })
          if (route.endsWith("/turn-baseline")) return Response.json({ running: false })
          if (route.endsWith("/stream")) {
            const peers = channels.get(route) ?? new Set<ReadableStreamDefaultController<Uint8Array>>()
            channels.set(route, peers)
            const attached: { current?: ReadableStreamDefaultController<Uint8Array> } = {}
            return new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  attached.current = controller
                  peers.add(controller)
                  state.active++
                  controller.enqueue(new TextEncoder().encode('data: {"type":"connected"}\n\n'))
                },
                cancel() {
                  if (attached.current && peers.delete(attached.current)) state.active--
                },
              }),
              { headers: { "content-type": "text/event-stream" } },
            )
          }
          if (route === "/api/me/agent-convos")
            return state.unavailable
              ? Response.json({}, { status: 503 })
              : Response.json({
                  convos: [
                    {
                      id: "chat-1",
                      kind: "group",
                      title: "Study group",
                      courseSpaceId: 7,
                      updatedAt: "2026-12-04T00:00:00Z",
                      org,
                      ownership: "owned",
                    },
                  ],
                  unavailable: [],
                })
          if (route === "/api/courses/7/group-chats/task-chat" && request.method === "POST") {
            const body = state.requests.at(-1)?.body
            // Only a member of a group in the assignment's set is told the chat; anyone else, in any org, is not.
            if (request.headers.get("x-org-slug") === "other" || !isTask(body) || body.assignmentId !== 40)
              return Response.json({ error: "Not found" }, { status: 404 })
            const key = `${body.assignmentId}:${body.partId}`
            const chat = state.taskChats.get(key) ?? `task-chat-${state.taskChats.size + 1}`
            state.taskChats.set(key, chat)
            return Response.json({ publicSessionId: chat })
          }
          if (route === "/api/agent/convos/ses_abc/open")
            return state.unavailable
              ? Response.json({}, { status: 503 })
              : Response.json({
                  access: "reader",
                  transcript: {
                    title: "Linked list",
                    owner: { name: "Ana" },
                    frozenAt: "2026-12-07T15:00:00.000Z",
                    createdAt: "t0",
                    timeline: [
                      { kind: "message", id: 1, seq: 1, role: "user", content: "Reverse it", timestamp: "t1" },
                    ],
                  },
                })
          if (route === "/api/agent/convos/ses_gone/open")
            return Response.json(
              { code: "conversation_access_revoked", error: "conversation_access_revoked" },
              { status: 404 },
            )
          if (route === "/api/agent/convos/chat-1/messages" && request.method === "POST") {
            const body = state.requests.at(-1)?.body
            // The gateway's idempotency: a retry with the same request id answers the card it already made.
            if (isCard(body)) {
              const message = state.cards.get(body.clientRequestId) ?? 100 + state.cards.size
              state.cards.set(body.clientRequestId, message)
              return Response.json({ messageId: message })
            }
          }
          if (route === "/api/agent/convos/chat-1/cards/56/withdraw")
            return Response.json({ code: "card_not_withdrawable", error: "The chat is locked." }, { status: 409 })
          if (route.endsWith("/open")) {
            if (state.hold) {
              state.arrived.resolve()
              return state.hold
            }
            if (state.revoked) return Response.json({ code: "conversation_access_revoked" }, { status: 404 })
            return state.unavailable ? Response.json({}, { status: 503 }) : Response.json(opened)
          }
          if (route === "/api/courses/7/group-chats" && request.method === "POST")
            return Response.json({ publicSessionId: "new-group" })
          if (route === "/api/courses/7/group-chats/people") return Response.json(group.participants)
          if (route === "/api/courses/7/readings") return Response.json({ readings: [] })
          if (route === "/api/courses/7/materials/8/view") return Response.json({ title: "Reference material" })
          if (route === "/api/spaces/7/members") return Response.json({ members: group.participants })
          if (route === "/api/courses/7/groups") return Response.json({ groups: [] })
          if (route === "/api/attachments/10") return Response.json({ id: 10, index: { status: "ready" } })
          if (route.startsWith("/api/agent/convos/chat-1")) return Response.json({ success: true })
          return Response.json({ error: "Unknown fixture route" }, { status: 404 })
        },
      }),
    ),
    (server) => Effect.promise(() => server.stop(true)),
  )
  const auth: JolliAuth.Interface = {
    ...account.auth,
    request: (scope) =>
      account.auth.request().pipe(
        Effect.map(
          (snapshot) =>
            snapshot && {
              ...snapshot,
              request: { ...snapshot.request, origin: gateway.url.origin, ...(scope ? { scope } : {}) },
            },
        ),
      ),
  }
  const server = yield* ServerFetch.makeWithContext(
    {
      password: "secret",
      app: { channel: "dev", version: "test" },
      database: { path: path.join(directory, "server.db") },
      config: {
        directory,
        project: false,
        claude: false,
        content: JSON.stringify({ experimental: { jolli_login: true, jolli_session: true, jolli_group_chat: true } }),
      },
      models: { fetch: false },
      fs: { filewatcher: false },
    },
    {
      overrides: [
        JolliAuth.node.replace(Layer.succeed(JolliAuth.Service, auth)),
        Bus.node.replace(Layer.succeed(Bus.Service, bus)),
        ...(setup.cachedOnly
          ? [
              JolliGroupChatFeed.node.replace(
                JolliGroupChatFeed.node.mapLayer((base) =>
                  Layer.effect(
                    JolliGroupChatFeed.Service,
                    Effect.gen(function* () {
                      const feed = yield* JolliGroupChatFeed.Service
                      state.feed = {
                        ...feed,
                        refreshList: (identity) =>
                          Effect.suspend(() => {
                            if (!state.notificationFailures) return feed.refreshList(identity)
                            state.notificationFailures--
                            return Effect.fail(new Error("Cannot verify catalogue notification identity"))
                          }),
                      }
                      return state.feed
                    }),
                  ).pipe(Layer.provide(base)),
                ),
              ),
              JolliGroupChatCache.node.replace(Layer.succeed(JolliGroupChatCache.Service, account.cache)),
              JolliHost.node.replace(
                JolliHost.node.mapLayer((base) =>
                  Layer.effect(
                    JolliHost.Service,
                    Effect.gen(function* () {
                      const host = yield* JolliHost.Service
                      state.host = {
                        ...host,
                        cached: () =>
                          Effect.suspend(() => {
                            if (!state.cachedFailure) return Effect.succeed(state.snapshot)
                            state.cachedFailure = false
                            return Effect.fail(new Error("Catalogue cache cannot be read"))
                          }),
                        load: () =>
                          Effect.gen(function* () {
                            state.loads++
                            yield* Deferred.succeed(loadStarted, undefined)
                            yield* Deferred.await(loadReleased)
                            if (state.loadFailure) return yield* Effect.fail(new Error("Catalogue unavailable"))
                            state.snapshot = state.refreshed ?? state.snapshot
                            return state.snapshot
                          }).pipe(Effect.ensuring(Effect.sync(() => state.loadStopped++))),
                      }
                      return state.host
                    }),
                  ).pipe(Layer.provide(base)),
                ),
              ),
            ]
          : []),
      ],
    },
  )
  const options = {
    baseUrl: "http://opencode.local",
    headers: { authorization },
    fetch: Object.assign(
      (input: string | URL | Request, init?: RequestInit) => server.handler(new Request(input, init)),
      { preconnect: fetch.preconnect },
    ),
  }
  return {
    account,
    auth,
    state,
    origin: gateway.url.origin,
    loadStarted,
    loadReleased,
    client: OpenCode.make(options),
    observer: OpenCode.make(options),
    server,
    groups: Context.get(server.context, JolliGroupChatApi.Service),
    get feed() {
      if (!state.feed) throw new Error("Expected cached catalogue fixture")
      return state.feed
    },
    get host() {
      if (!state.host) throw new Error("Expected cached catalogue fixture")
      return state.host
    },
    directory,
    push: (frame: object) =>
      channels
        .get("/api/agent/convos/chat-1/stream")
        ?.forEach((controller) => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`))),
  }
})

it.live("lists chats from cached catalogue metadata without waiting for an unfinished refresh", () =>
  Effect.gen(function* () {
    const api = yield* fixture({ cachedOnly: true })
    const identity = yield* api.account.auth.current()
    if (!identity) return yield* Effect.die("Expected signed-in fixture")
    api.state.snapshot = { identity, generation: "cached", catalog }
    // HTTP flag resolution starts Location plugins, whose independent catalogue refresh is allowed.
    const groups = api.groups
    const list = () => groups.list().pipe(Effect.timeout("2 seconds"))
    expect(yield* groups.get(id)).toMatchObject({ status: "ok", source: "server" })
    expect(yield* list()).toMatchObject({ status: "ok", complete: true, chats: [{ id, courseId: "7" }] })
    api.state.unavailable = true
    expect(yield* list()).toMatchObject({
      status: "ok",
      source: "cache",
      chats: [{ id, courseId: "7", courseCode: "MATH" }],
    })
    expect(api.state.loads).toBe(1)
  }),
)

it.live("restores a missing catalogue in the background and notifies subscribers only for changed list metadata", () =>
  Effect.gen(function* () {
    const api = yield* fixture({ cachedOnly: true })
    const identity = yield* api.account.auth.current()
    if (!identity) return yield* Effect.die("Expected signed-in fixture")
    const feed = api.feed
    const events: string[] = []
    yield* feed.eventsFor("catalogue").pipe(
      Stream.runForEach((event) => Effect.sync(() => events.push(event.type))),
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* feed.connect("catalogue")
    const results = yield* Effect.all([api.groups.list(), api.groups.list()], { concurrency: "unbounded" })
    expect(results.every((result) => result.status === "ok" && result.complete === false)).toBe(true)
    expect(api.state.loads).toBe(1)
    api.state.refreshed = { identity, generation: "loaded", catalog }
    yield* Deferred.succeed(api.loadReleased, undefined)
    yield* Effect.promise(() => until(() => events.includes("jolli.groupChat.listChanged")))
    expect(yield* api.groups.list()).toMatchObject({
      status: "ok",
      complete: true,
      chats: [{ id, courseId: "7" }],
    })
    yield* Effect.promise(() => until(() => api.state.loadStopped === 2))
    expect(events.filter((event) => event === "jolli.groupChat.listChanged")).toHaveLength(1)
  }),
)

it.live("does not announce a failed catalogue refresh or a result for a replaced credential", () =>
  Effect.gen(function* () {
    const api = yield* fixture({ cachedOnly: true })
    const identity = yield* api.account.auth.current()
    if (!identity) return yield* Effect.die("Expected signed-in fixture")
    const feed = api.feed
    const events: string[] = []
    yield* feed.events.pipe(
      Stream.runForEach((event) => Effect.sync(() => events.push(event.type))),
      Effect.forkScoped({ startImmediately: true }),
    )
    expect((yield* api.groups.list()).status).toBe("ok")
    expect(api.state.loads).toBe(1)
    api.state.loadFailure = true
    yield* Deferred.succeed(api.loadReleased, undefined)
    yield* Effect.promise(() => until(() => api.state.loadStopped === 1))
    expect(events).not.toContain("jolli.groupChat.listChanged")
    api.state.loadFailure = false
    api.state.refreshed = { identity, generation: "old-account", catalog }
    yield* api.account.login("student", "replacement-token")
    expect((yield* api.groups.list()).status).toBe("ok")
    yield* Effect.promise(() => until(() => api.state.loadStopped === 2))
    expect(events).not.toContain("jolli.groupChat.listChanged")
  }),
)

it.live("announces changed course metadata but ignores refresh timestamps and repeated cache read failures", () =>
  Effect.gen(function* () {
    const api = yield* fixture({ cachedOnly: true })
    const identity = yield* api.account.auth.current()
    if (!identity) return yield* Effect.die("Expected signed-in fixture")
    api.state.snapshot = { identity, generation: "cached", catalog }
    api.state.refreshed = { identity, generation: "loaded", catalog: { ...catalog, fetchedAt: 1 } }
    const events: string[] = []
    yield* api.feed.events.pipe(
      Stream.runForEach((event) => Effect.sync(() => events.push(event.type))),
      Effect.forkScoped({ startImmediately: true }),
    )
    expect((yield* api.groups.list()).status).toBe("ok")
    yield* Deferred.succeed(api.loadReleased, undefined)
    yield* Effect.promise(() => until(() => api.state.loadStopped === 1))
    expect(events).not.toContain("jolli.groupChat.listChanged")
    api.state.refreshed = {
      identity,
      generation: "updated",
      catalog: { ...catalog, courses: catalog.courses.map((course) => ({ ...course, code: "UPDATED" })) },
    }
    expect((yield* api.groups.list()).status).toBe("ok")
    yield* Effect.promise(() => until(() => events.includes("jolli.groupChat.listChanged")))
    api.state.cachedFailure = true
    expect((yield* api.groups.list()).status).toBe("ok")
    yield* Effect.promise(() => until(() => api.state.loadStopped === 3))
    expect(events.filter((event) => event === "jolli.groupChat.listChanged")).toHaveLength(1)
  }),
)

it.live("discards an old account's catalogue refresh when the account changes while loading", () =>
  Effect.gen(function* () {
    const api = yield* fixture({ cachedOnly: true })
    const identity = yield* api.account.auth.current()
    if (!identity) return yield* Effect.die("Expected signed-in fixture")
    const events: string[] = []
    yield* api.feed.events.pipe(
      Stream.runForEach((event) => Effect.sync(() => events.push(event.type))),
      Effect.forkScoped({ startImmediately: true }),
    )
    expect((yield* api.groups.list()).status).toBe("ok")
    expect(api.state.loads).toBe(1)
    yield* api.account.login("other-student", "other-token")
    api.state.refreshed = { identity, generation: "superseded", catalog }
    yield* Deferred.succeed(api.loadReleased, undefined)
    yield* Effect.promise(() => until(() => api.state.loadStopped === 1))
    expect(events).not.toContain("jolli.groupChat.listChanged")
  }),
)

it.live("can announce a loaded catalogue on a later list when the first notification fails", () =>
  Effect.gen(function* () {
    const api = yield* fixture({ cachedOnly: true })
    const identity = yield* api.account.auth.current()
    if (!identity) return yield* Effect.die("Expected signed-in fixture")
    const events: string[] = []
    yield* api.feed.events.pipe(
      Stream.runForEach((event) => Effect.sync(() => events.push(event.type))),
      Effect.forkScoped({ startImmediately: true }),
    )
    api.state.notificationFailures = 1
    api.state.refreshed = { identity, generation: "loaded", catalog }
    expect((yield* api.groups.list()).status).toBe("ok")
    yield* Deferred.succeed(api.loadReleased, undefined)
    yield* Effect.promise(() => until(() => api.state.notificationFailures === 0))
    expect(events).not.toContain("jolli.groupChat.listChanged")
    expect((yield* api.groups.list()).status).toBe("ok")
    yield* Effect.promise(() => until(() => events.includes("jolli.groupChat.listChanged")))
    expect(events.filter((event) => event === "jolli.groupChat.listChanged")).toHaveLength(1)
  }),
)

it.live("owns an unfinished catalogue refresh in the API service scope", () =>
  Effect.gen(function* () {
    const api = yield* fixture({ cachedOnly: true })
    const scope = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
    const groups = yield* JolliGroupChatApi.make().pipe(
      Effect.provideService(JolliGroupChatFeed.Service, api.feed),
      Effect.provideService(JolliGroupChatCache.Service, api.account.cache),
      Effect.provideService(JolliAuth.Service, api.auth),
      Effect.provideService(JolliHost.Service, api.host),
      Scope.provide(scope),
    )
    expect((yield* groups.list()).status).toBe("ok")
    expect(api.state.loads).toBe(1)
    yield* Scope.close(scope, Exit.void)
    expect(api.state.loadStopped).toBe(1)
  }),
)

it.live("opens an authorized chat after a transient catalogue cache read failure", () =>
  Effect.gen(function* () {
    const api = yield* fixture({ cachedOnly: true })
    api.state.cachedFailure = true
    expect(yield* api.groups.get(id)).toMatchObject({
      status: "ok",
      source: "server",
      chat: { id, courseId: "school:course:7" },
    })
  }),
)

it.live("keeps a canonical offline copy while home is unknown and refreshes it after home recovers", () =>
  Effect.gen(function* () {
    const api = yield* fixture({ cachedOnly: true })
    const identity = yield* api.account.auth.current()
    if (!identity) return yield* Effect.die("Expected signed-in fixture")
    const cache = api.account.cache
    yield* Effect.promise(() =>
      cache.put(
        identity.cacheIdentity,
        {
          id,
          viewerId: 1,
          title: "Confirmed offline chat",
          courseId: "7",
          access: "owner",
          processing: false,
          group,
          messages: [],
        },
        cache.version(identity.cacheIdentity, id),
      ),
    )
    api.state.homeUnavailable = true
    expect(yield* api.groups.get(id)).toMatchObject({
      status: "ok",
      source: "server",
      chat: { courseId: "school:course:7", title: "Study group" },
    })
    expect(yield* Effect.promise(() => cache.get(identity.cacheIdentity, id))).toMatchObject({
      chat: { courseId: "7", title: "Confirmed offline chat" },
    })
    api.state.unavailable = true
    expect(yield* api.groups.get(id)).toMatchObject({
      status: "ok",
      source: "cache",
      chat: { courseId: "7", title: "Confirmed offline chat" },
    })
    api.state.unavailable = false
    api.state.homeUnavailable = false
    expect(yield* api.groups.get(id)).toMatchObject({
      status: "ok",
      source: "server",
      chat: { courseId: "7", title: "Study group" },
    })
    api.state.unavailable = true
    expect(yield* api.groups.get(id)).toMatchObject({
      status: "ok",
      source: "cache",
      chat: { courseId: "7", title: "Study group" },
    })
  }),
)

it.live("ignores the previous account's catalogue and offline chats after an account switch", () =>
  Effect.gen(function* () {
    const api = yield* fixture({ cachedOnly: true })
    const identity = yield* api.account.auth.current()
    if (!identity) return yield* Effect.die("Expected signed-in fixture")
    api.state.snapshot = { identity, generation: "old-account", catalog }
    const groups = api.groups
    const list = () => groups.list().pipe(Effect.timeout("2 seconds"))
    const initial = yield* groups.get(id)
    yield* api.account.login("different-student", "different-token")
    // Keep returning the old snapshot to exercise the caller's account boundary independently of the host cache.
    expect(yield* list()).toMatchObject({ status: "ok", complete: false, chats: [{ id }] })
    api.state.unavailable = true
    const empty = yield* list()
    expect(empty).toMatchObject({ status: "ok", source: "cache", chats: [] })
    expect(empty.owner).not.toBe(initial.owner)
    api.state.unavailable = false
    const current = yield* groups.get(id)
    expect(current.owner).not.toBe(initial.owner)
    api.state.unavailable = true
    expect(yield* list()).toMatchObject({
      status: "ok",
      source: "cache",
      owner: current.owner,
      chats: [{ id, courseCode: "" }],
    })
    expect(api.state.loads).toBe(1)
  }),
)

it.live("dispatches generated JSON APIs to scoped group-chat resources and actions", () =>
  Effect.gen(function* () {
    const api = yield* fixture()
    const client = api.client.experimental.jolli
    yield* Effect.promise(async () => {
      expect(await client.groupChat.list()).toMatchObject({
        status: "ok",
        chats: [{ id, title: "Study group" }],
        enabledCourseIds: ["7"],
      })
      expect(await client.groupChat.get({ chatID: id })).toMatchObject({
        status: "ok",
        chat: { id, viewerId: 1, courseId: "7" },
        source: "server",
      })
      expect(await client.groupChat.create({ courseId: "7", participantIds: [1], title: "New" })).toEqual({
        status: "ok",
        createdId: "school:course:new-group",
      })
      expect(await client.groupChat.people({ courseId: "7" })).toMatchObject({
        status: "ok",
        people: group.participants,
      })
      await client.groupChat.cancel({ chatID: id })
      await client.groupChat.rename({ chatID: id, title: "Renamed" })
      await client.groupChat.addPeople({ chatID: id, userIds: [2] })
      await client.groupChat.removePerson({ chatID: id, userId: "2" })
      await client.groupChat.read({ chatID: id, seq: 3 })
      await client.groupChat.target({ chatID: id })
      expect(await client.groupChat.features({ chatID: id })).toMatchObject({
        status: "ok",
        resource: { input: true, readAloud: true },
      })
      expect(await client.groupChat.materials({ courseId: "7" })).toEqual({ status: "ok", resource: { readings: [] } })
      expect(await client.groupChat.share.get({ chatID: id })).toMatchObject({
        status: "ok",
        resource: { role: "staff" },
      })
      await client.groupChat.share.add({ chatID: id, subject: "everyone" })
      await client.groupChat.share.remove({ chatID: id, subject: "everyone" })
      await client.groupChat.share.removeGroup({ chatID: id, groupId: "4" })
      expect(await client.groupChat.attachment.status({ chatID: id, attachmentId: "10" })).toEqual({
        status: "ok",
        resource: { id: 10, index: { status: "ready" } },
      })
      expect(await client.groupChat.post({ chatID: id, message: "Hi", clientRequestId: "plain-message" })).toEqual({
        status: "ok",
      })
      expect(
        await client.reference.read({
          target: { kind: "course", courseId: "7" },
          reference: { kind: "material", materialId: 8 },
          operation: "read",
        }),
      ).toEqual({ status: "ok", resource: { title: "Reference material" } })
      expect(api.state.requests).toContainEqual({
        method: "PUT",
        path: "/api/agent/convos/chat-1/composer-target",
        org: null,
        body: { assistantId: null },
      })
      expect(api.state.requests.find((request) => request.path.endsWith("/messages"))?.body).toMatchObject({
        sentFrom: "jolli_code",
      })
      expect(api.state.requests).toContainEqual({
        method: "POST",
        path: "/api/agent/convos/chat-1/shares",
        org: null,
        body: { subjectUserId: "everyone", access: "view" },
      })
    })
  }),
)

it.live("opens a group's task chat the first time and the same chat again, refusing anyone outside it", () =>
  Effect.gen(function* () {
    const api = yield* fixture()
    const client = api.client.experimental.jolli.groupChat
    yield* Effect.promise(async () => {
      const task = { courseId: "7", assignmentId: "40", partId: "42" }
      const first = await client.openTask(task)
      expect(first).toEqual({
        status: "ok",
        createdId: "school:course:task-chat-1",
        createdUrl: `${api.origin}/t/school/o/course/chat/task-chat-1`,
      })
      expect(await client.openTask(task)).toEqual(first)
      expect(api.state.taskChats.size).toBe(1)
      expect(api.state.requests.filter((request) => request.path === "/api/courses/7/group-chats/task-chat")).toEqual([
        {
          method: "POST",
          path: "/api/courses/7/group-chats/task-chat",
          org: null,
          body: { assignmentId: 40, partId: 42 },
        },
        {
          method: "POST",
          path: "/api/courses/7/group-chats/task-chat",
          org: null,
          body: { assignmentId: 40, partId: 42 },
        },
      ])
      // Not in a group of this assignment: the gateway's 404 is a refusal of this request, not a lost chat.
      expect(await client.openTask({ courseId: "7", assignmentId: "41", partId: "42" })).toMatchObject({
        status: "refused",
        httpStatus: 404,
      })
      // Another org's course the reader has no group in is refused the same way, asked in that org.
      expect(
        await client.openTask({
          courseId: "school:other:7",
          assignmentId: "school:other:40",
          partId: "school:other:42",
        }),
      ).toMatchObject({ status: "refused", httpStatus: 404 })
      expect(api.state.requests.at(-1)).toMatchObject({ path: "/api/courses/7/group-chats/task-chat", org: "other" })
      // A task named in another org than its course is no task this course holds: nothing is asked.
      const asked = api.state.requests.length
      for (const mixed of [
        { courseId: "7", assignmentId: "school:other:40", partId: "42" },
        { courseId: "school:other:7", assignmentId: "school:other:40", partId: "42" },
        { courseId: "7", assignmentId: "forty", partId: "42" },
      ])
        expect(await client.openTask(mixed)).toEqual({ status: "refused", httpStatus: 400, code: "invalid_request" })
      expect(api.state.requests).toHaveLength(asked)
    })
  }),
)

it.live("posts a shared session as one card, a retry with the same identity answering that card", () =>
  Effect.gen(function* () {
    const api = yield* fixture()
    const client = api.client.experimental.jolli.groupChat
    yield* Effect.promise(async () => {
      const card = { chatID: id, message: "", clientRequestId: "share-1", sharedSessionId: "ses_abc" }
      expect(await client.post(card)).toEqual({ status: "ok" })
      expect(await client.post(card)).toEqual({ status: "ok" })
      expect(api.state.cards).toEqual(new Map([["share-1", 100]]))
      const posts = api.state.requests.filter((request) => request.path === "/api/agent/convos/chat-1/messages")
      expect(posts.map((request) => request.body)).toEqual([
        { message: "", clientRequestId: "share-1", sharedSessionId: "ses_abc", sentFrom: "jolli_code" },
        { message: "", clientRequestId: "share-1", sharedSessionId: "ses_abc", sentFrom: "jolli_code" },
      ])
      // An id no gateway session could have never leaves this machine.
      const before = api.state.requests.length
      await expect(client.post({ ...card, clientRequestId: "share-2", sharedSessionId: "../ses" })).rejects.toThrow()
      expect(api.state.requests).toHaveLength(before)
    })
  }),
)

it.live("reads a shared session fresh and read only, and a card it can't read never loses the chat", () =>
  Effect.gen(function* () {
    const api = yield* fixture()
    const client = api.client.experimental.jolli.groupChat
    yield* Effect.promise(async () => {
      expect(await client.get({ chatID: id })).toMatchObject({ status: "ok", source: "server" })
      const sessions = await api.client.session.list()
      const read = { chatID: id, sharedSessionID: "ses_abc" }
      const snapshot = {
        status: "ok" as const,
        sharedSession: {
          title: "Linked list",
          ownerName: "Ana",
          frozenAt: "2026-12-07T15:00:00.000Z",
          messages: [{ id: 1, role: "user" as const, content: "Reverse it", timestamp: "t1" }],
        },
      }
      expect(await client.sharedSession.get(read)).toEqual(snapshot)
      // Never kept: every read asks the gateway again, and none of them becomes a session here.
      expect(await client.sharedSession.get(read)).toEqual(snapshot)
      const asked = (path: string) => api.state.requests.filter((request) => request.path === path)
      expect(asked("/api/agent/convos/ses_abc/open")).toHaveLength(2)
      expect(asked("/api/agent/convos/ses_abc/open").every((request) => request.org === null)).toBe(true)
      expect(await api.client.session.list()).toEqual(sessions)
      api.state.unavailable = true
      expect(await client.sharedSession.get(read)).toEqual({ status: "unreachable" })
      api.state.unavailable = false
      // A gateway that says the card's session is revoked speaks for that session, not for the chat.
      expect(await client.sharedSession.get({ chatID: id, sharedSessionID: "ses_gone" })).toEqual({
        status: "refused",
        code: "conversation_access_revoked",
        httpStatus: 404,
      })
      expect(await client.get({ chatID: id })).toMatchObject({ status: "ok", source: "server" })
      api.state.unavailable = true
      expect(await client.get({ chatID: id })).toMatchObject({ status: "ok", source: "cache", chat: { id } })
    })
  }),
)

it.live("withdraws a card through the gateway, which alone decides whether it may", () =>
  Effect.gen(function* () {
    const api = yield* fixture()
    const client = api.client.experimental.jolli.groupChat
    yield* Effect.promise(async () => {
      expect(await client.card.withdraw({ chatID: id, messageId: "55" })).toEqual({ status: "ok" })
      expect(api.state.requests.at(-1)).toMatchObject({
        method: "POST",
        path: "/api/agent/convos/chat-1/cards/55/withdraw",
        body: null,
      })
      expect(await client.card.withdraw({ chatID: id, messageId: "56" })).toEqual({
        status: "refused",
        code: "card_not_withdrawable",
        httpStatus: 409,
        message: "The chat is locked.",
      })
    })
  }),
)

it.live("serves confirmed offline copies, purges revocation and rejects results from a replaced account", () =>
  Effect.gen(function* () {
    const api = yield* fixture()
    const client = api.client.experimental.jolli.groupChat
    const initial = yield* Effect.promise(() => client.get({ chatID: id }))
    expect(initial.status).toBe("ok")
    api.state.unavailable = true
    expect(yield* Effect.promise(() => client.get({ chatID: id }))).toMatchObject({
      status: "ok",
      source: "cache",
      owner: initial.owner,
    })
    expect(yield* Effect.promise(() => client.list())).toMatchObject({ status: "ok", source: "cache", chats: [{ id }] })
    api.state.revoked = true
    expect(yield* Effect.promise(() => client.get({ chatID: id }))).toMatchObject({ status: "revoked" })
    api.state.revoked = false
    expect(yield* Effect.promise(() => client.get({ chatID: id }))).toEqual({ status: "unreachable" })
    api.state.unavailable = false
    const reply = Promise.withResolvers<Response>()
    api.state.hold = reply.promise
    const pending = yield* Effect.promise(() => client.get({ chatID: id })).pipe(
      Effect.forkChild({ startImmediately: true }),
    )
    yield* Effect.promise(() => api.state.arrived.promise)
    yield* api.account.login("different-student", "different-token")
    reply.resolve(Response.json(opened))
    expect(yield* Fiber.join(pending)).toMatchObject({ status: "refused", code: "account_changed", httpStatus: 409 })
  }),
)

it.live("returns invalid voice input as 400 and signed-out raw operations as 401", () =>
  Effect.gen(function* () {
    const api = yield* fixture()
    yield* Effect.promise(async () => {
      await Promise.all(
        ['{"messageId":"bad","segment":0}', "{"].map(async (body) => {
          const invalid = await api.server.handler(
            new Request(`http://opencode.local/api/experimental/jolli/group-chat/${id}/voice/read-aloud`, {
              method: "POST",
              headers: { authorization, "content-type": "application/json" },
              body,
            }),
          )
          expect(invalid.status).toBe(400)
        }),
      )
    })
    yield* api.account.logout()
    yield* Effect.promise(async () => {
      const response = await api.server.handler(
        new Request(`http://opencode.local/api/experimental/jolli/group-chat/${id}/voice/session`, {
          method: "DELETE",
          headers: { authorization },
        }),
      )
      expect(response.status).toBe(401)
      expect(await response.json()).toMatchObject({ _tag: "JolliGroupChatSignedOutError" })
    })
  }),
)

it.live("bridges real event-route streams only after generated subscribe and watch calls", () =>
  Effect.gen(function* () {
    const api = yield* fixture()
    const abort = yield* Effect.acquireRelease(
      Effect.sync(() => new AbortController()),
      (controller) => Effect.sync(() => controller.abort()),
    )
    const observerAbort = yield* Effect.acquireRelease(
      Effect.sync(() => new AbortController()),
      (controller) => Effect.sync(() => controller.abort()),
    )
    yield* Effect.promise(async () => {
      const first = api.client.event.subscribe({ signal: abort.signal })[Symbol.asyncIterator]()
      const second = api.observer.event
        .subscribe({
          types: [
            "session.created",
            "jolli.groupChat.answer",
            "jolli.groupChat.changed",
            "jolli.groupChat.listChanged",
          ],
          signal: observerAbort.signal,
        })
        [Symbol.asyncIterator]()
      const connected = await first.next()
      if (connected.done || connected.value.type !== "server.connected") throw new Error("Expected connected event")
      const stream = connected.value.data.stream
      if (!stream) throw new Error("Expected stream ID")
      const observerConnected = await second.next()
      if (observerConnected.done || observerConnected.value.type !== "server.connected")
        throw new Error("Expected observer connected event")
      const observerStream = observerConnected.value.data.stream
      if (!observerStream) throw new Error("Expected observer stream ID")
      await api.client.experimental.jolli.groupChat.subscribe({ stream })
      await api.client.experimental.jolli.groupChat.watch({
        chatID: id,
        stream,
        active: true,
      })
      await until(() => api.state.requests.some((request) => request.path.endsWith("/turn-baseline")))
      api.push({ type: "content_chunk", content: "through public event stream" })
      const next = async (): Promise<void> => {
        const event = (await first.next()).value
        if (event.type !== "jolli.groupChat.answer" || event.data.content !== "through public event stream")
          return next()
      }
      await next()
      await api.client.session.create({ location: { directory: api.directory } })
      expect((await second.next()).value.type).toBe("session.created")
      await api.observer.experimental.jolli.groupChat.subscribe({ stream: observerStream })
      await api.observer.experimental.jolli.groupChat.watch({ chatID: id, stream: observerStream, active: true })
      abort.abort()
      await first.return?.()
      api.push({ type: "content_chunk", content: "the second lease survives" })
      const remaining = async (): Promise<void> => {
        const event = (await second.next()).value
        if (event.type !== "jolli.groupChat.answer" || event.data.content !== "the second lease survives")
          return remaining()
      }
      await remaining()
      expect(api.state.active).toBeGreaterThan(0)
      observerAbort.abort()
    })
    yield* Effect.promise(() => until(() => api.state.active === 0))
  }),
)
