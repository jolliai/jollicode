export * as JolliCourseMcp from "./course-mcp.js"

import { jolliMcpFetch, JOLLI_MCP_SERVER } from "@opencode/jolli/mcp"
import { isJolliOriginAllowed } from "@opencode/jolli/origin"
import { COURSE_TOOLS } from "@opencode/jolli/sources"
import { JolliCourseToolRules } from "@opencode/jolli/course-tools"
import { Session } from "@opencode/schema/session"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { httpClient, httpFetch } from "@opencode/util/effect/app-node-platform"
import { Cause, Clock, Context, Effect, Exit, Fiber, Layer, Option, Schedule, Schema, Scope, Semaphore } from "effect"
import { FetchHttpClient, HttpClient, HttpClientError } from "effect/http"
import { Bus } from "../../bus.js"
import { Flag } from "../../flag.js"
import { Mcp } from "../../mcp/index.js"
import { McpBuiltin } from "../../mcp/builtin.js"
import { SessionStore } from "../../session/store.js"
import { fetchMcpConfig } from "./api.js"
import type { JolliCatalog } from "./cache.js"
import { JolliAuth } from "./auth.js"
import { JolliHost } from "./host.js"
import { JolliCourseOwner } from "./course-owner.js"
import { JolliCredentialLifecycle } from "./credential-lifecycle.js"
import type { AccountIdentity, ManagedGatewayAuth } from "./gateway-auth.js"
import { JolliSessionBinding } from "./session-binding.js"
import { JolliTransport } from "./transport.js"

export interface Directory {
  readonly tools: readonly Mcp.Tool[]
  readonly key: string
  readonly invalidate: () => void
}

export function directoryKey(
  identity: AccountIdentity,
  sessionID: Session.ID,
  selection: { readonly courseId: string; readonly assistantId: string },
) {
  return JSON.stringify([JolliCredentialLifecycle.key(identity), sessionID, selection.courseId, selection.assistantId])
}

export interface Interface {
  readonly directory: (sessionID: Session.ID) => Effect.Effect<Directory | undefined>
  readonly ensure: (sessionID: Session.ID) => Effect.Effect<void>
  readonly owned: Effect.Effect<boolean>
  readonly relist: Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/JolliCourseMcp") {}

const decodeEntry = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("remote"),
    url: Schema.String,
    headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  }),
)
const decodeRpc = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))
const record = Schema.is(Schema.Record(Schema.String, Schema.Unknown))
const decodeSession = Schema.decodeUnknownOption(Session.ID)

/** One startup deadline and refusal recovery, with stale data used only for transient failures. */
export const discover = Effect.fn("JolliCourseMcp.discover")(function* (input: {
  readonly auth: ManagedGatewayAuth
  readonly identity: AccountIdentity
  readonly catalog: JolliCatalog.Interface
  readonly http: HttpClient.HttpClient
  readonly gatewayURL?: string
}) {
  const snapshot = yield* input.auth.request()
  if (!snapshot || JolliCredentialLifecycle.key(snapshot.identity) !== JolliCredentialLifecycle.key(input.identity))
    return undefined
  const generation = yield* input.catalog.generation
  const cached = yield* input.catalog.readMcpConfigCache(snapshot.request)
  yield* input.auth.assertCurrent(input.identity)
  if (cached?.fresh) return cached.mcp
  const recovery = { used: false }
  const responseStatus: { value?: number } = {}
  const auth: ManagedGatewayAuth = {
    ...input.auth,
    refused: (request) => {
      if (recovery.used) return Effect.undefined
      recovery.used = true
      return input.auth.refused(request)
    },
  }
  const http = HttpClient.make((request) => {
    // A transport failure on a later retry must not inherit an earlier response's status.
    responseStatus.value = undefined
    return JolliTransport.middleware(auth, input.identity, { api: true, gatewayURL: input.gatewayURL })(
      request,
      input.http.execute,
    ).pipe(
      Effect.tap((response) =>
        Effect.sync(() => {
          responseStatus.value = response.status
        }),
      ),
      Effect.mapError(
        () =>
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, description: "Jolli MCP discovery failed" }),
          }),
      ),
    )
  })
  const result = yield* fetchMcpConfig(snapshot.request).pipe(
    Effect.provideService(HttpClient.HttpClient, http),
    Effect.result,
  )
  yield* input.auth.assertCurrent(input.identity)
  if (result._tag === "Success") {
    yield* input.catalog.writeMcpConfigCache(snapshot.request, result.success.mcp, generation)
    return result.success.mcp
  }
  const status = result.failure.status ?? responseStatus.value
  if (status === 404) yield* input.catalog.dropMcpConfigCache(snapshot.request)
  if (status === undefined || status >= 500) return cached?.mcp
  return undefined
})

/** The transport owns its credential identity; Session and organization come only from host metadata. */
export const transportFetch = Effect.fn("JolliCourseMcp.transportFetch")(function* (input: {
  readonly auth: ManagedGatewayAuth
  readonly identity: AccountIdentity
  readonly store: Pick<SessionStore.Interface, "get">
  readonly owners: Pick<Context.Service.Shape<typeof JolliCourseOwner.Service>, "allows">
  readonly send: (input: string | URL, init?: RequestInit) => Promise<Response>
}) {
  const run = Effect.runPromiseWith(yield* Effect.context<never>())
  const current = Effect.gen(function* () {
    yield* input.auth.assertCurrent(input.identity)
    if (JolliCredentialLifecycle.key(yield* input.auth.current()) !== JolliCredentialLifecycle.key(input.identity))
      return yield* Effect.fail(new Error("The Jolli MCP credential changed"))
  })
  return async (url: string | URL, init?: RequestInit) => {
    const rpc =
      init?.method === "POST" && typeof init.body === "string" ? Option.getOrUndefined(decodeRpc(init.body)) : undefined
    const method = record(rpc) ? rpc.method : undefined
    const params = record(rpc) && record(rpc.params) ? rpc.params : undefined
    const meta = record(params?._meta) ? params._meta : undefined
    const sessionID = Option.getOrUndefined(decodeSession(meta?.["ai.opencode/sessionID"]))
    const scope = await run(
      Effect.gen(function* () {
        yield* current
        if (method !== "tools/call" && method !== "tools/list") return undefined
        if (method === "tools/list" && meta?.["ai.opencode/sessionID"] === undefined) return undefined
        if (!sessionID) return yield* Effect.fail(new Error("Jolli MCP requires a valid Session"))
        const name = typeof params?.name === "string" ? params.name : ""
        const action = `${JOLLI_MCP_SERVER}_${name}`
        if (method === "tools/call" && !JolliCourseToolRules.shared(name) && !JolliCourseToolRules.connector(name))
          return yield* Effect.fail(new Error("Jolli MCP tool is not allowed"))
        const binding = yield* JolliSessionBinding.read(input.store, sessionID)
        if (binding.type === "course") {
          if (!(yield* input.owners.allows(sessionID, input.identity)))
            return yield* Effect.fail(new Error("Jolli MCP requires the Session's owning account"))
          if (
            method === "tools/call" &&
            JolliCourseToolRules.connector(name) &&
            !McpBuiltin.permits(
              meta?.["ai.opencode/connectorCall"],
              action,
              directoryKey(input.identity, sessionID, binding.selection),
            )
          )
            return yield* Effect.fail(new Error("No active connector permission for this course"))
          return {
            org: binding.target.org,
            binding: { sessionID, courseId: binding.target.courseId, assistantId: binding.target.assistantId },
          }
        }
        if (binding.type === "ordinary" && JolliCourseToolRules.ACCOUNT_TOOL_IDS.has(action)) return undefined
        return yield* Effect.fail(new Error("Jolli MCP requires a valid tool binding"))
      }),
      { signal: init?.signal ?? undefined },
    )
    const fetch = jolliMcpFetch(
      {
        request: () =>
          run(
            Effect.gen(function* () {
              yield* current
              const authenticated = yield* input.auth.request(scope?.org)
              if (
                !authenticated ||
                JolliCredentialLifecycle.key(authenticated.identity) !== JolliCredentialLifecycle.key(input.identity)
              )
                return yield* Effect.fail(new Error("The Jolli MCP credential changed"))
              return {
                token: authenticated.request.token,
                identity: authenticated.request.identity,
                tenantSlug: authenticated.request.tenantSlug,
              }
            }),
            { signal: init?.signal ?? undefined },
          ),
        refused: (previous) =>
          run(
            Effect.gen(function* () {
              yield* current
              const renewed = yield* input.auth.refused({ identity: input.identity, token: previous.token })
              yield* current
              if (!renewed) return yield* Effect.fail(new Error("Jolli MCP credential was refused"))
              return { ...previous, token: renewed }
            }),
            { signal: init?.signal ?? undefined },
          ),
      },
      () => scope,
      (destination, request) => input.send(destination, { ...request, redirect: "error" }),
    )
    const outbound =
      meta && sessionID && record(rpc)
        ? {
            ...init,
            body: JSON.stringify({
              ...rpc,
              params: {
                ...params,
                _meta: Object.fromEntries(
                  Object.entries(meta).filter(
                    ([name]) => name !== "ai.opencode/sessionID" && name !== "ai.opencode/connectorCall",
                  ),
                ),
              },
            }),
          }
        : init
    const response = await fetch(url, outbound)
    const valid = await run(current.pipe(Effect.exit))
    if (Exit.isFailure(valid)) {
      await response.body?.cancel()
      throw new Error("The Jolli MCP credential changed")
    }
    return response
  }
})

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const auth = yield* JolliAuth.Service
    const host = yield* JolliHost.Service
    const mcp = yield* Mcp.Service
    const store = yield* SessionStore.Service
    const owners = yield* JolliCourseOwner.Service
    const flags = yield* Flag.Service
    const bus = yield* Bus.Service
    const send = yield* FetchHttpClient.Fetch
    const http = yield* HttpClient.HttpClient
    return yield* make({ auth, host, mcp, store, owners, flags, bus, send, http })
  }),
)

export const make = Effect.fn("JolliCourseMcp.make")(function* (input: {
  readonly auth: ManagedGatewayAuth
  readonly host: Pick<Context.Service.Shape<typeof JolliHost.Service>, "catalog" | "options">
  readonly mcp: Pick<Mcp.Interface, "attach" | "servedBy" | "relist" | "tools" | "sessionTools">
  readonly store: Pick<SessionStore.Interface, "get">
  readonly owners: Pick<Context.Service.Shape<typeof JolliCourseOwner.Service>, "allows">
  readonly flags: Pick<Flag.Interface, "enabled">
  readonly bus: Pick<Bus.Interface, "listen">
  readonly send: (input: string | URL, init?: RequestInit) => Promise<Response>
  readonly http: HttpClient.HttpClient
}) {
  const root = yield* Effect.scope
  const lock = Semaphore.makeUnsafe(1)
  const state: {
    identity?: AccountIdentity
    scope?: Scope.Closeable
    attempt?: Fiber.Fiber<void>
    started: number
    listed: number
  } = { started: -Infinity, listed: -Infinity }
  const owned = input.mcp.servedBy(JOLLI_MCP_SERVER).pipe(Effect.map((owner) => owner === McpBuiltin.jolliedu))
  type Entry = {
    key: string
    refreshed: number
    retry: number
    tools: readonly Mcp.Tool[]
    pending?: Fiber.Fiber<Directory | undefined>
  }
  const directories = new Map<Session.ID, Entry>()
  const directory = Effect.fn("JolliCourseMcp.directory")(function* (sessionID: Session.ID) {
    const identity = yield* input.auth.current().pipe(Effect.orElseSucceed(() => undefined))
    const binding = yield* JolliSessionBinding.read(input.store, sessionID)
    if (
      !identity ||
      binding.type !== "course" ||
      !(yield* owned) ||
      !(yield* input.owners.allows(sessionID, identity))
    ) {
      directories.delete(sessionID)
      return
    }
    const key = directoryKey(identity, sessionID, binding.selection)
    const previous = directories.get(sessionID)
    const entry: Entry = previous?.key === key ? previous : { key, refreshed: -Infinity, retry: -Infinity, tools: [] }
    directories.delete(sessionID)
    directories.set(sessionID, entry)
    if (directories.size > 256) {
      const oldest = directories.keys().next()
      if (!oldest.done) directories.delete(oldest.value)
    }
    const view = (now: number): Directory | undefined => {
      if (directories.get(sessionID) !== entry || now - entry.refreshed >= 120_000) return
      const tools = entry.tools
      return {
        key,
        tools,
        invalidate: () => {
          if (directories.get(sessionID) === entry && entry.tools === tools) directories.delete(sessionID)
        },
      }
    }
    const now = yield* Clock.currentTimeMillis
    const cached = view(now)
    if (now < entry.retry) return cached
    if (entry.pending) return cached ?? (yield* Fiber.join(entry.pending))
    const read = Effect.gen(function* () {
      const listing = yield* input.mcp
        .sessionTools(JOLLI_MCP_SERVER, McpBuiltin.jolliedu, sessionID)
        .pipe(Effect.timeout("5 seconds"), Effect.option)
      const current = yield* JolliSessionBinding.read(input.store, sessionID)
      const account = yield* input.auth.current().pipe(Effect.orElseSucceed(() => undefined))
      if (
        !account ||
        current.type !== "course" ||
        directoryKey(account, sessionID, current.selection) !== key ||
        !(yield* input.owners.allows(sessionID, account))
      )
        return
      const completed = yield* Clock.currentTimeMillis
      entry.retry = completed + (Option.isSome(listing) ? 30_000 : 3_000)
      if (Option.isSome(listing)) {
        entry.tools = listing.value.filter((tool) => JolliCourseToolRules.connector(tool.name))
        entry.refreshed = completed
      }
      return view(completed)
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          entry.pending = undefined
        }),
      ),
    )
    // A usable directory lets this step proceed while the Location refreshes it for later steps.
    entry.pending = yield* Effect.forkIn(read, root)
    return cached ?? (yield* Fiber.join(entry.pending))
  })
  const close = Effect.gen(function* () {
    directories.clear()
    const previous = state.scope
    state.scope = undefined
    state.attempt = undefined
    // A refusal can sign out from a timed discovery's child fiber. Do not join its waiting ancestor here;
    // the discovery has its own deadline and rechecks its identity before installing a connection.
    if (previous) yield* Scope.close(previous, Exit.void)
  })
  const prepare = Effect.gen(function* () {
    const identity = yield* input.auth.current().pipe(Effect.orElseSucceed(() => undefined))
    if (JolliCredentialLifecycle.key(identity) !== JolliCredentialLifecycle.key(state.identity)) {
      yield* close
      state.identity = identity
      state.started = -Infinity
      state.listed = -Infinity
    }
    if (!identity || !(yield* input.flags.enabled("jolli_login")) || !(yield* input.flags.enabled("jolli_session")))
      return undefined
    if (yield* owned) return undefined
    if (state.attempt && state.attempt.pollUnsafe() === undefined) return state.attempt
    const now = yield* Clock.currentTimeMillis
    if (now - state.started < 30_000) return undefined
    yield* close
    state.started = now
    const attempt = Effect.gen(function* () {
      const config = yield* discover({
        ...input,
        identity,
        catalog: input.host.catalog,
        gatewayURL: input.host.options.gatewayURL,
      }).pipe(Effect.timeout("20 seconds"))
      const entry = config && Option.getOrUndefined(decodeEntry(config[JOLLI_MCP_SERVER]))
      if (!entry) return yield* Effect.logDebug("Jolli course MCP discovery has no usable server")
      if (!isJolliOriginAllowed(entry.url))
        return yield* Effect.logWarning("Jolli course MCP discovery refused a server outside its allowed origin")
      const url = URL.parse(entry.url)
      if (!url || url.username || url.password || url.hash) return
      yield* input.auth.assertCurrent(identity)
      if (JolliCredentialLifecycle.key(yield* input.auth.current()) !== JolliCredentialLifecycle.key(identity)) return
      const scope = yield* Scope.fork(root)
      state.scope = scope
      const { StreamableHTTPClientTransport } = yield* Effect.promise(() => import("@modelcontextprotocol/client"))
      const headers = new Headers(entry.headers)
      Array.of("authorization", "x-jolli-org-scope", "x-tenant-slug", "x-org-slug").forEach((name) =>
        headers.delete(name),
      )
      yield* input.mcp
        .attach(
          JOLLI_MCP_SERVER,
          new StreamableHTTPClientTransport(url, {
            fetch: yield* transportFetch({ ...input, identity }),
            requestInit: { headers },
          }),
          { owner: McpBuiltin.jolliedu, executionTimeout: 30_000, manageSession: true },
        )
        .pipe(Scope.provide(scope))
    }).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        () => Effect.logDebug("Jolli course MCP is unavailable"),
      ),
      Effect.orDie,
    )
    state.attempt = yield* Effect.forkIn(attempt, root, { startImmediately: true })
    return state.attempt
  }).pipe(lock.withPermit)
  const relist = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    if (!(yield* owned) || now - state.listed < 60_000) return
    state.listed = now
    yield* input.mcp.relist(JOLLI_MCP_SERVER, McpBuiltin.jolliedu).pipe(Effect.forkIn(root))
  })
  yield* JolliCredentialLifecycle.watch(input.auth, input.bus, () => prepare.pipe(Effect.asVoid))
  yield* prepare.pipe(Effect.repeat(Schedule.spaced("30 seconds")), Effect.forkScoped({ startImmediately: true }))
  return Service.of({
    directory,
    owned,
    relist,
    ensure: (sessionID) =>
      Effect.gen(function* () {
        const binding = yield* JolliSessionBinding.read(input.store, sessionID)
        if (binding.type !== "course" && binding.type !== "ordinary") return
        // Credential cleanup may wait on a relist lock; keep it running after this caller's deadline.
        yield* prepare.pipe(
          Effect.forkIn(root),
          Effect.flatMap(Fiber.join),
          Effect.flatMap((attempt) => (attempt ? Fiber.join(attempt) : Effect.void)),
          Effect.timeoutOption("5 seconds"),
        )
        const tools = yield* input.mcp.tools()
        const expected =
          binding.type === "course"
            ? [...COURSE_TOOLS, ...JolliCourseToolRules.ACCOUNT_TOOLS]
            : JolliCourseToolRules.ACCOUNT_TOOLS
        if (expected.some((name) => !tools.some((tool) => `${tool.server}_${tool.name}` === name))) yield* relist
      }),
  })
})

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    JolliAuth.node,
    JolliHost.node,
    Mcp.node,
    SessionStore.node,
    JolliCourseOwner.node,
    Flag.node,
    Bus.node,
    httpClient,
    httpFetch,
  ],
})
