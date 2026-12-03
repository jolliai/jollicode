import { expect } from "bun:test"
import { Clock, Effect, Layer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { eq } from "drizzle-orm"
import { AppNodeBuilder } from "../../../src/effect/app-node-builder.js"
import { Database } from "../../../src/database/database.js"
import { ManagedCredential } from "../../../src/managed-credential.js"
import { JolliAuth } from "../../../src/plugin/jolli/auth.js"
import { JolliHost } from "../../../src/plugin/jolli/host.js"
import { JolliCredentialIdentity } from "../../../src/plugin/jolli/credential-identity.js"
import { JolliCredentialMirror } from "../../../src/plugin/jolli/credential-mirror.js"
import { JolliCredentialTable } from "../../../src/plugin/jolli/sql.js"
import { ConfigHost } from "../../../src/config/host.js"
import { tmpdirScoped } from "../../fixture/tmpdir.js"
import { it } from "../../lib/effect.js"

const withHost = <A, E>(
  body: Effect.Effect<
    A,
    E,
    | JolliHost.Service
    | JolliAuth.Service
    | ManagedCredential.Service
    | Database.Service
    | Global.Service
    | ConfigHost.Service
  >,
  divergent = false,
) =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const remote = makeGlobalNode({
      service: HttpClient.HttpClient,
      deps: [Database.node],
      layer: Layer.effect(
        HttpClient.HttpClient,
        Effect.gen(function* () {
          const database = yield* Database.Service
          return HttpClient.make((request) =>
            Effect.gen(function* () {
              const path = new URL(request.url).pathname
              if (divergent && path === "/api/agent/models")
                yield* database.db
                  .update(JolliCredentialTable)
                  .set({ access_token: "external-old-client" })
                  .where(eq(JolliCredentialTable.id, "student"))
                  .run()
                  .pipe(Effect.orDie)
              const response = path === "/api/me/courses" ? new Response("", { status: 404 }) : Response.json([])
              return HttpClientResponse.fromWeb(request, response)
            }).pipe(Effect.orDie),
          )
        }),
      ),
    })
    return yield* body.pipe(
      Effect.provide(
        AppNodeBuilder.build(
          LayerNode.group([
            JolliHost.node,
            JolliAuth.node,
            ManagedCredential.node,
            Database.node,
            Global.node,
            ConfigHost.node,
          ]),
          [
            httpClient.replace(remote),
            Global.node.replace(
              Global.layerWith({
                data: directory.path,
                cache: `${directory.path}/cache`,
                state: `${directory.path}/state`,
              }),
            ),
          ],
        ),
      ),
    )
  })

const login = Effect.gen(function* () {
  const managed = yield* ManagedCredential.Service
  yield* managed.preflight(JolliCredentialIdentity.integrationID)
  const ticket = yield* managed.begin(JolliCredentialIdentity.integrationID, "attempt")
  if (!ticket) return yield* Effect.die("Expected OAuth ticket")
  yield* managed.oauth(
    JolliCredentialIdentity.integrationID,
    ticket,
    JolliCredentialIdentity.fromExchange(
      {
        token: "token",
        subject: "student",
        baseUrl: "https://school.jolli.ai",
        expiresIn: 3600,
      },
      "https://auth.jolli.ai",
      yield* Clock.currentTimeMillis,
    ),
  )
})

it.live(
  "shares one global host identity, persists a catalog at the v1 cache path and clears it synchronously on logout",
  () =>
    withHost(
      Effect.gen(function* () {
        const host = yield* JolliHost.Service
        const auth = yield* JolliAuth.Service
        const global = yield* Global.Service
        const managed = yield* ManagedCredential.Service
        yield* login
        const loaded = yield* host.load()
        expect(loaded?.catalog?.models).toEqual([])
        const request = yield* auth.request()
        if (!request) return yield* Effect.die("Expected identity")
        const file = host.catalog.catalogCachePath(request.request)
        expect(file.startsWith(`${global.cache}/jolli-catalog-`)).toBe(true)
        expect(yield* Effect.promise(() => Bun.file(file).exists())).toBe(true)
        const generation = yield* host.catalog.generation
        yield* managed.logout(JolliCredentialIdentity.integrationID)
        expect(yield* auth.current()).toBeUndefined()
        expect(yield* host.catalog.generation).not.toBe(generation)
        expect(yield* Effect.promise(() => Bun.file(file).exists())).toBe(false)
      }),
    ),
)

it.live("localRequest reads an expiring credential without refreshing or repairing storage", () =>
  withHost(
    Effect.gen(function* () {
      const managed = yield* ManagedCredential.Service
      const auth = yield* JolliAuth.Service
      const database = yield* Database.Service
      yield* managed.preflight(JolliCredentialIdentity.integrationID)
      const ticket = yield* managed.begin(JolliCredentialIdentity.integrationID, "read-only")
      if (!ticket) return yield* Effect.die("Expected login ticket")
      yield* managed.oauth(
        JolliCredentialIdentity.integrationID,
        ticket,
        JolliCredentialIdentity.fromExchange(
          {
            token: "expiring-access",
            refreshToken: "must-not-refresh",
            subject: "student",
            baseUrl: "https://school.jolli.ai",
            expiresIn: 1,
          },
          "https://auth.jolli.ai",
          0,
        ),
      )
      const before = yield* database.db.transaction(JolliCredentialMirror.readSnapshot)
      const snapshot = yield* auth.localRequest({ tenantSlug: "shared", orgSlug: "course" })
      expect(snapshot?.request.token).toBe("expiring-access")
      expect(snapshot?.request.scope).toEqual({ tenantSlug: "shared", orgSlug: "course" })
      expect(yield* database.db.transaction(JolliCredentialMirror.readSnapshot)).toEqual(before)
    }),
  ),
)

it.live(
  "invalidates an expired fixed credential on request while preserving read-only snapshots and long-lived tokens",
  () =>
    withHost(
      Effect.gen(function* () {
        const managed = yield* ManagedCredential.Service
        const auth = yield* JolliAuth.Service
        const database = yield* Database.Service
        yield* managed.preflight(JolliCredentialIdentity.integrationID)
        const ticket = yield* managed.begin(JolliCredentialIdentity.integrationID, "expired-fixed")
        if (!ticket) return yield* Effect.die("Expected login ticket")
        yield* managed.oauth(
          JolliCredentialIdentity.integrationID,
          ticket,
          JolliCredentialIdentity.fromExchange(
            {
              token: "expired-fixed",
              subject: "student",
              baseUrl: "https://school.jolli.ai",
              expiresIn: 1,
            },
            "https://auth.jolli.ai",
            0,
          ),
        )
        const before = yield* database.db.transaction(JolliCredentialMirror.readSnapshot)
        expect((yield* auth.localRequest())?.request.token).toBe("expired-fixed")
        expect(yield* database.db.transaction(JolliCredentialMirror.readSnapshot)).toEqual(before)
        expect(yield* auth.request().pipe(Effect.flip)).toBeInstanceOf(JolliAuth.SignedOutError)
        const after = yield* database.db.transaction(JolliCredentialMirror.readSnapshot)
        expect(after.credential).toBeUndefined()
        expect(after.generation).not.toBe(before.generation)
        const longLived = yield* managed.begin(JolliCredentialIdentity.integrationID, "long-lived")
        if (!longLived) return yield* Effect.die("Expected login ticket")
        yield* managed.oauth(
          JolliCredentialIdentity.integrationID,
          longLived,
          JolliCredentialIdentity.fromExchange(
            {
              token: "long-lived",
              subject: "student",
              baseUrl: "https://school.jolli.ai",
            },
            "https://auth.jolli.ai",
            0,
          ),
        )
        expect((yield* auth.request())?.request.token).toBe("long-lived")
        expect((yield* database.db.transaction(JolliCredentialMirror.readSnapshot)).credential?.value).toMatchObject({
          expires: 0,
        })
      }),
    ),
)

it.live("does not join its own refresh when a pre-publication check discovers an external credential change", () =>
  withHost(
    Effect.gen(function* () {
      const host = yield* JolliHost.Service
      const auth = yield* JolliAuth.Service
      yield* login
      const request = yield* auth.request()
      if (!request) return yield* Effect.die("Expected identity")
      const file = host.catalog.catalogCachePath(request.request)
      yield* host.load().pipe(Effect.exit, Effect.timeout("2 seconds"))
      expect(yield* auth.current()).toBeUndefined()
      expect(yield* Effect.promise(() => Bun.file(file).exists())).toBe(false)
    }),
    true,
  ),
)
