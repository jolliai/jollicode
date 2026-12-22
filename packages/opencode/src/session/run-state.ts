import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { InstanceState } from "@/effect/instance-state"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Runner } from "@/effect/runner"
import { BackgroundJob } from "@/background/job"
import { EventV2Bridge } from "@/event-v2-bridge"
import { NamedError } from "@opencode-ai/core/util/error"
import { Context, Deferred, Effect, Exit, Latch, Layer, Scope } from "effect"
import { Session } from "./session"
import { SessionID } from "./schema"
import { SessionStatus } from "./status"

export interface Interface {
  readonly assertNotBusy: (sessionID: SessionID) => Effect.Effect<void, Session.BusyError>
  readonly cancel: (sessionID: SessionID) => Effect.Effect<void>
  /**
   * Stops every reply and command of the instance, tells the user why, and runs `work`, which loads the instance again.
   * One that is to begin until that is done waits, as with `quiet`.
   */
  readonly stop: <A, E, R>(reason: string, work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  /**
   * Runs `work`, which loads the instance again, once no reply or command is running. One that is to begin until that is
   * done waits and then runs in the new instance, because the old one would cancel it as it goes away.
   */
  readonly quiet: <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  readonly ensureRunning: (
    sessionID: SessionID,
    onInterrupt: Effect.Effect<SessionV1.WithParts>,
    work: Effect.Effect<SessionV1.WithParts>,
  ) => Effect.Effect<SessionV1.WithParts>
  readonly startShell: (
    sessionID: SessionID,
    onInterrupt: Effect.Effect<SessionV1.WithParts>,
    work: Effect.Effect<SessionV1.WithParts, Session.MessageConflictError>,
    ready?: Latch.Latch,
  ) => Effect.Effect<SessionV1.WithParts, Session.BusyError | Session.MessageConflictError>
}

interface Data {
  readonly runners: Map<SessionID, Runner.Runner<SessionV1.WithParts, Session.MessageConflictError>>
  readonly scope: Scope.Scope
  /** How many callers began a reply or command that has not ended for them. */
  begun: number
  /** Those that wait until nothing is running. */
  readonly waiting: Set<Deferred.Deferred<void>>
}

/** Of a directory rather than of its instance, so that it is there for the old one and the new one. */
interface Gate {
  /** Set while the instance is loaded again: until it is done, nothing begins. */
  hold?: Deferred.Deferred<void>
  /** The sessions with a reply or command that waits for that, and what stops each of them. */
  readonly late: Map<SessionID, Set<Deferred.Deferred<void>>>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionRunState") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const background = yield* BackgroundJob.Service
    const events = yield* EventV2Bridge.Service
    const status = yield* SessionStatus.Service

    const gates = new Map<string, Gate>()
    const gate = Effect.map(InstanceState.directory, (directory) => {
      const existing = gates.get(directory)
      if (existing) return existing
      const next: Gate = { late: new Map() }
      gates.set(directory, next)
      return next
    })

    const state = yield* InstanceState.make(
      Effect.fn("SessionRunState.state")(function* () {
        const scope = yield* Scope.Scope
        const runners: Data["runners"] = new Map()
        yield* Effect.addFinalizer(
          Effect.fnUntraced(function* () {
            yield* Effect.forEach(runners.values(), (runner) => runner.cancel, {
              concurrency: "unbounded",
              discard: true,
            })
            runners.clear()
          }),
        )
        const data: Data = { runners, scope, begun: 0, waiting: new Set() }
        return data
      }),
    )

    const runner = Effect.fn("SessionRunState.runner")(function* (
      sessionID: SessionID,
      onInterrupt: Effect.Effect<SessionV1.WithParts>,
    ) {
      const data = yield* InstanceState.get(state)
      const existing = data.runners.get(sessionID)
      if (existing) return existing
      const next = Runner.make<SessionV1.WithParts, Session.MessageConflictError>(data.scope, {
        onIdle: Effect.gen(function* () {
          data.runners.delete(sessionID)
          wake(data)
          yield* status.set(sessionID, { type: "idle" })
        }),
        onBusy: status.set(sessionID, { type: "busy" }),
        onInterrupt,
      })
      data.runners.set(sessionID, next)
      return next
    })

    const assertNotBusy = Effect.fn("SessionRunState.assertNotBusy")(function* (sessionID: SessionID) {
      const data = yield* InstanceState.get(state)
      const existing = data.runners.get(sessionID)
      if (existing?.busy || (yield* gate).late.has(sessionID)) yield* busyError(sessionID)
    })

    const cancel = Effect.fn("SessionRunState.cancel")(function* (sessionID: SessionID) {
      yield* cancelBackgroundJobs(background, sessionID)
      ;(yield* gate).late.get(sessionID)?.forEach((stopped) => Deferred.doneUnsafe(stopped, Effect.void))
      const data = yield* InstanceState.get(state)
      const existing = data.runners.get(sessionID)
      if (!existing) {
        yield* status.set(sessionID, { type: "idle" })
        return
      }
      yield* existing.cancel
    })

    /** Runs `work` while nothing can begin. Nobody else may do so at the time. */
    const holding = <A, E, R>(at: Gate, data: Data, work: Effect.Effect<A, E, R>) =>
      Effect.suspend(() => {
        const hold = Deferred.makeUnsafe<void>()
        at.hold = hold
        return work.pipe(
          Effect.ensuring(
            Effect.sync(() => {
              at.hold = undefined
              Deferred.doneUnsafe(hold, Effect.void)
              wake(data)
            }),
          ),
        )
      })

    const stopAll = Effect.fn("SessionRunState.stop")(function* (reason: string, data: Data) {
      yield* Effect.forEach(
        [...data.runners].filter(([, runner]) => runner.busy),
        ([sessionID]) =>
          events
            .publish(Session.Event.Error, {
              sessionID,
              error: new NamedError.Unknown({ message: reason }).toObject(),
            })
            .pipe(Effect.andThen(cancel(sessionID))),
        { concurrency: "unbounded", discard: true },
      )
    })

    const stop = <A, E, R>(reason: string, work: Effect.Effect<A, E, R>) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const at = yield* gate
          const data = yield* InstanceState.get(state)
          // Nothing runs while somebody else loads it again. What follows may find that nothing is left to do.
          while (at.hold) yield* restore(Deferred.await(at.hold))
          return yield* holding(at, data, stopAll(reason, data).pipe(Effect.andThen(work)))
        }),
      )

    const quiet = <A, E, R>(work: Effect.Effect<A, E, R>) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const at = yield* gate
          const data = yield* InstanceState.get(state)
          while (at.hold || busy(data)) {
            // Somebody else loads it again. What follows may find that nothing is left to do.
            if (at.hold) {
              yield* restore(Deferred.await(at.hold))
              continue
            }
            const done = Deferred.makeUnsafe<void>()
            data.waiting.add(done)
            yield* restore(Deferred.await(done)).pipe(Effect.ensuring(Effect.sync(() => data.waiting.delete(done))))
          }
          // In one step with the look above, so nothing can begin in between.
          return yield* holding(at, data, work)
        }),
      )

    /** Waits until the instance is loaded again. Gives false if the session was stopped until then. */
    const wait = (at: Gate, hold: Deferred.Deferred<void>, sessionID: SessionID) =>
      Effect.suspend(() => {
        const stopped = Deferred.makeUnsafe<void>()
        const late = at.late.get(sessionID) ?? new Set()
        at.late.set(sessionID, late.add(stopped))
        return status.set(sessionID, { type: "busy" }).pipe(
          Effect.andThen(Effect.raceFirst(Deferred.await(hold), Deferred.await(stopped))),
          Effect.onExit((exit) => {
            late.delete(stopped)
            if (late.size > 0) return Effect.void
            at.late.delete(sessionID)
            const begins = Exit.isSuccess(exit) && !Deferred.isDoneUnsafe(stopped)
            return begins ? Effect.void : status.set(sessionID, { type: "idle" })
          }),
          Effect.map(() => !Deferred.isDoneUnsafe(stopped)),
        )
      })

    /** Begins a reply or command, but not while the instance is loaded again. */
    const begin = <A, E>(
      sessionID: SessionID,
      onInterrupt: Effect.Effect<A>,
      run: Effect.Effect<A, E>,
    ): Effect.Effect<A, E> =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const at = yield* gate
          while (true) {
            // Looked up again after waiting, because it is another one then.
            const data = yield* InstanceState.get(state)
            if (at.hold) {
              if (!(yield* restore(wait(at, at.hold, sessionID)))) return yield* restore(onInterrupt)
              continue
            }
            data.begun++
            return yield* restore(run).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  data.begun--
                  wake(data)
                }),
              ),
            )
          }
        }),
      )

    const ensureRunning = Effect.fn("SessionRunState.ensureRunning")(function* (
      sessionID: SessionID,
      onInterrupt: Effect.Effect<SessionV1.WithParts>,
      work: Effect.Effect<SessionV1.WithParts>,
    ) {
      return yield* begin(
        sessionID,
        onInterrupt,
        runner(sessionID, onInterrupt).pipe(Effect.flatMap((runner) => runner.ensureRunning(work).pipe(Effect.orDie))),
      )
    })

    const startShell = Effect.fn("SessionRunState.startShell")(function* (
      sessionID: SessionID,
      onInterrupt: Effect.Effect<SessionV1.WithParts>,
      work: Effect.Effect<SessionV1.WithParts, Session.MessageConflictError>,
      ready?: Latch.Latch,
    ) {
      return yield* begin(
        sessionID,
        onInterrupt,
        runner(sessionID, onInterrupt).pipe(
          Effect.flatMap((runner) => runner.startShell(work, ready)),
          Effect.catchTag("RunnerBusy", () => Effect.fail(busyError(sessionID))),
        ),
      )
    })

    return Service.of({ assertNotBusy, cancel, stop, quiet, ensureRunning, startShell })
  }),
)

/** Whether a reply or command is running, or being waited for or about to run in one of the callers. */
function busy(data: Data) {
  return data.begun > 0 || [...data.runners.values()].some((runner) => runner.busy)
}

function wake(data: Data) {
  if (busy(data)) return
  // They go on at once, and may wait again.
  const waiting = [...data.waiting]
  data.waiting.clear()
  waiting.forEach((item) => Deferred.doneUnsafe(item, Effect.void))
}

const cancelBackgroundJobs = Effect.fn("SessionRunState.cancelBackgroundJobs")(function* (
  background: BackgroundJob.Interface,
  sessionID: SessionID,
) {
  const jobs = yield* background.list()
  const pending = new Set<string>([sessionID])
  const cancelled = new Set<string>()
  const matches = (job: BackgroundJob.Info) => {
    if (job.status !== "running") return false
    if (cancelled.has(job.id)) return false
    if (pending.has(job.id)) return true
    if (typeof job.metadata?.sessionId === "string" && pending.has(job.metadata.sessionId)) return true
    return typeof job.metadata?.parentSessionId === "string" && pending.has(job.metadata.parentSessionId)
  }
  let batch = jobs.filter(matches)
  while (batch.length > 0) {
    yield* Effect.forEach(
      batch,
      (job) =>
        background.cancel(job.id).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              cancelled.add(job.id)
              pending.add(job.id)
              if (typeof job.metadata?.sessionId === "string") pending.add(job.metadata.sessionId)
            }),
          ),
        ),
      { concurrency: "unbounded", discard: true },
    )
    batch = jobs.filter(matches)
  }
})

function busyError(sessionID: SessionID) {
  return new Session.BusyError({ sessionID })
}

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [BackgroundJob.node, EventV2Bridge.node, SessionStatus.node],
})

export * as SessionRunState from "./run-state"
