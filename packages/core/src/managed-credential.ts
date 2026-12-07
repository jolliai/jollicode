export * as ManagedCredential from "./managed-credential.js"

import { Context, Effect, Layer, Scope } from "effect"
import { eq } from "drizzle-orm"
import { Credential } from "@opencode/schema/credential"
import type { Integration } from "@opencode/schema/integration"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Global } from "@opencode/util/global"
import { Bus } from "./bus.js"
import { CredentialTable } from "./credential/sql.js"
import { Database } from "./database/database.js"
import { CredentialPolicy } from "./credential-policy.js"
import { JolliCredentialPolicy } from "./plugin/jolli/credential-policy.js"
import { Isolation } from "./isolation.js"

export class Service extends Context.Service<
  Service,
  {
    readonly adapters: ReadonlyMap<Integration.ID, CredentialPolicy.Adapter>
    readonly policy: (id: Integration.ID) => CredentialPolicy.Capabilities | undefined
    readonly policies: () => Credential.ManagedPolicy[]
    readonly preflight: (
      id: Integration.ID,
      confirmation?: string,
    ) => Effect.Effect<CredentialPolicy.Preflight, unknown>
    readonly check: (id: Integration.ID) => Effect.Effect<boolean>
    readonly changed: (id: Integration.ID) => Effect.Effect<void>
    readonly onChange: (
      callback: (id: Integration.ID) => Effect.Effect<void, unknown>,
    ) => Effect.Effect<void, never, Scope.Scope>
    readonly begin: (
      id: Integration.ID,
      attemptID: string,
    ) => Effect.Effect<CredentialPolicy.Ticket | undefined, unknown>
    readonly oauth: (
      id: Integration.ID,
      ticket: CredentialPolicy.Ticket,
      value: Credential.OAuth,
      label?: string,
    ) => Effect.Effect<CredentialPolicy.Record | undefined, unknown>
    readonly logout: (id: Integration.ID) => Effect.Effect<void, CredentialPolicy.MigrationRequiredError>
  }
>()("@opencode/ManagedCredential") {}

/** A baseline the host could not read at startup; it matches no generation, so the first read counts as a change. */
const UNKNOWN = Symbol("unknown managed credential baseline")

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const database = yield* Database.Service
    const global = yield* Global.Service
    const bus = yield* Bus.Service
    const isolation = yield* Isolation.Service
    // This registry belongs to the host and survives plugin failure, reload and Location disposal.
    const builtin = JolliCredentialPolicy.make(database, global)
    const adapters = new Map([[builtin.integrationID, builtin]])
    const observed = new Map<Integration.ID, string | undefined | typeof UNKNOWN>()
    const listeners = new Set<(id: Integration.ID) => Effect.Effect<void, unknown>>()
    const synchronize = Effect.fn("ManagedCredential.synchronize")(function* (id: Integration.ID, force = false) {
      const adapter = adapters.get(id)
      if (!adapter) return
      const snapshot = yield* database.db
        .transaction(
          (tx) =>
            Effect.gen(function* () {
              const generation = yield* adapter.generation(tx)
              const records = yield* tx
                .select({ id: CredentialTable.id })
                .from(CredentialTable)
                .where(eq(CredentialTable.integration_id, id))
                .all()
              return { generation, credentialID: records.length === 1 ? (records[0]?.id ?? null) : null }
            }),
          { behavior: "deferred" },
        )
        .pipe(Effect.orDie)
      const initialized = observed.has(id)
      const changed = initialized && observed.get(id) !== snapshot.generation
      if (changed) {
        // Retry failed invalidations on the next guarded request before remembering the new generation.
        yield* Effect.forEach(listeners, (listener) => listener(id), { discard: true }).pipe(Effect.orDie)
        observed.set(id, snapshot.generation)
      }
      if (!initialized) observed.set(id, snapshot.generation)
      if (changed || force)
        yield* bus.publish(
          Credential.Event.Switched,
          { integrationID: id, credentialID: snapshot.credentialID },
          { global: true },
        )
    })
    // Observe every generation now, so the first change this process makes, even a sign-out before any read, is
    // announced as a switch rather than taken as the baseline. An unreadable store must not stop the host: the first
    // guarded request then takes the baseline instead.
    yield* Effect.forEach(
      adapters.keys(),
      (id) =>
        synchronize(id).pipe(
          Effect.catchDefect((defect) =>
            Effect.gen(function* () {
              // Not the next read's to take as the baseline: whatever it finds is announced as a switch.
              observed.set(id, UNKNOWN)
              yield* Effect.logWarning("managed credential baseline unavailable", { integrationID: id, defect })
            }),
          ),
        ),
      { discard: true },
    )
    const check = Effect.fn("ManagedCredential.check")(function* (id: Integration.ID) {
      const adapter = adapters.get(id)
      if (!adapter) return true
      const readable = yield* database.db
        .transaction((tx) => adapter.readable(tx), { behavior: "deferred" })
        .pipe(Effect.orDie)
      const valid = readable || (yield* database.db.transaction((tx) => adapter.check(tx)).pipe(Effect.orDie))
      yield* synchronize(id)
      return valid
    })
    return Service.of({
      adapters,
      policy: (id) => adapters.get(id)?.capabilities,
      policies: () => Array.from(adapters, ([integrationID, adapter]) => ({ integrationID, ...adapter.capabilities })),
      preflight: Effect.fn("ManagedCredential.preflight")(function* (id, confirmation) {
        const adapter = adapters.get(id)
        if (!adapter) return { status: "ready" as const }
        if (!isolation.active()) {
          yield* isolation.requireOnRestart
          return yield* Effect.fail(new Error(Isolation.restartMessage))
        }
        const result = yield* adapter.preflight(confirmation)
        yield* synchronize(id)
        return result
      }),
      check,
      changed: (id) => synchronize(id),
      onChange: (callback) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            listeners.add(callback)
          }),
          () =>
            Effect.sync(() => {
              listeners.delete(callback)
            }),
        ),
      begin: Effect.fn("ManagedCredential.begin")(function* (id, attemptID) {
        const adapter = adapters.get(id)
        if (!adapter) return undefined
        if (!isolation.active()) {
          yield* isolation.requireOnRestart
          return yield* Effect.fail(new Error(Isolation.restartMessage))
        }
        yield* adapter.initialize
        yield* check(id)
        const ticket = yield* database.db.transaction((tx) => adapter.begin(tx, attemptID))
        yield* synchronize(id)
        return ticket
      }),
      oauth: Effect.fn("ManagedCredential.oauth")(function* (id, ticket, value, label) {
        const adapter = adapters.get(id)
        if (!adapter) return undefined
        if (!isolation.active()) {
          yield* isolation.requireOnRestart
          return yield* Effect.fail(new Error(Isolation.restartMessage))
        }
        const result = yield* database.db.transaction((tx) => adapter.oauth(tx, { ticket, value, label }))
        yield* synchronize(id, result !== undefined)
        return result
      }),
      logout: Effect.fn("ManagedCredential.logout")(function* (id) {
        const adapter = adapters.get(id)
        if (!adapter) return
        const removed = yield* database.db
          .transaction((tx) =>
            Effect.gen(function* () {
              const rows = yield* tx
                .select({ id: CredentialTable.id })
                .from(CredentialTable)
                .where(eq(CredentialTable.integration_id, id))
                .all()
              yield* adapter.logout(tx)
              return rows
            }),
          )
          .pipe(
            Effect.catch((error) =>
              error instanceof CredentialPolicy.MigrationRequiredError ? Effect.fail(error) : Effect.die(error),
            ),
          )
        yield* synchronize(id)
        yield* Effect.forEach(removed, (row) =>
          bus.publish(Credential.Event.Updated, { integrationID: id, credentialID: row.id }, { global: true }),
        )
      }),
    })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [Database.node, Global.node, Bus.node, Isolation.node],
})
