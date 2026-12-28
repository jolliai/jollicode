export * as JolliTaskMode from "./task-mode"

import { Duration, Effect, Fiber, Option } from "effect"
import { FetchHttpClient } from "effect/unstable/http"
import { fetchStudentAssignment, gatewayRequest, scopedRequest, type StudentAssignmentPart } from "./api"
import { isAgentPart, requiresExplicitSubmit, takesSeveralChats, type TaskBinding } from "./assignment"
import { JolliAssignmentCache } from "./assignment-cache"
import { isGatewayId, type CourseBinding } from "./binding"
import { parseCourseBinding } from "./org-scoped-id"
import { JolliSession } from "./session"

const TTL_MS = 60_000
const MAX_ENTRIES = 256
/** How a task is handed in: by an explicit act or by its first message, and with several chats or one. */
type Mode = { readonly explicit: boolean; readonly several: boolean }
type Reading = { checkedAt: number; mode?: Mode; pending?: Effect.Effect<Mode> }
const readings = new Map<string, Reading>()
/** Until the task is read, every hand-in tool stays: each checks the task again, and one withheld can't be asked for. */
const UNREAD: Mode = { explicit: true, several: true }

function modeOf(part: StudentAssignmentPart | undefined): Mode {
  if (!part || !isAgentPart(part)) return { explicit: true, several: false }
  return { explicit: requiresExplicitSubmit(part), several: takesSeveralChats(part) }
}

/**
 * Tool policy owns its refresh: headless runs and hidden windows must not depend on UI polling.
 * A failed refresh retains the last known mode; concurrent provider turns share one bounded read, and
 * once a mode is known a refresh never delays a provider turn.
 */
export const read = Effect.fn("JolliTaskMode.read")(function* (binding: CourseBinding, task: TaskBinding) {
  const service = yield* Effect.serviceOption(JolliSession.Service)
  if (Option.isNone(service)) return UNREAD
  const jolli = service.value
  const row = yield* jolli.current().pipe(Effect.catchCause(() => Effect.succeed(undefined)))
  if (!row) return UNREAD
  const key = JSON.stringify([row.base_url, row.cache_key, binding.courseId, task.assignmentId, task.partId])
  const entry: Reading = readings.get(key) ?? { checkedAt: 0 }
  readings.delete(key)
  readings.set(key, entry)
  if (readings.size > MAX_ENTRIES) readings.delete(readings.keys().next().value!)
  const cached = JolliAssignmentCache.assignment(row.cache_key, binding.courseId, task.assignmentId, Date.now())
  const part = cached?.parts.find((part) => String(part.id) === task.partId)
  if (part) {
    entry.mode = modeOf(part)
    return entry.mode
  }
  if (Date.now() - entry.checkedAt < TTL_MS) return entry.mode ?? UNREAD
  if (!entry.pending) {
    const pending: Effect.Effect<Mode> = yield* Effect.cached(
      Effect.gen(function* () {
        const ids = parseCourseBinding(binding)
        const scope = row.base_url
          ? gatewayRequest(row.base_url, { token: row.access_token, identity: row.cache_key })
          : undefined
        if (!ids || !scope || !isGatewayId(task.assignmentId)) return entry.mode ?? UNREAD
        const request = yield* jolli.request()
        // A renewal may race a sign-in. Never cache another account's policy under the old one.
        if (
          !request ||
          request.origin !== scope.origin ||
          request.tenantSlug !== scope.tenantSlug ||
          request.identity !== scope.identity
        )
          return entry.mode ?? UNREAD
        const assignment = yield* fetchStudentAssignment(
          scopedRequest(request, ids.org),
          ids.courseId,
          Number(task.assignmentId),
        )
        JolliAssignmentCache.keep(request.identity, binding.courseId, assignment, Date.now())
        entry.mode = modeOf(assignment.parts.find((part) => String(part.id) === task.partId))
        return entry.mode
      }).pipe(
        Effect.timeout(Duration.seconds(5)),
        Effect.catchCause(() => Effect.succeed(entry.mode ?? UNREAD)),
        Effect.ensuring(
          Effect.sync(() => {
            entry.checkedAt = Date.now()
            if (entry.pending === pending) entry.pending = undefined
          }),
        ),
        Effect.provide(FetchHttpClient.layer),
      ),
    )
    entry.pending = pending
  }
  const reader = yield* entry.pending.pipe(Effect.forkDetach)
  // A known mode answers now and refreshes behind the turn; only the first read waits for the gateway.
  if (entry.mode !== undefined) return entry.mode
  return yield* Fiber.join(reader)
})

export function reset() {
  readings.clear()
}
