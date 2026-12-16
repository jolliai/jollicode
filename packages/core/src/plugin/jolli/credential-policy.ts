export * as JolliCredentialPolicy from "./credential-policy.js"

import { randomUUID } from "node:crypto"
import { eq, ne } from "drizzle-orm"
import { Effect } from "effect"
import { Credential } from "@opencode/schema/credential"
import { Brand } from "@opencode/util/brand"
import type { Global } from "@opencode/util/global"
import { CredentialPolicy } from "../../credential-policy.js"
import type { Database } from "../../database/database.js"
import { CredentialTable } from "../../credential/sql.js"
import { JolliGroupChatCacheTable } from "./sql.js"
import { JolliCredentialIdentity } from "./credential-identity.js"
import { JolliCredentialMigration } from "./credential-migration.js"
import { JolliCredentialMirror } from "./credential-mirror.js"
import { JolliToolActivityQueue } from "./tool-activity-queue.js"

const storage = <A, E>(effect: Effect.Effect<A, E>) =>
  effect.pipe(
    Effect.mapError(() => new Error("Unable to update Jolli credentials.")),
    Effect.orDie,
  )

export function make(database: Database.Interface, global: Global.Interface): CredentialPolicy.Adapter {
  const check: CredentialPolicy.Adapter["check"] = Effect.fn("JolliCredentialPolicy.check")(function* (tx) {
    const state = yield* JolliCredentialMirror.read(tx)
    if (state.status !== "ready") return false
    if (state.native.length > 1) {
      yield* JolliCredentialMirror.forgetNative(tx)
      yield* JolliCredentialMirror.write(
        tx,
        { version: 1, generation: randomUUID() },
        undefined,
        JolliCredentialMirror.managed(state),
      )
      return false
    }
    if (JolliCredentialMirror.usable(state)) return true
    yield* JolliCredentialMirror.invalidate(tx, state)
    return false
  }, storage)

  return {
    integrationID: JolliCredentialIdentity.integrationID,
    capabilities: { single: true, export: false, create: false, import: false, logout: true },
    generation: (tx) => JolliCredentialMirror.generation(tx).pipe(storage),
    readable: (tx) => JolliCredentialMirror.read(tx).pipe(Effect.map(JolliCredentialMirror.usable), storage),
    check,
    ...JolliCredentialMigration.make(database, global, check),
    begin: Effect.fn("JolliCredentialPolicy.begin")(
      function* (tx, attemptID) {
        yield* check(tx)
        const state = yield* JolliCredentialMirror.read(tx)
        if (!state.takeover || state.status !== "ready")
          return yield* new CredentialPolicy.MigrationRequiredError({
            integrationID: JolliCredentialIdentity.integrationID,
            message: `Existing Jolli account data must be backed up first. Run \`${Brand.bin} auth login jolli\` in a terminal to confirm the backup, then sign in again.`,
          })
        yield* JolliCredentialMirror.writeState(tx, { ...state.takeover, attemptID }, state.hash)
        return { generation: state.takeover.generation, attemptID }
      },
      (effect) =>
        effect.pipe(
          Effect.mapError((error) =>
            error instanceof CredentialPolicy.MigrationRequiredError
              ? error
              : new Error("Unable to start Jolli authorization."),
          ),
        ),
    ),
    oauth: Effect.fn("JolliCredentialPolicy.oauth")(
      function* (tx, input) {
        if (!(yield* check(tx))) return undefined
        const state = yield* JolliCredentialMirror.read(tx)
        if (
          state.takeover?.generation !== input.ticket.generation ||
          state.takeover.attemptID !== input.ticket.attemptID
        )
          return undefined
        const metadata = JolliCredentialIdentity.metadata(input.value)
        if (!metadata || input.value.methodID !== JolliCredentialIdentity.methodID)
          return yield* Effect.fail(new Error("Jolli authorization returned an invalid identity."))
        const previous = JolliCredentialIdentity.metadata(state.credential?.value)
        const same = previous && JolliCredentialIdentity.sameIdentity(previous, metadata)
        const cacheIdentity = same ? previous.cacheIdentity : randomUUID()
        const value: Credential.OAuth = {
          ...input.value,
          metadata: { ...metadata, cacheIdentity },
        }
        const credential: CredentialPolicy.Record = {
          id: Credential.ID.create(),
          integrationID: JolliCredentialIdentity.integrationID,
          label: input.label ?? metadata.email ?? "Jolli",
          value,
        }
        yield* tx.delete(CredentialTable).where(eq(CredentialTable.integration_id, credential.integrationID)).run()
        yield* tx
          .insert(CredentialTable)
          .values({
            id: credential.id,
            integration_id: credential.integrationID,
            label: credential.label,
            value,
            active: true,
          })
          .run()
        yield* tx.delete(JolliGroupChatCacheTable).where(ne(JolliGroupChatCacheTable.account_id, cacheIdentity)).run()
        yield* JolliCredentialMirror.write(
          tx,
          {
            version: 1,
            generation: same ? state.takeover.generation : randomUUID(),
          },
          value,
          JolliCredentialMirror.managed(state),
        )
        return credential
      },
      (effect) => effect.pipe(Effect.mapError(() => new Error("Unable to commit Jolli authorization."))),
    ),
    refresh: Effect.fn("JolliCredentialPolicy.refresh")(function* (tx, input) {
      if (!(yield* check(tx))) return undefined
      const state = yield* JolliCredentialMirror.read(tx)
      if (!state.credential || state.credential.id !== input.current.id || state.credential.value.type !== "oauth")
        return undefined
      if (input.current.value.type !== "oauth") return undefined
      if (
        state.credential.value.access !== input.current.value.access ||
        state.credential.value.refresh !== input.current.value.refresh
      )
        return state.credential.value
      const current = JolliCredentialIdentity.metadata(state.credential.value)
      const next = JolliCredentialIdentity.metadata(input.value)
      if (!current || !next || !state.takeover) return undefined
      const same =
        current.deployment === next.deployment && current.tenant === next.tenant && current.subject === next.subject
      const value: Credential.OAuth = {
        ...input.value,
        metadata: { ...next, cacheIdentity: same ? current.cacheIdentity : randomUUID(), legacyID: current.legacyID },
      }
      yield* tx.update(CredentialTable).set({ value }).where(eq(CredentialTable.id, state.credential.id)).run()
      if (!same) yield* tx.delete(JolliGroupChatCacheTable).run()
      yield* JolliCredentialMirror.write(
        tx,
        same ? state.takeover : { version: 1, generation: randomUUID() },
        value,
        JolliCredentialMirror.managed(state),
      )
      return value
    }, storage),
    logout: signOut,
  }
}

/**
 * AN EXPLICIT SIGN-OUT, WHICH ALSO DROPS WHAT THE SCHOOL ACTIVITY QUEUE HELD FOR THE ACCOUNT.
 *
 * ⚠ ONLY HERE. A refused or expired credential ({@link invalidate}) signs the student out too, but keeps their queue
 * and settings for when they sign back in, as v1 did; only the student choosing to sign out clears them. The notice
 * version they acknowledged stays either way, so signing back in does not show it again. A queue that cannot be
 * cleared does not stop the sign-out: it is logged by its category and its rows age out.
 */
const signOut = Effect.fn("JolliCredentialPolicy.signOut")(function* (tx: CredentialPolicy.Transaction) {
  const state = yield* JolliCredentialMirror.read(tx).pipe(storage)
  const metadata = JolliCredentialIdentity.metadata(state.credential?.value)
  yield* logout(tx)
  if (!metadata) return
  yield* JolliToolActivityQueue.clearAccount(tx, JolliToolActivityQueue.accountKey(metadata)).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning(
        "Jolli: tool activity could not be cleared at sign-out",
        JolliToolActivityQueue.errorCategory(cause),
      ),
    ),
  )
})

const logout = Effect.fn("JolliCredentialPolicy.logout")(function* (tx: CredentialPolicy.Transaction) {
  const state = yield* JolliCredentialMirror.read(tx).pipe(storage)
  if (state.status !== "ready") {
    if (
      state.native.length === 0 &&
      state.rows.length === 0 &&
      state.states.every((row) => row.active_credential_id === null) &&
      !state.databaseCache
    )
      return
    return yield* new CredentialPolicy.MigrationRequiredError({
      integrationID: JolliCredentialIdentity.integrationID,
      message: `Existing Jolli account data must be backed up before signing out. Run \`${Brand.bin} auth login jolli\` in a terminal to confirm the backup first.`,
    })
  }
  yield* JolliCredentialMirror.forgetNative(tx).pipe(storage)
  yield* JolliCredentialMirror.write(
    tx,
    { version: 1, generation: randomUUID() },
    undefined,
    JolliCredentialMirror.managed(state),
  ).pipe(storage)
})

/** A rejected refresh only signs out the exact identity that sent it. */
export const invalidate = Effect.fn("JolliCredentialPolicy.invalidate")(function* (
  tx: CredentialPolicy.Transaction,
  expected: { generation: string; credentialID: Credential.ID; access: string; refresh: string },
) {
  const state = yield* JolliCredentialMirror.read(tx)
  if (
    !JolliCredentialMirror.usable(state) ||
    state.takeover?.generation !== expected.generation ||
    state.credential?.id !== expected.credentialID ||
    state.credential.value.type !== "oauth" ||
    state.credential.value.access !== expected.access ||
    state.credential.value.refresh !== expected.refresh
  )
    return false
  yield* logout(tx)
  return true
}, storage)
