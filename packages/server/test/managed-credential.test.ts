import { expect, setDefaultTimeout } from "bun:test"
import { Context, Deferred, Effect, Layer } from "effect"
import { HttpEffect, HttpRouter, HttpServer } from "effect/http"
import { OpenCode } from "@opencode/client/promise"
import { Credential } from "@opencode/schema/credential"
import { Integration } from "@opencode/schema/integration"
import { Database } from "@opencode/core/database/database"
import { CredentialTable } from "@opencode/core/credential/sql"
import { KVTable } from "@opencode/core/kv/sql"
import { ManagedCredential } from "@opencode/core/managed-credential"
import { Isolation } from "@opencode/core/isolation"
import { Global } from "@opencode/util/global"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { JolliCredentialIdentity } from "@opencode/core/plugin/jolli/credential-identity"
import {
  JolliCredentialStateTable,
  JolliCredentialTable,
  JolliGroupChatCacheTable,
} from "@opencode/core/plugin/jolli/sql"
import { JolliCredentialMirror } from "@opencode/core/plugin/jolli/credential-mirror"
import { Plugin } from "@opencode/plugin/effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { createRoutes } from "../src/routes"
import { serveRoutes, pluginsLoaded } from "./fixture/routes"

// Every case builds the real Server/SQLite graph; the OAuth cases also activate plugins and bind a loopback listener.
setDefaultTimeout(10_000)

// Credential migration writes backups under the data directory. Keep them out of the HOME the other suites
// share: the startup isolation decision treats any `backups/jolli-*` file as account history.
const contained = (directory: string) => [
  Isolation.node.replace(Isolation.testLayer(true)),
  Global.node.replace(
    Global.layerWith({
      data: directory,
      cache: directory,
      config: directory,
      state: directory,
      tmp: directory,
      bin: directory,
      log: directory,
      repos: directory,
    }),
  ),
]

const managedRoutes = Effect.gen(function* () {
  const directory = yield* tmpdirScoped("jolli-preflight-routes-")
  const context = yield* Layer.build(
    createRoutes(
      {
        password: "secret",
        database: { path: ":memory:" },
        models: { fetch: false },
        fs: { filewatcher: false },
        config: {
          directory: directory.path,
          project: false,
          content: JSON.stringify({ experimental: { jolli_login: false } }),
        },
      },
      () => [],
      contained(directory.path),
    ).pipe(Layer.provide(HttpServer.layerServices)),
  )
  const handler = Context.get(context, HttpRouter.HttpRouter).asHttpEffect().pipe(HttpEffect.toWebHandlerWith(context))
  return { context, handler, database: Context.get(context, Database.Service) }
})

for (const status of ["missing", "invalid"] as const) {
  it.live(`public deletion preserves ${status} migration sources and returns a recoverable error`, () =>
    Effect.gen(function* () {
      const routes = yield* managedRoutes
      const database = routes.database
      const id = Credential.ID.make("unconfirmed-native")
      yield* database.db
        .insert(CredentialTable)
        .values({
          id,
          integration_id: JolliCredentialIdentity.integrationID,
          label: "native",
          value: { type: "key", key: "native" },
        })
        .run()
      for (const index of [1, 2])
        yield* database.db
          .insert(JolliCredentialTable)
          .values({
            id: `legacy-${index}`,
            access_token: `legacy-${index}`,
            cache_key: `cache-${index}`,
            time_created: 1,
            time_updated: 1,
          })
          .run()
      yield* database.db.insert(JolliCredentialStateTable).values({ id: 1, active_credential_id: "legacy-1" }).run()
      yield* database.db
        .insert(JolliGroupChatCacheTable)
        .values({
          account_id: "cache-1",
          chat_id: "chat",
          course_id: "course",
          payload: "cached",
          validated_at: 1,
          accessed_at: 1,
          confirmed: true,
          truncated: false,
        })
        .run()
      if (status === "invalid")
        yield* database.db
          .insert(KVTable)
          .values({ key: JolliCredentialMirror.TAKEOVER_KEY, value: { version: 99 } })
          .run()
      const snapshot = Effect.all({
        credentials: database.db.select().from(CredentialTable).all(),
        legacy: database.db.select().from(JolliCredentialTable).all(),
        state: database.db.select().from(JolliCredentialStateTable).all(),
        markers: database.db
          .select()
          .from(KVTable)
          .all()
          .pipe(Effect.map((rows) => rows.filter((row) => row.key.startsWith("jolli.credential.")))),
        cache: database.db.select().from(JolliGroupChatCacheTable).all(),
      })
      const before = yield* snapshot
      for (const pathname of ["/api/experimental/credential/jolli", `/api/credential/${id}`]) {
        const response = yield* Effect.promise(() =>
          routes.handler(
            new Request(`http://opencode.local${pathname}`, {
              method: "DELETE",
              headers: { authorization: `Basic ${btoa("jolli:secret")}` },
            }),
          ),
        )
        expect(response.status).toBe(400)
        expect(yield* Effect.promise(() => response.json())).toMatchObject({
          _tag: "InvalidRequestError",
          kind: "credential_migration",
        })
        expect(yield* snapshot).toEqual(before)
      }
      const managed = Context.get(routes.context, ManagedCredential.Service)
      expect((yield* managed.preflight(JolliCredentialIdentity.integrationID)).status).toBe("confirmation-required")
    }),
  )
}

it.live(
  "managed credential routes protect secrets before activation and after plugin failure, including empty and dirty sign-out",
  () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped("jolli-managed-credential-")
      const context = yield* Layer.build(
        createRoutes(
          {
            password: "secret",
            database: { path: ":memory:" },
            models: { fetch: false },
            fs: { filewatcher: false },
            config: {
              directory: directory.path,
              project: false,
              content: JSON.stringify({ experimental: { jolli_login: false } }),
            },
          },
          () => [],
          contained(directory.path),
        ).pipe(Layer.provide(HttpServer.layerServices)),
      )
      const handler = Context.get(context, HttpRouter.HttpRouter)
        .asHttpEffect()
        .pipe(HttpEffect.toWebHandlerWith(context))
      const client = OpenCode.make({
        baseUrl: "http://opencode.local",
        headers: { authorization: `Basic ${btoa("jolli:secret")}` },
        fetch: Object.assign((input: string | URL | Request, init?: RequestInit) => handler(new Request(input, init)), {
          preconnect: fetch.preconnect,
        }),
      })
      const location = { directory: directory.path }
      const locations = Context.get(context, LocationServiceMap.Service)
      const database = Context.get(context, Database.Service)
      const managed = Context.get(context, ManagedCredential.Service)
      const sdk = Context.get(context, SdkPlugins.Service)
      const id = JolliCredentialIdentity.integrationID
      const policy = { integrationID: "jolli", single: true, export: false, create: false, import: false, logout: true }

      expect(yield* locations.keys).toEqual([])
      expect(yield* Effect.promise(() => client.experimental.credential.policies())).toContainEqual(policy)
      yield* Effect.promise(() => client.experimental.credential.logout({ integrationID: "jolli" }))
      expect(yield* Effect.promise(() => client.experimental.credential.preflight({ integrationID: "jolli" }))).toEqual(
        { status: "ready" },
      )
      expect(yield* locations.keys).toEqual([])

      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      yield* sdk.register(
        Plugin.define({
          id: "managed-policy-probe",
          effect: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined)
              yield* Deferred.await(release)
              return yield* Effect.die(new Error("Fixture plugin activation failure"))
            }),
        }),
      )
      yield* Effect.promise(() => client.integration.list({ location }))
      yield* Deferred.await(started)
      expect(yield* Effect.promise(() => client.experimental.credential.policies())).toContainEqual(policy)
      yield* Effect.promise(async () => {
        await expect(
          client.credential.create({
            integrationID: "jolli",
            value: { type: "key", key: "public-injection" },
            activate: false,
          }),
        ).rejects.toMatchObject({ _tag: "InvalidRequestError", kind: "managed_credential" })
      })

      const ticket = yield* managed.begin(id, "server-fixture")
      if (!ticket) return yield* Effect.die("Expected managed OAuth ticket")
      const value = JolliCredentialIdentity.fromExchange(
        {
          token: "managed-access-must-stay-private",
          refreshToken: "managed-refresh-must-stay-private",
          subject: "student",
          baseUrl: "https://school.jolli.ai",
        },
        "https://auth.jolli.ai",
        Date.now(),
      )
      const saved = yield* managed.oauth(id, ticket, value)
      if (!saved) return yield* Effect.die("Expected managed OAuth credential")
      const otherID = Credential.ID.create()
      yield* database.db
        .insert(CredentialTable)
        .values({
          id: otherID,
          integration_id: Integration.ID.make("ordinary"),
          label: "Ordinary",
          value: { type: "key", key: "ordinary-exportable-key" },
          active: true,
        })
        .run()
      const listed = yield* Effect.promise(() => client.credential.list())
      expect(listed).toEqual([
        expect.objectContaining({
          id: otherID,
          integrationID: "ordinary",
          value: { type: "key", key: "ordinary-exportable-key" },
        }),
      ])
      expect(JSON.stringify(listed)).not.toContain("managed-access-must-stay-private")
      expect(JSON.stringify(listed)).not.toContain("managed-refresh-must-stay-private")

      yield* Deferred.succeed(release, undefined)
      yield* pluginsLoaded(context, directory.path)
      const plugins = yield* Effect.promise(() => client.plugin.list({ location }))
      expect(plugins.data.find((plugin) => plugin.id === "managed-policy-probe")?.state.status).toBe("failed")
      expect(yield* Effect.promise(() => client.experimental.credential.policies())).toContainEqual(policy)
      yield* Effect.promise(async () => {
        await expect(
          client.credential.create({ integrationID: "jolli", value: { ...value, metadata: undefined } }),
        ).rejects.toMatchObject({ _tag: "InvalidRequestError", kind: "managed_credential" })
      })

      // The integration endpoint must work even though neither managed credential is publicly listed.
      yield* database.db
        .insert(CredentialTable)
        .values({
          id: Credential.ID.create(),
          integration_id: id,
          label: "Dirty second identity",
          value,
        })
        .run()
      yield* Effect.promise(() => client.experimental.credential.logout({ integrationID: "jolli" }))
      expect((yield* database.db.select().from(CredentialTable).all()).map((row) => row.id)).toEqual([otherID])
      expect(yield* database.db.select().from(JolliCredentialTable).all()).toEqual([])
      expect((yield* database.db.select().from(JolliCredentialStateTable).get())?.active_credential_id).toBeNull()
      yield* Effect.promise(() => client.experimental.credential.logout({ integrationID: "jolli" }))
      expect(yield* Effect.promise(() => client.credential.list())).toHaveLength(1)
    }),
)

for (const legacy of [false, true])
  it.live(
    legacy
      ? "SDK authorization keeps the preflight confirmation for old account data"
      : "SDK authorization starts on a new database without a separate preflight",
    () =>
      Effect.gen(function* () {
        const directory = yield* tmpdirScoped("jolli-sdk-preflight-")
        const routes = yield* serveRoutes(
          {
            password: "fixture",
            database: { path: ":memory:" },
            models: { fetch: false },
            fs: { filewatcher: false },
            config: {
              directory: directory.path,
              project: false,
              content: JSON.stringify({ experimental: { jolli_login: true } }),
            },
          },
          contained(directory.path),
        )
        const client = OpenCode.make({
          baseUrl: "http://opencode.local",
          headers: { authorization: `Basic ${btoa("jolli:fixture")}` },
          fetch: Object.assign(
            (input: string | URL | Request, init?: RequestInit) => routes.handler(new Request(input, init)),
            { preconnect: fetch.preconnect },
          ),
        })
        const location = { directory: directory.path }
        yield* Effect.promise(() => client.integration.list({ location }))
        yield* routes.pluginsLoaded(directory.path)
        const input = { integrationID: "jolli", methodID: "oauth", location }
        if (legacy) {
          yield* Context.get(routes.context, Database.Service)
            .db.insert(JolliCredentialTable)
            .values({
              id: "old-student",
              subject: "old-student",
              email: null,
              base_url: "https://school.jolli.ai",
              access_token: "old-access",
              refresh_token: "old-refresh",
              token_expiry: null,
              cache_key: "old-cache-key",
              time_created: 1,
              time_updated: 1,
            })
            .run()
          const denied = yield* Effect.tryPromise({
            try: () => client.integration.oauth.connect(input),
            catch: (cause) => cause,
          }).pipe(Effect.flip)
          expect(denied).toMatchObject({ _tag: "InvalidRequestError", kind: "credential_migration" })
          expect(denied).toHaveProperty("message", expect.stringContaining("auth login jolli"))
          const preflight = yield* Effect.promise(() =>
            client.experimental.credential.preflight({ integrationID: "jolli" }),
          )
          expect(preflight.status).toBe("confirmation-required")
          expect(
            yield* Effect.promise(() =>
              client.experimental.credential.preflight({ integrationID: "jolli", confirmation: preflight.challenge }),
            ),
          ).toEqual({ status: "ready" })
        }
        const attempt = yield* Effect.promise(() => client.integration.oauth.connect(input))
        expect(attempt.data.mode).toBe("auto")
        yield* Effect.promise(() => client.integration.oauth.cancel({ ...input, attemptID: attempt.data.attemptID }))
      }),
  )
