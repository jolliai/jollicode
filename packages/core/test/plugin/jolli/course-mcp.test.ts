import { describe, expect } from "bun:test"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { JolliSources } from "@opencode/jolli/sources"
import { Credential } from "@opencode/schema/credential"
import { Session } from "@opencode/schema/session"
import { Integration } from "@opencode/schema/integration"
import { McpBuiltin } from "@opencode/core/mcp/builtin"
import type { Mcp } from "@opencode/core/mcp/index"
import { JolliCourseMcp } from "@opencode/core/plugin/jolli/course-mcp"
import { JolliCredentialLifecycle } from "@opencode/core/plugin/jolli/credential-lifecycle"
import { JolliCatalog } from "@opencode/core/plugin/jolli/cache"
import type { AccountIdentity, ManagedGatewayAuth } from "@opencode/core/plugin/jolli/gateway-auth"
import { Clock, Deferred, Effect, Exit, Fiber, Schema, Scope } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { TestClock } from "effect/testing"
import { utimes } from "node:fs/promises"
import { testEffect } from "../../lib/effect"
import { trackSleeps } from "../../lib/clock"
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
  server.state.added.push("get_course_members", "list_user_attachments")
  const directory = yield* tmpdirScoped()
  const live = yield* HttpClient.HttpClient
  const http = HttpClient.make((request) =>
    live.execute(HttpClientRequest.setUrl(request, new URL(new URL(request.url).pathname, server.url).href)),
  )
  const catalog = yield* JolliCatalog.make({
    directory: directory.path,
    lockDirectory: `${directory.path}/locks`,
  }).pipe(Effect.provideService(HttpClient.HttpClient, http))
  const state: {
    identity: AccountIdentity | undefined
    token: string
    tenantSlug: string | undefined
    refreshes: number
    status: number
    discovery: ((request: Request) => Response | Promise<Response>) | undefined
  } = {
    identity,
    token: "token-a",
    tenantSlug: undefined,
    refreshes: 0,
    status: 200,
    discovery: undefined,
  }
  const request = () => ({
    origin: "https://school.jolli.ai",
    token: state.token,
    identity: state.identity?.cacheIdentity ?? "none",
    ...(state.tenantSlug ? { tenantSlug: state.tenantSlug } : {}),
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
    ["ses_unavailable", { ...session("ses_unavailable", "math"), metadata: { jolli: {} } }],
  ])
  const store = { get: (id: Session.ID) => Effect.sync(() => sessions.get(id)) }
  const owners = {
    allows: (_id: Session.ID, account: AccountIdentity) => Effect.succeed(account.cacheIdentity === "account-a"),
  }
  const calls: Array<{
    method: string
    token: string | null
    tenant: string | null
    org: string | null
    binding: (string | null)[]
    body?: Record<string, unknown>
  }> = []
  server.intercept((req, body) => {
    calls.push({
      method: String(body?.method ?? req.method),
      token: req.headers.get("authorization"),
      tenant: req.headers.get("x-tenant-slug"),
      org: req.headers.get("x-org-slug"),
      binding: ["x-jolli-conversation-id", "x-jolli-space-id", "x-jolli-assistant-id"].map((key) =>
        req.headers.get(key),
      ),
      body,
    })
    if (new URL(req.url).pathname === "/api/jollicode/mcp-config")
      return (
        state.discovery?.(req) ??
        Response.json(state.status === 200 ? { mcp: configuration } : { error: "fixture" }, {
          status: state.status,
        })
      )
  })
  const send = (url: string | URL, init?: RequestInit) => fetch(new URL(new URL(url).pathname, server.url), init)
  const attach = Effect.gen(function* () {
    yield* place.mcp.attach(
      "jolliedu",
      new StreamableHTTPClientTransport(new URL(endpoint), {
        fetch: yield* JolliCourseMcp.transportFetch({ auth, identity, store, owners, send }),
      }),
      { owner: McpBuiltin.jolliedu, executionTimeout: 30_000, manageSession: true },
    )
  })
  const call = (input: Parameters<Mcp.Interface["callTool"]>[0], expected = identity) =>
    place.mcp.callTool(input).pipe(
      Effect.provideService(McpBuiltin.Invocation, {
        server: String(input.server),
        action: `${input.server}_${input.name}`,
        sessionID: input.sessionID ?? Session.ID.make("ses_missing"),
        directory:
          input.definition && input.sessionID
            ? JolliCourseMcp.directoryKey(expected, input.sessionID, {
                courseId: "school:math:7",
                assistantId: "school:math:8",
              })
            : undefined,
        valid: auth.assertCurrent(expected).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ),
      }),
    )
  return {
    host,
    place,
    server,
    catalog,
    state,
    request,
    auth,
    store,
    owners,
    calls,
    http,
    send,
    attach,
    call,
    sessions,
  }
})

describe("Jolli course MCP connection", () => {
  for (const tenantSlug of [undefined, "home"]) {
    it.live(
      `account tools use home scope ${tenantSlug ? "with" : "without"} a tenant hint and course scope when bound`,
      () =>
        Effect.gen(function* () {
          const f = yield* fixture
          f.state.tenantSlug = tenantSlug
          yield* f.attach
          const args = { catalog: "uploads", cursor: "returned-cursor" }
          yield* f.call({
            server: "jolliedu",
            name: "list_user_attachments",
            sessionID: Session.ID.make("ses_ordinary"),
            args,
          })
          yield* f.call({
            server: "jolliedu",
            name: "list_user_attachments",
            sessionID: Session.ID.make("ses_a"),
            args,
          })
          const calls = f.calls.filter((call) => call.method === "tools/call")
          expect(calls.map((call) => call.binding)).toEqual([
            [null, null, null],
            ["ses_a", "7", "8"],
          ])
          expect(JSON.stringify(calls)).not.toContain("ai.opencode/sessionID")
          expect(calls.map((call) => call.org)).toEqual([null, "math"])
          expect(calls.map((call) => call.tenant)).toEqual([tenantSlug ?? null, "school"])
          expect(
            f.calls
              .filter((call) => call.method !== "tools/call")
              .every((call) => call.org === null && call.tenant === (tenantSlug ?? null)),
          ).toBe(true)
          expect(calls.map((call) => call.body?.params)).toEqual([
            expect.objectContaining({ arguments: args }),
            expect.objectContaining({ arguments: args }),
          ])
          const count = f.server.seen.calls.length
          for (const id of ["ses_missing", "ses_unavailable"]) {
            expect(
              yield* f
                .call({ server: "jolliedu", name: "list_user_attachments", sessionID: Session.ID.make(id) })
                .pipe(Effect.flip),
            ).toHaveProperty("_tag", "MCP.ToolCallError")
          }
          expect(
            yield* f
              .call({ server: "jolliedu", name: "echo", sessionID: Session.ID.make("ses_ordinary") })
              .pipe(Effect.flip),
          ).toHaveProperty("_tag", "MCP.ToolCallError")
          expect(f.server.seen.calls.length).toBe(count)
        }),
    )
  }

  it.live("an ordinary invocation never borrows the replacement account's connection", () =>
    Effect.gen(function* () {
      const f = yield* fixture
      yield* f.attach
      const selected = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const call = yield* f.place.mcp
        .callTool({
          server: "jolliedu",
          name: "list_user_attachments",
          sessionID: Session.ID.make("ses_ordinary"),
        })
        .pipe(
          Effect.provideService(McpBuiltin.Invocation, {
            server: "jolliedu",
            action: "jolliedu_list_user_attachments",
            sessionID: Session.ID.make("ses_ordinary"),
            valid: f.auth.assertCurrent(identity).pipe(
              Effect.andThen(Deferred.succeed(selected, undefined)),
              Effect.andThen(Deferred.await(release)),
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            ),
          }),
          Effect.forkScoped,
        )
      yield* Deferred.await(selected)
      const other: AccountIdentity = { ...identity, generation: "generation-b", cacheIdentity: "account-b" }
      f.state.identity = other
      f.state.token = "token-b"
      yield* f.place.mcp.attach(
        "jolliedu",
        new StreamableHTTPClientTransport(new URL(endpoint), {
          fetch: yield* JolliCourseMcp.transportFetch({ ...f, identity: other }),
        }),
        { owner: McpBuiltin.jolliedu },
      )
      yield* Deferred.succeed(release, undefined)
      expect(yield* Fiber.join(call).pipe(Effect.flip)).toHaveProperty("_tag", "MCP.ToolCallError")
      expect(f.server.seen.calls).toHaveLength(0)
      expect(
        yield* f
          .call({ server: "jolliedu", name: "list_user_attachments", sessionID: Session.ID.make("ses_ordinary") })
          .pipe(Effect.flip),
      ).toHaveProperty("_tag", "MCP.ToolCallError")
      expect(f.server.seen.calls).toHaveLength(0)
      yield* f.call(
        { server: "jolliedu", name: "list_user_attachments", sessionID: Session.ID.make("ses_ordinary") },
        other,
      )
      expect(f.calls.filter((call) => call.method === "tools/call").map((call) => call.token)).toEqual([
        "Bearer token-b",
      ])
    }),
  )

  it.live("ordinary Session preparation discovers native tools without claiming course ownership", () =>
    Effect.gen(function* () {
      const f = yield* fixture
      const service = yield* JolliCourseMcp.make({
        ...f,
        owners: { allows: () => Effect.succeed(false) },
        host: { catalog: f.catalog, options: { mode: "cli" } },
        mcp: f.place.mcp,
        bus: f.host.bus,
        flags: { enabled: () => Effect.succeed(true) },
      })
      yield* service.ensure(Session.ID.make("ses_missing"))
      yield* service.ensure(Session.ID.make("ses_unavailable"))
      expect(f.server.seen.initializations).toBe(0)
      yield* service.ensure(Session.ID.make("ses_ordinary"))
      expect(yield* service.owned).toBe(true)
      yield* f.call({ server: "jolliedu", name: "list_user_attachments", sessionID: Session.ID.make("ses_ordinary") })
      expect(f.calls.filter((call) => call.method === "tools/call").map((call) => call.org)).toEqual([null])
    }),
  )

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
        yield* f
          .call({ server: "jolliedu", name: "get_course_members", sessionID: Session.ID.make("ses_a") }, other)
          .pipe(Effect.flip),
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
          f.call({
            server: "jolliedu",
            name: "get_course_members",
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
          yield* f
            .call({ server: "jolliedu", name: "get_course_members", ...(id ? { sessionID: Session.ID.make(id) } : {}) })
            .pipe(Effect.flip),
        ).toHaveProperty("_tag", "MCP.ToolCallError")
      }
      f.state.identity = { ...identity, cacheIdentity: "account-b", generation: "generation-b" }
      expect(
        yield* f
          .call({ server: "jolliedu", name: "get_course_members", sessionID: Session.ID.make("ses_a") })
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
      yield* f.call({ server: "jolliedu", name: "get_course_members", sessionID: Session.ID.make("ses_a") })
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
      const call = yield* f
        .call({ server: "jolliedu", name: "get_course_members", sessionID: Session.ID.make("ses_a") })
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
      yield* f.catalog.writeMcpConfigCache(f.request(), configuration, yield* f.catalog.generation)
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
      yield* f.catalog.writeMcpConfigCache(f.request(), configuration, yield* f.catalog.generation)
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

  it.effect("uses stale discovery when a rate-limit retry ends in a network failure", () =>
    Effect.gen(function* () {
      const f = yield* fixture
      yield* TestClock.adjust("6 minutes")
      yield* f.catalog.writeMcpConfigCache(f.request(), configuration, yield* f.catalog.generation)
      yield* Effect.promise(() => utimes(f.catalog.mcpConfigCachePath(f.request()), new Date(0), new Date(0)))
      expect((yield* f.catalog.readMcpConfigCache(f.request()))?.fresh).toBe(false)
      const tokens: Array<string | null> = []
      const release = Promise.withResolvers<Response>()
      yield* Effect.addFinalizer(() => Effect.sync(() => release.resolve(Response.json({}))))
      f.state.discovery = (request) => {
        tokens.push(request.headers.get("authorization"))
        if (tokens.length === 1) return Response.json({}, { status: 429, headers: { "retry-after": "1" } })
        void f.server.close()
        return release.promise
      }
      const sleeps = yield* trackSleeps
      const attempts = { settled: 0 }
      const http = HttpClient.make((request) =>
        f.http.execute(request).pipe(Effect.ensuring(Effect.sync(() => attempts.settled++))),
      )
      const discovery = yield* JolliCourseMcp.discover({ ...f, http, identity }).pipe(
        Effect.provideService(Clock.Clock, sleeps.clock),
        Effect.forkScoped({ startImmediately: true }),
      )
      yield* until(
        "rate-limit retry scheduled",
        Effect.sync(() => attempts.settled === 1 && sleeps.pending() === 2),
        (ready) => ready,
      )
      yield* TestClock.adjust("999 millis")
      expect(tokens).toEqual(["Bearer token-a"])
      yield* TestClock.adjust("1 millis")
      for (const settled of [2, 3]) {
        // One clock adjustment can also run the following network retry before returning.
        const progress = yield* until(
          "network retry scheduled",
          Effect.sync(() => ({
            settled: attempts.settled,
            pending: sleeps.pending(),
            completed: discovery.pollUnsafe() !== undefined,
          })),
          (progress) => progress.completed || (progress.settled >= settled && progress.pending === 2),
        )
        if (progress.completed) break
        yield* TestClock.adjust("1 second")
      }
      expect(yield* Fiber.join(discovery)).toEqual(configuration)
      expect(attempts.settled).toBe(4)
      expect(tokens).toEqual(["Bearer token-a", "Bearer token-a"])
      expect(f.state.refreshes).toBe(0)
    }),
  )

  Array.of<"network" | number>("network", 401, 403, 404).forEach((failure) => {
    it.live(`classifies discovery by the final ${failure} failure after a recovered 401`, () =>
      Effect.gen(function* () {
        const f = yield* fixture
        yield* f.catalog.writeMcpConfigCache(f.request(), configuration, yield* f.catalog.generation)
        yield* Effect.promise(() => utimes(f.catalog.mcpConfigCachePath(f.request()), new Date(0), new Date(0)))
        expect((yield* f.catalog.readMcpConfigCache(f.request()))?.fresh).toBe(false)
        const tokens: Array<string | null> = []
        const release = Promise.withResolvers<Response>()
        yield* Effect.addFinalizer(() => Effect.sync(() => release.resolve(Response.json({}))))
        f.state.discovery = (request) => {
          tokens.push(request.headers.get("authorization"))
          if (tokens.length === 1) return Response.json({}, { status: 401 })
          if (failure === "network") {
            void f.server.close()
            return release.promise
          }
          return Response.json({}, { status: failure })
        }
        const discovered = yield* JolliCourseMcp.discover({ ...f, identity })
        expect(discovered).toEqual(failure === "network" ? configuration : undefined)
        expect(tokens).toEqual(["Bearer token-a", "Bearer refreshed-token"])
        expect(f.state.refreshes).toBe(1)
        if (failure === 404) expect(yield* f.catalog.readMcpConfigCache(f.request())).toBeUndefined()
      }),
    )
  })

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
          yield* f
            .call({ server: "jolliedu", name: "get_course_members", sessionID: Session.ID.make("ses_a") })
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

  it.effect("bounds preparation while credential cleanup waits on a native relist lock", () =>
    Effect.gen(function* () {
      const f = yield* fixture
      JolliSources.COURSE_TOOLS.forEach((name) => {
        const tool = name.slice(JolliSources.COURSE_TOOL_PREFIX.length)
        if (!f.server.state.added.includes(tool)) f.server.state.added.push(tool)
      })
      const service = yield* JolliCourseMcp.make({
        ...f,
        host: { catalog: f.catalog, options: { mode: "cli" } },
        mcp: f.place.mcp,
        bus: f.host.bus,
        flags: { enabled: () => Effect.succeed(true) },
      })
      yield* service.ensure(Session.ID.make("ses_a"))
      expect(yield* service.owned).toBe(true)
      const relisting = yield* Deferred.make<void>()
      const replacing = yield* Deferred.make<void>()
      const release = Promise.withResolvers<void>()
      yield* Effect.addFinalizer(() => Effect.sync(() => release.resolve()))
      const run = Effect.runPromiseWith(yield* Effect.context<never>())
      f.server.intercept(async (_request, body) => {
        if (body?.method === "tools/list") {
          await run(Deferred.succeed(relisting, undefined))
          await release.promise
        }
        if (body?.method === "initialize") {
          await run(Deferred.succeed(replacing, undefined))
          await release.promise
        }
      })
      const relist = yield* f.place.mcp.relist("jolliedu", McpBuiltin.jolliedu).pipe(Effect.forkScoped)
      yield* Deferred.await(relisting)
      f.state.identity = {
        ...identity,
        connection: { type: "credential", id: Credential.ID.make("cred_replacement"), label: "A", method: "oauth" },
      }
      const changed = yield* f.host.bus
        .publish(Credential.Event.Updated, {
          integrationID: Integration.ID.make("jolli"),
          credentialID: Credential.ID.make("cred_replacement"),
        })
        .pipe(Effect.forkScoped({ startImmediately: true }))
      yield* Effect.yieldNow
      const started = yield* Clock.currentTimeMillis
      const waiting = yield* service
        .ensure(Session.ID.make("ses_a"))
        .pipe(Effect.forkScoped({ startImmediately: true }))
      yield* TestClock.adjust("4999 millis")
      expect(waiting.pollUnsafe()).toBeUndefined()
      yield* TestClock.adjust("1 millis")
      expect(waiting.pollUnsafe()).toBeDefined()
      yield* Fiber.join(waiting)
      expect((yield* Clock.currentTimeMillis) - started).toBe(5_000)
      yield* Fiber.join(relist)
      yield* Fiber.join(changed)
      yield* Deferred.await(replacing)
      expect(yield* service.owned).toBe(false)
      const repeated = yield* service
        .ensure(Session.ID.make("ses_a"))
        .pipe(Effect.forkScoped({ startImmediately: true }))
      yield* TestClock.adjust("5 seconds")
      expect(repeated.pollUnsafe()).toBeDefined()
      yield* Fiber.join(repeated)
      expect(f.server.seen.initializations).toBe(2)
      release.resolve()
      yield* until("credential replacement connected after preparation returned", service.owned, (owned) => owned)
      expect(f.server.seen.initializations).toBe(2)
    }),
  )

  it.live("never attaches a discovered server outside the Jolli origin allowlist", () =>
    Effect.gen(function* () {
      const f = yield* fixture
      yield* f.catalog.writeMcpConfigCache(
        f.request(),
        { jolliedu: { type: "remote", url: "https://foreign.example/mcp" } },
        yield* f.catalog.generation,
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
        yield* f
          .call({
            server: "jolliedu",
            name: "get_course_members",
            sessionID: Session.ID.make("ses_a"),
            args: { private: "course body" },
          })
          .pipe(Effect.flip),
      ).toHaveProperty("_tag", "MCP.ToolCallError")
      expect(received.count).toBe(0)
    }),
  )
})

it.live("isolates connector definitions from shared discovery and parallel course sessions", () =>
  Effect.gen(function* () {
    const f = yield* fixture
    const name = "google_calendar_list_events"
    const builtins = [
      ...JolliSources.COURSE_TOOLS.map((name) => name.slice("jolliedu_".length)),
      "list_user_attachments",
    ]
    const fields = new Map([
      ["ses_a", "topic"],
      ["ses_b", "query"],
    ])
    let unavailable = false
    f.server.intercept((request, body) => {
      if (body?.method !== "tools/list") return
      if (unavailable && request.headers.get("x-jolli-conversation-id") === "ses_a")
        return new Response(null, { status: 503 })
      const field = fields.get(request.headers.get("x-jolli-conversation-id") ?? "") ?? "shared"
      const tools = [
        ...[...builtins, "workflow_start", "read_attachment", "unknown_future_tool"].map((name) => ({
          name,
          inputSchema: { type: "object" },
        })),
        {
          name,
          inputSchema: { type: "object", properties: { [field]: { type: "string" } }, required: [field] },
          outputSchema: { type: "object", required: [field] },
        },
      ]
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools } })
    })
    const service = yield* JolliCourseMcp.make({
      ...f,
      host: { catalog: f.catalog, options: { mode: "cli" } },
      mcp: f.place.mcp,
      bus: f.host.bus,
      flags: { enabled: () => Effect.succeed(true) },
    })
    const a = Session.ID.make("ses_a")
    const b = Session.ID.make("ses_b")
    yield* service.ensure(a)
    const shared = yield* f.place.mcp.tools()
    expect(shared.map((tool) => tool.name).sort()).toEqual(builtins.toSorted())
    const both = Effect.all([service.directory(a), service.directory(b)], { concurrency: "unbounded" })
    const initial = yield* both
    expect(
      initial.map((entry) =>
        entry?.tools.map((tool) => [tool.name, tool.inputSchema.required, tool.outputSchema?.required]),
      ),
    ).toEqual([[[name, ["topic"], ["topic"]]], [[name, ["query"], ["query"]]]])
    const scoped = () => f.calls.filter((call) => call.method === "tools/list" && call.binding[0])
    expect(
      scoped()
        .map((call) => call.binding)
        .sort(),
    ).toEqual([
      ["ses_a", "7", "8"],
      ["ses_b", "7", "8"],
    ])
    expect(JSON.stringify(scoped())).not.toContain("ai.opencode/sessionID")
    expect(yield* service.directory(Session.ID.make("ses_ordinary"))).toBeUndefined()
    yield* both
    expect(scoped()).toHaveLength(2)
    fields.set("ses_a", "updated")
    initial[0]?.invalidate()
    const fresh = yield* both
    expect(fresh[0]?.tools[0].inputSchema.required).toEqual(["updated"])
    expect(initial[0]?.tools[0].inputSchema.required).toEqual(["topic"])
    expect(fresh[1]?.tools).toBe(initial[1]?.tools)
    expect(scoped()).toHaveLength(3)
    f.sessions.set("ses_a", session("ses_a", "science"))
    yield* service.directory(a)
    expect(scoped().at(-1)?.org).toBe("science")
    expect(scoped()).toHaveLength(4)
    expect((yield* f.place.mcp.tools())[0]).toBe(shared[0])
    yield* f.place.mcp.relist("jolliedu", McpBuiltin.jolliedu)
    expect((yield* f.place.mcp.tools()).map((tool) => tool.name)).toEqual(shared.map((tool) => tool.name))
    expect(
      f.calls
        .filter((call) => call.method === "tools/list" && !call.binding[0])
        .every((call) => call.binding.every((value) => value === null)),
    ).toBe(true)
    unavailable = true
    f.sessions.set("ses_a", session("ses_a", "math"))
    expect(yield* service.directory(a)).toBeUndefined()
    expect((yield* service.directory(b))?.tools).toBe(initial[1]?.tools)
  }),
)

it.effect("expires a session directory, backs off retries and refreshes only the mismatched session", () =>
  Effect.gen(function* () {
    const f = yield* fixture
    const name = "google_drive_search_files"
    const a = Session.ID.make("ses_a")
    const b = Session.ID.make("ses_b")
    const requests: string[] = []
    let failed = false
    const release = Promise.withResolvers<void>()
    yield* Effect.addFinalizer(() => Effect.sync(() => release.resolve()))
    f.server.intercept(async (request, body) => {
      const id = request.headers.get("x-jolli-conversation-id")
      if (!id || !body) return
      if (body.method === "tools/call")
        return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32020, message: "Header mismatch" } })
      if (body.method !== "tools/list") return
      requests.push(id)
      if (requests.length === 4) await release.promise
      if (failed)
        return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32603, message: "Directory unavailable" } })
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        result: { tools: [{ name, inputSchema: { type: "object" } }] },
      })
    })
    const service = yield* JolliCourseMcp.make({
      ...f,
      host: { catalog: f.catalog, options: { mode: "cli" } },
      mcp: f.place.mcp,
      bus: f.host.bus,
      flags: { enabled: () => Effect.succeed(true) },
    })
    yield* service.ensure(a)
    const first = yield* service.directory(a)
    if (!first?.tools.length) return yield* Effect.die("Missing initial directory")
    const other = yield* service.directory(b)
    const calls = f.server.seen.calls.length
    yield* f.call({ server: "jolliedu", name, sessionID: a }).pipe(Effect.flip)
    expect(f.server.seen.calls).toHaveLength(calls)
    const lists = f.server.seen.lists
    const rejected = yield* f
      .call({ server: "jolliedu", name, sessionID: a, definition: first.tools[0], mismatch: first.invalidate })
      .pipe(Effect.flip)
    expect(rejected.message).toContain("Header mismatch")
    expect(f.server.seen.lists).toBe(lists)
    expect((yield* service.directory(b))?.tools).toBe(other?.tools)
    const refreshed = yield* service.directory(a)
    expect(refreshed?.tools).not.toBe(first.tools)
    expect(requests).toEqual([a, b, a])
    yield* TestClock.adjust("29 seconds")
    expect((yield* service.directory(a))?.tools).toBe(refreshed?.tools)
    expect(requests).toHaveLength(3)
    yield* TestClock.adjust("1 second")
    expect((yield* service.directory(a))?.tools).toBe(refreshed?.tools)
    yield* until(
      "background listing",
      Effect.sync(() => requests.length),
      (count) => count === 4,
    )
    expect((yield* service.directory(a))?.tools).toBe(refreshed?.tools)
    release.resolve()
    const updated = yield* until(
      "refreshed directory",
      service.directory(a),
      (next) => next?.tools !== refreshed?.tools,
    )
    expect(updated?.tools[0].name).toBe(name)
    expect(requests).toHaveLength(4)
    failed = true
    yield* TestClock.adjust("120 seconds")
    expect(yield* service.directory(a)).toBeUndefined()
    failed = false
    yield* TestClock.adjust("2999 millis")
    expect(yield* service.directory(a)).toBeUndefined()
    expect(requests).toHaveLength(5)
    yield* TestClock.adjust("1 millis")
    expect((yield* service.directory(a))?.tools[0].name).toBe(name)
    f.state.identity = undefined
    expect(yield* service.directory(a)).toBeUndefined()
  }),
)
