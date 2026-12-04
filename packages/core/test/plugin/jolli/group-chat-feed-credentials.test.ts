import { expect } from "bun:test"
import { Clock, Deferred, Duration, Effect, Fiber } from "effect"
import { SignedOutError } from "../../../src/plugin/jolli/auth.js"
import { JolliCredentialLifecycle } from "../../../src/plugin/jolli/credential-lifecycle.js"
import { id, layer, make, record, until } from "../../fixture/jolli-group-feed.js"
import { testEffect } from "../../lib/effect.js"

const it = testEffect(layer)

it.live("buffered sender admission fails when logout follows its chunk identity check", () =>
  Effect.gen(function* () {
    const live = yield* Clock.Clock
    const ready = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>()
    const changed = Promise.withResolvers<void>()
    const state = { reads: 0, armed: false }
    const clock: Clock.Clock = {
      currentTimeMillisUnsafe: () => live.currentTimeMillisUnsafe(),
      currentTimeMillis: live.currentTimeMillis,
      currentTimeNanosUnsafe: () => live.currentTimeNanosUnsafe(),
      currentTimeNanos: live.currentTimeNanos,
      monotonicTimeNanosUnsafe: () => live.monotonicTimeNanosUnsafe(),
      monotonicTimeNanos: live.monotonicTimeNanos,
      sleep: (duration) =>
        Effect.gen(function* () {
          if (Duration.toMillis(duration) === 90_000 && ++state.reads === 2) {
            const controller = yield* Effect.promise(() => ready.promise)
            state.armed = true
            controller.enqueue(
              Buffer.concat([
                record({ type: "message_received" }),
                record({ type: "content_chunk", content: "old buffered answer" }),
                record({ type: "processing_complete" }),
              ]),
            )
            controller.close()
          }
          yield* live.sleep(duration)
        }),
    }
    const fixture = yield* make({ clock })
    const post = fixture.state.post
    fixture.state.post = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            // Flush headers and a first read before releasing the buffered admission chunk.
            controller.enqueue(new TextEncoder().encode(": keep-alive\n\n"))
            ready.resolve(controller)
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      )
    const run = Effect.runPromiseWith(yield* Effect.context())
    const check = fixture.auth.assertCurrent
    fixture.auth.assertCurrent = (identity) =>
      check(identity).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            if (!state.armed) return
            state.armed = false
            // Commit external logout after chunk authorization, before its buffered frames are consumed.
            queueMicrotask(() => {
              void run(fixture.externalLogout()).then(changed.resolve, changed.reject)
            })
          }),
        ),
      )
    const pending = yield* fixture.feed
      .sendMessage(id, { message: "help", clientRequestId: "buffered-admission", mentionedAssistantId: 21 })
      .pipe(Effect.result, Effect.forkChild({ startImmediately: true }))
    yield* Effect.promise(() => changed.promise)
    const result = yield* Fiber.join(pending)
    if (result._tag !== "Failure") return yield* Effect.die("The superseded buffered admission succeeded")
    expect(result.failure).toMatchObject({ code: "account_changed", status: 409 })
    expect(fixture.events.filter((event) => event.type === "jolli.groupChat.reset").map((event) => event.data)).toEqual(
      [{}],
    )
    expect(fixture.contents()).not.toContain("old buffered answer")

    fixture.state.post = post
    yield* fixture.login("student", "replacement-token")
    yield* fixture.feed.sendMessage(id, {
      message: "next",
      clientRequestId: "after-buffered-admission",
      mentionedAssistantId: 21,
    })
    expect(fixture.state.requests.filter((request) => request.path.endsWith("/messages"))).toHaveLength(2)
    expect(fixture.contents()).not.toContain("old buffered answer")
  }),
)

for (const result of ["signed-out", "empty", "snapshot"] as const) {
  it.live(`a late ${result} request cannot sign out a same-account replacement`, () =>
    Effect.gen(function* () {
      const fixture = yield* make()
      yield* fixture.feed.access(id, "reader")
      const identity = yield* fixture.auth.current()
      if (!identity) return yield* Effect.die("Missing fixture account")
      const version = fixture.cache.version(identity.cacheIdentity, id)
      const read = fixture.auth.request
      const arrived = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      let held = true
      fixture.auth.request = () => {
        if (!held) return read()
        held = false
        return Effect.gen(function* () {
          const snapshot = yield* read()
          yield* Deferred.succeed(arrived, undefined)
          yield* Deferred.await(release)
          if (result === "signed-out") return yield* Effect.fail(new SignedOutError())
          return result === "empty" ? undefined : snapshot
        })
      }
      const pending = yield* fixture.feed.request().pipe(Effect.result, Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(arrived)
      yield* fixture.login("student", "replacement-token")
      yield* Deferred.succeed(release, undefined)
      const failure = yield* Fiber.join(pending)
      if (failure._tag !== "Failure") return yield* Effect.die("The superseded request succeeded")
      expect(failure.failure).toMatchObject({ code: "account_changed", status: 409 })
      expect(
        fixture.events.filter((event) => event.type === "jolli.groupChat.reset").map((event) => event.data),
      ).toEqual([{ sameAccount: true }])
      const current = yield* fixture.feed.request()
      expect(current.request.token).toBe("replacement-token")
      expect(fixture.cache.version(identity.cacheIdentity, id)).toBe(version)

      yield* fixture.openClient()
      yield* fixture.feed.watch("window-1", id, true)
      yield* Effect.promise(() => until(() => fixture.events.some((event) => event.type === "jolli.groupChat.changed")))
      expect(fixture.state.baselines).toBe(0)
      expect(fixture.events.filter((event) => event.type === "jolli.groupChat.reset")).toHaveLength(1)
    }),
  )
}

it.live("an old request snapshot cannot overwrite the replacement account or reset its streams", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    const read = fixture.auth.request
    const arrived = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    let held = true
    fixture.auth.request = () => {
      if (!held) return read()
      held = false
      return Effect.gen(function* () {
        const snapshot = yield* read()
        yield* Deferred.succeed(arrived, undefined)
        yield* Deferred.await(release)
        return snapshot
      })
    }
    const pending = yield* fixture.feed.request().pipe(Effect.result, Effect.forkChild({ startImmediately: true }))
    yield* Deferred.await(arrived)
    yield* fixture.login("second-student", "second-token")
    const replacement = yield* fixture.auth.current()
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* Effect.promise(() => until(() => fixture.state.baselines === 1))
    yield* Deferred.succeed(release, undefined)
    const failure = yield* Fiber.join(pending)
    if (failure._tag !== "Failure") return yield* Effect.die("The old request succeeded after account switching")
    expect(failure.failure).toMatchObject({ code: "account_changed", status: 409 })
    expect(JolliCredentialLifecycle.key((yield* fixture.feed.request()).identity)).toBe(
      JolliCredentialLifecycle.key(replacement),
    )
    fixture.push("convo", { type: "content_chunk", content: "replacement answer" })
    yield* Effect.promise(() => until(() => fixture.contents().includes("replacement answer")))
    expect(fixture.events.filter((event) => event.type === "jolli.groupChat.reset")).toHaveLength(1)
    expect(fixture.state.baselines).toBe(1)
  }),
)

it.live("an unrelated authentication failure keeps its original meaning", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    const unavailable = new Error("Credential migration is in progress")
    fixture.auth.assertCurrent = () => Effect.fail(unavailable)
    const result = yield* fixture.feed.authorized(async () => true).pipe(Effect.result)
    if (result._tag !== "Failure") return yield* Effect.die("The unavailable authentication succeeded")
    expect(result.failure).toBe(unavailable)
    expect(fixture.events.filter((event) => event.type === "jolli.groupChat.reset")).toHaveLength(0)
  }),
)

it.live("an authentication failure after response headers cancels the unread body", () =>
  Effect.gen(function* () {
    const unavailable = new Error("Credential migration is in progress")
    const state = { headers: false, cancelled: false }
    const fixture = yield* make({
      send: Object.assign(
        async (input: string | URL | Request, init?: RequestInit) => {
          const response = await fetch(input, init)
          if (!String(input).endsWith("/materials/7/view")) return response
          await response.body?.cancel()
          state.headers = true
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('{"title":"unread"}'))
              },
              cancel() {
                state.cancelled = true
              },
            }),
            { headers: { "content-type": "application/json" } },
          )
        },
        { preconnect: fetch.preconnect },
      ),
    })
    const check = fixture.auth.assertCurrent
    fixture.auth.assertCurrent = (identity) => (state.headers ? Effect.fail(unavailable) : check(identity))
    const result = yield* fixture.feed
      .authorized((request, chat) => chat.fetchGroupResource(request, "/api/courses/32/materials/7/view"))
      .pipe(Effect.result)
    if (result._tag !== "Failure") return yield* Effect.die("The unread old response was returned")
    expect(result.failure).toMatchObject({ cause: unavailable })
    expect(result.failure).not.toMatchObject({ code: "account_changed" })
    expect(state.cancelled).toBe(true)
  }),
)

it.live("a failed error-path credential check settles an ask and releases its busy state", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    const read = fixture.auth.request
    const current = fixture.auth.current
    const unavailable = new Error("Credential storage is temporarily unavailable")
    const state = { calls: 0, unavailable: false }
    fixture.auth.request = () => {
      state.calls++
      if (state.calls !== 2) return read()
      state.unavailable = true
      return Effect.fail(unavailable)
    }
    fixture.auth.current = () => (state.unavailable ? Effect.die(unavailable) : current())
    const failed = yield* fixture.feed
      .sendMessage(id, { message: "first", clientRequestId: "error-path", mentionedAssistantId: 21 })
      .pipe(Effect.result)
    if (failed._tag !== "Failure") return yield* Effect.die("The failed admission was accepted")
    expect(failed.failure).toBe(unavailable)
    state.unavailable = false
    const next = yield* fixture.feed
      .sendMessage(id, { message: "next", clientRequestId: "after-error", mentionedAssistantId: 21 })
      .pipe(Effect.result)
    expect(next._tag).toBe("Success")
    expect(fixture.state.requests.filter((request) => request.path.endsWith("/messages"))).toHaveLength(1)
  }),
)

it.live("an old answer waiting for its timestamp cannot publish after an account reset", () =>
  Effect.gen(function* () {
    const live = yield* Clock.Clock
    const arrived = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const state = { armed: false, reads: 0 }
    const clock: Clock.Clock = {
      currentTimeMillisUnsafe: () => live.currentTimeMillisUnsafe(),
      currentTimeMillis: Effect.suspend(() => {
        if (!state.armed) return live.currentTimeMillis
        state.armed = false
        return Deferred.succeed(arrived, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(live.currentTimeMillis),
        )
      }),
      currentTimeNanosUnsafe: () => live.currentTimeNanosUnsafe(),
      currentTimeNanos: live.currentTimeNanos,
      monotonicTimeNanosUnsafe: () => live.monotonicTimeNanosUnsafe(),
      monotonicTimeNanos: live.monotonicTimeNanos,
      sleep: (duration) => live.sleep(duration),
    }
    const fixture = yield* make({ clock })
    yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
    // Auth uses the live clock, so the one gated read belongs to the feed's event timestamp.
    const check = fixture.auth.assertCurrent
    fixture.auth.assertCurrent = (identity) => check(identity).pipe(Effect.provideService(Clock.Clock, live))
    const current = fixture.auth.current
    fixture.auth.current = () => current().pipe(Effect.tap(() => Effect.sync(() => state.reads++)))
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* Effect.promise(() =>
      until(
        () =>
          fixture.state.baselines === 1 &&
          fixture.events.some((event) => event.type === "jolli.groupChat.changed") &&
          fixture.events.some((event) => event.type === "jolli.groupChat.listChanged"),
      ),
    )
    state.reads = 0
    state.armed = true
    fixture.push("convo", { type: "content_chunk", content: "old answer after reset" })
    yield* Deferred.await(arrived)
    expect(state.reads).toBeGreaterThanOrEqual(2)
    expect(fixture.contents()).not.toContain("old answer after reset")
    yield* fixture.login("second-student", "second-token")
    expect(fixture.events.filter((event) => event.type === "jolli.groupChat.reset")).toHaveLength(1)
    yield* Deferred.succeed(release, undefined)

    yield* fixture.feed.watch("window-1", id, true)
    yield* Effect.promise(() => until(() => fixture.state.baselines === 2))
    fixture.push("convo", { type: "content_chunk", content: "new answer after reset" })
    yield* Effect.promise(() => until(() => fixture.contents().includes("new answer after reset")))
    expect(fixture.contents()).not.toContain("old answer after reset")
  }),
)
