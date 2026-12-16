import { define } from "@opencode/plugin/effect/plugin"
import { JOLLI_PROVIDER_IDS, isJolliProviderId } from "@opencode/jolli/gateway-config"
import { ConfigProvider } from "@opencode/schema/config/provider"
import type { ModelCatalog } from "@opencode/schema/integration"
import { Effect, FiberHandle, Scope } from "effect"
import { HttpClient } from "effect/http"
import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { Bus } from "../../bus.js"
import { Config } from "../../config.js"
import { ConfigIntegration } from "../../config/integration.js"
import { Database } from "../../database/database.js"
import { Flag } from "../../flag.js"
import { Integration } from "../../integration.js"
import { Mcp } from "../../mcp/index.js"
import type { PermissionConstraints } from "../../permission/constraints.js"
import { JolliAuth } from "../jolli/auth.js"
import { JolliCatalog } from "../jolli/cache.js"
import { JolliHost } from "../jolli/host.js"
import { JolliOAuth } from "../jolli/oauth.js"
import { JolliProviderConfig } from "../jolli/provider-config.js"
import { JolliTransport } from "../jolli/transport.js"
import { JolliSessionGate } from "../jolli/session-gate.js"
import { JolliCourseRequest } from "../jolli/course-request.js"
import { JolliCourseOwner } from "../jolli/course-owner.js"
import { JolliCourseEgress } from "../jolli/course-egress.js"
import { JolliCourseTitle } from "../jolli/course-title.js"
import { JolliCodingAttempts } from "../jolli/coding-attempt-stop.js"
import { JolliToolActivity } from "../jolli/tool-activity.js"
import { SessionStore } from "../../session/store.js"
import { ProviderRefresh } from "./refresh.js"

const noEndpoint = {
  code: "endpoint_unavailable",
  message: "This Jolli account has no permitted model endpoint. Sign in again or contact your administrator.",
}

export const JolliPlugin = define<
  | Flag.Service
  | Database.Service
  | Integration.Service
  | Mcp.Service
  | JolliAuth.Service
  | JolliHost.Service
  | Config.Service
  | HttpClient.HttpClient
  | Bus.Service
  | Scope.Scope
  | SessionStore.Service
  | JolliCourseOwner.Service
  | JolliCourseEgress.Service
  | JolliCourseTitle.Service
  | JolliCodingAttempts.Service
  | JolliToolActivity.Service
  | PermissionConstraints.Service
>({
  id: "jolli.provider.jolli",
  effect: Effect.fn(function* (ctx) {
    yield* JolliSessionGate.register(ctx)
    const flags = yield* Flag.Service
    const host = yield* JolliHost.Service
    // JOLLI: a release build registers Jolli unconditionally; `jolli_login` only switches local/dev builds.
    if (!host.options.release && !(yield* flags.enabled("jolli_login"))) return
    const integration = yield* Integration.Service
    const mcp = yield* Mcp.Service
    const auth = yield* JolliAuth.Service
    const store = yield* SessionStore.Service
    const database = yield* Database.Service
    const owners = yield* JolliCourseOwner.Service
    const egress = yield* JolliCourseEgress.Service
    yield* JolliCourseEgress.registerOutletChecks(egress)
    const titles = yield* JolliCourseTitle.Service
    const attempts = yield* JolliCodingAttempts.Service
    yield* ctx.session.hook("experimental.interrupt", JolliCodingAttempts.stopped(attempts))
    const activity = yield* JolliToolActivity.Service
    const http = yield* HttpClient.HttpClient
    const config = yield* Config.Service
    const loading = yield* FiberHandle.make<void, never>()
    let active = true
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        active = false
      }),
    )
    const state: {
      snapshot?: JolliHost.Snapshot
      providers: ReturnType<typeof JolliProviderConfig.providers>
      catalog: ModelCatalog
      published?: string
    } = {
      providers: [],
      catalog: { providerIDs: [...JOLLI_PROVIDER_IDS], generation: randomUUID(), status: "loading" },
    }
    yield* integration.managedOAuth({
      ...JolliOAuth.method(ctx.app, http),
      integrationID: Integration.ID.make("jolli"),
      method: { id: Integration.MethodID.make("oauth"), type: "oauth", label: "Sign in to Jolli" },
      refresh: auth.refresh,
      connection: () => auth.current().pipe(Effect.map((identity) => identity?.connection)),
      http: () =>
        auth.current().pipe(
          Effect.flatMap((identity) => {
            if (!identity) return Effect.fail(new Error("Sign in to Jolli before using a gateway model"))
            const current = Effect.suspend(() =>
              active
                ? auth.current().pipe(
                    Effect.map((current) => active && isDeepStrictEqual(identity, current)),
                    Effect.orElseSucceed(() => false),
                  )
                : Effect.succeed(false),
            )
            return Effect.succeed(
              JolliTransport.middleware(auth, identity, {
                gatewayURL: host.options.gatewayURL,
                course: (request, baseURL) =>
                  JolliCourseRequest.prepare(request, baseURL, {
                    database: database.db,
                    identity,
                    flags,
                    host,
                    store,
                    owners,
                    mcp,
                    recordAttempt: (attempt) =>
                      attempts.record(attempt, JolliCodingAttempts.cancellation(host, identity, attempt)),
                    activity,
                    egress: { service: egress, current },
                    title: {
                      current,
                      confirmation: (id, binding, sequence) => titles.confirmation(id, identity, binding, sequence),
                      sync: (session, title, enabled) => titles.sync({ session, title, identity, enabled }),
                    },
                  }),
              }),
            )
          }),
        ),
    })
    yield* ctx.integration.transform((editor) =>
      editor.update("jolli", (integration) => {
        integration.name = "Jolli"
        integration.experimental = {
          ...integration.experimental,
          modelCatalog: { ...state.catalog, providerIDs: [...state.catalog.providerIDs] },
        }
      }),
    )
    yield* ctx.provider.transform((editor) => {
      if (!state.snapshot) return
      state.providers.forEach((provider) =>
        editor.add({ ...provider, sourceConnection: state.snapshot!.identity.connection }),
      )
    })
    yield* ctx.model.transform((editor) => {
      const selected = editor.default.get()
      if (selected && !isJolliProviderId(selected.providerID)) return
      const fallback = JolliProviderConfig.select(state.providers, selected)
      if (fallback) editor.default.set(fallback.providerID, fallback.modelID)
    })
    const publish = Effect.fn("JolliPlugin.publish")(function* (snapshot: JolliHost.Snapshot | undefined) {
      if (snapshot) yield* auth.assertCurrent(snapshot.identity)
      const providers = snapshot?.catalog
        ? JolliProviderConfig.providers(snapshot.catalog, snapshot.identity.tenant, host.options)
        : []
      const hasModels = providers.some((provider) => provider.models.length)
      const unknownGrants =
        snapshot?.catalog &&
        (JolliCatalog.unknownAssistants(snapshot.catalog).size > 0 || !!snapshot.catalog.unavailable?.length)
      // Without a permitted gateway no model is usable however many are granted: that is a failure, not an
      // empty directory.
      const endpoint = !!snapshot && !!JolliProviderConfig.gateway(snapshot.identity.tenant, host.options.gatewayURL)
      const status = snapshot?.catalog
        ? hasModels
          ? "ready"
          : unknownGrants || !endpoint
            ? "failed"
            : "empty"
        : "loading"
      const published = JSON.stringify([snapshot?.identity, snapshot?.generation, providers, status])
      if (published === state.published) {
        state.snapshot = snapshot
        return
      }
      state.snapshot = snapshot
      state.providers = providers
      const connection = snapshot?.identity.connection
      if (config.integration)
        yield* config.integration(
          Integration.ID.make("jolli"),
          connection
            ? ConfigIntegration.make({
                integrationID: Integration.ID.make("jolli"),
                connection,
                organization: "Jolli",
                info: {
                  providers: Object.fromEntries(
                    state.providers.map((provider) => [
                      provider.info.id,
                      new ConfigProvider.Info({
                        name: provider.info.name,
                        package: provider.info.package,
                        settings: provider.info.settings,
                        models: Object.fromEntries(
                          provider.models.map((model) => [
                            model.id,
                            {
                              modelID: model.modelID,
                              name: model.name,
                              capabilities: model.capabilities,
                              limit: model.limit,
                            },
                          ]),
                        ),
                      }),
                    ]),
                  ),
                },
              })
            : undefined,
        )
      yield* ctx.provider.reload()
      yield* ctx.model.reload()
      state.catalog = {
        providerIDs: [...JOLLI_PROVIDER_IDS],
        generation: snapshot?.generation ?? randomUUID(),
        status,
        ...(status === "failed"
          ? {
              error: endpoint
                ? { code: "unavailable", message: "Jolli model grants are temporarily unavailable" }
                : noEndpoint,
            }
          : {}),
      }
      yield* ctx.integration.reload()
      state.published = published
    })
    const refresh = Effect.fn("JolliPlugin.refresh")(function* () {
      const cached = yield* host.cached().pipe(Effect.result)
      if (
        cached._tag === "Success" &&
        (cached.success?.catalog ||
          !cached.success ||
          (state.snapshot && state.snapshot.identity.generation !== cached.success.identity.generation))
      )
        yield* publish(cached.success)
      const next = yield* host.load().pipe(Effect.result)
      if (next._tag === "Success" && next.success?.catalog) return yield* publish(next.success)
      if (next._tag === "Success" && !next.success) yield* publish(undefined)
      if (state.snapshot?.catalog) return
      state.catalog = {
        ...state.catalog,
        status: "failed",
        error:
          next._tag === "Success"
            ? { code: "signed_out", message: "Sign in to Jolli to load models" }
            : next.failure instanceof JolliAuth.MissingTenantError
              ? noEndpoint
              : { code: "unavailable", message: "Jolli models are temporarily unavailable" },
      }
      yield* ctx.integration.reload()
    })
    // Activation publishes the stable login method immediately; directory work never blocks auth or Server reads.
    yield* FiberHandle.run(loading, refresh().pipe(Effect.catchCause(() => Effect.void)))
    yield* ProviderRefresh.onSwitch(
      "jolli",
      Effect.gen(function* () {
        state.snapshot = undefined
        state.published = undefined
        state.providers = []
        state.catalog = { providerIDs: [...JOLLI_PROVIDER_IDS], generation: randomUUID(), status: "loading" }
        yield* ctx.provider.reload()
        yield* ctx.integration.reload()
        yield* FiberHandle.run(loading, refresh().pipe(Effect.catchCause(() => Effect.void)))
      }),
    )
    yield* Effect.gen(function* () {
      while (true) {
        yield* Effect.sleep("1 minute")
        yield* FiberHandle.run(loading, refresh().pipe(Effect.catchCause(() => Effect.void)))
      }
    }).pipe(Effect.forkScoped)
  }),
})
