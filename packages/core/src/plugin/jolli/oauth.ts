export * as JolliOAuth from "./oauth.js"

import type { IntegrationOAuthMethodRegistration } from "@opencode/plugin/effect/integration"
import { credentialsFrom } from "@opencode/jolli/exchange"
import { isJolliOriginAllowed, parseJolliUrl } from "@opencode/jolli/origin"
import { Brand } from "@opencode/util/brand"
import { Clock, Deferred, Effect, Exit, Option, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { randomBytes, timingSafeEqual } from "node:crypto"
import { App } from "../../app.js"
import { OauthCallbackPage } from "../../oauth/page.js"
import { JolliCredentialIdentity } from "./credential-identity.js"
import { authOrigin } from "./environment.js"

export class RefreshError extends Error {
  constructor(
    readonly kind: "signed-out" | "unavailable",
    message: string,
  ) {
    super(message)
    this.name = "JolliRefreshError"
  }
}

const post = Effect.fn("JolliOAuth.post")(function* (deployment: string, path: string, payload: unknown) {
  if (!isJolliOriginAllowed(deployment)) return yield* Effect.fail(new Error("Invalid Jolli authentication endpoint"))
  const url = new URL(deployment)
  if (url.username || url.password || url.search || url.hash)
    return yield* Effect.fail(new Error("Invalid Jolli authentication endpoint"))
  const tenant = parseJolliUrl(deployment)
  const http = yield* HttpClient.HttpClient
  return yield* HttpClientRequest.post(new URL(path, tenant.origin).href).pipe(
    HttpClientRequest.setHeaders({
      "user-agent": yield* App.currentUserAgent,
      ...(tenant.tenantSlug ? { "x-tenant-slug": tenant.tenantSlug } : {}),
    }),
    HttpClientRequest.bodyJson(payload),
    Effect.flatMap(http.execute),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.timeout("20 seconds"),
  )
})

export const exchange = Effect.fn("JolliOAuth.exchange")(
  function* (deployment: string, code: string) {
    const response = yield* post(deployment, "/api/auth/cli-exchange", { code }).pipe(
      Effect.mapError(() => new Error("Couldn't reach Jolli to complete sign-in")),
    )
    if (response.status < 200 || response.status >= 300) yield* response.text.pipe(Effect.ignore)
    if (response.status === 404)
      return yield* Effect.fail(new Error("Sign-in code expired or already used. Please sign in again."))
    if (response.status < 200 || response.status >= 300)
      return yield* Effect.fail(new Error(`Sign-in failed (HTTP ${response.status})`))
    const payload = yield* HttpClientResponse.schemaBodyJson(Schema.Unknown)(response).pipe(
      Effect.mapError(() => new Error("Jolli returned a malformed sign-in response")),
    )
    const credentials = credentialsFrom(payload)
    if (!credentials) return yield* Effect.fail(new Error("Jolli's sign-in response did not include a token"))
    return credentials
  },
  (effect) =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration: "20 seconds",
        orElse: () => Effect.fail(new Error("Jolli sign-in exchange timed out")),
      }),
    ),
)

export const refresh = Effect.fn("JolliOAuth.refresh")(
  function* (deployment: string, refreshToken: string) {
    const response = yield* post(deployment, "/api/auth/cli-refresh", {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    }).pipe(Effect.mapError(() => new RefreshError("unavailable", "Couldn't reach Jolli to refresh the session")))
    if (response.status < 200 || response.status >= 300) {
      const body = yield* response.text.pipe(Effect.orElseSucceed(() => ""))
      return yield* Effect.fail(
        new RefreshError(
          refusedRefresh(response.status, body) ? "signed-out" : "unavailable",
          `Session refresh failed (HTTP ${response.status})`,
        ),
      )
    }
    const payload = yield* HttpClientResponse.schemaBodyJson(Schema.Unknown)(response).pipe(
      Effect.mapError(() => new RefreshError("unavailable", "Jolli returned a malformed refresh response")),
    )
    const credentials = credentialsFrom(payload)
    if (!credentials)
      return yield* Effect.fail(new RefreshError("unavailable", "Jolli's refresh response did not include a token"))
    return credentials
  },
  (effect) =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration: "20 seconds",
        orElse: () => Effect.fail(new RefreshError("unavailable", "Jolli session refresh timed out")),
      }),
    ),
)

// Only a refusal of the refresh token itself signs the student out (RFC 6749 §5.2). Timeouts, rate limits, and
// proxy or firewall pages that answer 403 or other 4xx leave the session in place as temporarily unavailable.
const invalidGrant = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.Literal("invalid_grant") })),
)
function refusedRefresh(status: number, body: string) {
  return status === 401 || (status === 400 && Option.isSome(invalidGrant(body)))
}

export function method(app: App.Info, http: HttpClient.HttpClient) {
  return {
    integrationID: "jolli",
    method: { id: "oauth", type: "oauth", label: "Sign in to Jolli" },
    authorize: () => authorize(app).pipe(Effect.provideService(HttpClient.HttpClient, http)),
    label: (value) => JolliCredentialIdentity.metadata(value)?.email ?? "Jolli",
  } satisfies IntegrationOAuthMethodRegistration
}

export const authorize = Effect.fn("JolliOAuth.authorize")(function* (app: App.Info) {
  const clock = yield* Clock.Clock
  const http = yield* HttpClient.HttpClient
  const deployment = authOrigin(process.env)
  const nonce = randomBytes(32).toString("hex")
  const pending = yield* Deferred.make<string, Error>()
  const expiresAt = (yield* Clock.currentTimeMillis) + 5 * 60_000
  const { createServer } = yield* Effect.promise(() => import("node:http"))
  const validate = (url: URL, redirect: string, now: number) => {
    if (now >= expiresAt) return "Sign-in expired. Please sign in again."
    if (url.origin + url.pathname !== redirect || url.username || url.password || url.hash)
      return "This URL is not the callback for this sign-in"
    const received = url.searchParams.get("state")
    const failure = url.searchParams.get("error")
    if (
      !received ||
      Buffer.byteLength(received) !== Buffer.byteLength(nonce) ||
      !timingSafeEqual(Buffer.from(received), Buffer.from(nonce))
    )
      return "This URL belongs to a different sign-in"
    if (failure) return new Error(failure === "user_denied" ? "Sign-in was cancelled" : "Jolli authorization failed")
    return url.searchParams.get("code") ? undefined : "The URL does not contain an authorization code"
  }
  const server = createServer((request, response) => {
    const url = URL.parse(request.url ?? "/", redirect)
    const invalid = url ? validate(url, redirect, clock.currentTimeMillisUnsafe()) : "Invalid callback URL"
    if (invalid && !(invalid instanceof Error)) {
      response.writeHead(400, { "content-type": "text/html" }).end(OauthCallbackPage.error(invalid))
      return
    }
    const accepted = Deferred.doneUnsafe(
      pending,
      invalid instanceof Error ? Exit.fail(invalid) : Exit.succeed(url!.searchParams.get("code")!),
    )
    if (!accepted) {
      response.writeHead(409).end("This sign-in callback was already submitted")
      return
    }
    response
      .writeHead(invalid ? 400 : 200, { "content-type": "text/html" })
      .end(invalid ? OauthCallbackPage.error(invalid.message) : OauthCallbackPage.success(), () => {
        server.closeAllConnections()
        server.close()
      })
  })
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      server.closeAllConnections()
      server.close()
    }),
  )
  yield* Effect.callback<void, Error>((resume) => {
    server.once("error", (error) => resume(Effect.fail(error)))
    server.listen(0, "127.0.0.1", () => resume(Effect.void))
  })
  const address = server.address()
  if (!address || typeof address === "string") return yield* Effect.fail(new Error("Could not open sign-in listener"))
  const redirect = `http://127.0.0.1:${address.port}/callback`
  const query = new URLSearchParams({
    // The deployed consent page preserves callback query parameters on Decline.
    // Carry state here as well so cancellation is bound to this attempt on older pages.
    cli_callback: `${redirect}?state=${nonce}`,
    state: nonce,
    client: Brand.bin,
    client_version: app.version,
  })
  return {
    mode: "auto" as const,
    url: `${deployment}/login?${query}`,
    instructions: "Complete sign-in in your browser, or paste the full callback URL into this terminal.",
    expiresAt,
    callback: Deferred.await(pending).pipe(
      Effect.flatMap((code) => exchange(deployment, code)),
      Effect.flatMap((value) =>
        Clock.currentTimeMillis.pipe(Effect.map((now) => JolliCredentialIdentity.fromExchange(value, deployment, now))),
      ),
      Effect.provideService(App.Service, app),
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.timeout("5 minutes"),
    ),
    submit: (value: string) =>
      Effect.gen(function* () {
        const url = URL.parse(value.trim())
        if (!url) return yield* Effect.fail(new Error("Paste the full callback URL from the browser's address bar"))
        const invalid = validate(url, redirect, yield* Clock.currentTimeMillis)
        if (invalid && !(invalid instanceof Error)) return yield* Effect.fail(new Error(invalid))
        const accepted = yield* invalid instanceof Error
          ? Deferred.fail(pending, invalid)
          : Deferred.succeed(pending, url.searchParams.get("code")!)
        if (!accepted) return yield* Effect.fail(new Error("This sign-in callback was already submitted"))
        server.closeAllConnections()
        server.close()
      }),
  }
})
