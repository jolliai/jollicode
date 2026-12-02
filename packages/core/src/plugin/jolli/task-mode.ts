export * as JolliTaskMode from "./task-mode.js"

import { Clock, Duration, Effect, Fiber, Layer } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { fetchStudentAssignment, scopedRequest } from "./api.js"
import type { TaskBinding } from "@opencode/jolli/assignment"
import { explicitSubmitFor } from "@opencode/jolli/task-mode"
import type { createAssignmentCache } from "@opencode/jolli/assignment-cache"
import { isGatewayId, type CourseBinding } from "@opencode/jolli/binding"
import { parseCourseBinding } from "@opencode/jolli/org-scoped-id"
import type { GatewayAuth } from "./gateway-auth.js"

const TTL_MS = 60_000
const MAX_ENTRIES = 256
type Reading = { checkedAt?: number; explicit?: boolean; pending?: Effect.Effect<boolean> }
export const make = Effect.fn("JolliTaskMode.make")(function* (input: {
  readonly auth: Pick<GatewayAuth, "localRequest" | "request">
  readonly cache: ReturnType<typeof createAssignmentCache>
  readonly http?: Layer.Layer<HttpClient.HttpClient>
}) {
  const owner = yield* Effect.scope
  const http = input.http ?? FetchHttpClient.layer
  const readings = new Map<string, Reading>()

  /**
   * Tool policy owns its refresh: headless runs and hidden windows must not depend on UI polling.
   * A failed refresh retains the last known mode; concurrent provider turns share one bounded read, and
   * once a mode is known a refresh never delays a provider turn.
   */
  const explicitSubmit = Effect.fn("JolliTaskMode.explicitSubmit")(function* (
    binding: CourseBinding,
    task: TaskBinding,
  ) {
    const scope = yield* input.auth.localRequest().pipe(Effect.catchCause(() => Effect.succeed(undefined)))
    if (!scope) return true
    const key = JSON.stringify([
      scope.origin,
      scope.tenantSlug,
      scope.identity,
      binding.courseId,
      task.assignmentId,
      task.partId,
    ])
    const entry: Reading = readings.get(key) ?? {}
    readings.delete(key)
    readings.set(key, entry)
    if (readings.size > MAX_ENTRIES) readings.delete(readings.keys().next().value!)
    const cached = input.cache.assignment(
      scope.identity,
      binding.courseId,
      task.assignmentId,
      yield* Clock.currentTimeMillis,
    )
    const part = cached?.parts.find((part) => String(part.id) === task.partId)
    if (part) {
      entry.explicit = explicitSubmitFor(part)
      return entry.explicit
    }
    if (entry.checkedAt !== undefined && (yield* Clock.currentTimeMillis) - entry.checkedAt < TTL_MS)
      return entry.explicit ?? true
    if (!entry.pending) {
      const pending: Effect.Effect<boolean> = yield* Effect.cached(
        Effect.gen(function* () {
          const ids = parseCourseBinding(binding)
          if (!ids || !isGatewayId(task.assignmentId)) return entry.explicit ?? true
          const request = yield* input.auth.request()
          // A renewal may race a sign-in. Never cache another account's policy under the old one.
          if (
            !request ||
            request.origin !== scope.origin ||
            request.tenantSlug !== scope.tenantSlug ||
            request.identity !== scope.identity
          )
            return entry.explicit ?? true
          const assignment = yield* fetchStudentAssignment(
            scopedRequest(request, ids.org),
            ids.courseId,
            Number(task.assignmentId),
          )
          input.cache.keep(request.identity, binding.courseId, assignment, yield* Clock.currentTimeMillis)
          const part = assignment.parts.find((part) => String(part.id) === task.partId)
          entry.explicit = explicitSubmitFor(part)
          return entry.explicit
        }).pipe(
          Effect.timeout(Duration.seconds(5)),
          Effect.catchCause(() => Effect.succeed(entry.explicit ?? true)),
          Effect.ensuring(
            Effect.gen(function* () {
              entry.checkedAt = yield* Clock.currentTimeMillis
              if (entry.pending === pending) entry.pending = undefined
            }),
          ),
          Effect.provide(http),
        ),
      )
      entry.pending = pending
    }
    const reader = yield* entry.pending.pipe(Effect.forkIn(owner))
    // A known mode answers now and refreshes behind the turn; only the first read waits for the gateway.
    if (entry.explicit !== undefined) return entry.explicit
    return yield* Fiber.join(reader)
  })

  return { explicitSubmit }
})
