import { describe, expect } from "bun:test"
import { Effect, Exit, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { get } from "node:http"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { JolliOAuth } from "../../../src/plugin/jolli/oauth.js"
import { App } from "../../../src/app.js"
import { Integration } from "../../../src/integration.js"
import { it } from "../../lib/effect.js"

const client = (handler: (request: HttpClientRequest.HttpClientRequest) => Response) =>
  HttpClient.make((request) => Effect.succeed(HttpClientResponse.fromWeb(request, handler(request))))

const callback = (url: string) =>
  Effect.callback<number, Error>((resume) => {
    const request = get(url, (response) => {
      response.resume()
      resume(Effect.succeed(response.statusCode ?? 0))
    })
    request.on("error", (error) => resume(Effect.fail(error)))
    return Effect.sync(() => request.destroy())
  })

describe("Jolli OAuth", () => {
  it.live("requires matching state for Decline while supporting the deployed consent page", () =>
    Effect.gen(function* () {
      let exchanges = 0
      const attempt = yield* JolliOAuth.authorize(App.make()).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          client(() => {
            exchanges++
            return Response.json({ token: "unused" })
          }),
        ),
      )
      const redirect = new URL(new URL(attempt.url).searchParams.get("cli_callback")!)
      // The deployed page only appends error on Decline; it preserves callback parameters.
      redirect.searchParams.set("error", "user_denied")
      const wrong = new URL(redirect)
      wrong.searchParams.delete("state")
      expect(yield* callback(wrong.href)).toBe(400)
      wrong.searchParams.set("state", "wrong")
      expect(yield* callback(wrong.href)).toBe(400)
      expect(yield* callback(redirect.href)).toBe(400)
      expect(yield* attempt.callback.pipe(Effect.flip)).toMatchObject({ message: "Sign-in was cancelled" })
      expect(exchanges).toBe(0)
    }),
  )
  it.live("accepts a full pasted callback, keeping an invalid paste pending and rejecting duplicates", () =>
    Effect.gen(function* () {
      const seen: string[] = []
      const attempt = yield* JolliOAuth.authorize(App.make({ version: "fixture" })).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          client((request) => {
            seen.push(new URL(request.url).pathname)
            return Response.json({
              access_token: "access",
              refresh_token: "refresh",
              expires_in: 3600,
              sub: "student",
              baseUrl: "https://student.jolli.ai",
            })
          }),
        ),
      )
      const query = new URL(attempt.url).searchParams
      const redirect = `${query.get("cli_callback")}&code=one-time`
      expect(
        yield* attempt
          .submit(redirect.replace("one-time", "bad").replace(query.get("state")!, "wrong"))
          .pipe(Effect.flip),
      ).toBeInstanceOf(Error)
      yield* attempt.submit(redirect)
      const value = yield* attempt.callback
      expect(value.access).toBe("access")
      expect(value.methodID).toBe(Integration.MethodID.make("oauth"))
      expect(value.metadata?.tenant).toBe("https://student.jolli.ai")
      expect(seen).toEqual(["/api/auth/cli-exchange"])
      expect(yield* attempt.submit(redirect).pipe(Effect.flip)).toBeInstanceOf(Error)
    }),
  )

  it.live("uses the same validation on a real loopback callback", () =>
    Effect.gen(function* () {
      const attempt = yield* JolliOAuth.authorize(App.make()).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          client(() => Response.json({ token: "legacy-token" })),
        ),
      )
      const query = new URL(attempt.url).searchParams
      const redirect = query.get("cli_callback")!
      expect(new URL(redirect).hostname).toBe("127.0.0.1")
      expect(new URL(redirect).pathname).toBe("/callback")
      expect(yield* callback(redirect.replace(query.get("state")!, "wrong") + "&code=code")).toBe(400)
      expect(yield* callback(`${redirect}&code=code`)).toBe(200)
      expect((yield* attempt.callback).access).toBe("legacy-token")
    }),
  )

  it.live("rejects a valid state sent to a different callback address without consuming it", () =>
    Effect.gen(function* () {
      const attempt = yield* JolliOAuth.authorize(App.make()).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          client(() => Response.json({ token: "token" })),
        ),
      )
      const query = new URL(attempt.url).searchParams
      const suffix = `?code=code&state=${query.get("state")}`
      expect(yield* attempt.submit(`https://wrong.jolli.ai/callback${suffix}`).pipe(Effect.flip)).toBeInstanceOf(Error)
      yield* attempt.submit(`${query.get("cli_callback")}&code=code`)
      expect((yield* attempt.callback).access).toBe("token")
    }),
  )

  it.effect("keeps 429, server errors and malformed successes distinct from a revoked refresh", () =>
    Effect.gen(function* () {
      for (const input of [
        { status: 400, body: JSON.stringify({ error: "invalid_grant", secret: "secret" }), kind: "signed-out" },
        { status: 401, body: "secret must not appear", kind: "signed-out" },
        { status: 400, body: "secret must not appear", kind: "unavailable" },
        { status: 403, body: "<html>secret must not appear</html>", kind: "unavailable" },
        { status: 408, body: "secret must not appear", kind: "unavailable" },
        { status: 429, body: "secret must not appear", kind: "unavailable" },
        { status: 500, body: "secret must not appear", kind: "unavailable" },
      ] as const) {
        const error = yield* JolliOAuth.refresh("https://auth.jolli.ai", "secret").pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            client(() => new Response(input.body, { status: input.status })),
          ),
          Effect.flip,
        )
        expect(error).toBeInstanceOf(JolliOAuth.RefreshError)
        expect(error.kind).toBe(input.kind)
        expect(error.message).not.toContain("secret")
      }
      const malformed = yield* JolliOAuth.refresh("https://auth.jolli.ai", "secret").pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          client(() => Response.json({ email: "bad optional data", refresh_token: "secret" })),
        ),
        Effect.flip,
      )
      expect(malformed.kind).toBe("unavailable")
    }),
  )

  it.live("releases its listener when an unfinished authorization scope is cancelled", () =>
    Effect.gen(function* () {
      const redirect = yield* JolliOAuth.authorize(App.make()).pipe(
        Effect.map((attempt) => new URL(attempt.url).searchParams.get("cli_callback")!),
        Effect.provideService(
          HttpClient.HttpClient,
          client(() => Response.json({ token: "unused" })),
        ),
        Effect.scoped,
      )
      expect(Exit.isFailure(yield* callback(`${redirect}?code=late`).pipe(Effect.exit))).toBe(true)
    }),
  )

  it.effect("bounds a refresh whose headers arrive but JSON body never finishes", () =>
    Effect.gen(function* () {
      const pending = yield* JolliOAuth.refresh("https://auth.jolli.ai", "secret").pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          client(() => new Response(new ReadableStream())),
        ),
        Effect.flip,
        Effect.forkChild({ startImmediately: true }),
      )
      yield* Effect.yieldNow
      yield* TestClock.adjust("20 seconds")
      expect((yield* Fiber.join(pending)).kind).toBe("unavailable")
    }),
  )
})
