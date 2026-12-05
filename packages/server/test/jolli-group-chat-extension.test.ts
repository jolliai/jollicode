import { expect } from "bun:test"
import type { OpenCodeEvent } from "@opencode/protocol/groups/event"
import { Deferred, Effect, Exit, Fiber, Option, Scope, Stream } from "effect"
import { testEffect } from "../../core/test/lib/effect"
import { id, layer, make, until } from "../../core/test/fixture/jolli-group-feed"
import { EventFeed } from "../src/event-feed"
import { JolliGroupChatExtension } from "../src/jolli-group-chat-extension"

const it = testEffect(layer)

it.live("only explicit subscriptions acquire leases and stream closure releases them", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    const store = yield* JolliGroupChatExtension.make(fixture.feed)
    const received: OpenCodeEvent[] = []
    const ignored: OpenCodeEvent[] = []
    const owner = yield* Scope.Scope
    const scope = yield* Scope.fork(owner)
    yield* store
      .attach("one", (event) =>
        Effect.sync(() => {
          received.push(event)
        }),
      )
      .pipe(Scope.provide(scope))
    yield* store.attach("two", (event) =>
      Effect.sync(() => {
        ignored.push(event)
      }),
    )
    expect(yield* store.subscribe("unknown")).toBe(false)
    expect(yield* store.watch("one", id, true)).toBe(false)
    expect(fixture.state.requests).toEqual([])
    expect(yield* store.subscribe("one")).toBe(true)
    expect(yield* store.watch("one", id, true)).toBe(true)
    yield* Effect.promise(() => until(() => fixture.state.baselines === 1))
    expect(yield* store.subscribe("one")).toBe(true)
    fixture.push("convo", { type: "content_chunk", content: "subscribed answer" })
    yield* Effect.promise(() =>
      until(() =>
        received.some((event) => event.type === "jolli.groupChat.answer" && event.data.content === "subscribed answer"),
      ),
    )
    expect(ignored).toEqual([])
    expect(fixture.state.baselines).toBe(1)
    yield* Scope.close(scope, Exit.void)
    yield* Effect.promise(() => until(() => fixture.state.active === 0))
    expect(yield* store.subscribe("one")).toBe(false)
    expect(yield* store.watch("one", id, true)).toBe(false)
  }),
)

it.live("EventFeed overflow closes the stream scope and its group chat leases", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    const store = yield* JolliGroupChatExtension.make(fixture.feed)
    const events = yield* EventFeed.make(() => Effect.succeed(Effect.void), {
      capacity: 1,
      extensions: [{ open: store.attach }],
    })
    const result = yield* Effect.gen(function* () {
      const stream = yield* events.subscribe()
      yield* store.subscribe(stream.id)
      yield* store.watch(stream.id, id, true)
      yield* Effect.promise(() => until(() => fixture.state.baselines === 1))
      fixture.push("convo", {
        type: "conversation_frames",
        frames: [
          { type: "content_chunk", content: "one" },
          { type: "content_chunk", content: "two" },
        ],
      })
      yield* Effect.promise(() => until(() => fixture.contents().includes("two")))
      return yield* Stream.runCollect(stream.events)
    }).pipe(Effect.scoped, Effect.exit)
    expect(Exit.isFailure(result)).toBe(true)
    expect(Option.getOrUndefined(Exit.findErrorOption(result))).toBeInstanceOf(EventFeed.SubscriberOverflowError)
    yield* Effect.promise(() => until(() => fixture.state.active === 0))
  }),
)

const subscriptionFailures = ["failure", "interruption"] as const

subscriptionFailures.forEach((mode) => {
  it.live(`releases a subscription ${mode} and allows a clean retry`, () =>
    Effect.gen(function* () {
      const fixture = yield* make()
      const started = yield* Deferred.make<void>()
      const forwarding = yield* Deferred.make<void>()
      const state = { attempts: 0, leases: 0, forwarders: 0 }
      const store = yield* JolliGroupChatExtension.make({
        ...fixture.feed,
        eventsFor: (stream) =>
          Stream.unwrap(
            Effect.acquireRelease(
              Effect.sync(() => {
                state.forwarders++
                return fixture.feed.eventsFor(stream)
              }),
              () => Effect.sync(() => state.forwarders--),
            ).pipe(Effect.tap(() => Deferred.succeed(forwarding, undefined))),
          ),
        connect: (stream) =>
          Effect.gen(function* () {
            state.attempts++
            yield* Effect.acquireRelease(
              Effect.sync(() => state.leases++),
              () => Effect.sync(() => state.leases--),
            )
            if (state.attempts === 1) {
              yield* Deferred.await(forwarding)
              yield* Deferred.succeed(started, undefined)
              return yield* mode === "failure" ? Effect.die("first connection failed") : Effect.never
            }
            yield* fixture.feed.connect(stream)
          }),
      })
      const received: OpenCodeEvent[] = []
      const owner = yield* Scope.Scope
      const scope = yield* Scope.fork(owner)
      yield* store.attach("retry", (event) => Effect.sync(() => received.push(event))).pipe(Scope.provide(scope))
      const first = yield* store.subscribe("retry").pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(started)
      if (mode === "interruption") yield* Fiber.interrupt(first)
      expect(Exit.isFailure(yield* Fiber.await(first))).toBe(true)
      expect(state).toEqual({ attempts: 1, leases: 0, forwarders: 0 })
      expect(yield* store.watch("retry", id, true)).toBe(false)

      expect(yield* store.subscribe("retry").pipe(Effect.scoped)).toBe(true)
      expect(yield* store.subscribe("retry")).toBe(true)
      expect(state).toEqual({ attempts: 2, leases: 1, forwarders: 1 })
      expect(yield* store.watch("retry", id, true)).toBe(true)
      yield* Effect.promise(() => until(() => fixture.state.baselines === 1))
      fixture.push("convo", { type: "content_chunk", content: "retried answer" })
      yield* Effect.promise(() =>
        until(() =>
          received.some((event) => event.type === "jolli.groupChat.answer" && event.data.content === "retried answer"),
        ),
      )
      expect(
        received.filter((event) => event.type === "jolli.groupChat.answer" && event.data.content === "retried answer"),
      ).toHaveLength(1)
      yield* Scope.close(scope, Exit.void)
      expect(state).toEqual({ attempts: 2, leases: 0, forwarders: 0 })
      yield* Effect.promise(() => until(() => fixture.state.active === 0))
    }),
  )
})

it.live("concurrent subscriptions acquire one lease and wait until it is established", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    const started = yield* Deferred.make<void>()
    const proceed = yield* Deferred.make<void>()
    const joined = yield* Deferred.make<void>()
    const state = { attempts: 0 }
    const store = yield* JolliGroupChatExtension.make({
      ...fixture.feed,
      connect: (stream) =>
        Effect.gen(function* () {
          state.attempts++
          yield* Deferred.succeed(started, undefined)
          yield* Deferred.await(proceed)
          yield* fixture.feed.connect(stream)
        }),
    })
    yield* store.attach("shared", () => Effect.void)
    const first = yield* store.subscribe("shared").pipe(Effect.forkChild({ startImmediately: true }))
    yield* Deferred.await(started)
    const concurrent = yield* store.subscribe("shared").pipe(
      Effect.tap(() => Deferred.succeed(joined, undefined)),
      Effect.forkChild({ startImmediately: true }),
    )
    expect(yield* Deferred.isDone(joined)).toBe(false)
    expect(state.attempts).toBe(1)
    expect(yield* store.watch("shared", id, true)).toBe(false)
    yield* Deferred.succeed(proceed, undefined)
    expect(yield* Fiber.join(first)).toBe(true)
    expect(yield* Fiber.join(concurrent)).toBe(true)
    expect(yield* store.subscribe("shared")).toBe(true)
    expect(state.attempts).toBe(1)
    expect(yield* store.watch("shared", id, true)).toBe(true)
  }),
)

it.live("a stream closed during connection never commits its subscription", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    const started = yield* Deferred.make<void>()
    const proceed = yield* Deferred.make<void>()
    const state = { leases: 0 }
    const store = yield* JolliGroupChatExtension.make({
      ...fixture.feed,
      connect: (stream) =>
        Effect.gen(function* () {
          yield* Effect.acquireRelease(
            Effect.sync(() => state.leases++),
            () => Effect.sync(() => state.leases--),
          )
          yield* Deferred.succeed(started, undefined)
          yield* Deferred.await(proceed)
          yield* fixture.feed.connect(stream)
        }),
    })
    const owner = yield* Scope.Scope
    const scope = yield* Scope.fork(owner)
    yield* store.attach("closed", () => Effect.void).pipe(Scope.provide(scope))
    const subscribing = yield* store.subscribe("closed").pipe(Effect.forkChild({ startImmediately: true }))
    yield* Deferred.await(started)
    expect(state.leases).toBe(1)
    yield* Scope.close(scope, Exit.void)
    expect(state.leases).toBe(0)
    yield* Deferred.succeed(proceed, undefined)
    expect(yield* Fiber.join(subscribing)).toBe(false)
    expect(state.leases).toBe(0)
    expect(yield* store.subscribe("closed")).toBe(false)
    expect(yield* store.watch("closed", id, true)).toBe(false)
  }),
)

it.live("unsubscribe releases the leases while the stream stays open, and the stream can subscribe again", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    const store = yield* JolliGroupChatExtension.make(fixture.feed)
    const received: OpenCodeEvent[] = []
    yield* store.attach("one", (event) =>
      Effect.sync(() => {
        received.push(event)
      }),
    )
    expect(yield* store.unsubscribe("unknown")).toBe(false)
    expect(yield* store.unsubscribe("one")).toBe(true)
    expect(yield* store.subscribe("one")).toBe(true)
    expect(yield* store.watch("one", id, true)).toBe(true)
    yield* Effect.promise(() => until(() => fixture.state.baselines === 1 && fixture.state.active > 0))
    expect(yield* store.unsubscribe("one")).toBe(true)
    yield* Effect.promise(() => until(() => fixture.state.active === 0))
    const quiet = received.length
    expect(yield* store.watch("one", id, true)).toBe(false)
    yield* Effect.sleep("50 millis")
    // Nothing reaches the still-open stream between unsubscribe and the next subscribe.
    expect(received.length).toBe(quiet)
    expect(yield* store.subscribe("one")).toBe(true)
    expect(yield* store.watch("one", id, true)).toBe(true)
    yield* Effect.promise(() => until(() => fixture.state.baselines === 2))
    fixture.push("convo", { type: "content_chunk", content: "subscribed again" })
    yield* Effect.promise(() =>
      until(() =>
        received.some((event) => event.type === "jolli.groupChat.answer" && event.data.content === "subscribed again"),
      ),
    )
  }),
)
