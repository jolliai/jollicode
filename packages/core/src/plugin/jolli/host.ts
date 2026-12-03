export * as JolliHost from "./host.js"

import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { Global } from "@opencode/util/global"
import { Document, Info } from "@opencode/schema/config"
import { Context, Effect, Layer } from "effect"
import { HttpClient, HttpClientError } from "effect/http"
import { randomUUID } from "node:crypto"
import path from "node:path"
import { JolliAccountMemory } from "./account-memory.js"
import { JolliAuth } from "./auth.js"
import { JolliCatalog, type CatalogSnapshot } from "./cache.js"
import { JolliApiError } from "./api.js"
import type { AccountIdentity, AuthenticatedRequest } from "./gateway-auth.js"
import { JolliProviderConfig } from "./provider-config.js"
import { JolliTransport } from "./transport.js"
import { ConfigHost } from "../../config/host.js"
import { ManagedCredential } from "../../managed-credential.js"

const CurrentRequest = Context.Reference<AuthenticatedRequest | undefined>("@opencode/JolliHost/Request", {
  defaultValue: () => undefined,
})

export interface Snapshot {
  readonly identity: AccountIdentity
  readonly generation: string
  readonly catalog?: CatalogSnapshot
}

export class Service extends Context.Service<
  Service,
  {
    readonly options: JolliProviderConfig.Options
    readonly catalog: JolliCatalog.Interface
    readonly cached: () => Effect.Effect<Snapshot | undefined, unknown>
    readonly load: () => Effect.Effect<Snapshot | undefined, unknown>
    readonly invalidate: () => Effect.Effect<void>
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
      if (options.mode === "desktop" || options.defaults)
        configuration.install(
          "jolli",
          {
            document: new Document({
              type: "document",
              info: new Info({ policies: JolliProviderConfig.policies(options) }),
            }),
            ...(options.mode === "cli" ? { flag: "jolli_login" as const } : {}),
          },
          options.mode === "cli",
        )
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
        const key = `${identity.source}:${identity.generation}:${identity.cacheIdentity}`
        if (state.identity === key) return
        if (state.identity !== undefined) {
          memory.reset()
          yield* catalog.clearCatalogCache({ wait: false })
        }
        state.identity = key
        state.generation = randomUUID()
      })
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
      const load = Effect.fn("JolliHost.load")(function* () {
        const snapshot = yield* auth.request()
        if (!snapshot) return undefined
        yield* synchronize(snapshot.identity)
        const generation = state.generation
        const loaded = yield* catalog
          .loadCatalog(snapshot.request, { timeout: "45 seconds" })
          .pipe(Effect.provideService(CurrentRequest, snapshot))
        yield* auth.assertCurrent(snapshot.identity)
        if (loaded.kind === "unreachable") return yield* Effect.fail(new Error("Jolli model directory is unavailable"))
        if (generation !== state.generation) return yield* Effect.fail(new Error("The Jolli model directory changed"))
        return { identity: snapshot.identity, generation, catalog: loaded.snapshot }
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
      return { options, catalog, cached, load, invalidate }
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
