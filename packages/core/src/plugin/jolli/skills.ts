export * as JolliSkills from "./skills.js"

import { Clock, Effect, Fiber, type Layer, Result, Schedule } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import {
  createCourseSkillReference,
  forkCourseSkills,
  type SkillInvocationSource,
  fetchCourseSkills,
  fetchAssistantChoices,
  JolliApiError,
  type CourseSkillReference,
  type CourseSkillChoice,
  type GatewayRequest,
  scopedRequest,
} from "./api.js"
import { courseBindingOf, type SessionLike } from "@opencode/jolli/binding"
import { JolliSignedOut } from "@opencode/jolli/credential-error"
import { bindingOrg, parseCourseBinding, type OrgScope } from "@opencode/jolli/org-scoped-id"
import type { GatewayAuth } from "./gateway-auth.js"
import { isRefused } from "@opencode/jolli/skills"
import { CourseSkillName } from "@opencode/schema/course-skill-name"

export type Session = SessionLike & { readonly id: string }
export type Summary = CourseSkillChoice & { readonly toolName: string }

type CatalogEntry = {
  readonly sessionId: string
  checkedAt: number
  knownConversation?: boolean
  value?: Result.Result<Summary[], JolliApiError>
  pending?: Effect.Effect<Summary[], JolliApiError>
}
export const make = Effect.fn("JolliSkills.make")(function* (
  auth: GatewayAuth,
  http: Layer.Layer<HttpClient.HttpClient> = FetchHttpClient.layer,
) {
  const scopeOwner = yield* Effect.scope
  const cache = new Map<string, CatalogEntry>()

  const local = Effect.suspend(auth.localRequest).pipe(Effect.catchCause(() => Effect.succeed(undefined)))
  /** A skill call, made in `org` — the org of the session it is about, which its conversation lives in. */
  const request = <A>(
    org: OrgScope | undefined,
    operation: (request: GatewayRequest) => Effect.Effect<A, JolliApiError, HttpClient.HttpClient>,
  ): Effect.Effect<A, JolliApiError> =>
    Effect.gen(function* () {
      const signedIn = yield* auth.request().pipe(
        Effect.timeout("5 seconds"),
        Effect.mapError(
          (cause) =>
            new JolliApiError({
              path: "/api/agent/convos",
              message: "Could not authenticate skill request",
              ...(cause instanceof JolliSignedOut ? { status: 401 } : {}),
              cause,
            }),
        ),
      )
      if (!signedIn)
        return yield* new JolliApiError({
          path: "/api/agent/convos",
          status: 401,
          message: "Sign in to Jolli to load course skills",
        })
      const gateway = scopedRequest(signedIn, org)
      const first = yield* Effect.result(operation(gateway))
      if (Result.isSuccess(first)) return first.success

      const error = first.failure
      if (error.status !== 401) return yield* Effect.fail(error)
      const token = yield* auth.refused(gateway.token).pipe(
        Effect.timeout("5 seconds"),
        Effect.mapError(
          (cause) =>
            new JolliApiError({
              path: "/api/agent/convos",
              message: "Could not renew skill request authentication",
              ...(cause instanceof JolliSignedOut ? { status: 401 } : {}),
              cause,
            }),
        ),
      )
      const active = yield* local
      if (
        token === gateway.token ||
        active?.origin !== signedIn.origin ||
        active.tenantSlug !== signedIn.tenantSlug ||
        active.identity !== signedIn.identity
      )
        return yield* Effect.fail(error)
      return yield* operation({ ...gateway, token })
    }).pipe(Effect.provide(http))

  /** Refresh per user turn; cache refusals briefly and preserve warm metadata on transient failures. */
  const list = (session: Session | undefined, refresh = false): Effect.Effect<Summary[], JolliApiError> => {
    const binding = courseBindingOf(session)
    // A binding that does not parse is no binding: it names no course this client could ask about.
    const ids = parseCourseBinding(binding)
    if (!session || !ids) return Effect.succeed([])
    return Effect.gen(function* () {
      const scope = yield* local
      if (!scope) {
        cache.clear()
        return yield* new JolliApiError({
          path: "/api/agent/convos",
          status: 401,
          message: "Sign in to Jolli to load course skills",
        })
      }
      const key = JSON.stringify([scope.origin, scope.tenantSlug, scope.identity, session.id, binding])
      const entry: CatalogEntry = cache.get(key) ?? { sessionId: session.id, checkedAt: 0 }
      cache.delete(key)
      cache.set(key, entry)
      if (cache.size > 128) cache.delete(cache.keys().next().value!)
      if (!refresh && entry.value && (yield* Clock.currentTimeMillis) - entry.checkedAt < 60_000)
        return yield* Effect.fromResult(entry.value)
      if (!entry.pending) {
        const pending: Effect.Effect<Summary[], JolliApiError> = yield* Effect.cached(
          request(ids.org, (gateway) => {
            if (
              gateway.origin !== scope.origin ||
              gateway.tenantSlug !== scope.tenantSlug ||
              gateway.identity !== scope.identity
            )
              return Effect.fail(
                new JolliApiError({
                  path: "/api/agent/convos",
                  message: "The active Jolli account changed while loading course skills",
                }),
              )
            return fetchCourseSkills(gateway, session.id).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  entry.knownConversation = true
                }),
              ),
              Effect.catch((error) => {
                if (
                  entry.knownConversation ||
                  error.status !== 404 ||
                  (error.code !== "conversation_not_found" && error.code !== "session_not_found")
                )
                  return Effect.fail(error)
                // An unsynced CLI session may read public metadata without creating a remote conversation.
                return fetchAssistantChoices(gateway, ids.courseId).pipe(
                  Effect.flatMap((choices) => {
                    const bound = choices.find((choice) => choice.id === ids.assistantId)
                    return bound ? Effect.succeed(bound.skills ?? []) : Effect.fail(error)
                  }),
                )
              }),
              Effect.timeout("5 seconds"),
              Effect.mapError((cause) =>
                cause instanceof JolliApiError
                  ? cause
                  : new JolliApiError({
                      path: `/api/agent/convos/${session.id}/skills`,
                      message: "Course skill catalog request timed out",
                      cause,
                    }),
              ),
            )
          }).pipe(
            Effect.map((skills) =>
              skills.map((skill) => ({ ...skill, toolName: CourseSkillName.nameOf(skill.command) })),
            ),
            Effect.result,
            Effect.flatMap((result) =>
              Effect.gen(function* () {
                const active = yield* local
                if (
                  active?.origin !== scope.origin ||
                  active?.tenantSlug !== scope.tenantSlug ||
                  active?.identity !== scope.identity
                ) {
                  entry.value = undefined
                  return []
                }
                // Invalidation detaches the old producer. It must never publish stale metadata or a fake HTTP refusal.
                if (entry.pending !== pending) return yield* Effect.fromResult(entry.value ?? Result.succeed([]))
                entry.checkedAt = yield* Clock.currentTimeMillis
                if (Result.isSuccess(result) || isRefused(result.failure)) entry.value = result
                if (Result.isFailure(result) && !isRefused(result.failure)) {
                  yield* Effect.logWarning("Jolli: course skill catalog unavailable", {
                    sessionID: session.id,
                    status: result.failure.status,
                  })
                  if (entry.value && Result.isSuccess(entry.value)) return entry.value.success
                }
                return yield* Effect.fromResult(result)
              }),
            ),
            Effect.ensuring(
              Effect.sync(() => {
                if (entry.pending === pending) entry.pending = undefined
              }),
            ),
          ),
        )
        entry.pending = pending
      }
      // A caller may cancel its wait without interrupting the shared, bounded producer.
      const producer = yield* entry.pending.pipe(Effect.forkIn(scopeOwner))
      return yield* Fiber.join(producer)
    })
  }

  const select = (session: Session, name: string) =>
    list(session).pipe(
      Effect.flatMap((skills) => {
        const matches = skills.filter((skill) => skill.toolName === name)
        return matches.length === 1
          ? Effect.succeed(matches[0])
          : Effect.fail(
              new JolliApiError({
                path: "/api/agent/convos",
                message: "Course skill is not available in this session",
              }),
            )
      }),
    )

  const load = (session: Session, name: string, toolCallId: string, turnId?: string) =>
    select(session, name).pipe(Effect.flatMap((selected) => invoke(session, selected, toolCallId, turnId)))

  /** Invoke metadata already resolved before permission approval without querying the catalog again. */
  const invoke = (
    session: Session,
    selected: Summary,
    toolCallId: string,
    turnId?: string,
    source?: SkillInvocationSource,
  ) =>
    Effect.gen(function* () {
      const name = selected.toolName
      const reference = yield* request(bindingOrg(session), (gateway) =>
        createCourseSkillReference(gateway, {
          sessionID: session.id,
          skillId: selected.id,
          toolCallId,
          name,
          turnId,
          source,
        }),
      ).pipe(
        Effect.retry({ times: 2, schedule: Schedule.spaced("100 millis"), while: (error) => error.status === 404 }),
        Effect.tapError((error) =>
          Effect.gen(function* () {
            // A missing tool call or one invalid snapshot does not revoke the whole catalog.
            if (error.status !== 401 && error.status !== 403) return
            for (const entry of cache.values()) {
              if (error.status !== 401 && entry.sessionId !== session.id) continue
              entry.pending = undefined
              entry.value = Result.fail(error)
              entry.checkedAt = yield* Clock.currentTimeMillis
            }
          }),
        ),
      )
      if (CourseSkillName.nameOf(reference.command) !== name || reference.skillId !== selected.id)
        return yield* new JolliApiError({
          path: "/api/agent/convos",
          message: "Course skill changed; reload the skill catalog",
        })
      return reference
    })

  /**
   * Forks keep every historical snapshot, including older versions of the same skill.
   *
   * The source session, not its id: the copies are made in the org its conversation lives in, which
   * the fork inherits along with the binding.
   */
  const fork = (input: {
    readonly source: Session
    readonly sessionID: string
    readonly references: ReadonlyArray<CourseSkillReference>
  }) =>
    Effect.forEach(
      Array.from({ length: Math.ceil(input.references.length / 100) }, (_, index) =>
        input.references.slice(index * 100, (index + 1) * 100),
      ),
      (references) =>
        request(bindingOrg(input.source), (gateway) =>
          forkCourseSkills(gateway, { sourceSessionID: input.source.id, sessionID: input.sessionID, references }),
        ),
      { concurrency: 1 },
    ).pipe(
      Effect.flatMap((groups) => {
        const copies = groups.flat()
        const originalByID = new Map(input.references.map((reference) => [reference.messageId, reference]))
        const originals = new Set<number>()
        const targets = new Set<number>()
        for (const copy of copies) {
          const original = originalByID.get(copy.sourceMessageId)
          if (
            !original ||
            originals.has(copy.sourceMessageId) ||
            targets.has(copy.reference.messageId) ||
            originalByID.has(copy.reference.messageId) ||
            copy.reference.skillId !== original.skillId ||
            copy.reference.name !== original.name ||
            copy.reference.command !== original.command ||
            copy.reference.toolCallId !== original.toolCallId
          )
            break
          originals.add(copy.sourceMessageId)
          targets.add(copy.reference.messageId)
        }
        return originals.size === originalByID.size && copies.length === originalByID.size
          ? Effect.succeed(copies)
          : Effect.fail(
              new JolliApiError({
                path: "/api/agent/convos/skills/fork",
                message: "Course skill fork did not return a complete snapshot mapping",
              }),
            )
      }),
    )

  return { list, select, load, invoke, fork }
})
