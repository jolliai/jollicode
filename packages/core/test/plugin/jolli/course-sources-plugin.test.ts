import { expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin/effect"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Deferred, Effect, PubSub, Schema } from "effect"
import { JolliCourseSources } from "../../../src/plugin/jolli/course-sources.js"
import { host } from "../host.js"

// The TUI redraws an answer's sources on this event, so every selection Core finishes must reach the RPC event.
test("each finished selection is published as the plugin's settled RPC event", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const settled =
          yield* PubSub.unbounded<Schema.Schema.Type<typeof JolliCourseSources.Definition.events.settled.schema>>()
        const emitted: unknown[] = []
        const second = yield* Deferred.make<void>()
        const registered: { methods?: string[] } = {}
        const rpc = Object.assign(
          () => {
            throw new Error("unused rpc.client")
          },
          {
            register: (definition: { readonly id: string }, handlers: Record<string, unknown>) => {
              expect(definition.id).toBe("jolli.course-sources")
              registered.methods = Object.keys(handlers).toSorted()
              return Effect.succeed({
                events: {
                  emit: (name: string, event: unknown) =>
                    Effect.sync(() => emitted.push([name, event])).pipe(
                      Effect.andThen((count) => (count === 2 ? Deferred.succeed(second, undefined) : Effect.void)),
                    ),
                },
              })
            },
          },
        )
        // SAFETY: the plugin only registers its RPC and emits events on the returned handle.
        const ctx = host({ rpc: rpc as unknown as Plugin.Context["rpc"] })
        yield* JolliCourseSources.Plugin.effect(ctx).pipe(
          Effect.provideService(
            JolliCourseSources.Service,
            JolliCourseSources.Service.of({
              completed: () => Effect.void,
              get: () => Effect.succeed([]),
              answers: () => Effect.succeed([]),
              settled,
            }),
          ),
        )
        const first = { sessionID: Session.ID.make("ses_a"), messageID: SessionMessage.ID.make("msg_a") }
        const next = { sessionID: Session.ID.make("ses_a"), messageID: SessionMessage.ID.make("msg_b") }
        yield* PubSub.publish(settled, first)
        yield* PubSub.publish(settled, next)
        yield* Deferred.await(second).pipe(Effect.timeout("2 seconds"))
        expect(registered.methods).toEqual(["answers", "get"])
        expect(emitted).toEqual([
          ["settled", first],
          ["settled", next],
        ])
      }),
    ),
  ))
