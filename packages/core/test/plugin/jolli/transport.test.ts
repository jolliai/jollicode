import { describe, expect } from "bun:test"
import { Effect, Stream } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import type { AccountIdentity, ManagedGatewayAuth } from "../../../src/plugin/jolli/gateway-auth.js"
import { Credential } from "../../../src/credential.js"
import { JolliTransport } from "../../../src/plugin/jolli/transport.js"
import { SignedOutError, UnavailableError } from "../../../src/plugin/jolli/auth.js"
import { AIError, isRetryable } from "@opencode/ai/effect"
import { RequestExecutor, type HttpMiddleware } from "@opencode/ai/route"
import { it } from "../../lib/effect.js"

const identity: AccountIdentity = {
  generation: "account-generation",
  deployment: "https://auth.jolli.ai",
  tenant: "https://school.jolli.ai/class",
  cacheIdentity: "cache",
  source: "stored",
  connection: { type: "credential", id: Credential.ID.make("cred_fixture"), label: "Student", method: "oauth" },
}

function fixture() {
  const state = { identity, token: "old-token", refreshes: 0 }
  const auth: ManagedGatewayAuth = {
    current: () => Effect.succeed(state.identity),
    localRequest: () =>
      Effect.succeed({
        identity: state.identity,
        request: { origin: "https://school.jolli.ai", token: state.token, identity: "cache" },
      }),
    request: () =>
      Effect.succeed({
        identity: state.identity,
        request: { origin: "https://school.jolli.ai", tenantSlug: "class", token: state.token, identity: "cache" },
      }),
    assertCurrent: (snapshot) => (state.identity === snapshot ? Effect.void : Effect.fail(new SignedOutError())),
    refused: () =>
      Effect.sync(() => {
        state.refreshes++
        state.token = "new-token"
        return state.token
      }),
  }
  return { state, auth }
}

const execute = (request: HttpClientRequest.HttpClientRequest, middleware: HttpMiddleware) =>
  Effect.flatMap(RequestExecutor.Service, (executor) => executor.execute(request, middleware)).pipe(
    Effect.provide(RequestExecutor.layer),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Unexpected HTTP request")),
    ),
  )

describe("Jolli transport", () => {
  it.effect("fails a course request refused for good at once, and retries only one waiting on something to load", () =>
    Effect.gen(function* () {
      const input = fixture()
      const request = HttpClientRequest.post("https://school.jolli.ai/api/v1/responses")
      const refused = (error: JolliTransport.JolliCourseRequestError) =>
        execute(request, JolliTransport.middleware(input.auth, identity, { course: () => Effect.fail(error) })).pipe(
          Effect.flip,
        )
      const final = yield* refused(
        new JolliTransport.JolliCourseRequestError(
          "This course session belongs to another account, or the session it came from is not trusted.",
        ),
      )
      expect(final.reason).toMatchObject({
        _tag: "InvalidRequest",
        message: "This course session belongs to another account, or the session it came from is not trusted.",
      })
      expect(isRetryable(final)).toBe(false)
      const waiting = yield* refused(
        new JolliTransport.JolliCourseRequestError("Could not confirm the courses of the current account.", true),
      )
      expect(waiting.reason._tag).toBe("Transport")
      expect(isRetryable(waiting)).toBe(true)
    }),
  )
  it.effect("keeps a temporarily unavailable refresh retryable without asking the student to sign out", () =>
    Effect.gen(function* () {
      const input = fixture()
      const unavailable = new UnavailableError()
      const error = yield* execute(
        HttpClientRequest.post("https://school.jolli.ai/api/v1/responses"),
        JolliTransport.middleware({ ...input.auth, request: () => Effect.fail(unavailable) }, identity),
      ).pipe(Effect.flip)
      expect(error.reason).toMatchObject({ _tag: "Transport", cause: unavailable })
      expect(isRetryable(error)).toBe(true)
      expect(error.reason.message).not.toContain("Sign in again")
    }),
  )
  it.effect("keeps account and endpoint failures non-retryable without erasing network error codes", () =>
    Effect.gen(function* () {
      const input = fixture()
      const request = HttpClientRequest.post("https://school.jolli.ai/api/v1/responses")
      input.state.identity = { ...identity, generation: "different" }
      const denied = yield* JolliTransport.middleware(input.auth, identity)(request, () =>
        Effect.die("must not send"),
      ).pipe(Effect.flip)
      expect(denied).toBeInstanceOf(AIError)
      const classified = yield* execute(request, JolliTransport.middleware(input.auth, identity)).pipe(Effect.flip)
      expect(classified.reason._tag).toBe("Authentication")
      expect(isRetryable(classified)).toBe(false)
      const endpoint = yield* JolliTransport.middleware(input.auth, identity)(
        HttpClientRequest.post("https://other.test/api/v1/responses"),
        () => Effect.die("must not send"),
      ).pipe(Effect.flip)
      expect(endpoint).toBeInstanceOf(AIError)
      const rejected = yield* execute(
        HttpClientRequest.post("https://other.test/api/v1/responses"),
        JolliTransport.middleware(input.auth, identity),
      ).pipe(Effect.flip)
      expect(rejected.reason._tag).toBe("InvalidRequest")
      expect(isRetryable(rejected)).toBe(false)
      input.state.identity = identity
      const network = Object.assign(new Error("lookup failed"), { code: "ENOTFOUND" })
      const failed = yield* JolliTransport.middleware(input.auth, identity)(request, () => Effect.fail(network)).pipe(
        Effect.flip,
      )
      expect(failed).toBe(network)
      const transport = yield* execute(request, (sent) =>
        JolliTransport.middleware(input.auth, identity)(sent, () => Effect.fail(network)),
      ).pipe(Effect.flip)
      expect(transport.reason).toMatchObject({ _tag: "Transport", code: "ENOTFOUND", cause: network })
    }),
  )
  it.effect("retries one replayable request using a different token and writes only Bearer credentials", () =>
    Effect.gen(function* () {
      const input = fixture()
      const seen: HttpClientRequest.HttpClientRequest[] = []
      const request = HttpClientRequest.post("https://school.jolli.ai/api/v1/messages").pipe(
        HttpClientRequest.bodyText("payload"),
        HttpClientRequest.setHeaders({
          "x-api-key": "vendor-secret",
          "x-goog-api-key": "vendor-secret",
          "x-org-slug": "untrusted",
        }),
      )
      const response = yield* JolliTransport.middleware(input.auth, identity, {
        scope: { tenantSlug: "shared", orgSlug: "org" },
      })(request, (sent) =>
        Effect.sync(() => {
          seen.push(sent)
          return HttpClientResponse.fromWeb(sent, new Response("", { status: seen.length === 1 ? 401 : 200 }))
        }),
      )
      expect(response.status).toBe(200)
      expect(seen.map((request) => request.headers.authorization)).toEqual(["Bearer old-token", "Bearer new-token"])
      expect(seen[0].headers["x-api-key"]).toBeUndefined()
      expect(seen[0].headers["x-goog-api-key"]).toBeUndefined()
      expect(seen[0].headers["x-tenant-slug"]).toBe("shared")
      expect(seen[0].headers["x-org-slug"]).toBe("org")
      expect(input.state.refreshes).toBe(1)
    }),
  )

  it.effect("stops a refused request after an account switch and never sends the new student's token", () =>
    Effect.gen(function* () {
      const input = fixture()
      const sent: string[] = []
      const response = yield* JolliTransport.middleware(input.auth, identity)(
        HttpClientRequest.post("https://school.jolli.ai/api/v1/responses"),
        (request) =>
          Effect.sync(() => {
            sent.push(request.headers.authorization)
            input.state.identity = { ...identity, generation: "new-student" }
            input.state.token = "student-b-secret"
            return HttpClientResponse.fromWeb(request, new Response("", { status: 401 }))
          }),
      ).pipe(Effect.result)
      expect(response._tag).toBe("Failure")
      expect(sent).toEqual(["Bearer old-token"])
    }),
  )

  it.effect("does not replay streamed bodies, but still reconciles a refused credential", () =>
    Effect.gen(function* () {
      const input = fixture()
      const sent: string[] = []
      const response = yield* JolliTransport.middleware(input.auth, identity)(
        HttpClientRequest.post("https://school.jolli.ai/api/v1/responses").pipe(
          HttpClientRequest.bodyStream(Stream.make(new Uint8Array([1]))),
        ),
        (request) =>
          Effect.sync(() => {
            sent.push(request.headers.authorization)
            return HttpClientResponse.fromWeb(request, new Response("", { status: 401 }))
          }),
      )
      expect(response.status).toBe(401)
      expect(sent).toEqual(["Bearer old-token"])
      expect(input.state.refreshes).toBe(1)
    }),
  )

  it.effect("reads the undo receipt on every status, and a receipt it cannot save never costs the response", () =>
    Effect.gen(function* () {
      const input = fixture()
      const receipts: Array<[number, string | undefined]> = []
      const replies = (receipt: (status: number, headers: Record<string, string>) => Effect.Effect<void>) =>
        JolliTransport.middleware(input.auth, identity, {
          course: () => Effect.succeed({ headers: { "x-jolli-turn-id": "turn" }, receipt }),
        })
      const record = (status: number, headers: Record<string, string>) =>
        Effect.sync(() => void receipts.push([status, headers["x-jolli-revert-results"]]))
      for (const status of [200, 409, 503]) {
        const response = yield* replies(record)(
          HttpClientRequest.post("https://school.jolli.ai/api/v1/responses"),
          (request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response("", { status, headers: { "x-jolli-revert-results": `receipt-${status}` } }),
              ),
            ),
        )
        expect(response.status).toBe(status)
      }
      expect(receipts).toEqual([
        [200, "receipt-200"],
        [409, "receipt-409"],
        [503, "receipt-503"],
      ])
      for (const broken of [Effect.die(new Error("disk full")), Effect.fail(new Error("locked")).pipe(Effect.orDie)]) {
        const response = yield* replies(() => broken)(
          HttpClientRequest.post("https://school.jolli.ai/api/v1/responses"),
          (request) => Effect.succeed(HttpClientResponse.fromWeb(request, new Response("model reply"))),
        )
        expect(response.status).toBe(200)
        expect(yield* response.text).toBe("model reply")
      }
    }),
  )

  it.effect("rejects endpoint overrides before resolving or sending a token", () =>
    Effect.gen(function* () {
      const input = fixture()
      const sent: string[] = []
      const error = yield* JolliTransport.middleware(input.auth, identity)(
        HttpClientRequest.post("https://untrusted.jolli.ai/api/v1/responses"),
        (request) =>
          Effect.sync(() => {
            sent.push(request.url)
            return HttpClientResponse.fromWeb(request, new Response())
          }),
      ).pipe(Effect.flip)
      expect(error.message).not.toContain("old-token")
      expect(sent).toEqual([])
    }),
  )
})

it.effect("a temporary refresh failure after 401 stays retryable and releases the abandoned response", () =>
  Effect.gen(function* () {
    const input = fixture()
    let cancelled = 0
    let sends = 0
    const unavailable = new UnavailableError()
    const error = yield* execute(HttpClientRequest.post("https://school.jolli.ai/api/v1/responses"), (request) =>
      JolliTransport.middleware({ ...input.auth, refused: () => Effect.fail(unavailable) }, identity)(request, (sent) =>
        Effect.sync(() => {
          sends++
          return HttpClientResponse.fromWeb(
            sent,
            new Response(
              new ReadableStream<Uint8Array>({
                cancel: () => {
                  cancelled++
                },
              }),
              { status: 401 },
            ),
          )
        }),
      ),
    ).pipe(Effect.flip)
    expect(error.reason).toMatchObject({ _tag: "Transport", cause: unavailable })
    expect(isRetryable(error)).toBe(true)
    expect(sends).toBe(1)
    expect(cancelled).toBe(1)
    expect(yield* input.auth.current()).toBe(identity)
  }),
)
