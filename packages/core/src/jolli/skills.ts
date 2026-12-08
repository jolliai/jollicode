export * as JolliSkills from "./skills"

import { Effect, Fiber, Result, Schedule } from "effect"
import { FetchHttpClient, HttpClient } from "effect/unstable/http"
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
} from "./api"
import { courseBindingOf, type SessionLike } from "./binding"
import { bindingOrg, parseCourseBinding, type OrgScope } from "./org-scoped-id"
import type { JolliStore } from "./store"
import { JolliSession } from "./session"
import { parseJolliUrl } from "./origin"
import { CourseSkillName } from "@opencode-ai/schema/course-skill-name"

export type Session = SessionLike & { readonly id: string }
export type Summary = CourseSkillChoice & { readonly toolName: string }

type CatalogEntry = {
  readonly sessionId: string
  checkedAt: number
  value?: Result.Result<Summary[], JolliApiError>
  pending?: Effect.Effect<Summary[], JolliApiError>
}
const catalogs = new WeakMap<JolliSession.Interface, Map<string, CatalogEntry>>()

export const isRefused = (error: JolliApiError) =>
  error.status !== undefined && [400, 401, 403, 404, 409].includes(error.status)

/** A skill call, made in `org` — the org of the session it is about, which its conversation lives in. */
const request = <A>(
  jolli: JolliSession.Interface,
  org: OrgScope | undefined,
  operation: (request: GatewayRequest) => Effect.Effect<A, JolliApiError, HttpClient.HttpClient>,
) =>
  Effect.gen(function* () {
    const signedIn = yield* jolli.request().pipe(
      Effect.timeout("5 seconds"),
      Effect.mapError(
        (cause) =>
          new JolliApiError({
            path: "/api/agent/convos",
            message: "Could not authenticate skill request",
            ...(cause._tag === "Jolli.SignedOut" ? { status: 401 } : {}),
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
    return yield* operation(gateway).pipe(
      Effect.catch((error) => {
        if (error.status !== 401) return Effect.fail(error)
        return jolli.refused(gateway.token).pipe(
          Effect.timeout("5 seconds"),
          Effect.mapError(
            (cause) =>
              new JolliApiError({
                path: "/api/agent/convos",
                message: "Could not renew skill request authentication",
                ...(cause._tag === "Jolli.SignedOut" ? { status: 401 } : {}),
                cause,
              }),
          ),
          Effect.flatMap((token) => (token === gateway.token ? Effect.fail(error) : operation({ ...gateway, token }))),
        )
      }),
    )
  }).pipe(Effect.provide(FetchHttpClient.layer))

const scopeOf = (credential: JolliStore.Row | undefined) =>
  credential?.base_url && URL.canParse(credential.base_url)
    ? { ...parseJolliUrl(credential.base_url), identity: credential.cache_key }
    : undefined

/** The catalog of `session` under the signed-in scope, as {@link list} files it. */
const catalogKey = (
  scope: NonNullable<ReturnType<typeof scopeOf>>,
  session: Session,
  binding: ReturnType<typeof courseBindingOf>,
) => JSON.stringify([scope.origin, scope.tenantSlug, scope.identity, session.id, binding])

/**
 * Whether `name` is a course skill in the catalog {@link list} last loaded for `session` under the current sign-in.
 * Never loads it, never fails: no catalog loaded, or one that failed to load, knows no name.
 */
export const known = (jolli: JolliSession.Interface, session: Session | undefined, name: string) =>
  Effect.gen(function* () {
    const binding = courseBindingOf(session)
    if (!session || !parseCourseBinding(binding)) return false
    const scope = scopeOf(yield* jolli.current())
    if (!scope) return false
    const value = catalogs.get(jolli)?.get(catalogKey(scope, session, binding))?.value
    return value !== undefined && Result.isSuccess(value) && value.success.some((skill) => skill.toolName === name)
  }).pipe(Effect.catchCause(() => Effect.succeed(false)))

/** Refresh per user turn; cache refusals briefly and preserve warm metadata on transient failures. */
export const list = (
  jolli: JolliSession.Interface,
  session: Session | undefined,
  refresh = false,
): Effect.Effect<Summary[], JolliApiError> => {
  const binding = courseBindingOf(session)
  // A binding that does not parse is no binding: it names no course this client could ask about.
  const ids = parseCourseBinding(binding)
  if (!session || !ids) return Effect.succeed([])
  return Effect.gen(function* () {
    const scope = scopeOf(yield* jolli.current())
    if (!scope) {
      catalogs.delete(jolli)
      return yield* new JolliApiError({
        path: "/api/agent/convos",
        status: 401,
        message: "Sign in to Jolli to load course skills",
      })
    }
    const cache = catalogs.get(jolli) ?? new Map<string, CatalogEntry>()
    catalogs.set(jolli, cache)
    const key = catalogKey(scope, session, binding)
    const entry: CatalogEntry = cache.get(key) ?? { sessionId: session.id, checkedAt: 0 }
    cache.set(key, entry)
    if (cache.size > 128) cache.delete(cache.keys().next().value!)
    if (!refresh && entry.value && Date.now() - entry.checkedAt < 60_000) return yield* Effect.fromResult(entry.value)
    if (!entry.pending) {
      const pending: Effect.Effect<Summary[], JolliApiError> = yield* Effect.cached(
        request(jolli, ids.org, (gateway) => {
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
            Effect.catch((error) => {
              if (error.status !== 404) return Effect.fail(error)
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
              const active = scopeOf(yield* jolli.current())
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
              entry.checkedAt = Date.now()
              if (Result.isSuccess(result) || isRefused(result.failure)) entry.value = result
              if (Result.isFailure(result) && !isRefused(result.failure)) {
                yield* Effect.logWarning("Jolli: course skill catalog unavailable", {
                  sessionID: session.id,
                  error: result.failure,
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
    const producer = yield* entry.pending.pipe(Effect.forkDetach)
    return yield* Fiber.join(producer)
  })
}

export const select = (jolli: JolliSession.Interface, session: Session, name: string) =>
  list(jolli, session).pipe(
    Effect.flatMap((skills) => {
      const selected = skills.find((skill) => skill.toolName === name)
      return selected
        ? Effect.succeed(selected)
        : Effect.fail(
            new JolliApiError({ path: "/api/agent/convos", message: "Course skill is not available in this session" }),
          )
    }),
  )

export const load = (
  jolli: JolliSession.Interface,
  session: Session,
  name: string,
  toolCallId: string,
  turnId?: string,
) =>
  select(jolli, session, name).pipe(Effect.flatMap((selected) => invoke(jolli, session, selected, toolCallId, turnId)))

/** Invoke metadata already resolved before permission approval without querying the catalog again. */
export const invoke = (
  jolli: JolliSession.Interface,
  session: Session,
  selected: Summary,
  toolCallId: string,
  turnId?: string,
  source?: SkillInvocationSource,
) =>
  Effect.gen(function* () {
    const name = selected.toolName
    const reference = yield* request(jolli, bindingOrg(session), (gateway) =>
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
          for (const entry of catalogs.get(jolli)?.values() ?? []) {
            if (error.status !== 401 && entry.sessionId !== session.id) continue
            entry.pending = undefined
            entry.value = Result.fail(error)
            entry.checkedAt = Date.now()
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

export const render = (reference: CourseSkillReference) => JSON.stringify(reference)

/**
 * Forks keep every historical snapshot, including older versions of the same skill.
 *
 * The source session, not its id: the copies are made in the org its conversation lives in, which
 * the fork inherits along with the binding.
 */
export const fork = (
  jolli: JolliSession.Interface,
  input: {
    readonly source: Session
    readonly sessionID: string
    readonly references: ReadonlyArray<CourseSkillReference>
  },
) =>
  Effect.forEach(
    Array.from({ length: Math.ceil(input.references.length / 100) }, (_, index) =>
      input.references.slice(index * 100, (index + 1) * 100),
    ),
    (references) =>
      request(jolli, bindingOrg(input.source), (gateway) =>
        forkCourseSkills(gateway, { sourceSessionID: input.source.id, sessionID: input.sessionID, references }),
      ),
    { concurrency: 1 },
  ).pipe(Effect.map((groups) => groups.flat()))
