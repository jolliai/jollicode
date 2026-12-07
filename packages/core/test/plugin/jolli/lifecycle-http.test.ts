import { expect } from "bun:test"
import { Effect, Layer, type Scope } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { AppNodeBuilder } from "../../../src/effect/app-node-builder.js"
import { Database } from "../../../src/database/database.js"
import { ManagedCredential } from "../../../src/managed-credential.js"
import { Isolation } from "../../../src/isolation.js"
import { JolliAuth } from "../../../src/plugin/jolli/auth.js"
import { JolliCredentialIdentity } from "../../../src/plugin/jolli/credential-identity.js"
import { JolliCredentialMirror } from "../../../src/plugin/jolli/credential-mirror.js"
import { JolliCourseOwner } from "../../../src/plugin/jolli/course-owner.js"
import { JolliTransport } from "../../../src/plugin/jolli/transport.js"
import { tmpdirScoped } from "../../fixture/tmpdir.js"
import { withEnv } from "../../fixture/env.js"
import { it } from "../../lib/effect.js"

const withAuth = <A, E>(
  handler: (request: Request) => Response | Promise<Response>,
  body: (
    url: string,
  ) => Effect.Effect<A, E, JolliAuth.Service | ManagedCredential.Service | Database.Service | Scope.Scope>,
) =>
  withEnv({ NO_PROXY: "localhost,127.0.0.1,::1", no_proxy: "localhost,127.0.0.1,::1" }, () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const server = yield* Effect.acquireRelease(
        Effect.sync(() => Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler })),
        (server) => Effect.promise(() => server.stop(true)),
      )
      const remote = makeGlobalNode({
        service: HttpClient.HttpClient,
        layer: Layer.effect(
          HttpClient.HttpClient,
          Effect.gen(function* () {
            const client = yield* HttpClient.HttpClient
            return HttpClient.mapRequest(client, (request) =>
              HttpClientRequest.setUrl(request, new URL(new URL(request.url).pathname, server.url).href),
            )
          }),
        ).pipe(Layer.provide(FetchHttpClient.layer)),
        deps: [],
      })
      return yield* body(server.url.href).pipe(
        Effect.provide(
          AppNodeBuilder.build(LayerNode.group([JolliAuth.node, ManagedCredential.node, Database.node]), [
            httpClient.replace(remote),
            Isolation.node.replace(Isolation.testLayer(true)),
            Global.node.replace(
              Global.layerWith({
                data: directory.path,
                cache: `${directory.path}/cache`,
                state: `${directory.path}/state`,
              }),
            ),
          ]),
        ),
      )
    }),
  )

const login = (now: number, subject: string | null = "student-a") =>
  Effect.gen(function* () {
    const managed = yield* ManagedCredential.Service
    yield* managed.preflight(JolliCredentialIdentity.integrationID)
    const ticket = yield* managed.begin(JolliCredentialIdentity.integrationID, "http-lifecycle")
    if (!ticket) return yield* Effect.die("Missing managed OAuth ticket")
    yield* managed.oauth(
      JolliCredentialIdentity.integrationID,
      ticket,
      JolliCredentialIdentity.fromExchange(
        {
          token: "http-access",
          refreshToken: "http-refresh",
          ...(subject ? { subject } : {}),
          baseUrl: "https://school.jolli.ai",
          expiresIn: 3600,
        },
        "https://auth.jolli.ai",
        now,
      ),
    )
  })

it.live("keeps scoped snapshots read-only and sends distinct organization headers through the real transport", () => {
  const seen: Headers[] = []
  return withAuth(
    (request) => {
      seen.push(request.headers)
      return Response.json({ ok: true })
    },
    (url) =>
      Effect.gen(function* () {
        const auth = yield* JolliAuth.Service
        const database = yield* Database.Service
        const http = yield* HttpClient.HttpClient
        yield* login(Date.now())
        const before = yield* database.db.transaction(JolliCredentialMirror.readSnapshot)
        const identity = yield* auth.current()
        if (!identity) return yield* Effect.die("Expected stored identity")
        yield* Effect.forEach(["org-one", "org-two"], (orgSlug) =>
          Effect.gen(function* () {
            const scope = { tenantSlug: "shared", orgSlug }
            expect((yield* auth.localRequest(scope))?.request.scope).toEqual(scope)
            expect(seen).toHaveLength(orgSlug === "org-one" ? 0 : 1)
            const response = yield* JolliTransport.middleware(auth, identity, { scope, gatewayURL: `${url}api` })(
              HttpClientRequest.post(`${url}api/v1/responses`),
              http.execute,
            )
            expect(response.status).toBe(200)
          }),
        )
        expect(
          seen.map((headers) => [
            headers.get("authorization"),
            headers.get("x-tenant-slug"),
            headers.get("x-org-slug"),
          ]),
        ).toEqual([
          ["Bearer http-access", "shared", "org-one"],
          ["Bearer http-access", "shared", "org-two"],
        ])
        expect(yield* database.db.transaction(JolliCredentialMirror.readSnapshot)).toEqual(before)
      }).pipe(Effect.provide(FetchHttpClient.layer)),
  )
})

const json = (body: unknown) => JSON.stringify(body)
for (const input of [
  { status: 401, body: json({ error: "invalid_grant" }), error: JolliAuth.SignedOutError, retained: false },
  { status: 400, body: json({ error: "invalid_grant" }), error: JolliAuth.SignedOutError, retained: false },
  { status: 400, body: json({ error: "invalid_request" }), error: JolliAuth.UnavailableError, retained: true },
  { status: 403, body: "<html>Blocked by proxy</html>", error: JolliAuth.UnavailableError, retained: true },
  { status: 408, body: "", error: JolliAuth.UnavailableError, retained: true },
  { status: 503, body: json({ error: "temporary" }), error: JolliAuth.UnavailableError, retained: true },
])
  it.live(`maps actual refresh HTTP ${input.status} ${input.body || "(empty)"} to the correct identity state`, () => {
    const calls: string[] = []
    return withAuth(
      async (request) => {
        calls.push(new URL(request.url).pathname)
        expect(await request.json()).toEqual({ grant_type: "refresh_token", refresh_token: "http-refresh" })
        return new Response(input.body, { status: input.status })
      },
      () =>
        Effect.gen(function* () {
          const auth = yield* JolliAuth.Service
          const database = yield* Database.Service
          yield* login(0)
          expect(yield* auth.request().pipe(Effect.flip)).toBeInstanceOf(input.error)
          expect(calls).toEqual(["/api/auth/cli-refresh"])
          expect(!!(yield* database.db.transaction(JolliCredentialMirror.readSnapshot)).credential).toBe(input.retained)
        }),
    )
  })

it.live("a refresh keeps the sign-in's subject, so a course Session's owner never changes mid-sign-in", () =>
  withAuth(
    // The gateway reports a subject only now, for a credential imported without one.
    () =>
      Response.json({ access_token: "renewed", refresh_token: "renewed-refresh", expires_in: 3600, sub: "student-a" }),
    () =>
      Effect.gen(function* () {
        const auth = yield* JolliAuth.Service
        yield* login(0, null)
        const before = yield* auth.current()
        if (!before) return yield* Effect.die("Expected identity")
        expect((yield* auth.request())?.request.token).toBe("renewed")
        const after = yield* auth.current()
        if (!after) return yield* Effect.die("Expected refreshed identity")
        expect(after.subject).toBeUndefined()
        expect(JolliCourseOwner.fingerprint(after)).toBe(JolliCourseOwner.fingerprint(before))
      }),
  ),
)

it.live("a temporary refresh failure keeps a valid token for ordinary use but not after the server refused it", () => {
  const calls: string[] = []
  return withAuth(
    (request) => {
      calls.push(new URL(request.url).pathname)
      return Response.json({ error: "temporary" }, { status: 503 })
    },
    () =>
      Effect.gen(function* () {
        const auth = yield* JolliAuth.Service
        const database = yield* Database.Service
        yield* login(Date.now())
        const identity = yield* auth.current()
        if (!identity) return yield* Effect.die("Expected identity")
        expect((yield* auth.request())?.request.token).toBe("http-access")
        expect(calls).toEqual([])
        expect(yield* auth.refused({ identity, token: "http-access" }).pipe(Effect.flip)).toBeInstanceOf(
          JolliAuth.UnavailableError,
        )
        expect(calls).toEqual(["/api/auth/cli-refresh"])
        expect((yield* database.db.transaction(JolliCredentialMirror.readSnapshot)).credential).toBeDefined()
      }),
  )
})

it.live("a gateway 401 whose refresh is temporarily unavailable fails retryably and never resends the token", () => {
  const calls: string[] = []
  const hub = { available: false }
  return withAuth(
    (request) => {
      const path = new URL(request.url).pathname
      calls.push(`${path} ${request.headers.get("authorization") ?? ""}`.trim())
      if (path === "/api/auth/cli-refresh")
        return hub.available
          ? Response.json({ access_token: "renewed", refresh_token: "renewed-refresh", expires_in: 3600 })
          : Response.json({ error: "temporary" }, { status: 503 })
      return request.headers.get("authorization") === "Bearer renewed"
        ? Response.json({ ok: true })
        : Response.json({ error: "expired" }, { status: 401 })
    },
    (url) =>
      Effect.gen(function* () {
        const auth = yield* JolliAuth.Service
        const http = yield* HttpClient.HttpClient
        yield* login(Date.now())
        const identity = yield* auth.current()
        if (!identity) return yield* Effect.die("Expected identity")
        const send = JolliTransport.middleware(auth, identity, { gatewayURL: `${url}api` })(
          HttpClientRequest.post(`${url}api/v1/responses`),
          http.execute,
        )
        expect(yield* send.pipe(Effect.flip)).toBeInstanceOf(JolliAuth.UnavailableError)
        const refused = calls[0]
        expect(calls).toEqual([refused, "/api/auth/cli-refresh"])
        // A retry while Jolli is still unreachable asks for a new token and never sends the refused one again.
        expect(yield* send.pipe(Effect.flip)).toBeInstanceOf(JolliAuth.UnavailableError)
        expect(calls).toEqual([refused, "/api/auth/cli-refresh", "/api/auth/cli-refresh"])
        hub.available = true
        expect((yield* send).status).toBe(200)
        expect(calls.slice(3)).toEqual(["/api/auth/cli-refresh", "/api/v1/responses Bearer renewed"])
      }).pipe(Effect.provide(FetchHttpClient.layer)),
  )
})
