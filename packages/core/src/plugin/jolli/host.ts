export * as JolliHost from "./host.js"

import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { Global } from "@opencode/util/global"
import { Document, Info } from "@opencode/schema/config"
import type { OrgScope } from "@opencode/jolli/org-scoped-id"
import { Context, Effect, Layer } from "effect"
import { HttpClient, HttpClientError } from "effect/http"
import { randomUUID } from "node:crypto"
import path from "node:path"
import { JolliAccountMemory } from "./account-memory.js"
import { JolliAuth } from "./auth.js"
import { JolliCatalog, type CatalogSnapshot } from "./cache.js"
import { fetchEgressMode, JolliApiError, sendChildEgressReceipt } from "./api.js"
import type { ChildReceipt } from "./egress-child-receipt.js"
import { JolliEgressRuleStore, type CurrentRules } from "./egress-rule-store.js"
import type { AccountIdentity, AuthenticatedRequest } from "./gateway-auth.js"
import { JolliProviderConfig } from "./provider-config.js"
import { JolliTransport } from "./transport.js"
import { ConfigHost } from "../../config/host.js"
import { ManagedCredential } from "../../managed-credential.js"

const CurrentRequest = Context.Reference<AuthenticatedRequest | undefined>("@opencode/JolliHost/Request", {
  defaultValue: () => undefined,
})

const loginKey = (identity: AccountIdentity) =>
  JSON.stringify([identity.source, identity.deployment, identity.tenant, identity.cacheIdentity, identity.generation])

export interface Snapshot {
  readonly identity: AccountIdentity
  readonly generation: string
  readonly catalog?: CatalogSnapshot
  readonly error?: JolliApiError
}

export class Service extends Context.Service<
  Service,
  {
    readonly options: JolliProviderConfig.Options
    readonly catalog: JolliCatalog.Interface
    readonly cached: () => Effect.Effect<Snapshot | undefined, unknown>
    readonly load: (options?: {
      readonly fresh?: boolean
      readonly wait?: boolean
    }) => Effect.Effect<Snapshot | undefined, unknown>
    readonly invalidate: () => Effect.Effect<void>
    readonly ensureEgressRules: (
      identity: AccountIdentity,
      org: OrgScope | undefined,
      revision: string,
    ) => Effect.Effect<CurrentRules | "unavailable">
    readonly supportsChildReceipts?: (identity: AccountIdentity, org: OrgScope | undefined) => Effect.Effect<boolean>
    readonly sendChildReceipt?: (
      identity: AccountIdentity,
      org: OrgScope | undefined,
      receipt: ChildReceipt & { readonly tag: string },
    ) => Effect.Effect<boolean>
  }
>()("@opencode/JolliHost") {}

export function layer(options: JolliProviderConfig.Options = { mode: "cli" }) {
  return Layer.effect(
    Service,
    Effect.gen(function* () {
      const global = yield* Global.Service
      const auth = yield* JolliAuth.Service
      const memory = yield* JolliAccountMemory.Service
      const configuration = yield* ConfigHost.Service
      const managed = yield* ManagedCredential.Service
      if (options.mode === "desktop" || options.defaults) {
        // JOLLI: Desktop and release builds lock to Jolli unconditionally; only a local/dev CLI host keeps an
        // overridable default that its `jolli_login` development switch can turn off.
        const overridable = options.mode === "cli" && !options.release
        configuration.install(
          "jolli",
          {
            document: new Document({
              type: "document",
              info: new Info({ policies: JolliProviderConfig.policies(options) }),
            }),
            ...(overridable ? { flag: "jolli_login" as const } : {}),
          },
          overridable,
        )
      }
      const outbound = yield* HttpClient.HttpClient
      const http = HttpClient.make((request) =>
        Effect.gen(function* () {
          const snapshot = yield* CurrentRequest
          if (!snapshot) return yield* Effect.fail(new Error("Jolli directory request has no bound identity"))
          const tenantSlug = request.headers["x-tenant-slug"]
          const orgSlug = request.headers["x-org-slug"]
          return yield* JolliTransport.middleware(auth, snapshot.identity, {
            api: true,
            ...(tenantSlug && orgSlug ? { scope: { tenantSlug, orgSlug } } : {}),
          })(request, outbound.execute)
        }).pipe(
          Effect.mapError((cause) =>
            HttpClientError.isHttpClientError(cause)
              ? cause
              : new HttpClientError.HttpClientError({
                  reason: new HttpClientError.TransportError({
                    request,
                    cause,
                    description: "Jolli directory authentication failed",
                  }),
                }),
          ),
        ),
      )
      const catalog = yield* JolliCatalog.make({
        directory: global.cache,
        lockDirectory: path.join(global.state, "locks"),
        validate: (request) =>
          Effect.gen(function* () {
            const snapshot = yield* CurrentRequest
            if (!snapshot || snapshot.identity.cacheIdentity !== request.identity)
              return yield* Effect.fail(new Error("The Jolli directory account changed"))
            yield* auth.assertCurrent(snapshot.identity)
          }).pipe(
            Effect.mapError(
              () => new JolliApiError({ path: "catalog", message: "The Jolli directory account changed" }),
            ),
          ),
      }).pipe(Effect.provideService(HttpClient.HttpClient, http))
      const state: { identity?: string; generation: string } = { generation: randomUUID() }
      const synchronize = Effect.fn("JolliHost.synchronize")(function* (identity: AccountIdentity) {
        const key = loginKey(identity)
        if (state.identity === key) return
        if (state.identity !== undefined) {
          memory.reset()
          yield* catalog.clearCatalogCache({ wait: false })
        }
        state.identity = key
        state.generation = randomUUID()
      })
      const boundRequest = Effect.gen(function* () {
        const bound = yield* CurrentRequest
        if (!bound) return
        const identity = yield* auth.current()
        if (identity && loginKey(identity) === loginKey(bound.identity)) return bound.request
      })
      const egress = yield* JolliEgressRuleStore.make({
        cache: catalog,
        request: () => boundRequest,
        http: Layer.succeed(HttpClient.HttpClient, http),
      })
      const ensureEgressRules = Effect.fn("JolliHost.ensureEgressRules")(function* (
        identity: AccountIdentity,
        org: OrgScope | undefined,
        revision: string,
      ) {
        const bound = yield* auth.localRequest().pipe(Effect.orElseSucceed(() => undefined))
        if (!bound || loginKey(bound.identity) !== loginKey(identity)) return "unavailable" as const
        yield* synchronize(bound.identity)
        return yield* Effect.gen(function* () {
          if (!(yield* boundRequest)) return "unavailable" as const
          const rules = yield* egress.ensure(org, revision, "4 seconds")
          return (yield* boundRequest) ? rules : ("unavailable" as const)
        }).pipe(Effect.provideService(CurrentRequest, bound))
      })
      const withAccount = <A, E>(
        identity: AccountIdentity,
        org: OrgScope | undefined,
        use: (request: AuthenticatedRequest["request"]) => Effect.Effect<A, E, HttpClient.HttpClient>,
      ) =>
        Effect.gen(function* () {
          const bound = yield* auth.request(org)
          if (!bound || loginKey(bound.identity) !== loginKey(identity)) return
          const result = yield* use(bound.request).pipe(
            Effect.provideService(HttpClient.HttpClient, http),
            Effect.provideService(CurrentRequest, bound),
          )
          yield* auth.assertCurrent(identity)
          return result
        }).pipe(Effect.orElseSucceed(() => undefined))
      const supportsChildReceipts = (identity: AccountIdentity, org: OrgScope | undefined) =>
        withAccount(identity, org, fetchEgressMode).pipe(
          Effect.map((response) => response?.childReceipts === 1),
          Effect.timeoutOrElse({ duration: "3 seconds", orElse: () => Effect.succeed(false) }),
        )
      const sendChildReceipt = (
        identity: AccountIdentity,
        org: OrgScope | undefined,
        receipt: ChildReceipt & { readonly tag: string },
      ) =>
        withAccount(identity, org, (request) => sendChildEgressReceipt(request, receipt).pipe(Effect.as(true))).pipe(
          Effect.map((sent) => sent === true),
        )
      const cached = Effect.fn("JolliHost.cached")(function* () {
        const snapshot = yield* auth.localRequest()
        if (!snapshot) return undefined
        yield* synchronize(snapshot.identity)
        const cached = yield* catalog
          .readCatalog(snapshot.request)
          .pipe(Effect.provideService(CurrentRequest, snapshot))
        yield* auth.assertCurrent(snapshot.identity)
        return { identity: snapshot.identity, generation: state.generation, catalog: cached }
      })
      const load = Effect.fn("JolliHost.load")(function* (options?: {
        readonly fresh?: boolean
        readonly wait?: boolean
      }) {
        const snapshot = yield* auth.request()
        if (!snapshot) return undefined
        yield* synchronize(snapshot.identity)
        const generation = state.generation
        const loaded = yield* catalog
          .loadCatalog(snapshot.request, { timeout: "45 seconds", fresh: options?.fresh, wait: options?.wait })
          .pipe(Effect.provideService(CurrentRequest, snapshot))
        yield* auth.assertCurrent(snapshot.identity)
        if (loaded.kind === "unreachable")
          return yield* Effect.fail(new Error("Jolli model directory is unavailable", { cause: loaded.error }))
        if (generation !== state.generation) return yield* Effect.fail(new Error("The Jolli model directory changed"))
        return { identity: snapshot.identity, generation, catalog: loaded.snapshot, error: loaded.error }
      })
      const invalidate = () =>
        Effect.gen(function* () {
          state.identity = undefined
          state.generation = randomUUID()
          memory.reset()
          yield* catalog.clearCatalogCache({ wait: false })
        })
      yield* managed.onChange((id) =>
        id !== "jolli"
          ? Effect.void
          : Effect.gen(function* () {
              const identity = yield* auth.current()
              if (identity) return yield* synchronize(identity)
              yield* invalidate()
            }),
      )
      return { options, catalog, cached, load, invalidate, ensureEgressRules, supportsChildReceipts, sendChildReceipt }
    }),
  )
}

export const configured = (options: JolliProviderConfig.Options = { mode: "cli" }) =>
  makeGlobalNode({
    service: Service,
    layer: layer(options),
    deps: [JolliAuth.node, JolliAccountMemory.node, ManagedCredential.node, Global.node, ConfigHost.node, httpClient],
  })
export const node = configured()
