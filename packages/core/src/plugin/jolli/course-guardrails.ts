/**
 * THE SWITCHES OF THE ASSISTANT A SESSION IS BOUND TO, AS THE STUDENT'S CATALOGUE STATES THEM.
 *
 * ⚠ FOR WHAT THIS PROCESS DRAWS, ACCEPTS OR OFFERS, NEVER FOR WHAT THE MODEL IS TOLD. The gateway
 * applies the course to every model request of a bound session — the assistant's briefing, its
 * guardrails, the per-turn rule — on the server, so nothing here shapes a prompt. What this answers is
 * whether the student is shown something beside the answer, such as the sources it rests on, whether
 * a session may be bound to the assistant without Start, and whether the assignment tools are offered.
 *
 * ⚠ THE CATALOGUE MAY BE MINUTES BEHIND THE GATEWAY. It is a cached snapshot, so a teacher's edit can
 * reach the model a few minutes before it reaches what this process draws.
 */
export * as JolliCourseGuardrails from "./course-guardrails.js"

import { Clock, Duration, Effect, Fiber, Layer } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { fetchAssistantChoices, scopedRequest, type GatewayRequest } from "./api.js"
import type { CourseBinding } from "@opencode/jolli/binding"
import type { Interface } from "./cache.js"
import { today } from "@opencode/jolli/catalog"
import { assistantIn } from "@opencode/jolli/course-guardrails"
import { parseCourseBinding } from "@opencode/jolli/org-scoped-id"
import type { GatewayAuth } from "./gateway-auth.js"

/**
 * How long a read waits for the catalogue, and for the credential it is read with, before it gives
 * up and answers that it does not know.
 */
const TIMEOUT = Duration.seconds(5)

/**
 * How long one reading of an assistant's assignment switch answers for. Asked before every model step
 * — by the runner, the tool list and each code-mode call — so a turn of many steps asks the gateway
 * once rather than once a step; short, so a teacher turning assignments off reaches the next turn.
 */
const ASSIGNMENTS_TTL = Duration.seconds(30)

/** At most this many bindings' readings are kept, the least recently used dropped first. */
const MAX_ASSIGNMENT_READINGS = 128

type AssignmentReading = {
  /** When the last read settled, successfully or not. */
  checkedAt?: number
  /** The last answer the gateway gave; absent until one has. */
  included?: boolean
  /** The read in flight, which every caller arriving meanwhile waits on rather than starting its own. */
  pending?: Effect.Effect<boolean>
}

export const make = Effect.fn("JolliCourseGuardrails.make")(function* (input: {
  readonly auth: Pick<GatewayAuth, "localRequest" | "request">
  readonly cache: Pick<Interface, "loadCatalog" | "readCatalog">
  readonly http?: Layer.Layer<HttpClient.HttpClient>
}) {
  const scope = yield* Effect.scope
  const http = input.http ?? FetchHttpClient.layer
  /**
   * The last reading of each bound assistant's assignment switch, by whose credential it was read —
   * origin, tenant and identity, as the skill catalogue is kept — and the binding.
   */
  const assignmentReadings = new Map<string, AssignmentReading>()

  /**
   * The switches of the assistant `binding` names, read with the credential this process holds, or
   * undefined when the credential or the catalogue cannot say. It never fails.
   *
   * The one reading every caller in this process makes, so whether a course shows its sources is
   * decided the same way when its evidence is recorded and when its answer is judged.
   */
  const ofBinding = Effect.fn("JolliCourseGuardrails.ofBinding")(function* (binding: CourseBinding) {
    const request = yield* input.auth.request().pipe(
      Effect.timeout(TIMEOUT),
      Effect.catchCause(() => Effect.succeed(undefined)),
    )
    return (yield* lookup({ request, binding }))?.guardrails
  })

  /**
   * Whether the bound assistant's assignment tools may be offered, read off the gateway rather than the
   * catalogue snapshot, which may be minutes behind; an unknown policy withholds them. It never fails.
   *
   * ⚠ A FAILED READ KEEPS THE LAST ANSWER, whatever failed: renewing the credential, the gateway, or
   * either's timeout. The tool list is rebuilt before every step, so falling back to "withheld" on one
   * slow request would take the tool from the model mid-turn and hand it back on the next step. Only a
   * binding never read yet starts out withheld.
   *
   * ⚠ SO A READING IS FOUND BY THE STORED CREDENTIAL, NEVER BY `request()`. That renews a token near its
   * expiry — a round trip to the auth hub — and a key that waited on it could not be found while the
   * renewal is slow or failing, which is exactly when the last answer is wanted.
   *
   * ⚠ A FAILED READ IS HELD FOR THE TTL TOO, AND ONE READ SERVES EVERY CALLER THAT ARRIVES WHILE IT RUNS.
   * With the gateway down, each caller would otherwise wait out a timeout of its own — on every step and
   * every code-mode call — to be told the same last answer.
   */
  const assignmentsIncluded = Effect.fn("JolliCourseGuardrails.assignmentsIncluded")(function* (
    binding: CourseBinding,
  ) {
    const identity = yield* input.auth.localRequest().pipe(Effect.catchCause(() => Effect.succeed(undefined)))
    if (!identity) return false
    const key = JSON.stringify([
      identity.origin,
      identity.tenantSlug,
      identity.identity,
      binding.courseId,
      binding.assistantId,
    ])
    const entry: AssignmentReading = assignmentReadings.get(key) ?? {}
    assignmentReadings.delete(key)
    assignmentReadings.set(key, entry)
    if (assignmentReadings.size > MAX_ASSIGNMENT_READINGS)
      assignmentReadings.delete(assignmentReadings.keys().next().value!)
    if (
      entry.checkedAt !== undefined &&
      (yield* Clock.currentTimeMillis) - entry.checkedAt < Duration.toMillis(ASSIGNMENTS_TTL)
    )
      return entry.included ?? false
    if (!entry.pending) {
      const pending: Effect.Effect<boolean> = yield* Effect.cached(
        readAssignmentSwitch(identity, binding).pipe(
          Effect.tap((included) =>
            Effect.sync(() => {
              entry.included = included
            }),
          ),
          Effect.catchCause(() => Effect.succeed(entry.included ?? false)),
          Effect.ensuring(
            Effect.gen(function* () {
              entry.checkedAt = yield* Clock.currentTimeMillis
              if (entry.pending === pending) entry.pending = undefined
            }),
          ),
        ),
      )
      entry.pending = pending
    }
    // A caller may stop waiting without interrupting the read the others share.
    const reader = yield* entry.pending.pipe(Effect.forkIn(scope))
    return yield* Fiber.join(reader)
  })

  /**
   * The switch as the gateway states it now, read with a fresh token — refused when that token is no
   * longer for the account `scope` names, whose reading this would otherwise be filed under.
   *
   * Read in the org the binding names; a binding that does not parse names no assistant, so its
   * switch reads as off.
   */
  function readAssignmentSwitch(scope: GatewayRequest, binding: CourseBinding) {
    return Effect.gen(function* () {
      const ids = parseCourseBinding(binding)
      if (!ids) return false
      const request = yield* input.auth.request().pipe(Effect.timeout(TIMEOUT))
      if (
        !request ||
        request.origin !== scope.origin ||
        request.tenantSlug !== scope.tenantSlug ||
        request.identity !== scope.identity
      )
        return yield* Effect.fail(new Error("The active Jolli account changed while reading the assignment switch"))
      const choices = yield* fetchAssistantChoices(scopedRequest(request, ids.org), ids.courseId).pipe(
        Effect.timeout(TIMEOUT),
      )
      return choices.find((choice) => choice.id === ids.assistantId)?.includeAssignments === true
    }).pipe(Effect.provide(http))
  }

  /**
   * Whether the assistant `binding` names speaks first, so a chat with it is made by Start; undefined
   * when the credential or the catalogue on disk cannot say. It never fails.
   *
   * ⚠ THE SNAPSHOT ON DISK, HOWEVER OLD, NEVER A REFRESH. This sits in front of creating the session a
   * student's first message goes into; a catalogue past its TTL would otherwise hold that up on a
   * gateway round trip — the whole timeout when offline. The renderer offered the assistant from this
   * same snapshot, so it is the one to judge the binding by.
   *
   * ⚠ AND THE STORED CREDENTIAL, NEVER A FRESH TOKEN. `request()` renews a token near its expiry, which
   * is a round trip to the auth hub; the snapshot is filed by tenant and identity, never by token, so
   * finding it needs only the row as it stands.
   *
   * ⚠ READ AND PROJECTED WHOLE ON EVERY CALL, AND LEFT THAT WAY. Only a create or PATCH that sets a new
   * binding asks — not every turn — and the snapshot is a small local file; a cache keyed on its mtime
   * would be one more thing to keep in step with the writer for no request a student would notice.
   */
  const opensConversation = Effect.fn("JolliCourseGuardrails.opensConversation")(function* (binding: CourseBinding) {
    const request = yield* input.auth.localRequest().pipe(Effect.catchCause(() => Effect.succeed(undefined)))
    if (!request) return undefined
    const snapshot = yield* input.cache.readCatalog(request)
    return snapshot
      ? assistantIn({ snapshot, binding, now: today(new Date(yield* Clock.currentTimeMillis)) })?.opensConversation
      : undefined
  })

  /**
   * The bound assistant's switches, or undefined when the catalogue cannot say: no usable credential,
   * no catalogue at all, or an assistant that is not this course's. It never fails.
   */
  const resolve = Effect.fn("JolliCourseGuardrails.resolve")(function* (input: {
    readonly request: GatewayRequest | undefined
    readonly binding: CourseBinding
  }) {
    return (yield* lookup(input))?.guardrails
  })

  const lookup = Effect.fn("JolliCourseGuardrails.lookup")(function* (query: {
    readonly request: GatewayRequest | undefined
    readonly binding: CourseBinding
  }) {
    if (!query.request) return undefined
    const loaded = yield* input.cache
      .loadCatalog(query.request, { timeout: TIMEOUT })
      .pipe(Effect.catchCause(() => Effect.succeed(undefined)))
    if (loaded?.kind !== "ok") return undefined
    return assistantIn({
      snapshot: loaded.snapshot,
      binding: query.binding,
      now: today(new Date(yield* Clock.currentTimeMillis)),
    })
  })

  return { ofBinding, assignmentsIncluded, opensConversation, resolve }
})
