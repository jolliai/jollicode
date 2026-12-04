import { describe, expect } from "bun:test"
import { Effect, Fiber, Layer } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { Credential } from "@opencode/core/credential"
import { scopedRequest, type GatewayRequest } from "../../../src/plugin/jolli/api.js"
import { syncAcceptedTitle, syncTitle } from "../../../src/plugin/jolli/title.js"
import { it } from "../../lib/effect.js"

const REQUEST: GatewayRequest = { origin: "https://acme.jolli.ai", token: "jwt", identity: "student-a" }
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

function harness(input: { request?: GatewayRequest; respond: (attempt: number) => Response }) {
  const seen: HttpClientRequest.HttpClientRequest[] = []
  const refused: string[] = []
  const layer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      seen.push(request)
      return Effect.succeed(HttpClientResponse.fromWeb(request, input.respond(seen.length)))
    }),
  )
  return {
    seen,
    refused,
    layer,
    auth: {
      request: () => Effect.succeed(input.request),
      refused: (token: string) => Effect.sync(() => refused.push(token)).pipe(Effect.as("renewed")),
    },
  }
}

const bodyOf = (request: HttpClientRequest.HttpClientRequest | undefined) =>
  request?.body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(request.body.body)) : undefined

describe("syncTitle", () => {
  it.effect("patches the conversation named by the session id with the title", () =>
    Effect.gen(function* () {
      const h = harness({ request: REQUEST, respond: () => json({}) })
      yield* syncTitle(h.auth, { id: "ses_1" }, "Fix the linked list").pipe(Effect.provide(h.layer))
      expect(h.seen).toHaveLength(1)
      expect(h.seen[0]?.method).toBe("PATCH")
      expect(h.seen[0]?.url).toBe("https://acme.jolli.ai/api/agent/convos/ses_1")
      expect(h.seen[0]?.headers["authorization"]).toBe("Bearer jwt")
      expect(h.seen[0]?.headers["x-jolli-org-scope"]).toBeUndefined()
      expect(bodyOf(h.seen[0])).toEqual({ title: "Fix the linked list" })
    }),
  )

  it.effect("renames the conversation of an org-scoped session in its org", () =>
    Effect.gen(function* () {
      const h = harness({ request: REQUEST, respond: () => json({}) })
      const session = { id: "ses_1", metadata: { jolli: { courseId: "acme:main:7", assistantId: "acme:main:12" } } }
      yield* syncTitle(h.auth, session, "Title").pipe(Effect.provide(h.layer))
      expect(h.seen[0]?.headers).toMatchObject({
        "x-jolli-org-scope": "1",
        "x-tenant-slug": "acme",
        "x-org-slug": "main",
      })
    }),
  )

  it.effect("sends nothing when there is no usable credential", () =>
    Effect.gen(function* () {
      const h = harness({ respond: () => json({}) })
      yield* syncTitle(h.auth, { id: "ses_1" }, "Title").pipe(Effect.provide(h.layer))
      expect(h.seen).toHaveLength(0)
    }),
  )

  it.effect("waits out a conversation the gateway has not created yet", () =>
    Effect.gen(function* () {
      const h = harness({ request: REQUEST, respond: (attempt) => (attempt < 3 ? json({}, 404) : json({})) })
      const fiber = yield* syncTitle(h.auth, { id: "ses_1" }, "Title").pipe(Effect.provide(h.layer), Effect.forkChild)
      yield* TestClock.adjust("30 seconds")
      yield* Fiber.join(fiber)
      expect(h.seen).toHaveLength(3)
    }),
  )

  it.effect("gives up on a conversation that never appears, without failing", () =>
    Effect.gen(function* () {
      const h = harness({ request: REQUEST, respond: () => json({}, 404) })
      const fiber = yield* syncTitle(h.auth, { id: "ses_1" }, "Title").pipe(Effect.provide(h.layer), Effect.forkChild)
      yield* TestClock.adjust("1 minute")
      yield* Fiber.join(fiber)
      expect(h.seen).toHaveLength(5)
    }),
  )

  it.effect("renews a refused token instead of retrying the rename", () =>
    Effect.gen(function* () {
      const h = harness({ request: REQUEST, respond: () => json({ error: "Unauthorized" }, 401) })
      yield* syncTitle(h.auth, { id: "ses_1" }, "Title").pipe(Effect.provide(h.layer))
      expect(h.seen).toHaveLength(1)
      expect(h.refused).toEqual(["jwt"])
    }),
  )

  it.effect("swallows any other refusal", () =>
    Effect.gen(function* () {
      const h = harness({ request: REQUEST, respond: () => json({ error: "boom" }, 500) })
      yield* syncTitle(h.auth, { id: "ses_1" }, "Title").pipe(Effect.provide(h.layer))
      expect(h.seen).toHaveLength(1)
      expect(h.refused).toEqual([])
    }),
  )
})

for (const switched of [false, true])
  it.effect(
    switched
      ? "does not send a title retry with another account"
      : "renews a refused title PATCH in its original scope",
    () =>
      Effect.gen(function* () {
        const h = harness({ respond: (attempt) => (attempt === 1 ? json({}, 401) : json({})) })
        const identity = {
          generation: "original",
          deployment: "https://auth.jolli.ai",
          tenant: REQUEST.origin,
          cacheIdentity: REQUEST.identity,
          connection: {
            type: "credential",
            id: Credential.ID.make("cred_title_sync"),
            label: "Student",
            method: "oauth",
          },
          source: "stored",
        } as const
        let renewed = false
        yield* syncAcceptedTitle({
          auth: {
            current: () => Effect.succeed(identity),
            localRequest: () => Effect.die("Title sync uses the current credential"),
            assertCurrent: () => Effect.void,
            request: (scope) =>
              Effect.sync(() => ({
                identity: renewed && switched ? { ...identity, generation: "other" } : identity,
                request: scopedRequest({ ...REQUEST, token: renewed ? "renewed" : REQUEST.token }, scope),
              })),
            refused: () =>
              Effect.sync(() => {
                renewed = true
                return "renewed"
              }),
          },
          identity,
          sessionID: "ses_title",
          scope: { tenantSlug: "acme", orgSlug: "math" },
          title: "Student title",
          valid: Effect.succeed(true),
        }).pipe(Effect.provide(h.layer))
        expect(h.seen.map((request) => request.headers.authorization)).toEqual(
          switched ? ["Bearer jwt"] : ["Bearer jwt", "Bearer renewed"],
        )
        expect(h.seen.map((request) => request.headers["x-org-slug"])).toEqual(switched ? ["math"] : ["math", "math"])
      }),
  )
