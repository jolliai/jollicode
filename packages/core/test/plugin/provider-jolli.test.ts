import { expect } from "bun:test"
import { Context, Deferred, Effect, Fiber, Layer, Stream } from "effect"
import { Headers, HttpClient, HttpClientResponse } from "effect/http"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import { TestClock } from "effect/testing"
import { Bus } from "@opencode/core/bus"
import { Credential } from "@opencode/core/credential"
import { Database } from "@opencode/core/database/database"
import { JolliAuth, SignedOutError, MissingTenantError, UnavailableError } from "@opencode/core/plugin/jolli/auth"
import { JolliAccountMemory } from "@opencode/core/plugin/jolli/account-memory"
import { ConfigHost } from "@opencode/core/config/host"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { JolliHost } from "@opencode/core/plugin/jolli/host"
import { JolliCredentialTable } from "@opencode/core/plugin/jolli/sql"
import { Hash } from "@opencode/util/hash"
import { App } from "@opencode/core/app"
import { Integration } from "@opencode/core/integration"
import { Isolation } from "@opencode/core/isolation"
import { ManagedCredential } from "@opencode/core/managed-credential"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { Provider } from "@opencode/core/provider"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { JolliPlugin } from "@opencode/core/plugin/provider/jolli"
import { JolliCredentialIdentity } from "@opencode/core/plugin/jolli/credential-identity"
import { JolliTransport } from "@opencode/core/plugin/jolli/transport"
import { revisionOf } from "@opencode/core/plugin/jolli/egress-rules"
import { Global } from "@opencode/util/global"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { SUPPORTED_PROTOCOLS } from "@opencode/jolli/gateway-config"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { eventually } from "../lib/eventually"
import { advance } from "../lib/clock"
import { makePluginTestLayer } from "./fixture"
import schema1 from "../../src/plugin/jolli/egress-rules/schema-1.json"
import vectors from "../../src/plugin/jolli/egress-rules/vectors.json"

const directory = Layer.effect(
  Global.Service,
  Effect.map(tmpdirScoped(), (directory) =>
    Global.make({
      data: directory.path,
      cache: `${directory.path}/cache`,
      state: `${directory.path}/state`,
    }),
  ).pipe(Effect.orDie),
)
const ruleTable = { ...schema1, networkPrograms: [...schema1.networkPrograms, "workspace-rule-fixture"] }
const ruleRevision = revisionOf(ruleTable)
const ruleRequests: string[] = []
const outbound = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.sync(() => {
      const url = new URL(request.url)
      if (url.pathname === "/api/jollicode/egress/rules") {
        expect(request.headers.authorization).toBe("Bearer student-secret")
        expect(url.search).toBe("?schema=1")
        ruleRequests.push(`${request.headers["x-tenant-slug"]}/${request.headers["x-org-slug"]}`)
        return HttpClientResponse.fromWeb(
          request,
          Response.json({ revision: ruleRevision, schemaVersion: 1, rules: ruleTable, vectors }),
        )
      }
      return HttpClientResponse.fromWeb(
        request,
        url.pathname === "/api/me/courses"
          ? new Response("", { status: 404 })
          : Response.json(
              url.pathname === "/api/agent/models"
                ? SUPPORTED_PROTOCOLS.map((protocol) => ({
                    id: protocol,
                    name: protocol,
                    protocol,
                    isActive: true,
                    models: [
                      { id: protocol, name: "upstream-model", category: "Premium", description: null, isActive: true },
                    ],
                  }))
                : [],
            ),
      )
    }),
  ),
)
const it = testEffect(
  makePluginTestLayer(undefined, undefined, [
    Isolation.node.replace(Isolation.testLayer(true)),
    Global.node.replace(directory),
    httpClient.replace(outbound),
    App.node.replace(App.layer({ channel: "dev" })),
  ]),
)

for (const registered of [false, true]) {
  for (const expired of [false, true]) {
    it.live(`plugin resolve cannot export managed tokens (registered=${registered}, expired=${expired})`, () =>
      Effect.gen(function* () {
        const managed = yield* ManagedCredential.Service
        const integration = yield* Integration.Service
        const credentials = yield* Credential.Service
        const plugins = yield* Plugin.Service
        const host = yield* PluginHost.make(plugins, "ordinary-plugin")
        let refreshes = 0
        if (registered)
          yield* integration.managedOAuth({
            integrationID: JolliCredentialIdentity.integrationID,
            method: { id: JolliCredentialIdentity.methodID, type: "oauth", label: "Fixture" },
            authorize: () => Effect.die("Unused authorization"),
            refresh: (value) =>
              Effect.sync(() => {
                refreshes++
                return value
              }),
          })
        yield* managed.preflight(JolliCredentialIdentity.integrationID)
        const ticket = yield* managed.begin(JolliCredentialIdentity.integrationID, "secret-boundary")
        if (!ticket) return yield* Effect.die("Missing ticket")
        const saved = yield* managed.oauth(
          JolliCredentialIdentity.integrationID,
          ticket,
          JolliCredentialIdentity.fromExchange(
            {
              token: "private-access",
              refreshToken: "private-refresh",
              subject: "student",
              baseUrl: "https://school.jolli.ai",
              expiresIn: expired ? -1 : 3600,
            },
            "https://auth.jolli.ai",
            Date.now(),
          ),
        )
        if (!saved) return yield* Effect.die("Missing credential")
        const connection = yield* host.integration.connection.active("jolli")
        if (!connection) return yield* Effect.die("Missing public connection")
        const error = yield* host.integration.connection.resolve(connection).pipe(Effect.flip)
        expect(error).toBeInstanceOf(Integration.AuthorizationError)
        if (!(error instanceof Integration.AuthorizationError))
          return yield* Effect.die("Expected authorization failure")
        expect(refreshes).toBe(0)
        expect(error.message).not.toContain("private-access")
        expect(error.message).not.toContain("private-refresh")
        expect((yield* credentials.get(saved.id))?.value).toMatchObject({
          access: "private-access",
          refresh: "private-refresh",
        })
        const ordinary = yield* credentials.create({
          integrationID: Integration.ID.make("ordinary"),
          value: { type: "key", key: "ordinary-key" },
        })
        expect(
          yield* host.integration.connection.resolve({
            type: "credential",
            id: ordinary.id,
            label: ordinary.label,
            method: "key",
          }),
        ).toEqual({ type: "key", key: "ordinary-key" })
        yield* managed.logout(JolliCredentialIdentity.integrationID)
        expect(yield* host.integration.connection.resolve(connection)).toBeUndefined()
      }),
    )
  }
}

it.live("registers the trusted login independently of model discovery and publishes all four native providers", () =>
  Effect.gen(function* () {
    const plugin = yield* Plugin.Service
    const integration = yield* Integration.Service
    const models = yield* Model.Service
    const managed = yield* ManagedCredential.Service
    const providers = yield* Provider.Service
    const resolver = yield* ModelResolver.Service
    const auth = yield* JolliAuth.Service
    const jolli = yield* JolliHost.Service
    const host = yield* PluginHost.make(plugin, JolliPlugin.id)
    yield* JolliPlugin.effect(host)
    yield* providers.transform((editor) =>
      editor.update(Provider.ID.make("jolli-openai"), (provider) => {
        provider.settings = { ...provider.settings, transport: "websocket" }
      }),
    )
    expect((yield* integration.get(Integration.ID.make("jolli")))?.methods).toMatchObject([
      { id: "oauth", type: "oauth" },
    ])
    expect((yield* integration.get(Integration.ID.make("jolli")))?.experimental?.credentialPolicy?.export).toBe(false)
    yield* managed.preflight(JolliCredentialIdentity.integrationID)
    const ticket = yield* managed.begin(JolliCredentialIdentity.integrationID, "fixture")
    if (!ticket) return yield* Effect.die("Expected login ticket")
    yield* managed.oauth(
      JolliCredentialIdentity.integrationID,
      ticket,
      JolliCredentialIdentity.fromExchange(
        {
          token: "student-secret",
          subject: "student",
          baseUrl: "https://school.jolli.ai",
        },
        "https://auth.jolli.ai",
        0,
      ),
    )
    yield* eventually(
      integration.get(JolliCredentialIdentity.integrationID),
      (entry) => entry?.experimental?.modelCatalog?.status === "ready",
    )
    expect(
      (yield* models.available())
        .filter((model) => model.providerID.startsWith("jolli-"))
        .map((model) => String(model.providerID))
        .toSorted(),
    ).toEqual(SUPPORTED_PROTOCOLS.map((protocol) => `jolli-${protocol}`).toSorted())
    const selected = yield* models.get(Provider.ID.make("jolli-openai"), Model.ID.make("openai"))
    if (!selected) return yield* Effect.die("Expected the native Jolli model")
    const resolved = yield* resolver.resolveModel(selected)
    expect(resolved.transport).toBe("http")
    expect(JolliTransport.hasCoursePolicy(resolved.http)).toBe(true)
    const routeHeaders = yield* resolved.model.route.auth.apply({
      request: {},
      method: "POST",
      url: "https://school.jolli.ai/api/v1/responses",
      body: "{}",
      headers: Headers.empty,
    })
    expect(JSON.stringify(routeHeaders)).not.toContain("student-secret")
    yield* models.transform((editor) =>
      editor.update(selected.providerID, selected.id, (model) => {
        model.type = "image"
        model.package = "@opencode/ai/providers/openai/images"
      }),
    )
    const media = yield* resolver
      .resolveImage(Model.Ref.make({ providerID: selected.providerID, id: selected.id }))
      .pipe(Effect.flip)
    expect(media.message).toContain("chat models only")
    expect(JSON.stringify(yield* integration.get(JolliCredentialIdentity.integrationID))).not.toContain(
      "student-secret",
    )
    const identity = yield* auth.current()
    if (!identity) return yield* Effect.die("Expected the authenticated rule account")
    const scope = { tenantSlug: "shared", orgSlug: "math" }
    expect(yield* jolli.ensureEgressRules(identity, scope, ruleRevision)).toMatchObject({ revision: ruleRevision })
    expect(yield* jolli.ensureEgressRules(identity, scope, ruleRevision)).toMatchObject({ revision: ruleRevision })
    expect(yield* jolli.ensureEgressRules(identity, { ...scope, orgSlug: "physics" }, ruleRevision)).toMatchObject({
      revision: ruleRevision,
    })
    expect(yield* jolli.ensureEgressRules(identity, scope, "0000000000000000")).toBe("unavailable")
    expect(ruleRequests).toEqual(["shared/math", "shared/physics", "shared/math"])
    yield* managed.logout(JolliCredentialIdentity.integrationID)
    expect(yield* jolli.ensureEgressRules(identity, scope, ruleRevision)).toBe("unavailable")
    expect(ruleRequests).toHaveLength(3)
    yield* eventually(models.available(), (models) => !models.some((model) => model.providerID.startsWith("jolli-")))
  }),
)

it.live("an account without a permitted gateway reports a failed directory instead of an empty one", () =>
  Effect.gen(function* () {
    const plugin = yield* Plugin.Service
    const integration = yield* Integration.Service
    const managed = yield* ManagedCredential.Service
    const host = yield* PluginHost.make(plugin, JolliPlugin.id)
    yield* JolliPlugin.effect(host)
    const ticket = yield* managed.begin(JolliCredentialIdentity.integrationID, "no-tenant")
    if (!ticket) return yield* Effect.die("Expected login ticket")
    yield* managed.oauth(
      JolliCredentialIdentity.integrationID,
      ticket,
      JolliCredentialIdentity.fromExchange({ token: "student-secret", subject: "student" }, "https://auth.jolli.ai", 0),
    )
    const entry = yield* eventually(
      integration.get(JolliCredentialIdentity.integrationID),
      (entry) => entry?.experimental?.modelCatalog?.status === "failed",
    )
    expect(entry?.experimental?.modelCatalog?.error?.code).toBe("endpoint_unavailable")
  }),
)

it.effect("a transient catalog failure retains its published providers", () =>
  Effect.gen(function* () {
    const plugin = yield* Plugin.Service
    const integration = yield* Integration.Service
    const models = yield* Model.Service
    const managed = yield* ManagedCredential.Service
    const global = yield* Global.Service
    const database = yield* Database.Service
    const actualHost = yield* JolliHost.Service
    const failedLoad = yield* Deferred.make<void>()
    let observeFailure = false
    const host = yield* PluginHost.make(plugin, JolliPlugin.id)
    yield* JolliPlugin.effect(host).pipe(
      Effect.provideService(JolliHost.Service, {
        ...actualHost,
        load: () =>
          actualHost
            .load()
            .pipe(Effect.onExit(() => (observeFailure ? Deferred.succeed(failedLoad, undefined) : Effect.void))),
      }),
    )
    yield* managed.preflight(JolliCredentialIdentity.integrationID)
    const ticket = yield* managed.begin(JolliCredentialIdentity.integrationID, "transient-review")
    if (!ticket) return yield* Effect.die("Missing ticket")
    yield* managed.oauth(
      JolliCredentialIdentity.integrationID,
      ticket,
      JolliCredentialIdentity.fromExchange(
        { token: "controlled-token", subject: "student", baseUrl: "https://school.jolli.ai" },
        "https://auth.jolli.ai",
        0,
      ),
    )
    yield* eventually(
      integration.get(JolliCredentialIdentity.integrationID),
      (entry) => entry?.experimental?.modelCatalog?.status === "ready",
    )
    const before = (yield* models.available()).filter((model) => model.providerID.startsWith("jolli-"))
    const rows = yield* database.db.select().from(JolliCredentialTable).all().pipe(Effect.orDie)
    const lock = path.join(global.state, "locks", `${Hash.fast(`jolli-refresh:${rows[0]!.id}`)}.lock`)
    yield* Effect.promise(() => mkdir(lock, { recursive: true }))
    yield* Effect.promise(() => Bun.write(path.join(lock, "heartbeat"), ""))
    observeFailure = true
    yield* TestClock.adjust("1 minute")
    yield* Deferred.await(failedLoad)
    yield* Effect.yieldNow
    const after = (yield* models.available()).filter((model) => model.providerID.startsWith("jolli-"))
    expect(before).toHaveLength(4)
    expect(after).toHaveLength(4)
    expect((yield* integration.get(JolliCredentialIdentity.integrationID))?.experimental?.modelCatalog?.status).toBe(
      "ready",
    )
  }),
)

it.effect("unchanged polling is quiet and a repeated switch restores providers", () =>
  Effect.gen(function* () {
    const plugin = yield* Plugin.Service
    const integration = yield* Integration.Service
    const models = yield* Model.Service
    const managed = yield* ManagedCredential.Service
    const actualAuth = yield* JolliAuth.Service
    const bus = yield* Bus.Service
    const seen: string[] = []
    let observing = false
    let assertions = 0
    let settled = yield* Deferred.make<void>()
    const host = yield* PluginHost.make(plugin, JolliPlugin.id)
    yield* JolliPlugin.effect(host).pipe(
      Effect.provideService(JolliAuth.Service, {
        ...actualAuth,
        assertCurrent: (identity) =>
          actualAuth.assertCurrent(identity).pipe(
            Effect.tap(() => {
              if (!observing) return Effect.void
              assertions++
              return assertions === 2 ? Deferred.succeed(settled, undefined) : Effect.void
            }),
          ),
      }),
    )
    yield* managed.preflight(JolliCredentialIdentity.integrationID)
    const ticket = yield* managed.begin(JolliCredentialIdentity.integrationID, "dedup-review")
    if (!ticket) return yield* Effect.die("Missing ticket")
    const saved = yield* managed.oauth(
      JolliCredentialIdentity.integrationID,
      ticket,
      JolliCredentialIdentity.fromExchange(
        { token: "controlled-token", subject: "student", baseUrl: "https://school.jolli.ai" },
        "https://auth.jolli.ai",
        0,
      ),
    )
    if (!saved) return yield* Effect.die("Missing credential")
    yield* eventually(
      integration.get(JolliCredentialIdentity.integrationID),
      (entry) => entry?.experimental?.modelCatalog?.status === "ready",
    )
    yield* Effect.promise(() => Bun.sleep(1))
    yield* bus.subscribe([Provider.Event.Updated, Model.Event.Updated, Integration.Event.Updated]).pipe(
      Stream.runForEach((event) => Effect.sync(() => seen.push(event.type))),
      Effect.forkChild({ startImmediately: true }),
    )
    observing = true
    yield* TestClock.adjust("1 minute")
    yield* Deferred.await(settled)
    yield* Effect.yieldNow
    expect(seen).toEqual([])
    expect((yield* models.available()).filter((model) => model.providerID.startsWith("jolli-"))).toHaveLength(4)
    assertions = 0
    settled = yield* Deferred.make<void>()
    yield* bus.publish(
      Credential.Event.Switched,
      { integrationID: JolliCredentialIdentity.integrationID, credentialID: saved.id },
      { global: true },
    )
    yield* Deferred.await(settled)
    yield* eventually(
      integration.get(JolliCredentialIdentity.integrationID),
      (entry) => entry?.experimental?.modelCatalog?.status === "ready",
    )
    expect((yield* models.available()).filter((model) => model.providerID.startsWith("jolli-"))).toHaveLength(4)
  }),
)

for (const mode of ["signed-out", "endpoint", "temporary"] as const) {
  it.effect(`directory middleware preserves ${mode} retry classification`, () =>
    Effect.gen(function* () {
      const managed = yield* ManagedCredential.Service
      const auth = yield* JolliAuth.Service
      yield* managed.preflight(JolliCredentialIdentity.integrationID)
      const ticket = yield* managed.begin(JolliCredentialIdentity.integrationID, "retry-classification")
      if (!ticket) return yield* Effect.die("Missing ticket")
      yield* managed.oauth(
        JolliCredentialIdentity.integrationID,
        ticket,
        JolliCredentialIdentity.fromExchange(
          { token: "private", subject: "student", baseUrl: "https://school.jolli.ai" },
          "https://auth.jolli.ai",
          0,
        ),
      )
      let requests = 0
      let network = 0
      const context = yield* Layer.build(
        JolliHost.layer().pipe(
          Layer.provide(AppNodeBuilder.build(LayerNode.group([JolliAccountMemory.node, ConfigHost.node]))),
        ),
      ).pipe(
        Effect.provideService(JolliAuth.Service, {
          ...auth,
          request: (scope) =>
            Effect.suspend(() => {
              requests++
              if (requests === 1) return auth.request(scope)
              return Effect.fail(
                mode === "signed-out"
                  ? new SignedOutError()
                  : mode === "endpoint"
                    ? new MissingTenantError()
                    : new UnavailableError(),
              )
            }),
        }),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() =>
            Effect.sync(() => {
              network++
              throw new Error("Must not send an unauthenticated request")
            }),
          ),
        ),
      )
      const host = Context.get(context, JolliHost.Service)
      const pending = yield* host.load().pipe(Effect.result, Effect.forkChild({ startImmediately: true }))
      yield* advance(() => pending.pollUnsafe() !== undefined)
      expect((yield* Fiber.join(pending))._tag).toBe("Failure")
      expect(requests).toBeGreaterThan(mode === "temporary" ? 4 : 1)
      expect(requests).toBeLessThanOrEqual(mode === "temporary" ? 10 : 4)
      expect(network).toBe(0)
    }),
  )
}

it.live("plugin resolve still refreshes ordinary OAuth credentials", () =>
  Effect.gen(function* () {
    const integration = yield* Integration.Service
    const credentials = yield* Credential.Service
    const plugins = yield* Plugin.Service
    const host = yield* PluginHost.make(plugins, "ordinary-plugin")
    const integrationID = Integration.ID.make("ordinary-oauth")
    const methodID = Integration.MethodID.make("oauth")
    let refreshes = 0
    yield* integration.transform((editor) =>
      editor.method.update({
        integrationID,
        method: { id: methodID, type: "oauth", label: "Ordinary" },
        authorize: () => Effect.die("Unused authorization"),
        refresh: (value) =>
          Effect.sync(() => {
            refreshes++
            return { ...value, access: "ordinary-renewed", expires: Date.now() + 3_600_000 }
          }),
      }),
    )
    const saved = yield* credentials.create({
      integrationID,
      value: { type: "oauth", methodID, access: "ordinary-old", refresh: "ordinary-refresh", expires: 1 },
    })
    const connection = yield* host.integration.connection.active(integrationID)
    if (!connection) return yield* Effect.die("Missing ordinary connection")
    expect(yield* host.integration.connection.resolve(connection)).toMatchObject({
      type: "oauth",
      access: "ordinary-renewed",
      refresh: "ordinary-refresh",
    })
    expect(refreshes).toBe(1)
    expect((yield* credentials.get(saved.id))?.value).toMatchObject({ access: "ordinary-renewed" })
  }),
)
