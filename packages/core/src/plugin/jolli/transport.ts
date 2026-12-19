export * as JolliTransport from "./transport.js"

import type { HttpMiddleware } from "@opencode/ai/route"
import { AIError, AuthenticationError, InvalidRequestError } from "@opencode/ai/effect"
import { EGRESS_HEADER } from "@opencode/jolli/egress-step"
import { orgScopeHeaders, type OrgScope } from "@opencode/jolli/org-scoped-id"
import { Cause, Effect, Option, Stream } from "effect"
import { FetchHttpClient, Headers, HttpClientRequest, HttpClientResponse } from "effect/http"
import type { AccountIdentity, ManagedGatewayAuth } from "./gateway-auth.js"
import { JolliProviderConfig } from "./provider-config.js"
import { MissingTenantError, SignedOutError } from "./auth.js"

type CourseRequest = {
  readonly scope?: OrgScope
  readonly headers: Record<string, string>
  readonly accepted?: (egressHeader: string | undefined) => Effect.Effect<void>
  /** Reads the reply's undo receipt on every status. A failure here is logged; it never costs the model response. */
  readonly receipt?: (status: number, headers: Headers.Headers) => Effect.Effect<void>
  readonly observe?: (
    status: number,
    headers: Headers.Headers,
    current: Effect.Effect<boolean>,
  ) => Effect.Effect<void, JolliCourseRequestError>
}

const courseTransports = new WeakSet<HttpMiddleware>()
export function hasCoursePolicy(transport: HttpMiddleware | undefined) {
  return transport !== undefined && courseTransports.has(transport)
}

/** Captured once for one model request; a new account can never supply the retry's token. */
export function middleware(
  auth: ManagedGatewayAuth,
  identity: AccountIdentity,
  options: {
    readonly scope?: OrgScope
    readonly gatewayURL?: string
    readonly api?: boolean
    readonly course?: (
      request: HttpClientRequest.HttpClientRequest,
      baseURL: string,
    ) => Effect.Effect<CourseRequest | undefined, Error>
  } = {},
): HttpMiddleware {
  const transport: HttpMiddleware = (request, handler) =>
    Effect.gen(function* () {
      const endpoint = JolliProviderConfig.gateway(identity.tenant, options.gatewayURL)
      const allowed =
        endpoint &&
        (options.api
          ? request.url.startsWith(`${new URL(endpoint.baseURL).origin}/api/`)
          : JolliProviderConfig.accepts(request.url, endpoint))
      if (!endpoint || !allowed)
        return yield* Effect.fail(
          new AIError({
            reason: new InvalidRequestError({ message: "Refusing to send Jolli credentials to this endpoint" }),
          }),
        )
      const unavailable = (cause?: unknown) => {
        if (cause instanceof MissingTenantError)
          return new AIError({
            reason: new InvalidRequestError({ message: "The Jolli account has no tenant endpoint" }),
          })
        if (cause !== undefined && !(cause instanceof SignedOutError))
          return cause instanceof Error ? cause : new Error("Jolli authentication is temporarily unavailable")
        return new AIError({
          reason: new AuthenticationError({
            message: "The Jolli account is unavailable or changed. Sign in again before retrying.",
          }),
        })
      }
      const verify = () => auth.assertCurrent(identity).pipe(Effect.mapError(unavailable))
      if (options.course) yield* verify()
      const course = options.course
        ? yield* options.course(request, endpoint.baseURL).pipe(
            Effect.mapError((error) => {
              // A context overflow reaches the runner as such, so it compacts and retries. Only a refusal marked
              // transient is retried; treating the rest as retryable held a refused step for about 90 s (an ungranted
              // model, another account's session) before it failed.
              if (error instanceof AIError || (error instanceof JolliCourseRequestError && error.transient))
                return error
              if (error instanceof JolliCourseRequestError)
                return new AIError({ reason: new InvalidRequestError({ message: error.message }) })
              return new Error("Jolli gateway request failed or its account is no longer current")
            }),
          )
        : undefined
      const scope = course ? course.scope : options.scope
      // request() verifies the stored identity last, so matching its generation and cache identity is enough.
      const current = yield* auth.request(scope).pipe(Effect.mapError(unavailable))
      if (
        !current ||
        current.identity.generation !== identity.generation ||
        current.identity.cacheIdentity !== identity.cacheIdentity
      )
        return yield* Effect.fail(unavailable())
      const removed = course
        ? Object.keys(request.headers).filter((name) => name.toLowerCase().startsWith("x-jolli-"))
        : []
      const base = [
        "authorization",
        "x-api-key",
        "x-goog-api-key",
        "x-tenant-slug",
        "x-org-slug",
        "x-jolli-org-scope",
        ...removed,
      ].reduce((next, name) => HttpClientRequest.removeHeader(next, name), request)
      const sent = HttpClientRequest.setHeaders(base, {
        authorization: `Bearer ${current.request.token}`,
        ...(endpoint.tenantSlug ? { "x-tenant-slug": endpoint.tenantSlug } : {}),
        ...course?.headers,
        ...orgScopeHeaders(scope),
      })
      const redacted = yield* Headers.CurrentRedactedNames
      const send = (request: HttpClientRequest.HttpClientRequest) =>
        handler(request).pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.provideService(Headers.CurrentRedactedNames, [...redacted, EGRESS_HEADER]),
          Effect.flatMap((response) =>
            Effect.gen(function* () {
              const egress = response.headers[EGRESS_HEADER]
              if (course?.receipt)
                yield* course.receipt(response.status, response.headers).pipe(
                  Effect.catchCauseIf(
                    (cause) => !Cause.hasInterruptsOnly(cause),
                    (cause) => Effect.logWarning("Could not save the Jolli revert receipt", { cause }),
                  ),
                )
              if (course?.observe && (response.status === 409 || (response.status >= 200 && response.status < 300))) {
                yield* verify()
                yield* course.observe(
                  response.status,
                  response.headers,
                  verify().pipe(
                    Effect.as(true),
                    Effect.orElseSucceed(() => false),
                  ),
                )
              }
              if (course?.accepted && response.status >= 200 && response.status < 300) {
                yield* verify()
                yield* course.accepted(egress)
              }
              // The step key stays inside the private transport, including on rejected replies.
              if (egress === undefined) return response
              const web = HttpClientResponse.toWeb(response)
              const body = Option.isSome(web)
                ? web.value.body
                : [204, 205, 304].includes(response.status)
                  ? null
                  : yield* Stream.toReadableStreamEffect(
                      response.stream.pipe(Stream.mapError(() => new Error("Jolli gateway response stream failed"))),
                    )
              return HttpClientResponse.fromWeb(
                response.request,
                new Response(body, {
                  status: response.status,
                  headers: Headers.remove(response.headers, EGRESS_HEADER),
                }),
              )
            }),
          ),
        )
      if (course) yield* verify()
      const response = yield* send(sent)
      if (response.status !== 401) return response
      const discard = () =>
        Stream.toReadableStreamEffect(response.stream).pipe(
          Effect.flatMap((body) => Effect.promise(() => body.cancel())),
          Effect.ignore,
        )
      const renewed = yield* auth
        .refused({ identity, token: current.request.token })
        .pipe(Effect.mapError(unavailable), Effect.onError(discard))
      // Stream bodies are deliberately not replayed. Refresh still runs to reconcile an actual refusal.
      const replayable = request.body._tag === "Empty" || request.body._tag === "Uint8Array"
      if (!renewed || renewed === current.request.token || !replayable) return response
      // A switch during the refusal fails the request instead of answering with the refused response.
      yield* verify().pipe(Effect.onError(discard))
      const latest = yield* auth.request(scope).pipe(Effect.mapError(unavailable), Effect.onError(discard))
      if (
        !latest ||
        latest.identity.generation !== identity.generation ||
        latest.identity.cacheIdentity !== identity.cacheIdentity ||
        latest.request.token === current.request.token
      )
        return response
      yield* discard()
      if (course) yield* verify()
      return yield* send(HttpClientRequest.setHeader(sent, "authorization", `Bearer ${latest.request.token}`))
    })
  if (options.course) courseTransports.add(transport)
  return transport
}

/**
 * Sanitized policy errors can cross the model transport without leaking request data. A course request refused for
 * good (another account's session, an ungranted model, unverifiable student text) is final, so its step fails at once;
 * only a `transient` one, waiting on something not loaded yet, is retried.
 */
export class JolliCourseRequestError extends Error {
  constructor(
    message: string,
    readonly transient = false,
  ) {
    super(message)
  }
}
