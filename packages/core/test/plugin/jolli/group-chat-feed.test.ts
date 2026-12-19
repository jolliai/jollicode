import { expect } from "bun:test"
import { Clock, Deferred, Duration, Effect, Exit, Fiber, Layer, Logger, Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import { Jolli } from "@opencode/schema/jolli"
import { fetchLayer, httpFetch } from "@opencode/util/effect/app-node-platform"
import { Global } from "@opencode/util/global"
import { testEffect } from "../../lib/effect.js"
import { id, layer, make, org, other, record, until } from "../../fixture/jolli-group-feed.js"
import { AppNodeBuilder } from "../../../src/effect/app-node-builder.js"
import { JolliAuth } from "../../../src/plugin/jolli/auth.js"
import { JolliGroupChatFeed } from "../../../src/plugin/jolli/group-chat-feed.js"
import { notificationChat } from "../../../src/plugin/jolli/group-chat-notifications.js"
import { advance } from "../../lib/clock.js"

const it = testEffect(layer)
const wait = (condition: () => boolean) => Effect.promise(() => until(condition))
const recordSleeps = Effect.gen(function* () {
  const clock = yield* Clock.Clock
  const sleeps: number[] = []
  return {
    sleeps,
    clock: Object.assign(Object.create(Object.getPrototypeOf(clock)), clock, {
      sleep: (duration: Duration.Duration) => {
        sleeps.push(Duration.toMillis(duration))
        return clock.sleep(duration)
      },
    }),
  }
})

it.live("the production feed node routes streams, messages and composer reads through injected fetch", () =>
  Effect.gen(function* () {
    const fixture = yield* make({ mercure: true })
    const global = yield* Global.Service
    const sent: string[] = []
    yield* Effect.gen(function* () {
      const feed = yield* JolliGroupChatFeed.Service
      yield* feed.connect("injected-fetch")
      yield* feed.watch("injected-fetch", id, true)
      yield* wait(() => fixture.state.baselines === 1 && fixture.state.checks === 1 && fixture.state.active >= 2)
      yield* feed.sendMessage(id, { message: "routed message", clientRequestId: "injected-fetch" })
      expect(yield* feed.authorized((request, _chat, resources) => resources.chatFeatures(request, id))).toEqual({
        input: false,
        readAloud: false,
        composer: { models: [], assistants: [] },
      })
      expect(sent).toEqual(
        expect.arrayContaining([
          "/api/mercure/config",
          "/api/mercure/token",
          "/hub",
          "/api/agent/convos/chat-1/turn-baseline",
          "/api/agent/convos/chat-1/messages",
          "/api/agent/models",
          "/api/courses/7/assistant-choices",
        ]),
      )
    }).pipe(
      Effect.provide(
        AppNodeBuilder.build(JolliGroupChatFeed.node, [
          Global.node.replace(Layer.succeed(Global.Service, global)),
          JolliAuth.node.replace(Layer.succeed(JolliAuth.Service, fixture.auth)),
          httpFetch.replace(
            fetchLayer((input, init) => {
              const path = new URL(input instanceof Request ? input.url : input).pathname
              sent.push(path)
              if (path === "/api/agent/models" || path === "/api/courses/7/assistant-choices")
                return Promise.resolve(Response.json([]))
              if (path === "/api/agent/convos/chat-1/open")
                return Promise.resolve(
                  Response.json({
                    access: "participant",
                    detail: {
                      kind: "group",
                      spaceId: 7,
                      group: { participants: [], formerPeople: [], aliases: [] },
                      timeline: [],
                    },
                  }),
                )
              return fetch(input, init)
            }),
          ),
        ]),
      ),
    )
    yield* wait(() => fixture.state.active === 0)
  }),
)

for (const signedOut of [true, false]) {
  it.live(`client connections ${signedOut ? "skip signed-out" : "report unexpected"} background warnings`, () =>
    Effect.gen(function* () {
      const warnings: unknown[] = []
      const unavailable = new Error("Credential storage is temporarily unavailable")
      yield* Effect.gen(function* () {
        const fixture = yield* make()
        if (signedOut) yield* fixture.logout()
        if (!signedOut) fixture.auth.request = () => Effect.fail(unavailable)
        yield* fixture.feed.connect("connect-warning")
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Logger.layer([
            Logger.make(({ logLevel, message }) => {
              if (logLevel === "Warn") warnings.push(message)
            }),
          ]),
        ),
      )
      expect(warnings).toEqual(signedOut ? [] : [["Group chat background task failed", { error: unavailable }]])
    }),
  )
}

it.live("client event streams isolate watched answers and retain revocation recipients", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    const first: typeof fixture.events = []
    const second: typeof fixture.events = []
    yield* Stream.runForEach(fixture.feed.eventsFor("one"), (event) => Effect.sync(() => first.push(event))).pipe(
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* Stream.runForEach(fixture.feed.eventsFor("two"), (event) => Effect.sync(() => second.push(event))).pipe(
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* fixture.openClient("one")
    yield* fixture.openClient("two")
    yield* fixture.feed.watch("one", id, true)
    yield* wait(() => fixture.state.baselines === 1)
    fixture.push("convo", { type: "content_chunk", content: "only one watches" })
    yield* wait(() =>
      first.some((event) => event.type === "jolli.groupChat.answer" && event.data.content === "only one watches"),
    )
    fixture.push("convo", { type: "session_revoked" })
    yield* wait(() => first.some((event) => event.type === "jolli.groupChat.revoked"))
    expect(
      second.filter((event) => event.type === "jolli.groupChat.answer" || event.type === "jolli.groupChat.revoked"),
    ).toEqual([])
    yield* fixture.logout()
    expect(first.some((event) => event.type === "jolli.groupChat.reset")).toBe(true)
    expect(second.some((event) => event.type === "jolli.groupChat.reset")).toBe(true)
  }),
)

it.live("a batched answer exceeding relay capacity asks for a reread instead of retaining partial text", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(
      () => fixture.state.baselines === 1 && fixture.events.some((event) => event.type === "jolli.groupChat.changed"),
    )
    const before = fixture.events.filter((event) => event.type === "jolli.groupChat.changed").length
    fixture.push("convo", {
      type: "conversation_frames",
      frames: Array.from({ length: JolliGroupChatFeed.RelayChatCapacity * 4 }, (_, index) => ({
        type: "content_chunk",
        content: `part ${index}`,
      })),
    })
    yield* wait(() => fixture.events.filter((event) => event.type === "jolli.groupChat.changed").length > before)
    expect(fixture.contents()).toEqual([])
    fixture.push("convo", { type: "content_chunk", content: "after reread" })
    yield* wait(() => fixture.contents().includes("after reread"))
  }),
)

const revokedOverflowCases = ["incoming", "queued"] as const

revokedOverflowCases.forEach((mode) => {
  it.live(`chat overflow preserves the ${mode} revocation and its original recipients`, () =>
    Effect.gen(function* () {
      const clock = yield* Clock.Clock
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const state = { armed: false, removed: 0, unconfirmed: 0 }
      const fixture = yield* make({
        clock: Object.assign(Object.create(Object.getPrototypeOf(clock)), clock, {
          currentTimeMillis: Effect.suspend(() => {
            if (!state.armed) return clock.currentTimeMillis
            state.armed = false
            return Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.andThen(clock.currentTimeMillis),
            )
          }),
        }),
      })
      // Pause only publication; transport authentication and the real cache still run to completion.
      const current = fixture.auth.current
      const request = fixture.auth.request
      const assertCurrent = fixture.auth.assertCurrent
      fixture.auth.current = () => current().pipe(Effect.provideService(Clock.Clock, clock))
      fixture.auth.request = () => request().pipe(Effect.provideService(Clock.Clock, clock))
      fixture.auth.assertCurrent = (identity) => assertCurrent(identity).pipe(Effect.provideService(Clock.Clock, clock))
      const remove = fixture.cache.remove
      fixture.cache.remove = async (account, chatID) => {
        await remove(account, chatID)
        state.removed++
      }
      const unconfirm = fixture.cache.unconfirm
      fixture.cache.unconfirm = (account, chatID) => {
        state.unconfirmed++
        return unconfirm(account, chatID)
      }
      const first: typeof fixture.events = []
      const second: typeof fixture.events = []
      yield* Stream.runForEach(fixture.feed.eventsFor("one"), (event) => Effect.sync(() => first.push(event))).pipe(
        Effect.forkScoped({ startImmediately: true }),
      )
      yield* Stream.runForEach(fixture.feed.eventsFor("two"), (event) => Effect.sync(() => second.push(event))).pipe(
        Effect.forkScoped({ startImmediately: true }),
      )
      yield* fixture.openClient("one")
      yield* fixture.openClient("two")
      yield* fixture.feed.watch("one", id, true)
      yield* wait(
        () =>
          fixture.state.baselines === 1 &&
          fixture.events.some((event) => event.type === "jolli.groupChat.changed") &&
          fixture.events.some((event) => event.type === "jolli.groupChat.listChanged"),
      )
      const before = fixture.events.filter((event) => event.type === "jolli.groupChat.changed").length
      const frames = Array.from({ length: JolliGroupChatFeed.RelayChatCapacity }, (_, index) => ({
        type: "content_chunk",
        content: `discarded part ${index}`,
      }))
      yield* Effect.gen(function* () {
        state.armed = true
        fixture.push(
          "convo",
          mode === "incoming" ? { type: "conversation_frames", frames } : { type: "session_revoked" },
        )
        yield* Deferred.await(entered)
        if (mode === "incoming") {
          fixture.push("convo", { type: "session_revoked" })
          yield* wait(() => state.removed === 1)
        }
        if (mode === "queued") {
          yield* fixture.feed.watch("two", id, true)
          yield* wait(() => fixture.state.baselines === 2)
          // The cache call after the batch is a fence proving all text frames have reached the relay.
          fixture.push("convo", { type: "conversation_frames", frames: [...frames, { type: "membership_changed" }] })
          yield* wait(() => state.unconfirmed === 1)
        }
        yield* Effect.yieldNow
        yield* Deferred.succeed(release, undefined)
        yield* wait(
          () =>
            fixture.events.some((event) => event.type === "jolli.groupChat.revoked") ||
            fixture.events.filter((event) => event.type === "jolli.groupChat.changed").length > before,
        )
        yield* Effect.yieldNow
        expect(first.filter((event) => event.type === "jolli.groupChat.revoked")).toHaveLength(1)
        expect(second.filter((event) => event.type === "jolli.groupChat.revoked")).toEqual([])
        expect(fixture.contents()).toEqual([])
        if (mode === "incoming") {
          yield* fixture.feed.watch("one", id, true)
          yield* wait(() => fixture.state.baselines === 2)
        }
        fixture.push("convo", { type: "content_chunk", content: "after overflow recovery" })
        yield* wait(() => fixture.contents().includes("after overflow recovery"))
        expect(fixture.contents()).toEqual(["after overflow recovery"])
        if (mode === "queued")
          expect(second.some((event) => event.type === "jolli.groupChat.changed" && event.data.chatID === id)).toBe(
            true,
          )
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
    }),
  )
})

it.live("relay credentials are checked once per bounded batch", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(
      () => fixture.state.baselines === 1 && fixture.events.some((event) => event.type === "jolli.groupChat.changed"),
    )
    const state = { reads: 0 }
    const current = fixture.auth.current
    fixture.auth.current = () => current().pipe(Effect.tap(() => Effect.sync(() => state.reads++)))
    fixture.push("convo", {
      type: "conversation_frames",
      frames: Array.from({ length: JolliGroupChatFeed.RelayBatchSize * 2 }, (_, index) => ({
        type: "content_chunk",
        content: `part ${index}`,
      })),
    })
    yield* wait(() => fixture.contents().length === JolliGroupChatFeed.RelayBatchSize * 2)
    expect(state.reads).toBeLessThan(JolliGroupChatFeed.RelayBatchSize)
  }),
)
// A single failed read keeps the consumers' data because the recheck confirms the account; an identity that still
// cannot be read asks them to drop it.
;(
  [
    { failure: "credentials", reads: 1, reset: { sameAccount: true } },
    { failure: "clock", reads: 0, reset: { sameAccount: true } },
    { failure: "identity", reads: 2, reset: {} },
  ] as const
).forEach(({ failure, reads, reset }) => {
  it.live(`relay recovers overflow after a ${failure} failure`, () =>
    Effect.gen(function* () {
      const clock = yield* Clock.Clock
      const state = { armed: false, credentials: 0, failures: 0 }
      const unavailable = new Error(`One ${failure} read failed`)
      const fixture = yield* make({
        clock: Object.assign(Object.create(Object.getPrototypeOf(clock)), clock, {
          currentTimeMillis: Effect.suspend(() => {
            if (!state.armed) return clock.currentTimeMillis
            state.armed = false
            if (reads > 0) {
              state.credentials = reads
              return clock.currentTimeMillis
            }
            state.failures++
            return Effect.die(unavailable)
          }),
        }),
      })
      // Fail only the relay's preparation, after the incoming batch has passed transport authentication.
      const current = fixture.auth.current
      const request = fixture.auth.request
      const assertCurrent = fixture.auth.assertCurrent
      fixture.auth.current = () =>
        Effect.suspend(() => {
          if (!state.credentials) return current().pipe(Effect.provideService(Clock.Clock, clock))
          state.credentials--
          state.failures++
          return Effect.die(unavailable)
        })
      fixture.auth.request = () => request().pipe(Effect.provideService(Clock.Clock, clock))
      fixture.auth.assertCurrent = (identity) => assertCurrent(identity).pipe(Effect.provideService(Clock.Clock, clock))
      yield* fixture.openClient()
      yield* fixture.feed.watch("window-1", id, true)
      yield* wait(
        () =>
          fixture.state.baselines === 1 &&
          fixture.events.some((event) => event.type === "jolli.groupChat.changed") &&
          fixture.events.some((event) => event.type === "jolli.groupChat.listChanged"),
      )
      state.armed = true
      fixture.push("convo", {
        type: "conversation_frames",
        frames: Array.from({ length: JolliGroupChatFeed.RelayChatCapacity * 4 }, (_, index) => ({
          type: "content_chunk",
          content: `discarded part ${index}`,
        })),
      })
      yield* wait(() => fixture.events.some((event) => event.type === "jolli.groupChat.reset"))
      expect(state.failures).toBe(Math.max(reads, 1))
      expect(fixture.contents()).toEqual([])
      expect(fixture.events.find((event) => event.type === "jolli.groupChat.reset")?.data).toEqual(reset)
      fixture.push("convo", { type: "content_chunk", content: `after ${failure} recovery` })
      yield* wait(() => fixture.contents().includes(`after ${failure} recovery`))
      expect(fixture.contents()).toEqual([`after ${failure} recovery`])
    }),
  )
})
;(["confirmed", "unconfirmed", "account-change", "reauthorization"] as const).forEach((ending) => {
  it.live(`relay failures share a recovery window and retain the ${ending} final reset`, () =>
    Effect.gen(function* () {
      const clock = yield* Clock.Clock
      const release = yield* Deferred.make<void>()
      const state = { armed: false, failures: 0 }
      const unavailable = new Error("Relay publication is unavailable")
      const fixture = yield* make({
        clock: Object.assign(Object.create(Object.getPrototypeOf(clock)), clock, {
          currentTimeMillis: Effect.suspend(() => {
            if (!state.armed) return clock.currentTimeMillis
            state.armed = false
            state.failures++
            return Effect.die(unavailable)
          }),
          sleep: (duration: Duration.Duration) =>
            Duration.toMillis(duration) === 1000 ? Deferred.await(release) : clock.sleep(duration),
        }),
      })
      const current = fixture.auth.current
      const request = fixture.auth.request
      const assertCurrent = fixture.auth.assertCurrent
      fixture.auth.current = () => current().pipe(Effect.provideService(Clock.Clock, clock))
      fixture.auth.request = () => request().pipe(Effect.provideService(Clock.Clock, clock))
      fixture.auth.assertCurrent = (identity) => assertCurrent(identity).pipe(Effect.provideService(Clock.Clock, clock))
      const resets = () => fixture.events.filter((event) => event.type === "jolli.groupChat.reset")
      const overflow = () => {
        state.armed = true
        fixture.push("convo", {
          type: "conversation_frames",
          frames: Array.from({ length: JolliGroupChatFeed.RelayChatCapacity * 2 }, (_, index) => ({
            type: "content_chunk",
            content: `discarded ${index}`,
          })),
        })
      }
      yield* Effect.gen(function* () {
        yield* fixture.openClient()
        yield* fixture.feed.watch("window-1", id, true)
        yield* wait(
          () =>
            fixture.state.baselines === 1 &&
            fixture.events.some((event) => event.type === "jolli.groupChat.changed") &&
            fixture.events.some((event) => event.type === "jolli.groupChat.listChanged"),
        )
        overflow()
        yield* wait(() => resets().length === 1)
        overflow()
        yield* wait(() => state.failures === 2)
        // The ordered credential read fences the second relay failure's confirmation.
        yield* fixture.feed.request()
        yield* Effect.yieldNow
        expect(resets().map((event) => event.data)).toEqual([{ sameAccount: true }])
        fixture.push("convo", { type: "content_chunk", content: "after repeated failure" })
        yield* wait(() => fixture.contents().includes("after repeated failure"))
        if (ending === "account-change" || ending === "reauthorization")
          yield* fixture.login(ending === "account-change" ? "other-student" : "student", "replacement-token")
        if (ending === "unconfirmed") fixture.auth.current = () => Effect.die(unavailable)
        yield* Deferred.succeed(release, undefined)
        yield* wait(() => resets().length === 2)
        expect(resets().map((event) => event.data)).toEqual([
          { sameAccount: true },
          ending === "confirmed" || ending === "reauthorization" ? { sameAccount: true } : {},
        ])
        fixture.auth.current = () => current().pipe(Effect.provideService(Clock.Clock, clock))
        if (ending === "account-change" || ending === "reauthorization") {
          yield* fixture.feed.watch("window-1", id, true)
          yield* wait(() => fixture.state.baselines === 2)
        }
        fixture.push("convo", { type: "content_chunk", content: "after final recovery" })
        yield* wait(() => fixture.contents().includes("after final recovery"))
        expect(resets()).toHaveLength(2)
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
    }),
  )
})

it.live("an external signout during batch preparation discards the entire queued batch", () =>
  Effect.gen(function* () {
    const clock = yield* Clock.Clock
    const state: { action?: Effect.Effect<void> } = {}
    const fixture = yield* make({
      clock: Object.assign(Object.create(Object.getPrototypeOf(clock)), clock, {
        currentTimeMillis: Effect.suspend(() => {
          const action = state.action
          state.action = undefined
          return action ? action.pipe(Effect.andThen(clock.currentTimeMillis)) : clock.currentTimeMillis
        }),
      }),
    })
    // Storage reads keep their own clock; the controlled clock marks only the feed's publish boundary.
    const current = fixture.auth.current
    const request = fixture.auth.request
    const assertCurrent = fixture.auth.assertCurrent
    fixture.auth.current = () => current().pipe(Effect.provideService(Clock.Clock, clock))
    fixture.auth.request = () => request().pipe(Effect.provideService(Clock.Clock, clock))
    fixture.auth.assertCurrent = (identity) => assertCurrent(identity).pipe(Effect.provideService(Clock.Clock, clock))
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(
      () => fixture.state.baselines === 1 && fixture.events.some((event) => event.type === "jolli.groupChat.changed"),
    )
    yield* wait(() => fixture.state.active >= 3)
    yield* fixture.feed.request()
    // Another process can commit credentials while this process awaits a batch's timestamp.
    state.action = fixture.externalLogout().pipe(Effect.asVoid, Effect.orDie)
    fixture.push("convo", {
      type: "conversation_frames",
      frames: Array.from({ length: JolliGroupChatFeed.RelayBatchSize * 2 }, (_, index) => ({
        type: "content_chunk",
        content: `old account part ${index}`,
      })),
    })
    yield* wait(() => fixture.events.some((event) => event.type === "jolli.groupChat.reset"))
    expect(fixture.contents()).toEqual([])
  }),
)

it.live("scoped EventFeed-shaped connections release their upstream leases", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    const received: typeof fixture.events = []
    const extension = {
      open: (streamID: string, send: (event: (typeof fixture.events)[number]) => Effect.Effect<void>) =>
        Effect.gen(function* () {
          yield* fixture.feed.connect(streamID)
          yield* Stream.runForEach(fixture.feed.events, send).pipe(Effect.forkScoped({ startImmediately: true }))
        }),
    }
    const owner = yield* Scope.Scope
    const scope = yield* Scope.fork(owner)
    yield* extension
      .open("stream-1", (event) =>
        Effect.sync(() => {
          received.push(event)
        }),
      )
      .pipe(Scope.provide(scope))
    yield* fixture.feed.watch("stream-1", id, true)
    yield* wait(() => fixture.state.baselines === 1 && fixture.state.active >= 2)
    fixture.push("convo", { type: "content_chunk", content: "extension answer" })
    yield* wait(() =>
      received.some((event) => event.type === "jolli.groupChat.answer" && event.data.content === "extension answer"),
    )
    yield* Scope.close(scope, Exit.void)
    yield* wait(() => fixture.state.active === 0)
  }),
)

it.live("two clients share a chat stream and the last lease closes it", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    const first = yield* fixture.openClient("one")
    const second = yield* fixture.openClient("two")
    yield* fixture.feed.watch("one", id, true)
    yield* fixture.feed.watch("two", id, true)
    yield* wait(() => fixture.state.baselines === 1)
    yield* Scope.close(first, Exit.void)
    fixture.push("convo", { type: "content_chunk", content: "still followed" })
    yield* wait(() => fixture.contents().includes("still followed"))
    yield* Scope.close(second, Exit.void)
    yield* wait(() => fixture.state.active === 0)
  }),
)

it.live("replacing a connection lease cannot let its old finalizer release the new one", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    const old = yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(() => fixture.state.baselines === 1)
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* Scope.close(old, Exit.void)
    yield* wait(() => fixture.state.baselines === 2)
    fixture.push("convo", { type: "content_chunk", content: "new lease" })
    yield* wait(() => fixture.contents().includes("new lease"))
    expect(yield* fixture.feed.watch("missing", id, true)).toBe(false)
  }),
)

it.live("reconciles a running baseline with held live frames without duplicate answer text", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    const reply = Promise.withResolvers<Response>()
    fixture.state.baseline = () => reply.promise
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(() => fixture.state.baselines === 1)
    fixture.push("convo", { type: "turn_start", turnId: "turn", frameSeq: 1 })
    fixture.push("convo", { type: "content_chunk", content: "first", frameSeq: 2 })
    fixture.push("convo", { type: "content_chunk", content: "second", frameSeq: 3 })
    reply.resolve(
      Response.json({
        running: true,
        throughFrameSeq: 2,
        frames: [
          { type: "turn_start", turnId: "turn", frameSeq: 1 },
          { type: "content_chunk", content: "first", frameSeq: 2 },
        ],
      }),
    )
    yield* wait(() => fixture.contents().includes("second"))
    expect(fixture.contents()).toEqual(["first", "second"])
  }),
)

it.live("readers follow changed records without baseline requests or answer text", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    yield* fixture.openClient()
    yield* fixture.feed.access(id, "reader")
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(() => fixture.events.some((event) => event.type === "jolli.groupChat.changed"))
    fixture.push("convo", { type: "content_chunk", content: "not for a reader" })
    fixture.push("convo", { type: "group_message_added" })
    yield* wait(() => fixture.events.filter((event) => event.type === "jolli.groupChat.changed").length >= 2)
    expect(fixture.state.baselines).toBe(0)
    expect(fixture.contents()).toEqual([])
  }),
)

it.live("hand-in and reopen notices refresh the watched chat without restarting its stream", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    const refreshes = () => fixture.events.filter((event) => event.type === "jolli.groupChat.changed")
    yield* wait(() => fixture.state.baselines === 1 && refreshes().length === 1)
    const opened = fixture.state.opened
    fixture.push("convo", { type: "group_governance_changed" })
    yield* wait(() => refreshes().length === 2)
    fixture.push("convo", { type: "conversation_frames", frames: [{ type: "group_governance_changed" }] })
    yield* wait(() => refreshes().length === 3)
    expect(refreshes().map((event) => event.data)).toEqual([{ chatID: id }, { chatID: id }, { chatID: id }])
    expect(fixture.state.opened).toBe(opened)
    expect(fixture.state.baselines).toBe(1)
  }),
)

it.live("Mercure subscriptions use all-org notifications and conversation access proof", () =>
  Effect.gen(function* () {
    const fixture = yield* make({ mercure: true })
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(() => fixture.state.checks === 1 && fixture.state.baselines === 1 && fixture.state.active >= 2)
    fixture.push("notifications", {
      type: "notification:created",
      org,
      notification: { type: "group-chat-mention", payload: { recordId: "chat-1" } },
    })
    fixture.push("convo", {
      type: "conversation_frames",
      frames: [
        { type: "turn_start", turnId: "turn" },
        { type: "content_chunk", content: "hub answer" },
      ],
    })
    yield* wait(
      () =>
        fixture.contents().includes("hub answer") &&
        fixture.events.some((event) => event.type === "jolli.groupChat.mention"),
    )
    expect(fixture.state.tokens).toContainEqual({ type: "notifications", allOrgs: true })
    expect(
      fixture.state.requests.some(
        (request) => request.path === "/hub" && request.authorization === "Bearer fixture-subscriber",
      ),
    ).toBe(true)
  }),
)

it.live("conversation topic resets reconnect and join the running turn again", () =>
  Effect.gen(function* () {
    const fixture = yield* make({ mercure: true })
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(() => fixture.state.baselines === 1)
    fixture.push("convo", { type: "conversation_stream_reset" })
    yield* wait(() => fixture.state.baselines === 2)
    fixture.push("convo", { type: "conversation_access_changed" })
    yield* wait(() => fixture.state.baselines === 3)
  }),
)

it.live("session_revoked purges the offline copy before publishing the revocation", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    const credential = yield* fixture.auth.current()
    if (!credential) return yield* Effect.die("Missing fixture credential")
    const chat: Jolli.GroupChat = {
      id,
      viewerId: 1,
      title: "Offline",
      courseId: "7",
      access: "participant",
      processing: false,
      group: { participants: [], formerPeople: [], aliases: [] },
      messages: [],
    }
    yield* Effect.promise(() =>
      fixture.cache.put(credential.cacheIdentity, chat, fixture.cache.version(credential.cacheIdentity, id)),
    )
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(() => fixture.state.baselines === 1)
    fixture.push("convo", { type: "session_revoked" })
    yield* wait(() => fixture.events.some((event) => event.type === "jolli.groupChat.revoked"))
    expect(yield* Effect.promise(() => fixture.cache.get(credential.cacheIdentity, id))).toBeUndefined()
    expect(fixture.events.some((event) => event.type === "jolli.groupChat.revoked" && event.data.chatID === id)).toBe(
      true,
    )
  }),
)

it.live("agent asks resolve on admission, serialize per chat, and forward their own response once", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    const reply = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>()
    fixture.state.post = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            reply.resolve(controller)
            controller.enqueue(record({ type: "message_received" }))
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      )
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(() => fixture.state.baselines === 1)
    yield* fixture.feed.sendMessage(id, { message: "help", clientRequestId: "request-1", mentionedAssistantId: 21 })
    const error = yield* fixture.feed
      .sendMessage(id, { message: "again", clientRequestId: "request-2", mentionedAssistantId: 21 })
      .pipe(Effect.flip)
    expect(error).toMatchObject({ status: 409, code: "agent_busy" })
    const controller = yield* Effect.promise(() => reply.promise)
    controller.enqueue(record({ type: "turn_start", turnId: "own" }))
    controller.enqueue(record({ type: "content_chunk", content: "own answer" }))
    yield* wait(() => fixture.contents().includes("own answer"))
    const changes = fixture.events.filter((event) => event.type === "jolli.groupChat.changed").length
    fixture.push("convo", { type: "content_chunk", content: "subscription duplicate" })
    fixture.push("convo", { type: "membership_changed" })
    yield* wait(() => fixture.events.filter((event) => event.type === "jolli.groupChat.changed").length > changes)
    controller.enqueue(record({ type: "processing_complete" }))
    controller.close()
    expect(fixture.contents()).not.toContain("subscription duplicate")
  }),
)

it.live("an ask refused before admission remains a refusal rather than an uncertain send", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    fixture.state.post = () =>
      new Response(record({ type: "error" }), { headers: { "content-type": "text/event-stream" } })
    const error = yield* fixture.feed
      .sendMessage(id, { message: "help", clientRequestId: "refused", mentionedAssistantId: 21 })
      .pipe(Effect.flip)
    expect(error).toMatchObject({ code: "message_refused" })
  }),
)

it.live("same-account reauthorization resets streams, ordinary refresh does not, and logout drops them", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(() => fixture.state.baselines === 1)
    yield* fixture.refresh()
    expect(fixture.events.filter((event) => event.type === "jolli.groupChat.reset")).toEqual([])
    yield* fixture.login("student", "replacement")
    yield* wait(() => fixture.state.active === 0)
    expect(fixture.events.filter((event) => event.type === "jolli.groupChat.reset").map((event) => event.data)).toEqual(
      [{ sameAccount: true }],
    )
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(() => fixture.state.baselines === 2)
    yield* fixture.logout()
    yield* wait(() => fixture.state.active === 0)
    expect(fixture.events.filter((event) => event.type === "jolli.groupChat.reset").map((event) => event.data)).toEqual(
      [{ sameAccount: true }, {}],
    )
  }),
)

it.live("an account switch drops old streams and cannot relay their queued content as the new account", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(() => fixture.state.baselines === 1)
    fixture.push("convo", { type: "content_chunk", content: "queued old answer" })
    yield* fixture.login("other-student", "other-token")
    yield* wait(() => fixture.state.active === 0)
    const reset = fixture.events.findLastIndex((event) => event.type === "jolli.groupChat.reset")
    expect(fixture.events.slice(reset + 1).some((event) => event.type === "jolli.groupChat.answer")).toBe(false)
    expect(fixture.events.filter((event) => event.type === "jolli.groupChat.reset").map((event) => event.data)).toEqual(
      [{}],
    )
  }),
)

it.live("resource and reference operations use the pinned account and course organization", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    const result = yield* fixture.feed.authorized((request, _chat, _resources, reference) =>
      reference.readJolliReference(request, {
        target: { kind: "course", courseId: "school:other:32" },
        reference: { kind: "material", materialId: 7 },
        operation: "read",
      }),
    )
    expect(result).toEqual({ title: "Fixture material" })
    expect(fixture.state.requests.at(-1)).toMatchObject({ org: "other", authorization: "Bearer fixture-token" })
  }),
)

it.live("composer catalog reads cannot send an old account's credential after replacement", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    const context = yield* Effect.context<never>()
    const run = Effect.runPromiseWith(context)
    const result = yield* fixture.feed
      .authorized(async (request, _chat, resources) => {
        await run(fixture.login("other-student", "replacement-token"))
        return resources.chatFeatures(request, id)
      })
      .pipe(Effect.result)
    if (result._tag !== "Failure") return yield* Effect.die("The old composer read succeeded after switching accounts")
    expect(result.failure).toMatchObject({ code: "account_changed", status: 409 })
    expect(
      fixture.state.requests.filter(
        (request) => request.path === "/api/agent/models" || request.path.endsWith("/assistant-choices"),
      ),
    ).toEqual([])
  }),
)

it.live("attachment uploads pin gateway registration while signed storage receives no gateway credential", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    const uploaded = yield* fixture.feed.uploadAttachment(
      id,
      new Request("http://localhost/upload", {
        method: "POST",
        headers: { "x-filename": "notes.txt", "x-file-size": "7" },
        body: "fixture",
      }),
    )
    expect(uploaded).toEqual({ id: 10, index: { status: "ready" } })
    expect(fixture.state.uploaded).toBe("fixture")
    expect(fixture.state.registered).toBe(1)
    expect(fixture.state.requests.find((request) => request.path === "/signed-upload")?.authorization).toBeNull()
    expect(fixture.state.requests.find((request) => request.path === "/api/attachments/10/register")).toMatchObject({
      org: "course",
      authorization: "Bearer fixture-token",
    })
  }),
)

it.live("notification mapping rejects missing, unknown, malformed, and cross-organization identifiers", () =>
  Effect.sync(() => {
    const allowed = new Set([`${org.tenantSlug}:${org.orgSlug}`, `${other.tenantSlug}:${other.orgSlug}`])
    const frame = {
      type: "notification:created",
      org,
      notification: { type: "group-chat-mention", payload: { recordId: "chat-1" } },
    }
    expect(notificationChat(frame, allowed)).toEqual({ type: "mention", id })
    expect(notificationChat({ ...frame, org: undefined }, allowed)).toBeUndefined()
    expect(notificationChat({ ...frame, org: { ...org, orgSlug: "unknown" } }, allowed)).toBeUndefined()
    expect(
      notificationChat(
        { ...frame, notification: { type: "group-chat-mention", payload: { recordId: "bad:id" } } },
        allowed,
      ),
    ).toBeUndefined()
  }),
)

it.live("an ambiguous stream refusal asks for a reread without revoking the chat", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    fixture.state.streamRefusal = () => Response.json({ error: "Tenant context required" }, { status: 404 })
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(() => fixture.events.some((event) => event.type === "jolli.groupChat.changed"))
    expect(fixture.events.some((event) => event.type === "jolli.groupChat.revoked")).toBe(false)
  }),
)

it.live("a stream's SSO requirement asks for a reread without treating access as revoked", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    fixture.state.streamRefusal = () => Response.json({ error: "sso_required", code: "sso_required" }, { status: 403 })
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(() => fixture.events.some((event) => event.type === "jolli.groupChat.changed"))
    expect(fixture.events.some((event) => event.type === "jolli.groupChat.revoked")).toBe(false)
  }),
)

it.live("baseline not_allowed identifies a reader and suppresses live answer text", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    fixture.state.baseline = () => Response.json({ code: "not_allowed" }, { status: 403 })
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(() => fixture.events.some((event) => event.type === "jolli.groupChat.changed"))
    fixture.push("convo", { type: "content_chunk", content: "hidden" })
    fixture.push("convo", { type: "group_message_added" })
    const count = fixture.events.filter((event) => event.type === "jolli.groupChat.changed").length
    yield* wait(() => fixture.events.filter((event) => event.type === "jolli.groupChat.changed").length > count)
    expect(fixture.contents()).toEqual([])
  }),
)

it.live("failed and truncated baselines are marked as partial rather than complete answers", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    fixture.state.baseline = () =>
      Response.json({
        running: true,
        truncated: true,
        frames: [{ type: "content_chunk", content: "incomplete prefix" }],
      })
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(() => fixture.events.some((event) => event.type === "jolli.groupChat.answer"))
    expect(
      fixture.events.some(
        (event) => event.type === "jolli.groupChat.answer" && event.data.reset && event.data.truncated,
      ),
    ).toBe(true)
    expect(fixture.contents()).toEqual([])
  }),
)

it.live("frame sequences restart for the next turn and orphaned turns refresh the record", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(
      () => fixture.state.baselines === 1 && fixture.events.some((event) => event.type === "jolli.groupChat.changed"),
    )
    fixture.push("convo", { type: "turn_start", turnId: "first", frameSeq: 1 })
    fixture.push("convo", { type: "content_chunk", content: "first", frameSeq: 2 })
    fixture.push("convo", { type: "turn_start", turnId: "next", frameSeq: 1 })
    fixture.push("convo", { type: "content_chunk", content: "next", frameSeq: 2 })
    yield* wait(() => fixture.contents().includes("next"))
    expect(fixture.contents()).toEqual(["first", "next"])
    const changed = fixture.events.filter((event) => event.type === "jolli.groupChat.changed").length
    fixture.push("convo", { type: "agent_turn_orphaned" })
    yield* wait(() => fixture.events.filter((event) => event.type === "jolli.groupChat.changed").length > changed)
  }),
)

for (const opened of [false, true])
  it.effect(`${opened ? "short-lived" : "failed"} conversation connections retry with exponential backoff`, () =>
    Effect.gen(function* () {
      const timing = yield* recordSleeps
      const fixture = yield* make({ clock: timing.clock })
      fixture.state.streamRefusal = () =>
        opened
          ? new Response(record({ type: "connected" }), { headers: { "content-type": "text/event-stream" } })
          : Response.json({ error: "temporarily unavailable" }, { status: 503 })
      yield* fixture.openClient()
      yield* fixture.feed.watch("window-1", id, true)
      const requests = () =>
        fixture.state.requests.filter((request) => request.path === "/api/agent/convos/chat-1/stream").length
      yield* wait(() => requests() === 1 && timing.sleeps.includes(1000))
      yield* TestClock.adjust("999 millis")
      expect(requests()).toBe(1)
      yield* TestClock.adjust("1 millis")
      yield* wait(() => requests() === 2 && timing.sleeps.includes(2000))
      yield* TestClock.adjust("1999 millis")
      expect(requests()).toBe(2)
      yield* TestClock.adjust("1 millis")
      yield* wait(() => requests() === 3 && timing.sleeps.includes(4000))
    }),
  )

it.live("an ambiguous baseline refusal resets the answer before later text arrives", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    fixture.state.baseline = () => Response.json({ code: "tenant_resolution_failed" }, { status: 403 })
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(() => fixture.events.some((event) => event.type === "jolli.groupChat.changed"))
    const reset = fixture.events.findIndex((event) => event.type === "jolli.groupChat.answer")
    expect(fixture.events[reset]).toMatchObject({
      type: "jolli.groupChat.answer",
      data: { type: "baseline", reset: true, truncated: true },
    })
    fixture.push("convo", { type: "content_chunk", content: "after refused baseline" })
    yield* wait(() => fixture.contents().includes("after refused baseline"))
    expect(
      fixture.events.findIndex(
        (event) => event.type === "jolli.groupChat.answer" && event.data.content === "after refused baseline",
      ),
    ).toBeGreaterThan(reset)
    expect(fixture.events.some((event) => event.type === "jolli.groupChat.revoked")).toBe(false)
  }),
)

it.effect("a silent conversation stream expires after the keepalive deadline and reconnects", () =>
  Effect.gen(function* () {
    const timing = yield* recordSleeps
    const fixture = yield* make({ clock: timing.clock })
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    const requests = () =>
      fixture.state.requests.filter((request) => request.path === "/api/agent/convos/chat-1/stream").length
    yield* wait(() => fixture.state.baselines === 1 && timing.sleeps.includes(90_000))
    yield* TestClock.adjust("89 seconds")
    expect(requests()).toBe(1)
    yield* TestClock.adjust("1 second")
    yield* advance(() => requests() === 2 && fixture.state.baselines === 2)
    fixture.push("convo", { type: "content_chunk", content: "after idle reconnect" })
    yield* wait(() => fixture.contents().includes("after idle reconnect"))
    expect(fixture.state.closed).toBeGreaterThan(0)
    expect(fixture.events.some((event) => event.type === "jolli.groupChat.revoked")).toBe(false)
  }),
)

for (const complete of [false, true])
  it.effect(
    `an oversized ${complete ? "complete" : "incomplete"} conversation frame is cancelled and the feed reconnects`,
    () =>
      Effect.gen(function* () {
        const fixture = yield* make()
        const cancelled = { value: false }
        fixture.state.streamRefusal = () => {
          fixture.state.streamRefusal = undefined
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  complete
                    ? record({ type: "content_chunk", content: "x".repeat(3 * 1024 * 1024) })
                    : new TextEncoder().encode(`data: ${"x".repeat(3 * 1024 * 1024)}`),
                )
              },
              cancel() {
                cancelled.value = true
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          )
        }
        yield* fixture.openClient()
        yield* fixture.feed.watch("window-1", id, true)
        yield* wait(() => cancelled.value)
        yield* advance(
          () =>
            fixture.state.requests.filter((request) => request.path === "/api/agent/convos/chat-1/stream").length >=
              2 && fixture.state.active >= 3,
        )
        fixture.push("convo", { type: "content_chunk", content: "after oversized frame" })
        yield* wait(() => fixture.contents().includes("after oversized frame"))
        expect(fixture.events.some((event) => event.type === "jolli.groupChat.revoked")).toBe(false)
      }),
  )

it.live("without a hub, notifications subscribe in every course organization", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    yield* fixture.openClient()
    yield* wait(
      () => fixture.state.requests.filter((request) => request.path === "/api/notifications/stream").length === 2,
    )
    expect(
      fixture.state.requests
        .filter((request) => request.path === "/api/notifications/stream")
        .map((request) => request.org)
        .sort(),
    ).toEqual([null, other.orgSlug])
    expect(fixture.state.requests.some((request) => request.path === "/hub")).toBe(false)
    fixture.push("notifications", {
      type: "notification:created",
      org: other,
      notification: { type: "group-chat-mention", payload: { recordId: "other-chat" } },
    })
    yield* wait(() =>
      fixture.events.some(
        (event) => event.type === "jolli.groupChat.mention" && event.data.chatID === "school:other:other-chat",
      ),
    )
  }),
)

it.live("a reader rewatch after reauthorization restarts fallback mention notifications", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    yield* fixture.openClient()
    yield* fixture.feed.access(id, "reader")
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(
      () => fixture.events.some((event) => event.type === "jolli.groupChat.changed") && fixture.state.active >= 3,
    )
    yield* fixture.login("student", "reauthorized-reader-token")
    yield* wait(() => fixture.state.active === 0)
    const before = fixture.events.length
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(
      () => fixture.state.requests.filter((request) => request.path === "/api/notifications/stream").length === 4,
    )
    fixture.push("notifications", {
      type: "notification:created",
      org,
      notification: { type: "group-chat-mention", payload: { recordId: "chat-1" } },
    })
    yield* wait(() => fixture.events.slice(before).some((event) => event.type === "jolli.groupChat.mention"))
    expect(fixture.state.baselines).toBe(0)
    expect(fixture.contents()).toEqual([])
  }),
)

it.live("an interrupted ask rejoins the subscription before releasing its answer suppression", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    fixture.state.post = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(record({ type: "message_received" }))
            controller.enqueue(record({ type: "turn_start", turnId: "own" }))
            controller.enqueue(record({ type: "content_chunk", content: "prefix" }))
            controller.close()
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      )
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(() => fixture.state.baselines === 1)
    fixture.state.baseline = () =>
      Response.json({
        running: true,
        throughFrameSeq: 2,
        frames: [
          { type: "turn_start", turnId: "own", frameSeq: 1 },
          { type: "content_chunk", content: "joined", frameSeq: 2 },
        ],
      })
    yield* fixture.feed.sendMessage(id, { message: "help", clientRequestId: "interrupted", mentionedAssistantId: 21 })
    yield* wait(() => fixture.state.baselines === 2 && fixture.contents().includes("joined"))
    fixture.push("convo", { type: "content_chunk", content: "continuation", frameSeq: 3 })
    yield* wait(() => fixture.contents().includes("continuation"))
  }),
)

it.live("a pending admission is aborted when credentials are replaced", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    const arrived = Promise.withResolvers<void>()
    fixture.state.post = (request) =>
      new Promise<Response>((resolve) => {
        arrived.resolve()
        request.signal.addEventListener("abort", () => resolve(new Response(null, { status: 409 })), { once: true })
      })
    const pending = yield* fixture.feed
      .sendMessage(id, { message: "help", clientRequestId: "pending", mentionedAssistantId: 21 })
      .pipe(Effect.result, Effect.forkChild({ startImmediately: true }))
    yield* Effect.promise(() => arrived.promise)
    yield* fixture.login("other-student", "other-token")
    const result = yield* Fiber.join(pending)
    if (result._tag !== "Failure") return yield* Effect.die("The old admission succeeded after switching accounts")
    expect(result.failure).toMatchObject({ code: "account_changed", status: 409 })
  }),
)

it.live("cross-process signout is detected before another old upstream event can be delivered", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(() => fixture.state.baselines === 1)
    yield* fixture.externalLogout()
    fixture.push("convo", { type: "content_chunk", content: "after external logout" })
    fixture.push("notifications", {
      type: "notification:created",
      org,
      notification: { type: "group-chat-mention", payload: { recordId: "chat-1" } },
    })
    yield* wait(
      () => fixture.events.some((event) => event.type === "jolli.groupChat.reset") && fixture.state.active === 0,
    )
    expect(fixture.contents()).not.toContain("after external logout")
    expect(fixture.events.some((event) => event.type === "jolli.groupChat.mention")).toBe(false)
  }),
)

it.live("an authorized reference already in flight fails account_changed on replacement", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    const arrived = Promise.withResolvers<void>()
    const reply = Promise.withResolvers<Response>()
    fixture.state.resource = () => {
      arrived.resolve()
      return reply.promise
    }
    const pending = yield* fixture.feed
      .authorized((request, _chat, _resources, reference) =>
        reference.readJolliReference(request, {
          target: { kind: "course", courseId: "school:other:32" },
          reference: { kind: "material", materialId: 7 },
          operation: "read",
        }),
      )
      .pipe(Effect.result, Effect.forkChild({ startImmediately: true }))
    yield* Effect.promise(() => arrived.promise)
    yield* fixture.login("other-student", "other-token")
    reply.resolve(Response.json({ title: "old account material" }))
    const result = yield* Fiber.join(pending)
    if (result._tag !== "Failure") return yield* Effect.die("The old reference succeeded after switching accounts")
    expect(result.failure).toMatchObject({ code: "account_changed", status: 409 })
  }),
)
