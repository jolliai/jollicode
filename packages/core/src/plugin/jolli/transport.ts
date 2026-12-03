export * as JolliTransport from "./transport.js"

import type { HttpMiddleware } from "@opencode/ai/route"
import { AIError, AuthenticationError, InvalidRequestError } from "@opencode/ai/effect"
import { orgScopeHeaders, type OrgScope } from "@opencode/jolli/org-scoped-id"
import { Effect, Stream } from "effect"
import { FetchHttpClient, HttpClientRequest } from "effect/http"
import type { AccountIdentity, ManagedGatewayAuth } from "./gateway-auth.js"
import { JolliProviderConfig } from "./provider-config.js"
import { MissingTenantError, SignedOutError } from "./auth.js"

/** Captured once for one model request; a new account can never supply the retry's token. */
export function middleware(
  auth: ManagedGatewayAuth,
  identity: AccountIdentity,
  options: { readonly scope?: OrgScope; readonly gatewayURL?: string; readonly api?: boolean } = {},
): HttpMiddleware {
  return (request, handler) =>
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
      // request() verifies the stored identity last, so matching its generation and cache identity is enough.
      const current = yield* auth.request(options.scope).pipe(Effect.mapError(unavailable))
      if (
        !current ||
        current.identity.generation !== identity.generation ||
        current.identity.cacheIdentity !== identity.cacheIdentity
      )
        return yield* Effect.fail(unavailable())
      const base = ["authorization", "x-api-key", "x-goog-api-key", "x-tenant-slug", "x-org-slug"].reduce(
        (next, name) => HttpClientRequest.removeHeader(next, name),
        request,
      )
      const sent = HttpClientRequest.setHeaders(base, {
        authorization: `Bearer ${current.request.token}`,
        ...(endpoint.tenantSlug ? { "x-tenant-slug": endpoint.tenantSlug } : {}),
        ...orgScopeHeaders(options.scope),
      })
      const response = yield* handler(sent).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      )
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
      yield* auth.assertCurrent(identity).pipe(Effect.mapError(unavailable), Effect.onError(discard))
      const latest = yield* auth.request(options.scope).pipe(Effect.mapError(unavailable), Effect.onError(discard))
      if (
        !latest ||
        latest.identity.generation !== identity.generation ||
        latest.identity.cacheIdentity !== identity.cacheIdentity ||
        latest.request.token === current.request.token
      )
        return response
      yield* discard()
      return yield* handler(HttpClientRequest.setHeader(sent, "authorization", `Bearer ${latest.request.token}`)).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      )
    })
}
