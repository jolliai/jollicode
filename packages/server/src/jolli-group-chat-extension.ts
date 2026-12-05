export * as JolliGroupChatExtension from "./jolli-group-chat-extension"

import { JolliGroupChatFeed } from "@opencode/core/plugin/jolli/group-chat-feed"
import { KeyedMutex } from "@opencode/core/effect/keyed-mutex"
import { Jolli } from "@opencode/schema/jolli"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Exit, Layer, Scope, Stream } from "effect"
import { EventFeed } from "./event-feed"

type Send = Parameters<EventFeed.Extension["open"]>[1]
type Attached = { readonly send: Send; readonly scope: Scope.Scope; subscription?: Scope.Closeable }

export interface Interface {
  readonly attach: (stream: string, send: Send) => Effect.Effect<void, never, Scope.Scope>
  readonly subscribe: (stream: string) => Effect.Effect<boolean>
  readonly unsubscribe: (stream: string) => Effect.Effect<boolean>
  readonly watch: (stream: string, chatID: Jolli.GroupChatID, active: boolean) => Effect.Effect<boolean, unknown>
}

/**
 * An event subscription alone never opens a Jolli connection; the explicit subscribe owns that lease. It lives in a
 * child of the event stream's scope, so unsubscribe releases it while the stream stays open, and closing the stream
 * still releases it. Subscribe and unsubscribe are serialized per stream, and a subscription counts only once its
 * lease is established.
 */
export const make: (feed: JolliGroupChatFeed.Interface) => Effect.Effect<Interface> = Effect.fn(
  "JolliGroupChatExtension.make",
)(function* (feed) {
  const streams = new Map<string, Attached>()
  const locks = yield* KeyedMutex.make<string>()
  return {
    attach: (stream: string, send: Send) =>
      Effect.gen(function* () {
        const scope = yield* Scope.Scope
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const attached: Attached = { scope, send }
            streams.set(stream, attached)
            return attached
          }),
          (attached) =>
            Effect.sync(() => {
              if (streams.get(stream) === attached) streams.delete(stream)
            }),
        )
      }),
    subscribe: (stream: string) =>
      locks.withLock(stream)(
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const attached = streams.get(stream)
            if (!attached || attached.scope.state._tag === "Closed") return false
            if (attached.subscription) return true
            const subscription = yield* Scope.fork(attached.scope)
            yield* restore(
              Effect.gen(function* () {
                yield* Stream.runForEach(feed.eventsFor(stream), attached.send).pipe(
                  Effect.forkScoped({ startImmediately: true }),
                )
                yield* feed.connect(stream)
              }).pipe(Scope.provide(subscription)),
            ).pipe(Effect.onError((cause) => Scope.close(subscription, Exit.failCause(cause))))
            if (streams.get(stream) !== attached || subscription.state._tag === "Closed") {
              yield* Scope.close(subscription, Exit.void)
              return false
            }
            attached.subscription = subscription
            return true
          }),
        ),
      ),
    unsubscribe: (stream: string) =>
      locks.withLock(stream)(
        Effect.suspend(() => {
          const attached = streams.get(stream)
          if (!attached) return Effect.succeed(false)
          const subscription = attached.subscription
          attached.subscription = undefined
          return subscription ? Scope.close(subscription, Exit.void).pipe(Effect.as(true)) : Effect.succeed(true)
        }),
      ),
    watch: (stream: string, chatID: Jolli.GroupChatID, active: boolean) =>
      Effect.suspend(() =>
        streams.get(stream)?.subscription ? feed.watch(stream, chatID, active) : Effect.succeed(false),
      ),
  }
})

export class Service extends Context.Service<Service, Interface>()("@opencode/server/JolliGroupChatExtension") {}

export const node = makeGlobalNode({
  service: Service,
  deps: [JolliGroupChatFeed.node],
  layer: Layer.effect(
    Service,
    Effect.gen(function* () {
      const feed = yield* JolliGroupChatFeed.Service
      return yield* make(feed)
    }),
  ),
})

export const extension = Effect.gen(function* () {
  const store = yield* Service
  return { open: (stream, send) => store.attach(stream, send) } satisfies EventFeed.Extension
})
