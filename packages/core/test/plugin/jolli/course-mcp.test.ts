import { describe, expect } from "bun:test"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { Credential } from "@opencode/schema/credential"
import { Session } from "@opencode/schema/session"
import { Integration } from "@opencode/schema/integration"
import { McpBuiltin } from "@opencode/core/mcp/builtin"
import { JolliCourseMcp } from "@opencode/core/plugin/jolli/course-mcp"
import { JolliCredentialLifecycle } from "@opencode/core/plugin/jolli/credential-lifecycle"
import { JolliCatalog } from "@opencode/core/plugin/jolli/cache"
import type { AccountIdentity, ManagedGatewayAuth } from "@opencode/core/plugin/jolli/gateway-auth"
import { Deferred, Effect, Exit, Fiber, Schema, Scope } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { TestClock } from "effect/testing"
import { utimes } from "node:fs/promises"
import { testEffect } from "../../lib/effect"
import { tmpdirScoped } from "../../fixture/tmpdir"
import { serve } from "../../mcp/fixture/http"
import { until, world } from "../../mcp/harness"

const it = testEffect(FetchHttpClient.layer)
const endpoint = "https://school.jolli.ai/mcp"
const configuration = { jolliedu: { type: "remote", url: endpoint, headers: { Authorization: "stale" } } }
const identity: AccountIdentity = {
  source: "stored",
  generation: "generation-a",
  cacheIdentity: "account-a",
  deployment: "https://auth.jolli.ai",
  tenant: "https://school.jolli.ai",
  connection: { type: "credential", id: Credential.ID.make("cred_a"), label: "A", method: "oauth" },
}

const session = (id: string, org: string, bound = true) =>
  Schema.decodeUnknownSync(Session.Info)({
    id,
    projectID: "global",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
    location: { directory: "/fixture" },
    ...(bound ? { metadata: { jolli: { courseId: `school:${org}:7`, assistantId: `school:${org}:8` } } } : {}),
  })

const fixture = Effect.gen(function* () {
  const host = yield* world
  const place = yield* host.open({ unconfigured: true })
  const server = yield* serve({ era: "legacy" })
  const directory = yield* tmpdirScoped()
  const live = yield* HttpClient.HttpClient
  const http = HttpClient.make((request) =>
    live.execute(HttpClientRequest.setUrl(request, new URL(new URL(request.url).pathname, server.url).href)),
  )
  const catalog = yield* JolliCatalog.make({
    directory: directory.path,
    lockDirectory: `${directory.path}/locks`,
  }).pipe(Effect.provideService(HttpClient.HttpClient, http))
  const state: { identity: AccountIdentity | undefined; token: string; refreshes: number; status: number } = {
    identity,
    token: "token-a",
    refreshes: 0,
    status: 200,
  }
  const request = () => ({
    origin: "https://school.jolli.ai",
    token: state.token,
    identity: state.identity?.cacheIdentity ?? "none",
  })
  const auth: ManagedGatewayAuth = {
    current: () => Effect.sync(() => state.identity),
    localRequest: () => Effect.sync(() => state.identity && { identity: state.identity, request: request() }),
    request: () => Effect.sync(() => state.identity && { identity: state.identity, request: request() }),
    assertCurrent: (expected) =>
      Effect.suspend(() =>
        JolliCredentialLifecycle.key(expected) === JolliCredentialLifecycle.key(state.identity)
          ? Effect.void
          : Effect.fail(new Error("account changed")),
      ),
    refused: () =>
      Effect.sync(() => {
        state.refreshes++
        state.token = "refreshed-token"
        return state.token
      }),
  }
  const sessions = new Map([
    ["ses_a", session("ses_a", "math")],
    ["ses_b", session("ses_b", "science")],
    ["ses_ordinary", session("ses_ordinary", "math", false)],
  ])
  const store = { get: (id: Session.ID) => Effect.sync(() => sessions.get(id)) }
  const owners = {
    allows: (_id: Session.ID, account: AccountIdentity) => Effect.succeed(account.cacheIdentity === "account-a"),
  }
  const calls: Array<{ method: string; token: string | null; org: string | null; body?: Record<string, unknown> }> = []
  server.intercept((req, body) => {
    calls.push({
      method: String(body?.method ?? req.method),
      token: req.headers.get("authorization"),
      org: req.headers.get("x-org-slug"),
      body,
    })
    if (new URL(req.url).pathname === "/api/jollicode/mcp-config")
      return Response.json(state.status === 200 ? { mcp: configuration } : { error: "fixture" }, {
        status: state.status,
      })
  })
  const send = (url: string | URL, init?: RequestInit) => fetch(new URL(new URL(url).pathname, server.url), init)
  const attach = Effect.gen(function* () {
    yield* place.mcp.attach(
      "jolliedu",
      new StreamableHTTPClientTransport(new URL(endpoint), {
        fetch: yield* JolliCourseMcp.transportFetch({ auth, identity, store, owners, send }),
      }),
      { owner: McpBuiltin.jolliedu, executionTimeout: 30_000 },
    )
  })
  return { host, place, server, catalog, state, request, auth, store, owners, calls, http, send, attach }
})

describe("Jolli course MCP connection", () => {
  it.live("a replacement account's valid new connection cannot serve the old account's Session", () =>
    Effect.gen(function* () {
      const f = yield* fixture
      const other: AccountIdentity = {
        ...identity,
        cacheIdentity: "account-b",
        generation: "generation-b",
        connection: { type: "credential", id: Credential.ID.make("cred_b"), label: "B", method: "oauth" },
      }
      f.state.identity = other
      f.state.token = "token-b"
      yield* f.place.mcp.attach(
        "jolliedu",
        new StreamableHTTPClientTransport(new URL(endpoint), {
          fetch: yield* JolliCourseMcp.transportFetch({ ...f, identity: other }),
        }),
        { owner: McpBuiltin.jolliedu },
      )
      expect(yield* f.place.mcp.servedBy("jolliedu")).toBe(McpBuiltin.jolliedu)
      expect(
        yield* f.place.mcp.callTool({ server: "jolliedu", name: "echo", sessionID: Session.ID.make("ses_a") }).pipe(Effect.flip),
      ).toHaveProperty("_tag", "MCP.ToolCallError")
      expect(f.server.seen.calls).toEqual([])
      expect(f.server.seen.initializations).toBe(1)
    }),
  )

  it.live("isolates concurrent Session organizations and refuses missing, ordinary and foreign-account calls", () =>
    Effect.gen(function* () {
      const f = yield* fixture
      yield* f.attach
      expect(f.calls.filter((call) => call.method !== "tools/call").every((call) => call.org === null)).toBe(true)
      yield* Effect.all(
        ["ses_a", "ses_b"].map((id) =>
          f.place.mcp.callTool({
            server: "jolliedu",
            name: "echo",
            sessionID: Session.ID.make(id),
            args: { text: id },
          }),
        ),
        { concurrency: "unbounded" },
      )
      expect(
        f.calls
          .filter((call) => call.method === "tools/call")
          .map((call) => call.org)
          .toSorted(),
      ).toEqual(["math", "science"])
      const count = f.server.seen.calls.length
      for (const id of [undefined, "ses_missing", "ses_ordinary"]) {
        expect(
          yield* f.place.mcp
            .callTool({ server: "jolliedu", name: "echo", ...(id ? { sessionID: Session.ID.make(id) } : {}) })
            .pipe(Effect.flip),
        ).toHaveProperty("_tag", "MCP.ToolCallError")
      }
      f.state.identity = { ...identity, cacheIdentity: "account-b", generation: "generation-b" }
      expect(
        yield* f.place.mcp
          .callTool({ server: "jolliedu", name: "echo", sessionID: Session.ID.make("ses_a") })
          .pipe(Effect.flip),
      ).toHaveProperty("_tag", "MCP.ToolCallError")
      expect(f.server.seen.calls.length).toBe(count)
    }),
  )

  it.live("reads rotated tokens per request and recovers one 401 without reconnecting", () =>
    Effect.gen(function* () {
      const f = yield* fixture
      yield* f.attach
      f.state.token = "rotated-token"
      f.server.intercept((req, body) =>
        body?.method === "tools/call" && req.headers.get("authorization") === "Bearer rotated-token"
          ? Response.json({}, { status: 401 })
          : undefined,
      )
      yield* f.place.mcp.callTool({ server: "jolliedu", name: "echo", sessionID: Session.ID.make("ses_a") })
      expect(f.state.refreshes).toBe(1)
      expect(f.server.seen.initializations).toBe(1)
      expect(f.calls.filter((call) => call.method === "tools/call").map((call) => call.token)).toEqual([
        "Bearer rotated-token",
        "Bearer refreshed-token",
      ])
    }),
  )

  it.live("drops a successful response that arrives after reauthorization", () =>
    Effect.gen(function* () {
      const f = yield* fixture
      const arrived = yield* Deferred.make<void>()
      const release = Promise.withResolvers<void>()
      const run = Effect.runPromiseWith(yield* Effect.context<never>())
      f.server.intercept(async (_req, body) => {
        if (body?.method !== "tools/call") return
        await run(Deferred.succeed(arrived, undefined))
        await release.promise
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { content: [{ type: "text", text: "old private result" }] },
        })
      })
      yield* f.attach
      const call = yield* f.place.mcp
        .callTool({ server: "jolliedu", name: "echo", sessionID: Session.ID.make("ses_a") })
        .pipe(Effect.forkScoped)
      yield* Deferred.await(arrived)
      f.state.identity = {
        ...identity,
        connection: { type: "credential", id: Credential.ID.make("cred_new"), label: "A", method: "oauth" },
      }
      release.resolve()
      expect(yield* Fiber.join(call).pipe(Effect.flip)).toHaveProperty("_tag", "MCP.ToolCallError")
    }),
  )

  it.live("uses fresh discovery cache and rejects stale cache on 4xx", () =>
    Effect.gen(function* () {
      const f = yield* fixture
      const input = { ...f, identity, gatewayURL: undefined }
      yield* f.catalog.writeMcpConfigCache(f.request(), configuration, f.catalog.generation())
      expect(yield* JolliCourseMcp.discover(input)).toEqual(configuration)
      expect(f.calls).toHaveLength(0)
      yield* Effect.promise(() => utimes(f.catalog.mcpConfigCachePath(f.request()), new Date(0), new Date(0)))
      f.state.status = 403
      expect(yield* JolliCourseMcp.discover(input)).toBeUndefined()
      f.state.status = 404
      expect(yield* JolliCourseMcp.discover(input)).toBeUndefined()
      expect(yield* f.catalog.readMcpConfigCache(f.request())).toBeUndefined()
    }),
  )

  it.live("uses stale discovery on 5xx and never writes an answer across cache generations", () =>
    Effect.gen(function* () {
      const f = yield* fixture
      const input = { ...f, identity }
      yield* f.catalog.writeMcpConfigCache(f.request(), configuration, f.catalog.generation())
      yield* Effect.promise(() => utimes(f.catalog.mcpConfigCachePath(f.request()), new Date(0), new Date(0)))
      f.state.status = 503
      expect(yield* JolliCourseMcp.discover(input)).toEqual(configuration)
      f.state.status = 200
      yield* f.catalog.dropMcpConfigCache(f.request())
      const arrived = yield* Deferred.make<void>()
      const release = Promise.withResolvers<void>()
      const delayed = HttpClient.make((request) =>
        Deferred.succeed(arrived, undefined).pipe(
          Effect.andThen(Effect.promise(() => release.promise)),
          Effect.andThen(f.http.execute(request)),
        ),
      )
      const discovery = yield* JolliCourseMcp.discover({ ...input, http: delayed }).pipe(Effect.forkScoped)
      yield* Deferred.await(arrived)
      yield* f.catalog.clearCatalogCache()
      release.resolve()
      expect(yield* Fiber.join(discovery)).toEqual(configuration)
      expect(yield* f.catalog.readMcpConfigCache(f.request())).toBeUndefined()
    }),
  )

  it.live("reauthorization replaces a connection while token refresh preserves it, and logout closes it", () =>
    Effect.gen(function* () {
      const f = yield* fixture
      const service = yield* JolliCourseMcp.make({
        ...f,
        host: { catalog: f.catalog, options: { mode: "cli" } },
        mcp: f.place.mcp,
        bus: f.host.bus,
        flags: { enabled: () => Effect.succeed(true) },
      })
      yield* service.ensure(Session.ID.make("ses_a"))
      expect(yield* service.owned).toBe(true)
      expect(f.server.seen.initializations).toBe(1)
      f.state.token = "new-token"
      yield* f.host.bus.publish(
        Credential.Event.Updated,
        { integrationID: Integration.ID.make("jolli"), credentialID: Credential.ID.make("cred_a") },
        { global: true },
      )
      expect(f.server.seen.initializations).toBe(1)
      f.state.identity = {
        ...identity,
        connection: { type: "credential", id: Credential.ID.make("cred_relogin"), label: "A", method: "oauth" },
      }
      yield* f.host.bus.publish(
        Credential.Event.Switched,
        { integrationID: Integration.ID.make("jolli"), credentialID: Credential.ID.make("cred_relogin") },
        { global: true },
      )
      yield* service.ensure(Session.ID.make("ses_a"))
      expect(f.server.seen.initializations).toBe(2)
      f.state.identity = undefined
      yield* f.host.bus.publish(
        Credential.Event.Switched,
        { integrationID: Integration.ID.make("jolli"), credentialID: null },
        { global: true },
      )
      yield* until("detached on logout", service.owned, (owned) => !owned)
    }),
  )

  it.live(
    "credential replacement observers run before publication returns, ignore refresh, and release their scope",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture
        const changes: boolean[] = []
        const scope = yield* Scope.make()
        yield* JolliCredentialLifecycle.watch(f.auth, f.host.bus, (change) =>
          Effect.sync(() => {
            changes.push(change.sameAccount)
          }),
        ).pipe(Scope.provide(scope))
        yield* f.host.bus.publish(
          Credential.Event.Updated,
          { integrationID: Integration.ID.make("jolli"), credentialID: Credential.ID.make("cred_a") },
          { global: true },
        )
        expect(changes).toEqual([])
        f.state.identity = {
          ...identity,
          connection: { type: "credential", id: Credential.ID.make("cred_other"), label: "A", method: "oauth" },
        }
        yield* f.host.bus.publish(
          Credential.Event.Switched,
          { integrationID: Integration.ID.make("jolli"), credentialID: Credential.ID.make("cred_other") },
          { global: true },
        )
        expect(changes).toEqual([true])
        yield* Scope.close(scope, Exit.void)
        f.state.identity = undefined
        yield* f.host.bus.publish(
          Credential.Event.Switched,
          { integrationID: Integration.ID.make("jolli"), credentialID: null },
          { global: true },
        )
        expect(changes).toEqual([true])
      }),
  )

  it.effect(
    "reconnects an expired legacy session after 30 seconds and throttles requested tool refreshes for 60 seconds",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture
        const service = yield* JolliCourseMcp.make({
          ...f,
          host: { catalog: f.catalog, options: { mode: "cli" } },
          mcp: f.place.mcp,
          bus: f.host.bus,
          flags: { enabled: () => Effect.succeed(true) },
        })
        yield* service.ensure(Session.ID.make("ses_a"))
        yield* until(
          "first manifest refresh",
          Effect.sync(() => f.server.seen.lists),
          (lists) => lists >= 2,
        )
        const before = f.server.seen.lists
        yield* service.relist
        yield* service.relist
        expect(f.server.seen.lists).toBe(before)
        yield* f.server.restart()
        expect(
          yield* f.place.mcp
            .callTool({ server: "jolliedu", name: "echo", sessionID: Session.ID.make("ses_a") })
            .pipe(Effect.flip),
        ).toHaveProperty("_tag", "MCP.ToolCallError")
        yield* until("expired attachment removed", service.owned, (owned) => !owned)
        yield* service.ensure(Session.ID.make("ses_a"))
        expect(f.server.seen.initializations).toBe(1)
        yield* TestClock.adjust("30 seconds")
        yield* service.ensure(Session.ID.make("ses_a"))
        expect(f.server.seen.initializations).toBe(2)
        yield* TestClock.adjust("30 seconds")
        yield* service.relist
        yield* until(
          "refresh after cooldown",
          Effect.sync(() => f.server.seen.lists),
          (lists) => lists > before + 1,
        )
      }),
  )

  it.effect("a primary request waits at most five seconds while a single discovery continues in the background", () =>
    Effect.gen(function* () {
      const f = yield* fixture
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const attempts = { count: 0 }
      const http = HttpClient.make((request) =>
        Effect.gen(function* () {
          attempts.count++
          yield* Deferred.succeed(started, undefined)
          yield* Deferred.await(release)
          return yield* f.http.execute(request)
        }),
      )
      const service = yield* JolliCourseMcp.make({
        ...f,
        http,
        host: { catalog: f.catalog, options: { mode: "cli" } },
        mcp: f.place.mcp,
        bus: f.host.bus,
        flags: { enabled: () => Effect.succeed(true) },
      })
      const waiting = yield* service
        .ensure(Session.ID.make("ses_a"))
        .pipe(Effect.forkScoped({ startImmediately: true }))
      yield* Deferred.await(started)
      yield* Effect.yieldNow
      yield* TestClock.adjust("5 seconds")
      yield* Fiber.join(waiting)
      expect(yield* service.owned).toBe(false)
      expect(attempts.count).toBe(1)
      yield* Deferred.succeed(release, undefined)
      yield* until("background discovery completed", service.owned, (owned) => owned)
      expect(attempts.count).toBe(1)
    }),
  )

  it.live("never attaches a discovered server outside the Jolli origin allowlist", () =>
    Effect.gen(function* () {
      const f = yield* fixture
      yield* f.catalog.writeMcpConfigCache(
        f.request(),
        { jolliedu: { type: "remote", url: "https://foreign.example/mcp" } },
        f.catalog.generation(),
      )
      const service = yield* JolliCourseMcp.make({
        ...f,
        host: { catalog: f.catalog, options: { mode: "cli" } },
        mcp: f.place.mcp,
        bus: f.host.bus,
        flags: { enabled: () => Effect.succeed(true) },
      })
      yield* service.ensure(Session.ID.make("ses_a"))
      expect(yield* service.owned).toBe(false)
      expect(f.calls).toHaveLength(0)
    }),
  )

  it.live("a discovery refusal can sign out from its own connection attempt without waiting on itself", () =>
    Effect.gen(function* () {
      const f = yield* fixture
      f.state.status = 401
      const auth: ManagedGatewayAuth = {
        ...f.auth,
        refused: () =>
          Effect.gen(function* () {
            f.state.identity = undefined
            yield* f.host.bus.publish(
              Credential.Event.Switched,
              { integrationID: Integration.ID.make("jolli"), credentialID: null },
              { global: true },
            )
            return undefined
          }),
      }
      const service = yield* JolliCourseMcp.make({
        ...f,
        auth,
        host: { catalog: f.catalog, options: { mode: "cli" } },
        mcp: f.place.mcp,
        bus: f.host.bus,
        flags: { enabled: () => Effect.succeed(true) },
      })
      yield* service.ensure(Session.ID.make("ses_a"))
      expect(yield* service.owned).toBe(false)
      expect(f.state.identity).toBeUndefined()
    }),
  )

  it.live("a redirect cannot forward the tool body to another destination", () =>
    Effect.gen(function* () {
      const f = yield* fixture
      const received = { count: 0 }
      const destination = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({
            port: 0,
            hostname: "127.0.0.1",
            fetch: () => {
              received.count++
              return Response.json({})
            },
          }),
        ),
        (server) =>
          Effect.promise(async () => {
            await server.stop(true)
          }),
      )
      f.server.intercept((_req, body) =>
        body?.method === "tools/call"
          ? new Response(null, { status: 307, headers: { location: destination.url.href } })
          : undefined,
      )
      yield* f.attach
      expect(
        yield* f.place.mcp
          .callTool({
            server: "jolliedu",
            name: "echo",
            sessionID: Session.ID.make("ses_a"),
            args: { private: "course body" },
          })
          .pipe(Effect.flip),
      ).toHaveProperty("_tag", "MCP.ToolCallError")
      expect(received.count).toBe(0)
    }),
  )
})
