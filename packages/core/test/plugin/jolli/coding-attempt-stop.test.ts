import { describe, expect } from "bun:test"
import { Bus } from "@opencode/core/bus"
import { Credential } from "@opencode/core/credential"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { JolliCodingAttempts } from "@opencode/core/plugin/jolli/coding-attempt-stop"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { TestClock } from "effect/testing"
import type { AccountIdentity } from "../../../src/plugin/jolli/gateway-auth.js"
import { tempGlobalLayer } from "../../fixture/global"
import { offlineModels } from "../../fixture/models"
import { tmpdirScoped } from "../../fixture/tmpdir"
import { testEffect } from "../../lib/effect.js"

const tracker = testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, JolliCodingAttempts.node]), []),
)

const interrupted: string[] = []
/** Sessions whose execution has ended: every other one is running, as `interrupt` answers. */
const idle = new Set<string>()
const sessions = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Database.node, Bus.node, Session.node, LocationServiceMap.node, JolliCodingAttempts.node]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      Global.node.replace(tempGlobalLayer),
      SessionExecution.node.replace(
        Layer.succeed(
          SessionExecution.Service,
          SessionExecution.Service.of({
            active: Effect.succeed(new Set()),
            isActive: (sessionID) => Effect.succeed(!idle.has(sessionID)),
            resume: () => Effect.void,
            wake: () => Effect.void,
            interrupt: (sessionID, _options, notify) =>
              Effect.gen(function* () {
                if (idle.has(sessionID)) return false
                if (notify) yield* notify
                interrupted.push(sessionID)
                return true
              }),
            awaitIdle: () => Effect.void,
          }),
        ),
      ),
      offlineModels,
    ],
  ),
)

const attempt = (sessionID: string, executionID: string, clientAttemptId: string) => ({
  sessionID: Session.ID.make(sessionID),
  executionID,
  turnId: "msg_turn",
  clientAttemptId,
})

/** Records which attempt each report names when it runs. */
const reporter = () => {
  const reported: string[] = []
  return {
    reported,
    report: (name: string) => Effect.sync(() => void reported.push(name)),
    take: (attempts: JolliCodingAttempts.Interface, sessionID: string) =>
      attempts.take(Session.ID.make(sessionID)).pipe(Effect.flatMap((report) => report ?? Effect.void)),
  }
}

describe("Jolli coding attempt stop", () => {
  tracker.effect("takes only the latest attempt, once, and refuses the stopped drain's later steps", () =>
    Effect.gen(function* () {
      const attempts = yield* JolliCodingAttempts.Service
      const probe = reporter()
      yield* attempts.record(attempt("ses_latest", "drain", "first-step"), probe.report("first-step"))
      // A retry or the step after a tool call runs as a newer attempt of the same drain; a Stop during its tool
      // phase still names it, since no newer request replaced it.
      yield* attempts.record(attempt("ses_latest", "drain", "tool-step"), probe.report("tool-step"))

      yield* probe.take(attempts, "ses_latest")
      yield* attempts.record(attempt("ses_latest", "drain", "late-continuation"), probe.report("late-continuation"))
      yield* probe.take(attempts, "ses_latest")
      expect(probe.reported).toEqual(["tool-step"])

      // A successor drain records afresh.
      yield* attempts.record(attempt("ses_latest", "successor", "next"), probe.report("next"))
      yield* probe.take(attempts, "ses_latest")
      expect(probe.reported).toEqual(["tool-step", "next"])
    }),
  )

  tracker.effect("a drain that ends without an explicit Stop leaves nothing to report", () =>
    Effect.gen(function* () {
      const attempts = yield* JolliCodingAttempts.Service
      const bus = yield* Bus.Service
      const probe = reporter()
      const endings = [
        () => bus.publish(SessionEvent.Execution.Succeeded, { sessionID: Session.ID.make("ses_end_0") }),
        () =>
          bus.publish(SessionEvent.Execution.Failed, {
            sessionID: Session.ID.make("ses_end_1"),
            error: { type: "provider", message: "stream dropped" },
          }),
        () =>
          bus.publish(SessionEvent.Execution.Interrupted, {
            sessionID: Session.ID.make("ses_end_2"),
            reason: "shutdown",
          }),
        // A successor that starts before anything took the old attempt drops it too.
        () => bus.publish(SessionEvent.Execution.Started, { sessionID: Session.ID.make("ses_end_3") }),
      ]
      for (const [index, end] of endings.entries()) {
        yield* attempts.record(attempt(`ses_end_${index}`, "drain", `attempt-${index}`), probe.report(`${index}`))
        yield* end()
        yield* probe.take(attempts, `ses_end_${index}`)
      }
      expect(probe.reported).toEqual([])
    }),
  )

  tracker.effect("one session's drain ending keeps another session's attempt", () =>
    Effect.gen(function* () {
      const attempts = yield* JolliCodingAttempts.Service
      const bus = yield* Bus.Service
      const probe = reporter()
      yield* attempts.record(attempt("ses_kept", "drain", "kept"), probe.report("kept"))
      yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: Session.ID.make("ses_other") })
      yield* probe.take(attempts, "ses_kept")
      expect(probe.reported).toEqual(["kept"])
    }),
  )

  tracker.effect("a report gives up silently after eight seconds or on a failure, and needs cancel support", () =>
    Effect.gen(function* () {
      const identity: AccountIdentity = {
        cacheIdentity: "account",
        generation: "generation",
        deployment: "https://auth.jolli.ai",
        tenant: "https://school.jolli.ai",
        connection: {
          type: "credential" as const,
          id: Credential.ID.make("cred_stop"),
          label: "Student",
          method: "oauth",
        },
        source: "stored" as const,
      }
      const calls: unknown[] = []
      const stalled = JolliCodingAttempts.cancellation(
        { cancelAttempt: (...input) => Effect.sync(() => void calls.push(input)).pipe(Effect.andThen(Effect.never)) },
        identity,
        { ...attempt("ses_slow", "drain", "slow"), org: { tenantSlug: "shared", orgSlug: "math" } },
      ).pipe(Effect.forkChild({ startImmediately: true }))
      const fiber = yield* stalled
      yield* TestClock.adjust("7 seconds")
      expect(fiber.pollUnsafe()).toBeUndefined()
      yield* TestClock.adjust("1 second")
      yield* Fiber.join(fiber)
      expect(calls).toEqual([
        [
          identity,
          { tenantSlug: "shared", orgSlug: "math" },
          "ses_slow",
          { turnId: "msg_turn", clientAttemptId: "slow" },
        ],
      ])
      yield* JolliCodingAttempts.cancellation(
        { cancelAttempt: () => Effect.die(new Error("offline")) },
        identity,
        attempt("ses_failed", "drain", "failed"),
      )
      yield* JolliCodingAttempts.cancellation({}, identity, attempt("ses_unsupported", "drain", "unsupported"))
    }),
  )

  sessions.live(
    "an explicit Stop reports the running attempt before interrupting, without waiting for the report",
    () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        const session = yield* Session.Service
        const attempts = yield* JolliCodingAttempts.Service
        const created = yield* session.create({ location: { directory: AbsolutePath.make(tmp.path) } })
        yield* Effect.gen(function* () {
          const hooks = yield* PluginHooks.Service
          const seen: string[] = []
          yield* hooks.register("session", "experimental.interrupt", (event) =>
            Effect.sync(() => void seen.push(`${event.sessionID}:${interrupted.length}`)),
          )
          yield* hooks.register("session", "experimental.interrupt", JolliCodingAttempts.stopped(attempts))
          const started = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const done = yield* Deferred.make<void>()
          const reported: string[] = []
          yield* attempts.record(
            attempt(created.id, "drain", "running"),
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined)
              // The gateway is slow; the local interruption must not wait for it.
              yield* Deferred.await(release)
              reported.push("running")
              yield* Deferred.succeed(done, undefined)
            }),
          )

          interrupted.length = 0
          expect(yield* session.interrupt(created.id)).toBe(true)
          expect(seen).toEqual([`${created.id}:0`])
          expect(interrupted).toEqual([created.id])
          yield* Deferred.await(started)
          expect(reported).toEqual([])
          yield* Deferred.succeed(release, undefined)
          yield* Deferred.await(done)
          expect(reported).toEqual(["running"])

          // A second Stop of the same drain reports nothing more, but still interrupts.
          yield* session.interrupt(created.id)
          expect(interrupted).toEqual([created.id, created.id])
          expect(reported).toEqual(["running"])

          // Once the execution has ended, a Stop announces nothing to plugins.
          idle.add(created.id)
          expect(yield* session.interrupt(created.id)).toBe(false)
          expect(interrupted).toEqual([created.id, created.id])
          expect(seen).toEqual([`${created.id}:0`, `${created.id}:1`])
        }).pipe(Effect.provide(LocationServiceMap.Service.get(created.location)))
      }),
  )

  sessions.live("a failing or hanging interrupt hook never prevents the interruption or the Jolli report", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const session = yield* Session.Service
      const attempts = yield* JolliCodingAttempts.Service
      const created = yield* session.create({ location: { directory: AbsolutePath.make(tmp.path) } })
      yield* Effect.gen(function* () {
        const hooks = yield* PluginHooks.Service
        // Registered before Jolli's: neither may hold it back.
        yield* hooks.register("session", "experimental.interrupt", () => Effect.die(new Error("broken plugin")))
        yield* hooks.register("session", "experimental.interrupt", () => Effect.never)
        yield* hooks.register("session", "experimental.interrupt", JolliCodingAttempts.stopped(attempts))
        const reported = yield* Deferred.make<void>()
        yield* attempts.record(attempt(created.id, "drain", "running"), Deferred.succeed(reported, undefined))
        interrupted.length = 0
        const started = Date.now()
        expect(yield* session.interrupt(created.id)).toBe(true)
        expect(Date.now() - started).toBeLessThan(5_000)
        expect(interrupted).toEqual([created.id])
        yield* Deferred.await(reported)
      }).pipe(Effect.provide(LocationServiceMap.Service.get(created.location)))
      // A Session that is not known, or whose Location is not running, interrupts without any hook.
      interrupted.length = 0
      yield* session.interrupt(Session.ID.make("ses_unknown"))
      expect(interrupted).toEqual(["ses_unknown"])
    }),
  )
})
