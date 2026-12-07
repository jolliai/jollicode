import { Clock, Effect, Layer, Schema, Scope, Stream } from "effect"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { AppNodeBuilder } from "../../src/effect/app-node-builder.js"
import { Bus } from "../../src/bus.js"
import { ManagedCredential } from "../../src/managed-credential.js"
import { Isolation } from "../../src/isolation.js"
import { Credential } from "../../src/credential.js"
import { Database } from "../../src/database/database.js"
import { JolliCredentialPolicy } from "../../src/plugin/jolli/credential-policy.js"
import { JolliAuth } from "../../src/plugin/jolli/auth.js"
import { JolliCredentialIdentity } from "../../src/plugin/jolli/credential-identity.js"
import { JolliGroupChatFeed } from "../../src/plugin/jolli/group-chat-feed.js"
import { JolliGroupChatCache } from "../../src/plugin/jolli/group-chat-cache.js"
import { groupChatID } from "@opencode/jolli/org-scoped-id"
import { tmpdirScoped } from "./tmpdir.js"

const global = makeGlobalNode({
  service: Global.Service,
  deps: [],
  layer: Layer.unwrap(
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped("jolli-group-feed-").pipe(Effect.orDie)
      return Global.layerWith({
        home: directory.path,
        data: `${directory.path}/data`,
        cache: `${directory.path}/cache`,
        config: `${directory.path}/config`,
        state: `${directory.path}/state`,
        tmp: `${directory.path}/tmp`,
        bin: `${directory.path}/bin`,
        log: `${directory.path}/log`,
        repos: `${directory.path}/repos`,
      })
    }),
  ),
})

export const layer = AppNodeBuilder.build(
  LayerNode.group([
    JolliAuth.node,
    Bus.node,
    ManagedCredential.node,
    Credential.node,
    Database.node,
    Global.node,
    JolliGroupChatCache.node,
    httpClient,
  ]),
  [Global.node.replace(global), Isolation.node.replace(Isolation.testLayer(true))],
)
export const org = { tenantSlug: "school", orgSlug: "course" }
export const other = { tenantSlug: "school", orgSlug: "other" }
export const id = groupChatID(org, "chat-1")
export const record = (frame: object) => new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`)

/** A real credential owner and loopback gateway; this fixture is also compiled into the CLI probe. */
export const make = Effect.fn("JolliGroupFeedFixture.make")(function* (
  options: { readonly mercure?: boolean; readonly send?: typeof fetch; readonly clock?: Clock.Clock } = {},
) {
  const managed = yield* ManagedCredential.Service
  const credentials = yield* Credential.Service
  const database = yield* Database.Service
  const global = yield* Global.Service
  const stored = yield* JolliAuth.Service
  const bus = yield* Bus.Service
  const cache = yield* JolliGroupChatCache.Service
  const scope = yield* Scope.Scope
  const state = {
    mercure: options.mercure ?? false,
    active: 0,
    opened: 0,
    closed: 0,
    baselines: 0,
    checks: 0,
    hub: (_request: Request): Response | Promise<Response> | undefined => undefined,
    accessCurrent: true,
    incomplete: false,
    uploaded: "",
    registered: 0,
    tokens: [] as object[],
    requests: [] as { path: string; org: string | null; authorization: string | null }[],
    baseline: (): Response | Promise<Response> => Response.json({ running: false }),
    resource: (): Response | Promise<Response> => Response.json({ title: "Fixture material" }),
    post: (_request: Request): Response | Promise<Response> =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(record({ type: "message_received" }))
            controller.enqueue(record({ type: "turn_start", turnId: "our-turn" }))
            controller.enqueue(record({ type: "content_chunk", content: "answer" }))
            controller.enqueue(record({ type: "processing_complete" }))
            controller.close()
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
    streamRefusal: undefined as (() => Response) | undefined,
  }
  const channels = new Map<string, Set<ReadableStreamDefaultController<Uint8Array>>>()
  function stream(channel: string) {
    const listeners = channels.get(channel) ?? new Set<ReadableStreamDefaultController<Uint8Array>>()
    channels.set(channel, listeners)
    let current: ReadableStreamDefaultController<Uint8Array> | undefined
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          current = controller
          listeners.add(controller)
          state.active++
          state.opened++
          controller.enqueue(record({ type: "connected" }))
        },
        cancel() {
          if (current && listeners.delete(current)) {
            state.active--
            state.closed++
          }
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    )
  }
  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        idleTimeout: 0,
        async fetch(request) {
          const url = new URL(request.url)
          const path = url.pathname
          state.requests.push({
            path,
            org: request.headers.get("x-org-slug"),
            authorization: request.headers.get("authorization"),
          })
          if (path === "/api/me/courses")
            return Response.json({
              home: org,
              courses: [
                { id: 7, org },
                { id: 8, org: other },
              ],
            })
          if (path === "/api/auth/session-config") return Response.json({ groupChatsEnabled: true })
          if (path === "/api/mercure/config")
            return Response.json({ enabled: state.mercure, hubUrl: `${url.origin}/hub` })
          if (path === "/api/mercure/token") {
            const body = Schema.decodeUnknownSync(
              Schema.Struct({
                type: Schema.Literals(["convo", "notifications"]),
                allOrgs: Schema.optional(Schema.Boolean),
                id: Schema.optional(Schema.String),
              }),
            )(await request.json())
            state.tokens.push(body)
            return Response.json({
              token: "fixture-subscriber",
              topics: [body.type],
              ...(body.type === "convo" ? { accessProof: "proof" } : {}),
              incomplete: state.incomplete,
            })
          }
          if (path === "/hub") return (await state.hub(request)) ?? stream(url.searchParams.get("topic") ?? "unknown")
          if (path === "/api/mercure/conversation-access") {
            state.checks++
            return Response.json({ current: state.accessCurrent })
          }
          if (path.endsWith("/turn-baseline")) {
            state.baselines++
            return state.baseline()
          }
          if (path === "/api/notifications/stream") return stream("notifications")
          if (path.endsWith("/stream")) return state.streamRefusal?.() ?? stream("convo")
          if (path.endsWith("/messages")) return state.post(request)
          if (path.endsWith("/materials/7/view")) return state.resource()
          if (path === "/api/attachments/upload-ticket")
            return Response.json({
              kind: "upload",
              ticket: {
                url: `${url.origin}/signed-upload`,
                objectKey: "fixture-key",
                requiredHeaders: {},
                attachmentId: 10,
              },
            })
          if (path === "/signed-upload") {
            state.uploaded = await request.text()
            return new Response(null, { status: 204 })
          }
          if (path === "/api/attachments/10/register") {
            state.registered++
            return Response.json({ id: 10, index: { status: "ready" } })
          }
          return Response.json({ error: "Unexpected fixture route" }, { status: 404 })
        },
      }),
    ),
    (server) => Effect.promise(() => server.stop(true)),
  )
  const login = (subject = "student", token = "fixture-token") =>
    Effect.gen(function* () {
      yield* managed.preflight(JolliCredentialIdentity.integrationID)
      const ticket = yield* managed.begin(JolliCredentialIdentity.integrationID, "fixture-login")
      if (!ticket) return yield* Effect.die("Missing fixture login ticket")
      yield* managed.oauth(
        JolliCredentialIdentity.integrationID,
        ticket,
        JolliCredentialIdentity.fromExchange(
          { subject, token, refreshToken: "fixture-refresh", expiresIn: 3600, baseUrl: "https://school.jolli.ai" },
          "https://jolli.ai",
          yield* Clock.currentTimeMillis,
        ),
      )
    })
  yield* login()
  const auth = {
    ...stored,
    request: () =>
      stored
        .request()
        .pipe(
          Effect.map(
            (snapshot) => snapshot && { ...snapshot, request: { ...snapshot.request, origin: server.url.origin } },
          ),
        ),
  }
  const clock = options.clock ?? (yield* Clock.Clock)
  const feed = yield* JolliGroupChatFeed.make({
    auth,
    bus,
    cache,
    send: options.send,
    readCatalog: async () => ({ home: org }),
  }).pipe(Effect.provideService(Clock.Clock, clock))
  const events: JolliGroupChatFeed.FeedEvent[] = []
  yield* Stream.runForEach(feed.events, (event) =>
    Effect.sync(() => {
      events.push(event)
    }),
  ).pipe(Effect.forkScoped({ startImmediately: true }))
  return {
    feed,
    state,
    events,
    auth,
    managed,
    cache,
    login,
    server,
    logout: () => managed.logout(JolliCredentialIdentity.integrationID),
    externalLogout: () => database.db.transaction((tx) => JolliCredentialPolicy.make(database, global).logout(tx)),
    refresh: () =>
      Effect.gen(function* () {
        const identity = yield* stored.current()
        if (identity?.connection.type !== "credential") return yield* Effect.die("Missing fixture credential")
        yield* credentials.refresh(identity.connection.id, {
          stale: () => true,
          refresh: (value) => Effect.succeed({ ...value, access: "fixture-refreshed-token" }),
        })
      }),
    openClient: (clientID = "window-1") =>
      Effect.gen(function* () {
        const client = yield* Scope.fork(scope)
        yield* feed.connect(clientID).pipe(Scope.provide(client))
        return client
      }),
    push(channel: string, frame: object) {
      channels.get(channel)?.forEach((controller) => controller.enqueue(record(frame)))
    },
    finish(channel: string) {
      channels.get(channel)?.forEach((controller) => {
        controller.close()
        state.active--
        state.closed++
      })
      channels.delete(channel)
    },
    contents: () =>
      events.flatMap((event) =>
        event.type === "jolli.groupChat.answer" && event.data.content ? [event.data.content] : [],
      ),
  }
})

export async function until(condition: () => boolean) {
  const deadline = Date.now() + 15_000
  while (!condition() && Date.now() < deadline) await Bun.sleep(2)
  if (!condition()) throw new Error("Group feed fixture did not reach the expected state")
}
