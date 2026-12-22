import { Database } from "@opencode-ai/core/database/database"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { afterEach, expect } from "bun:test"
import { Deferred, Effect, Exit, Fiber } from "effect"
import { disposeInstance } from "../../src/effect/instance-registry"
import { MessageID, SessionID } from "../../src/session/schema"
import { SessionRunState } from "../../src/session/run-state"
import { SessionStatus } from "../../src/session/status"
import { disposeAllInstances, TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([SessionRunState.node, SessionStatus.node, CrossSpawnSpawner.node, Database.node]),
  ),
)

afterEach(disposeAllInstances)

const reply = { info: { id: MessageID.make("msg_run"), role: "assistant" }, parts: [] } as never

const interrupted = { info: { id: MessageID.make("msg_interrupted"), role: "assistant" }, parts: [] } as never

const run = (kind: "reply" | "command", id: string, until: Deferred.Deferred<void>) =>
  SessionRunState.Service.use((runs) =>
    runs[kind === "reply" ? "ensureRunning" : "startShell"](
      SessionID.make(id),
      Effect.die("interrupted"),
      Deferred.await(until).pipe(Effect.as(reply)),
    ),
  )

/** A reply that is asked for by `sessionID` and gives `reply`, or `interrupted` if it was stopped. */
const start = (sessionID: SessionID, until: Deferred.Deferred<void>, onStart: Effect.Effect<unknown> = Effect.void) =>
  SessionRunState.Service.use((runs) =>
    runs.ensureRunning(
      sessionID,
      Effect.succeed(interrupted),
      onStart.pipe(Effect.andThen(Deferred.await(until)), Effect.as(reply)),
    ),
  )

const reload = Effect.gen(function* () {
  const { directory } = yield* TestInstance
  yield* Effect.promise(() => disposeInstance(directory, "reopened"))
})

for (const kind of ["reply", "command"] as const) {
  it.instance(`a ${kind} that begins while the instance is loaded again runs after that`, () =>
    Effect.gen(function* () {
      const runs = yield* SessionRunState.Service
      const until = yield* Deferred.make<void>()
      const late = yield* runs.quiet(
        Effect.gen(function* () {
          // Nothing was running, and this comes before what was there is taken down.
          const late = yield* run(kind, "ses_late", until).pipe(Effect.forkScoped({ startImmediately: true }))
          yield* reload
          return late
        }),
      )
      yield* Deferred.succeed(until, undefined)
      expect(yield* Fiber.join(late)).toBe(reply)
    }),
  )
}

it.instance("a reply that begins as the last one ends is not cancelled", () =>
  Effect.gen(function* () {
    const runs = yield* SessionRunState.Service
    const first = yield* Deferred.make<void>()
    const second = yield* Deferred.make<void>()
    const events: string[] = []
    const replies = yield* run("reply", "ses_first", first).pipe(
      Effect.tap(() => Effect.sync(() => events.push("first ended"))),
      Effect.andThen(run("reply", "ses_second", second)),
      Effect.forkChild({ startImmediately: true }),
    )
    const loaded = yield* runs
      .quiet(reload.pipe(Effect.tap(() => Effect.sync(() => events.push("loaded")))))
      .pipe(Effect.forkChild({ startImmediately: true }))
    yield* Effect.sleep("20 millis")
    expect(events).toEqual([])
    yield* Deferred.succeed(first, undefined)
    yield* Effect.sleep("20 millis")
    yield* Deferred.succeed(second, undefined)
    // Before or after the second one: both are fine, as long as it is not in the middle of it.
    expect(yield* Fiber.join(replies)).toBe(reply)
    yield* Fiber.join(loaded)
    expect(events).toContain("loaded")
  }),
)

it.instance("goes on with replies when the instance could not be loaded again", () =>
  Effect.gen(function* () {
    const runs = yield* SessionRunState.Service
    const until = yield* Deferred.make<void>()
    const late = yield* runs
      .quiet(
        run("reply", "ses_late", until).pipe(
          Effect.forkScoped({ startImmediately: true }),
          Effect.flatMap((late) => Effect.fail(late)),
        ),
      )
      .pipe(Effect.flip)
    yield* Deferred.succeed(until, undefined)
    expect(yield* Fiber.join(late)).toBe(reply)
  }),
)

it.instance("the instance is loaded again by one at a time", () =>
  Effect.gen(function* () {
    const runs = yield* SessionRunState.Service
    const first = yield* Deferred.make<void>()
    const events: string[] = []
    const one = yield* runs
      .quiet(Deferred.await(first).pipe(Effect.andThen(Effect.sync(() => events.push("first")))))
      .pipe(Effect.forkChild({ startImmediately: true }))
    const two = yield* runs
      .quiet(Effect.sync(() => events.push("second")))
      .pipe(Effect.forkChild({ startImmediately: true }))
    yield* Effect.sleep("20 millis")
    expect(events).toEqual([])
    yield* Deferred.succeed(first, undefined)
    yield* Fiber.join(one)
    yield* Fiber.join(two)
    expect(events).toEqual(["first", "second"])
  }),
)

it.instance("a reply that waits for the instance is shown as busy", () =>
  Effect.gen(function* () {
    const runs = yield* SessionRunState.Service
    const status = yield* SessionStatus.Service
    const until = yield* Deferred.make<void>()
    const late = SessionID.make("ses_late")
    const fiber = yield* runs.quiet(
      Effect.gen(function* () {
        const fiber = yield* start(late, until).pipe(Effect.forkScoped({ startImmediately: true }))
        yield* Effect.sleep("20 millis")
        expect(yield* status.get(late)).toEqual({ type: "busy" })
        expect(Exit.isFailure(yield* runs.assertNotBusy(late).pipe(Effect.exit))).toBe(true)
        return fiber
      }),
    )
    yield* Deferred.succeed(until, undefined)
    yield* Fiber.join(fiber)
    expect(yield* status.get(late)).toEqual({ type: "idle" })
    yield* runs.assertNotBusy(late)
  }),
)

for (const reloaded of [false, true]) {
  it.instance(
    `a reply that waits for the instance can be stopped ${reloaded ? "after" : "before"} the old one is gone`,
    () =>
      Effect.gen(function* () {
        const runs = yield* SessionRunState.Service
        const status = yield* SessionStatus.Service
        const until = yield* Deferred.make<void>()
        const late = SessionID.make("ses_late")
        const started: string[] = []
        const fiber = yield* runs.quiet(
          Effect.gen(function* () {
            const fiber = yield* start(
              late,
              until,
              Effect.sync(() => started.push("late")),
            ).pipe(Effect.forkScoped({ startImmediately: true }))
            yield* Effect.sleep("20 millis")
            if (reloaded) yield* reload
            yield* runs.cancel(late)
            if (!reloaded) yield* reload
            return fiber
          }),
        )
        yield* Deferred.succeed(until, undefined)
        expect(yield* Fiber.join(fiber)).toBe(interrupted)
        expect(started).toEqual([])
        expect(yield* status.get(late)).toEqual({ type: "idle" })
      }),
  )
}

it.instance("a caller that goes away while it waits for the instance leaves no busy session", () =>
  Effect.gen(function* () {
    const runs = yield* SessionRunState.Service
    const status = yield* SessionStatus.Service
    const until = yield* Deferred.make<void>()
    const late = SessionID.make("ses_late")
    yield* runs.quiet(
      Effect.gen(function* () {
        const fiber = yield* start(late, until).pipe(Effect.forkScoped({ startImmediately: true }))
        yield* Effect.sleep("20 millis")
        yield* Fiber.interrupt(fiber)
        expect(yield* status.get(late)).toEqual({ type: "idle" })
        yield* runs.assertNotBusy(late)
      }),
    )
  }),
)

it.instance("a reply that begins after everything was stopped runs in the new instance", () =>
  Effect.gen(function* () {
    const runs = yield* SessionRunState.Service
    const until = yield* Deferred.make<void>()
    const running = yield* start(SessionID.make("ses_running"), until).pipe(
      Effect.forkScoped({ startImmediately: true }),
    )
    const late = yield* runs.stop(
      "Stopped.",
      Effect.gen(function* () {
        expect(yield* Fiber.join(running)).toBe(interrupted)
        const late = yield* start(SessionID.make("ses_late"), until).pipe(Effect.forkScoped({ startImmediately: true }))
        yield* Effect.sleep("20 millis")
        yield* reload
        return late
      }),
    )
    yield* Deferred.succeed(until, undefined)
    expect(yield* Fiber.join(late)).toBe(reply)
  }),
)
