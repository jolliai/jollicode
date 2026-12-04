import { expect } from "bun:test"
import { Clock, Duration, Effect } from "effect"
import { JolliGroupChat } from "../../../src/plugin/jolli/group-chat.js"
import { openHub } from "../../../src/plugin/jolli/group-chat-notifications.js"
import { id, layer, make, org, record, until } from "../../fixture/jolli-group-feed.js"
import { testEffect } from "../../lib/effect.js"

const it = testEffect(layer)

const hub = Effect.fnUntraced(function* (answer: () => Response | Promise<Response>) {
  const seen = {
    opened: false,
    authorization: "",
    tenant: null as string | null,
    signal: undefined as AbortSignal | undefined,
  }
  const timers: { ms: number; abort: AbortController; fire: () => void }[] = []
  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        idleTimeout: 0,
        fetch(request) {
          const url = new URL(request.url)
          if (url.pathname === "/api/mercure/config")
            return Response.json({ enabled: true, hubUrl: `${url.origin}/hub` })
          if (url.pathname === "/api/mercure/token")
            return Response.json({ token: "hub-subscriber", topics: ["convo"] })
          seen.opened = true
          seen.authorization = request.headers.get("authorization") ?? ""
          seen.tenant = request.headers.get("x-tenant-slug")
          return answer()
        },
      }),
    ),
    (server) => Effect.promise(() => server.stop(true)),
  )
  const send: typeof fetch = Object.assign(
    (input: string | URL | Request, init?: RequestInit) => {
      seen.signal = init?.signal ?? undefined
      return fetch(input, init)
    },
    { preconnect: fetch.preconnect },
  )
  return {
    seen,
    timers,
    open: () =>
      openHub(
        JolliGroupChat.make({ send: fetch, readCatalog: async () => undefined }),
        { origin: server.url.origin, token: "gateway-secret", identity: "fixture", tenantSlug: "school" },
        { type: "convo", id: "chat-1" },
        new AbortController().signal,
        send,
        (ms, callback) => {
          const abort = new AbortController()
          timers.push({
            ms,
            abort,
            fire: () => {
              if (!abort.signal.aborted) callback()
            },
          })
          return abort
        },
      ),
  }
})

it.live("a half-open Mercure handshake is aborted at its header deadline so the caller can use SSE", () =>
  Effect.gen(function* () {
    const reply = Promise.withResolvers<Response>()
    const fixture = yield* hub(() => reply.promise)
    yield* Effect.addFinalizer(() => Effect.sync(() => reply.resolve(new Response(null, { status: 204 }))))
    const pending = fixture.open()
    yield* Effect.promise(() => until(() => fixture.seen.opened))
    expect(fixture.timers.map((timer) => timer.ms)).toEqual([15_000])
    fixture.timers[0]?.fire()
    expect(yield* Effect.promise(() => pending)).toBeUndefined()
    expect(fixture.seen.signal?.aborted).toBe(true)
    expect(fixture.timers[0]?.abort.signal.aborted).toBe(true)
  }),
)

it.live("Mercure uses the supplied transport and cancels only its header timer once streaming starts", () =>
  Effect.gen(function* () {
    const ready = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>()
    const fixture = yield* hub(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(record({ type: "connected" }))
              ready.resolve(controller)
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    )
    const opened = yield* Effect.promise(() => fixture.open())
    if (!opened?.response.body) return yield* Effect.die("Mercure did not open")
    const reader = opened.response.body.getReader()
    yield* Effect.promise(() => reader.read())
    expect(fixture.seen.authorization).toBe("Bearer hub-subscriber")
    expect(fixture.seen.tenant).toBeNull()
    expect(fixture.timers[0]?.abort.signal.aborted).toBe(true)
    fixture.timers[0]?.fire()
    expect(fixture.seen.signal?.aborted).toBe(false)
    const controller = yield* Effect.promise(() => ready.promise)
    controller.enqueue(record({ type: "content_chunk", content: "still connected" }))
    const next = yield* Effect.promise(() => reader.read())
    expect(new TextDecoder().decode(next.value)).toContain("still connected")
    yield* Effect.promise(() => reader.cancel())
  }),
)

it.live("a stalled Mercure hub falls back to conversation and per-organization notification SSE", () =>
  Effect.gen(function* () {
    const live = yield* Clock.Clock
    const timers = new Map<number, Set<() => void>>()
    const clock: Clock.Clock = {
      currentTimeMillisUnsafe: () => live.currentTimeMillisUnsafe(),
      currentTimeMillis: live.currentTimeMillis,
      currentTimeNanosUnsafe: () => live.currentTimeNanosUnsafe(),
      currentTimeNanos: live.currentTimeNanos,
      monotonicTimeNanosUnsafe: () => live.monotonicTimeNanosUnsafe(),
      monotonicTimeNanos: live.monotonicTimeNanos,
      sleep: (duration) =>
        Effect.callback<void>((resume) => {
          const ms = Duration.toMillis(duration)
          const pending = timers.get(ms) ?? new Set<() => void>()
          timers.set(ms, pending)
          const done = () => resume(Effect.void)
          pending.add(done)
          return Effect.sync(() => pending.delete(done))
        }),
    }
    const fixture = yield* make({ mercure: true, clock })
    fixture.state.hub = (request) =>
      new Promise<Response>((resolve) => {
        request.signal.addEventListener("abort", () => resolve(new Response(null, { status: 409 })), { once: true })
      })
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* Effect.promise(() =>
      until(
        () =>
          (timers.get(15_000)?.size ?? 0) === 2 &&
          fixture.state.requests.filter((request) => request.path === "/hub").length === 2,
      ),
    )
    expect(fixture.state.requests.some((request) => request.path.endsWith("/stream"))).toBe(false)
    Array.from(timers.get(15_000) ?? []).forEach((done) => done())
    yield* Effect.promise(() => until(() => fixture.state.active === 3 && fixture.state.baselines === 1))
    expect(
      fixture.state.requests
        .filter((request) => request.path === "/api/notifications/stream")
        .map((request) => request.org)
        .sort(),
    ).toEqual([null, "other"])
    fixture.push("convo", { type: "content_chunk", content: "fallback answer" })
    fixture.push("notifications", {
      type: "notification:created",
      org,
      notification: { type: "group-chat-mention", payload: { recordId: "chat-1" } },
    })
    yield* Effect.promise(() =>
      until(
        () =>
          fixture.contents().includes("fallback answer") &&
          fixture.events.some((event) => event.type === "jolli.groupChat.mention"),
      ),
    )
  }),
)

it.live("cross-process signout drops Mercure answer, revocation and notification frames before side effects", () =>
  Effect.gen(function* () {
    const fixture = yield* make({ mercure: true })
    const credential = yield* fixture.auth.current()
    if (!credential) return yield* Effect.die("Missing fixture credential")
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* Effect.promise(() =>
      until(() => fixture.state.baselines === 1 && fixture.state.checks === 1 && fixture.state.active >= 2),
    )
    const version = fixture.cache.version(credential.cacheIdentity, id)
    yield* fixture.externalLogout()
    fixture.push("convo", { type: "session_revoked" })
    fixture.push("convo", { type: "content_chunk", content: "after external logout" })
    fixture.push("notifications", {
      type: "notification:created",
      org,
      notification: { type: "group-chat-mention", payload: { recordId: "chat-1" } },
    })
    yield* Effect.promise(() =>
      until(() => fixture.events.some((event) => event.type === "jolli.groupChat.reset") && fixture.state.active === 0),
    )
    expect(fixture.contents()).not.toContain("after external logout")
    expect(
      fixture.events.some(
        (event) => event.type === "jolli.groupChat.mention" || event.type === "jolli.groupChat.revoked",
      ),
    ).toBe(false)
    // Signout invalidates pending cache writes once; consuming session_revoked would invalidate this chat again.
    expect(fixture.cache.version(credential.cacheIdentity, id)).toBe(version + 1)
  }),
)
