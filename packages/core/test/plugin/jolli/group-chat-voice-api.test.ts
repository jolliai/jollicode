import { expect } from "bun:test"
import { Deferred, Effect, Fiber } from "effect"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Isolation } from "../../../src/isolation.js"
import { JolliGroupChatApi } from "../../../src/plugin/jolli/group-chat-api.js"
import { JolliGroupChatCache } from "../../../src/plugin/jolli/group-chat-cache.js"
import { JolliGroupChatFeed } from "../../../src/plugin/jolli/group-chat-feed.js"
import { id, make } from "../../fixture/jolli-group-feed.js"
import { testEffect } from "../../lib/effect.js"
import { makePluginTestLayer } from "../fixture.js"

const it = testEffect(makePluginTestLayer(undefined, undefined, [Isolation.node.replace(Isolation.testLayer(true))]))
const audio = new Uint8Array(64 * 1024).fill(42)

function recording(init: RequestInit) {
  const incoming = new Request("http://opencode.local/voice", init)
  const copies: ReturnType<typeof incoming.clone>[] = []
  const clone = incoming.clone.bind(incoming)
  Object.defineProperty(incoming, "clone", {
    value: () => {
      const copy = clone()
      copies.push(copy)
      return copy
    },
  })
  return { incoming, copies }
}

const fixture = Effect.fn(function* (reply: (request: Request) => Promise<Response>) {
  return yield* Effect.gen(function* () {
    const account = yield* make({
      send: Object.assign(
        async (input: string | URL | Request, init?: RequestInit) => {
          const url = new URL(input instanceof Request ? input.url : String(input))
          return url.pathname.startsWith("/api/voice/") ? reply(new Request(url.href, init)) : fetch(input, init)
        },
        { preconnect: fetch.preconnect },
      ),
    })
    const api = yield* JolliGroupChatApi.make().pipe(Effect.provideService(JolliGroupChatFeed.Service, account.feed))
    return { ...account, api }
  }).pipe(Effect.provide(LayerNode.compile(JolliGroupChatCache.node)))
})

async function expectRetryReleased(request: ReturnType<typeof recording>) {
  const copy = request.copies[0]
  if (!copy?.body) throw new Error("Expected a cloned recording body")
  const reader = copy.body.getReader()
  const result = await reader.read().finally(() => reader.releaseLock())
  expect(result.done).toBe(true)
}

it.live("releases the unused 64 KiB recording copy after the first transcription succeeds", () =>
  Effect.gen(function* () {
    const seen: bigint[] = []
    const account = yield* fixture(async (request) => {
      seen.push(Bun.hash(await request.arrayBuffer()))
      return Response.json({ requestId: "recording" }, { status: 202 })
    })
    const request = recording({ method: "POST", body: audio })
    const response = yield* account.api.voice(id, request.incoming, "transcription")
    expect(response.status).toBe(202)
    yield* Effect.promise(() => expectRetryReleased(request))
    expect(seen).toEqual([Bun.hash(audio)])
    expect(yield* Effect.promise(() => response.json())).toEqual({ requestId: "recording" })
  }),
)

it.live("retains the recording backup while the first response may still require a 401 replay", () =>
  Effect.gen(function* () {
    const received = yield* Deferred.make<void>()
    const respond = yield* Deferred.make<void>()
    const run = Effect.runPromiseWith(yield* Effect.context<never>())
    const account = yield* fixture(async (request) => {
      await request.arrayBuffer()
      await run(Deferred.succeed(received, undefined))
      await run(Deferred.await(respond))
      return new Response(null, { status: 202 })
    })
    const request = recording({ method: "POST", body: audio })
    yield* Effect.gen(function* () {
      const running = yield* account.api
        .voice(id, request.incoming, "transcription")
        .pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(received)
      const copy = request.copies[0]
      if (!copy) return yield* Effect.die("Expected a replay copy before the first response")
      expect(Bun.hash(yield* Effect.promise(() => copy.arrayBuffer()))).toBe(Bun.hash(audio))
      yield* Deferred.succeed(respond, undefined)
      expect((yield* Fiber.join(running)).status).toBe(202)
    }).pipe(Effect.ensuring(Deferred.succeed(respond, undefined)))
  }),
)

it.live("replays all recording bytes once after 401 while keeping the account fixed", () =>
  Effect.gen(function* () {
    const seen: { hash: bigint; authorization: string | null }[] = []
    const account = yield* fixture(async (request) => {
      seen.push({ hash: Bun.hash(await request.arrayBuffer()), authorization: request.headers.get("authorization") })
      return seen.length === 1 ? new Response(null, { status: 401 }) : new Response(null, { status: 202 })
    })
    const previous = yield* account.auth.current()
    account.auth.refused = () => account.refresh().pipe(Effect.as("fixture-refreshed-token"))
    const request = recording({ method: "POST", body: audio })
    expect((yield* account.api.voice(id, request.incoming, "transcription")).status).toBe(202)
    expect(seen).toEqual([
      { hash: Bun.hash(audio), authorization: "Bearer fixture-token" },
      { hash: Bun.hash(audio), authorization: "Bearer fixture-refreshed-token" },
    ])
    expect(yield* account.auth.current()).toEqual(previous)
    yield* Effect.promise(() => expectRetryReleased(request))
  }),
)

it.live("does not replay a recording under a replacement account", () =>
  Effect.gen(function* () {
    const run = Effect.runPromiseWith(yield* Effect.context<never>())
    const seen: bigint[] = []
    const account = yield* fixture(async (request) => {
      seen.push(Bun.hash(await request.arrayBuffer()))
      await run(account.login("replacement", "other-token"))
      return new Response(null, { status: 401 })
    })
    const request = recording({ method: "POST", body: audio })
    // Core reports the account change; the Server maps raw-route failures to their declared HTTP errors.
    expect(yield* account.api.voice(id, request.incoming, "transcription").pipe(Effect.flip)).toMatchObject({
      status: 409,
      code: "account_changed",
    })
    expect(seen).toEqual([Bun.hash(audio)])
    yield* Effect.promise(() => expectRetryReleased(request))
  }),
)

it.live("releases the copy on authentication failure without waiting for the unread original or cancel failure", () =>
  Effect.gen(function* () {
    const account = yield* fixture(async () => {
      throw new Error("Voice transport must not be reached")
    })
    account.auth.request = () => Effect.fail(new Error("Credential storage unavailable"))
    const request = recording(
      Object.assign(
        {
          method: "POST",
          body: new ReadableStream<Uint8Array>({
            cancel: () => Promise.reject(new Error("Expected source cancellation failure")),
          }),
        },
        { duplex: "half" as const },
      ),
    )
    expect(yield* account.api.voice(id, request.incoming, "transcription").pipe(Effect.flip)).toMatchObject({
      message: "Credential storage unavailable",
    })
    yield* Effect.promise(() => expectRetryReleased(request))
    yield* Effect.promise(() => request.incoming.body!.cancel().catch(() => undefined))
  }),
)

it.live("releases the copy when the voice effect is interrupted during authentication", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const completed = yield* Deferred.make<void>()
    const account = yield* fixture(async () => {
      throw new Error("Voice transport must not be reached")
    })
    const authenticate = account.auth.request
    account.auth.request = () =>
      Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
        Effect.andThen(authenticate()),
        Effect.ensuring(Deferred.succeed(completed, undefined)),
      )
    const request = recording({ method: "POST", body: audio })
    yield* Effect.gen(function* () {
      const running = yield* account.api
        .voice(id, request.incoming, "transcription")
        .pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(entered)
      yield* Fiber.interrupt(running)
      yield* Effect.promise(() => expectRetryReleased(request))
      expect((yield* Effect.promise(() => request.incoming.arrayBuffer())).byteLength).toBe(audio.byteLength)
    }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
    yield* Deferred.await(completed)
  }),
)

it.live("keeps a successful read-aloud response body available after cleaning its request copy", () =>
  Effect.gen(function* () {
    const state = { canceled: false }
    const account = yield* fixture(async (request) => {
      await request.json()
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(audio)
            controller.close()
          },
          cancel() {
            state.canceled = true
          },
        }),
        { headers: { "content-type": "audio/wav" } },
      )
    })
    const request = recording({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messageId: 1, segment: 0 }),
    })
    const response = yield* account.api.voice(id, request.incoming, "read-aloud")
    yield* Effect.promise(() => expectRetryReleased(request))
    expect(Bun.hash(yield* Effect.promise(() => response.arrayBuffer()))).toBe(Bun.hash(audio))
    expect(state.canceled).toBe(false)
  }),
)
