import { Effect } from "effect"
import { FetchHttpClient } from "effect/unstable/http"
import { cancelCodingAttempt, scopedRequest } from "./api"
import type { OrgScope } from "./org-scoped-id"
import type { JolliSession } from "./session"

type ActiveAttempt = { report: Effect.Effect<void>; closed: boolean }
const active = new Map<string, ActiveAttempt>()

/** The runner's exact gateway attempt remains available during both model calls and local tool work. */
export function codingAttemptTracker(sessionID: string) {
  const entry: ActiveAttempt = { report: Effect.void, closed: false }
  return {
    record(report: Effect.Effect<void>) {
      if (entry.closed) return
      entry.report = report
      active.set(sessionID, entry)
    },
    clear() {
      entry.closed = true
      if (active.get(sessionID) === entry) active.delete(sessionID)
    },
  }
}

/** Only the explicit Stop entry points take this notification. A dropped provider stream leaves it alone. */
export function takeCodingAttemptStop(sessionID: string): Effect.Effect<void> {
  const entry = active.get(sessionID)
  if (!entry) return Effect.void
  // The old runner may reach another step before its local interruption takes effect.
  entry.closed = true
  active.delete(sessionID)
  return entry.report
}

export function codingAttemptCancellation(
  jolli: Pick<JolliSession.Interface, "request" | "refused">,
  scope: OrgScope | undefined,
  sessionID: string,
  turnId: string,
  clientAttemptId: string,
) {
  return Effect.gen(function* () {
    const request = yield* jolli.request()
    if (!request) return
    const target = scopedRequest(request, scope)
    const attempt = { turnId, clientAttemptId }
    yield* cancelCodingAttempt(target, sessionID, attempt).pipe(
      Effect.catch((error) =>
        error.status === 401
          ? jolli
              .refused(target.token)
              .pipe(Effect.flatMap((token) => cancelCodingAttempt({ ...target, token }, sessionID, attempt)))
          : Effect.fail(error),
      ),
    )
  }).pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.timeout("8 seconds"),
    Effect.catch(() => Effect.logDebug("Could not report a stopped Jolli Code attempt", { sessionID })),
  )
}
