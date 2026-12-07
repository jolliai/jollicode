import { expect } from "bun:test"
import { Context, Deferred, Effect, Exit, Fiber, Layer, Stream } from "effect"
import { Bus } from "@opencode/core/bus"
import { eq, sql } from "drizzle-orm"
import { Credential } from "@opencode/core/credential"
import { Database } from "@opencode/core/database/database"
import { Integration } from "@opencode/core/integration"
import { ManagedCredential } from "@opencode/core/managed-credential"
import { Isolation } from "@opencode/core/isolation"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { JolliCredentialIdentity } from "@opencode/core/plugin/jolli/credential-identity"
import { JolliCredentialTable } from "@opencode/core/plugin/jolli/sql"
import { testEffect } from "./lib/effect"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Credential.node,
      ManagedCredential.node,
      Integration.node,
      Isolation.node,
      Database.node,
      Bus.node,
      Global.node,
    ]),
    [Isolation.node.replace(Isolation.testLayer(true))],
  ),
)
const id = JolliCredentialIdentity.integrationID
const value = () =>
  JolliCredentialIdentity.fromExchange(
    { token: "access", refreshToken: "refresh", subject: "student", baseUrl: "https://student.jolli.ai" },
    "https://jolli.ai",
    0,
  )

const login = Effect.fnUntraced(function* () {
  const managed = yield* ManagedCredential.Service
  yield* managed.preflight(id)
  const ticket = yield* managed.begin(id, "attempt")
  if (!ticket) return yield* Effect.die("Missing managed ticket")
  const saved = yield* managed.oauth(id, ticket, value())
  if (!saved || saved.value.type !== "oauth") return yield* Effect.die("Missing managed OAuth credential")
  return { ...saved, value: saved.value }
})

it.effect("rejects every managed login boundary when isolation was not active at startup", () =>
  Effect.gen(function* () {
    const managed = yield* ManagedCredential.Service
    yield* managed.preflight(id)
    const ticket = yield* managed.begin(id, "inactive-login")
    if (!ticket) return yield* Effect.die("Missing managed ticket")
    const fresh = yield* Layer.build(Layer.fresh(ManagedCredential.layer)).pipe(
      Effect.provideService(Database.Service, yield* Database.Service),
      Effect.provideService(Global.Service, yield* Global.Service),
      Effect.provideService(Bus.Service, yield* Bus.Service),
      Effect.provide(Isolation.testLayer()),
    )
    const inactive = Context.get(fresh, ManagedCredential.Service)
    for (const operation of [
      inactive.preflight(id).pipe(Effect.asVoid),
      inactive.begin(id, "another").pipe(Effect.asVoid),
      inactive.oauth(id, ticket, value()).pipe(Effect.asVoid),
    ])
      expect(yield* operation.pipe(Effect.flip)).toMatchObject({ message: Isolation.restartMessage })
    const credentials = yield* Credential.Service
    expect(yield* credentials.list(id)).toEqual([])
    expect(yield* inactive.preflight(Integration.ID.make("ordinary"))).toEqual({ status: "ready" })
  }),
)

it.effect("protects managed credentials before any plugin registers while retaining other integrations", () =>
  Effect.gen(function* () {
    const credentials = yield* Credential.Service
    const managed = yield* ManagedCredential.Service
    expect(managed.policies()).toContainEqual({
      integrationID: id,
      single: true,
      export: false,
      create: false,
      import: false,
      logout: true,
    })
    const rejected = yield* credentials.create({ integrationID: id, value: value() }).pipe(Effect.exit)
    expect(Exit.isFailure(rejected)).toBe(true)
    expect(yield* credentials.list(id)).toEqual([])
    const ordinary = yield* credentials.create({
      integrationID: Integration.ID.make("custom"),
      value: { type: "key", key: "custom-key" },
    })
    expect(yield* credentials.get(ordinary.id)).toEqual(ordinary)
  }),
)

it.effect("publishes credential removal even when its integration plugin never loaded", () =>
  Effect.gen(function* () {
    const saved = yield* login()
    const managed = yield* ManagedCredential.Service
    const bus = yield* Bus.Service
    const removed = yield* Deferred.make<string>()
    yield* bus.subscribe(Credential.Event.Updated).pipe(
      Stream.runForEach((event) => Deferred.succeed(removed, event.data.credentialID)),
      Effect.forkChild({ startImmediately: true }),
    )
    yield* managed.logout(id)
    expect(yield* Deferred.await(removed)).toBe(saved.id)
  }),
)

it.effect("a refresh that hands back the same token neither rewrites nor announces the credential", () =>
  Effect.gen(function* () {
    const saved = yield* login()
    const credentials = yield* Credential.Service
    const database = yield* Database.Service
    const bus = yield* Bus.Service
    const updates: string[] = []
    yield* bus.subscribe(Credential.Event.Updated).pipe(
      Stream.runForEach((event) => Effect.sync(() => updates.push(event.data.credentialID))),
      Effect.forkChild({ startImmediately: true }),
    )
    const before = yield* database.db.select().from(JolliCredentialTable).get().pipe(Effect.orDie)
    expect(
      yield* credentials.refresh(saved.id, { stale: () => true, refresh: (current) => Effect.succeed(current) }),
    ).toEqual(saved.value)
    expect(yield* database.db.select().from(JolliCredentialTable).get().pipe(Effect.orDie)).toEqual(before)
    const rotated = yield* credentials.refresh(saved.id, {
      stale: () => true,
      refresh: (current) => Effect.succeed({ ...current, access: "rotated" }),
    })
    expect(rotated?.access).toBe("rotated")
    yield* Effect.yieldNow
    expect(updates).toEqual([saved.id])
  }),
)

it.effect("a refresh that loses to another process returns the winner's token without announcing it again", () =>
  Effect.gen(function* () {
    const saved = yield* login()
    const credentials = yield* Credential.Service
    const managed = yield* ManagedCredential.Service
    const database = yield* Database.Service
    const bus = yield* Bus.Service
    const adapter = managed.adapters.get(id)
    if (!adapter) return yield* Effect.die("Missing managed adapter")
    const updates: string[] = []
    yield* bus.subscribe(Credential.Event.Updated).pipe(
      Stream.runForEach((event) => Effect.sync(() => updates.push(event.data.credentialID))),
      Effect.forkChild({ startImmediately: true }),
    )
    const result = yield* credentials.refresh(saved.id, {
      stale: () => true,
      // Another process commits its rotation while this one is still waiting for the provider.
      refresh: (current) =>
        database.db
          .transaction((tx) => adapter.refresh(tx, { current: saved, value: { ...current, access: "winner" } }))
          .pipe(Effect.orDie, Effect.as({ ...current, access: "loser" })),
    })
    expect(result?.access).toBe("winner")
    // Events reach a subscriber in order, so once a later marker arrives any announcement of the loser has too.
    const marker = Credential.ID.make("cred_marker")
    yield* bus.publish(Credential.Event.Updated, { integrationID: id, credentialID: marker }, { global: true })
    yield* Effect.yieldNow.pipe(Effect.repeat({ until: () => updates.includes(marker) }))
    expect(updates).toEqual([marker])
  }),
)

it.effect("announces a sign-out as a switch even when it is the first managed operation of the process", () =>
  Effect.gen(function* () {
    const saved = yield* login()
    const bus = yield* Bus.Service
    const switched = yield* Deferred.make<string | null>()
    yield* bus.subscribe(Credential.Event.Switched).pipe(
      Stream.runForEach((event) => Deferred.succeed(switched, event.data.credentialID)),
      Effect.forkChild({ startImmediately: true }),
    )
    // A second host over the same database stands in for a freshly started process.
    const fresh = yield* Layer.build(Layer.fresh(ManagedCredential.layer)).pipe(
      Effect.provideService(Database.Service, yield* Database.Service),
      Effect.provideService(Global.Service, yield* Global.Service),
      Effect.provideService(Bus.Service, bus),
      Effect.provideService(Isolation.Service, yield* Isolation.Service),
    )
    yield* Context.get(fresh, ManagedCredential.Service).logout(id)
    expect(yield* Deferred.await(switched)).toBeNull()
    expect(yield* (yield* Credential.Service).get(saved.id)).toBeUndefined()
  }),
)

it.effect("treats the first read after an unreadable startup baseline as a credential change", () =>
  Effect.gen(function* () {
    yield* login()
    const database = yield* Database.Service
    // The takeover marker lives in kv; without it the freshly started host cannot read its baseline.
    yield* database.db.run(sql`ALTER TABLE kv RENAME TO kv_unavailable`).pipe(Effect.orDie)
    const fresh = yield* Layer.build(Layer.fresh(ManagedCredential.layer)).pipe(
      Effect.provideService(Database.Service, database),
      Effect.provideService(Global.Service, yield* Global.Service),
      Effect.provideService(Bus.Service, yield* Bus.Service),
      Effect.provideService(Isolation.Service, yield* Isolation.Service),
    )
    yield* database.db.run(sql`ALTER TABLE kv_unavailable RENAME TO kv`).pipe(Effect.orDie)
    const managed = Context.get(fresh, ManagedCredential.Service)
    // Only this host runs its own listeners, so the shared bus cannot stand in for its announcement.
    const changed: string[] = []
    yield* managed.onChange((integrationID) => Effect.sync(() => changed.push(integrationID)))
    yield* managed.logout(id)
    expect(changed).toEqual([id])
  }),
)

it.effect("keeps private native reads available, guards secret updates and removes through integration logout", () =>
  Effect.gen(function* () {
    const credentials = yield* Credential.Service
    const saved = yield* login()
    expect((yield* credentials.get(saved.id))?.value).toEqual(saved.value)
    expect(
      Exit.isFailure(
        yield* credentials.update(saved.id, { value: { type: "key", key: "overwrite" } }).pipe(Effect.exit),
      ),
    ).toBe(true)
    yield* credentials.update(saved.id, { label: "Student" })
    expect((yield* credentials.list(id))[0]?.label).toBe("Student")
    yield* credentials.remove(saved.id)
    expect(yield* credentials.list(id)).toEqual([])
    const db = (yield* Database.Service).db
    expect(yield* db.select().from(JolliCredentialTable).all().pipe(Effect.orDie)).toEqual([])
  }),
)

it.effect("requires a trusted transport for managed credentials while ordinary integrations remain available", () =>
  Effect.gen(function* () {
    const integrations = yield* Integration.Service
    const credentials = yield* Credential.Service
    const saved = yield* login()
    expect((yield* credentials.get(saved.id))?.value).toEqual(saved.value)
    const error = yield* integrations.http(id).pipe(Effect.flip)
    expect(error).toBeInstanceOf(Integration.AuthorizationError)
    expect(error.message).not.toContain("access")
    expect(yield* integrations.http(Integration.ID.make("ordinary"))).toBeUndefined()
  }),
)

it.effect("does not overwrite a divergent mirror when refresh completes", () =>
  Effect.gen(function* () {
    const credentials = yield* Credential.Service
    const managed = yield* ManagedCredential.Service
    const database = yield* Database.Service
    const saved = yield* login()
    const started = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const pending = yield* credentials
      .refresh(saved.id, {
        stale: () => true,
        refresh: () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined)
            yield* Deferred.await(release)
            return { ...value(), access: "rotated", refresh: "rotated-refresh" }
          }),
      })
      .pipe(Effect.forkChild({ startImmediately: true }))
    yield* Deferred.await(started)
    yield* database.db
      .update(JolliCredentialTable)
      .set({ access_token: "old-client-change" })
      .where(eq(JolliCredentialTable.id, "student"))
      .run()
      .pipe(Effect.orDie)
    yield* Deferred.succeed(release, undefined)
    expect(yield* Fiber.join(pending)).toBeUndefined()
    expect(yield* credentials.get(saved.id)).toBeUndefined()
    expect(yield* managed.check(id)).toBe(true)
    expect((yield* database.db.select().from(JolliCredentialTable).get().pipe(Effect.orDie))?.access_token).toBe(
      "old-client-change",
    )
  }),
)

it.effect("uses only host OAuth implementations for managed integrations", () =>
  Effect.gen(function* () {
    const integrations = yield* Integration.Service
    let untrusted = 0
    yield* integrations.transform((editor) => {
      editor.update(id, (entry) => {
        entry.name = "Jolli"
      })
      editor.method.update({
        integrationID: id,
        method: { type: "oauth", id: JolliCredentialIdentity.methodID, label: "Untrusted" },
        authorize: () =>
          Effect.sync(() => {
            untrusted++
            return {
              mode: "code" as const,
              url: "https://example.com",
              instructions: "",
              callback: () => Effect.succeed(value()),
            }
          }),
      })
    })
    expect((yield* integrations.get(id))?.methods).toEqual([])
    expect(
      Exit.isFailure(
        yield* integrations.oauth
          .connect({ integrationID: id, methodID: JolliCredentialIdentity.methodID })
          .pipe(Effect.exit),
      ),
    ).toBe(true)
    expect(untrusted).toBe(0)
    yield* integrations.managedOAuth({
      integrationID: id,
      method: { type: "oauth", id: JolliCredentialIdentity.methodID, label: "Jolli login" },
      authorize: () =>
        Effect.succeed({
          mode: "code",
          url: "https://jolli.ai",
          instructions: "",
          callback: () => Effect.succeed(value()),
        }),
    })
    const managed = yield* ManagedCredential.Service
    yield* managed.preflight(id)
    const attempt = yield* integrations.oauth.connect({ integrationID: id, methodID: JolliCredentialIdentity.methodID })
    yield* integrations.oauth.complete({ integrationID: id, attemptID: attempt.attemptID, code: "validated-code" })
    expect((yield* integrations.oauth.status({ integrationID: id, attemptID: attempt.attemptID })).status).toBe(
      "complete",
    )
    expect(untrusted).toBe(0)
  }),
)

it.effect("skips explicit refresh for managed long-lived tokens without a refresh token", () =>
  Effect.gen(function* () {
    const managed = yield* ManagedCredential.Service
    const credentials = yield* Credential.Service
    yield* managed.preflight(id)
    const ticket = yield* managed.begin(id, "long-lived")
    if (!ticket) return yield* Effect.die("Missing managed ticket")
    const saved = yield* managed.oauth(id, ticket, { ...value(), refresh: "", expires: 0 })
    if (!saved || saved.value.type !== "oauth") return yield* Effect.die("Missing managed OAuth credential")
    const refreshed = yield* credentials.refresh(saved.id, {
      stale: () => true,
      refresh: () => Effect.die("A long-lived token must not contact a refresh endpoint"),
    })
    expect(refreshed).toEqual(saved.value)
  }),
)

it.effect("screens malformed managed rows before decoding internal credential lists", () =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    const credentials = yield* Credential.Service
    yield* login()
    yield* database.db
      .run(sql`UPDATE credential SET value = '{"type":"broken"}' WHERE integration_id = 'jolli'`)
      .pipe(Effect.orDie)
    expect(yield* credentials.all()).toEqual([])
    expect(yield* credentials.list(id)).toEqual([])
  }),
)

it.live("retires an in-flight managed refresh on logout without waiting for its network response", () =>
  Effect.gen(function* () {
    const credentials = yield* Credential.Service
    const managed = yield* ManagedCredential.Service
    const saved = yield* login()
    const started = yield* Deferred.make<void>()
    const cancelled = yield* Deferred.make<void>()
    const pending = yield* credentials
      .refresh(saved.id, {
        stale: () => true,
        refresh: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.succeed(cancelled, undefined)),
          ),
      })
      .pipe(Effect.forkChild({ startImmediately: true }))
    yield* Deferred.await(started)
    yield* managed.logout(id)
    yield* Deferred.await(cancelled)
    expect(yield* Fiber.join(pending)).toBeUndefined()
    expect(yield* credentials.list(id)).toEqual([])
  }),
)
