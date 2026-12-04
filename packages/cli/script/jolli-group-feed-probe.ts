import { Effect, Exit, Scope } from "effect"
import { id, layer, make, org, until } from "../../core/test/fixture/jolli-group-feed.js"

/** Compiled CLI coverage for the real Core feed, with isolated credentials and loopback Mercure. */
export async function verifyGroupFeed() {
  await Effect.gen(function* () {
    const fixture = yield* make({ mercure: true })
    const client = yield* fixture.openClient("compiled-event-stream")
    yield* fixture.feed.watch("compiled-event-stream", id, true)
    yield* Effect.promise(() =>
      until(() => fixture.state.baselines === 1 && fixture.state.checks === 1 && fixture.state.active >= 2),
    )
    fixture.push("notifications", {
      type: "notification:created",
      org,
      notification: { type: "group-chat-mention", payload: { recordId: "chat-1" } },
    })
    fixture.push("convo", { type: "content_chunk", content: "compiled group answer" })
    yield* Effect.promise(() =>
      until(
        () =>
          fixture.events.some((event) => event.type === "jolli.groupChat.mention") &&
          fixture.contents().includes("compiled group answer"),
      ),
    )
    yield* fixture.login("student", "compiled-replacement-token")
    yield* Effect.promise(() => until(() => fixture.state.active === 0))
    if (!fixture.events.some((event) => event.type === "jolli.groupChat.reset" && event.data.sameAccount))
      return yield* Effect.die(new Error("Compiled group feed did not preserve the same-account reset"))
    yield* fixture.feed.watch("compiled-event-stream", id, true)
    yield* Effect.promise(() => until(() => fixture.state.baselines === 2))
    yield* fixture.logout()
    yield* Effect.promise(() => until(() => fixture.state.active === 0))
    if (!fixture.events.some((event) => event.type === "jolli.groupChat.reset" && !event.data.sameAccount))
      return yield* Effect.die(new Error("Compiled group feed did not reset on logout"))
    yield* Scope.close(client, Exit.void)
    if (fixture.state.opened !== fixture.state.closed)
      return yield* Effect.die(new Error("Compiled group feed retained an upstream subscription"))
  }).pipe(Effect.scoped, Effect.provide(layer), Effect.runPromise)
}
