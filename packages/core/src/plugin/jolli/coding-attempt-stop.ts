export * as JolliCodingAttempts from "./coding-attempt-stop.js"

import type { OrgScope } from "@opencode/jolli/org-scoped-id"
import type { SessionInterrupt } from "@opencode/plugin/effect/session"
import type { Session } from "@opencode/schema/session"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer, Schema } from "effect"
import { Bus } from "../../bus.js"
import { SessionEvent } from "../../session/event.js"
import type { AccountIdentity } from "./gateway-auth.js"
import type { JolliHost } from "./host.js"

/** The gateway attempt a course step ran as, recorded when its request is built. */
export interface Attempt {
  readonly sessionID: Session.ID
  /** The local drain that sent it; a stopped drain cannot record again. */
  readonly executionID: string
  readonly org?: OrgScope
  readonly turnId: string
  readonly clientAttemptId: string
}

export interface Interface {
  /** Keeps the Session's latest attempt with its report, until a Stop takes it or its drain ends. */
  readonly record: (attempt: Attempt, report: Effect.Effect<void>) => Effect.Effect<void>
  /** An explicit Stop takes the latest attempt's report once; nothing is left for a later Stop of that drain. */
  readonly take: (sessionID: Session.ID) => Effect.Effect<Effect.Effect<void> | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/JolliCodingAttempts") {}

const isBoundary = Schema.is(
  Schema.Union([
    SessionEvent.Execution.Started,
    SessionEvent.Execution.Succeeded,
    SessionEvent.Execution.Failed,
    SessionEvent.Execution.Interrupted,
  ]),
)
const boundaryTypes = new Set<string>([
  SessionEvent.Execution.Started.type,
  SessionEvent.Execution.Succeeded.type,
  SessionEvent.Execution.Failed.type,
  SessionEvent.Execution.Interrupted.type,
])

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const active = new Map<string, { executionID: string; report: Effect.Effect<void>; closed: boolean }>()
    // Listeners run inside publish, after the commit: an ended drain's attempt is gone before its successor
    // records, so an untaken attempt never outlives its drain and a shutdown or provider failure reports nothing.
    yield* Effect.acquireRelease(
      bus.listen((event) =>
        Effect.sync(() => {
          if (boundaryTypes.has(event.type) && isBoundary(event)) active.delete(event.data.sessionID)
        }),
      ),
      (unsubscribe) => unsubscribe,
    )
    return Service.of({
      record: (attempt, report) =>
        Effect.sync(() => {
          const current = active.get(attempt.sessionID)
          // The stopped drain may reach another step before its local interruption takes effect.
          if (current?.closed && current.executionID === attempt.executionID) return
          active.set(attempt.sessionID, { executionID: attempt.executionID, report, closed: false })
        }),
      take: (sessionID) =>
        Effect.sync(() => {
          const current = active.get(sessionID)
          if (!current || current.closed) return undefined
          current.closed = true
          return current.report
        }),
    })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [Bus.node] })

/** One stopped attempt's report: the account transport renews a refused token once; bounded, and silent on failure. */
export function cancellation(
  host: Pick<JolliHost.Service["Service"], "cancelAttempt">,
  identity: AccountIdentity,
  attempt: Attempt,
): Effect.Effect<void> {
  return (
    host.cancelAttempt?.(identity, attempt.org, attempt.sessionID, {
      turnId: attempt.turnId,
      clientAttemptId: attempt.clientAttemptId,
    }) ?? Effect.void
  ).pipe(
    Effect.timeout("8 seconds"),
    Effect.catchCause(() =>
      Effect.logDebug("Could not report a stopped Jolli Code attempt", { sessionID: attempt.sessionID }),
    ),
  )
}

/** Stop forks the report and returns at once, so the local interruption never waits for the gateway. */
export const stopped = (attempts: Interface) => (event: SessionInterrupt) =>
  attempts
    .take(event.sessionID)
    .pipe(
      Effect.flatMap((report) =>
        report ? Effect.forkDetach(report, { startImmediately: true }).pipe(Effect.asVoid) : Effect.void,
      ),
    )
