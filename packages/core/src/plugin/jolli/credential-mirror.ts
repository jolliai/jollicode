export * as JolliCredentialMirror from "./credential-mirror.js"

import { randomUUID } from "node:crypto"
import { asc, eq, inArray } from "drizzle-orm"
import { Effect, Option, Schema } from "effect"
import { Credential } from "@opencode/schema/credential"
import { Hash } from "@opencode/util/hash"
import type { CredentialPolicy } from "../../credential-policy.js"
import { CredentialTable } from "../../credential/sql.js"
import { KVTable } from "../../kv/sql.js"
import { JolliCredentialStateTable, JolliCredentialTable, JolliGroupChatCacheTable } from "./sql.js"
import { JolliCredentialIdentity } from "./credential-identity.js"

export const TAKEOVER_KEY = "jolli.credential.takeover.v1"
export const MIRROR_KEY = "jolli.credential.mirror.v1"

export const Takeover = Schema.Struct({
  version: Schema.Literal(1),
  generation: Schema.NonEmptyString,
  attemptID: Schema.optionalKey(Schema.String),
})
export type Takeover = typeof Takeover.Type
const decodeTakeover = Schema.decodeUnknownOption(Takeover)
const decodeBaseline = Schema.decodeUnknownOption(Schema.Struct({ version: Schema.Literal(1), hash: Schema.String }))
const decodeCredential = Schema.decodeUnknownOption(Credential.Value)

export const generation = (tx: CredentialPolicy.Transaction) =>
  tx
    .select({ value: KVTable.value })
    .from(KVTable)
    .where(eq(KVTable.key, TAKEOVER_KEY))
    .get()
    .pipe(Effect.map((row) => Option.getOrUndefined(decodeTakeover(row?.value))?.generation))

export const read = Effect.fn("JolliCredentialMirror.read")(function* (tx: CredentialPolicy.Transaction) {
  const rows = yield* tx.select().from(JolliCredentialTable).orderBy(asc(JolliCredentialTable.id)).all()
  const states = yield* tx.select().from(JolliCredentialStateTable).orderBy(asc(JolliCredentialStateTable.id)).all()
  const keys = yield* tx
    .select()
    .from(KVTable)
    .where(inArray(KVTable.key, [TAKEOVER_KEY, MIRROR_KEY]))
    .all()
  const native = yield* tx
    .select()
    .from(CredentialTable)
    .where(eq(CredentialTable.integration_id, JolliCredentialIdentity.integrationID))
    .all()
  const takeover = Option.getOrUndefined(decodeTakeover(keys.find((row) => row.key === TAKEOVER_KEY)?.value))
  const baseline = Option.getOrUndefined(decodeBaseline(keys.find((row) => row.key === MIRROR_KEY)?.value))
  const hash = Hash.sha256(
    JSON.stringify([
      1,
      rows.map((row) => [
        row.id,
        row.subject,
        row.email,
        row.base_url,
        row.access_token,
        row.refresh_token,
        row.token_expiry,
        row.cache_key,
        row.time_created,
        row.time_updated,
      ]),
      states.map((row) => [row.id, row.active_credential_id]),
    ]),
  )
  const value = native.length === 1 ? Option.getOrUndefined(decodeCredential(native[0].value)) : undefined
  const credential: CredentialPolicy.Record | undefined =
    value?.type === "oauth" &&
    value.methodID === JolliCredentialIdentity.methodID &&
    JolliCredentialIdentity.metadata(value)
      ? {
          id: native[0].id,
          integrationID: JolliCredentialIdentity.integrationID,
          label: native[0].label,
          value,
        }
      : undefined
  return {
    rows,
    states,
    native,
    credential,
    hash,
    takeover,
    baseline,
    status: keys.length === 0 ? ("missing" as const) : takeover && baseline ? ("ready" as const) : ("invalid" as const),
    active: rows.find((row) => row.id === states.find((row) => row.id === 1)?.active_credential_id),
    binding: Hash.sha256(JSON.stringify([keys, native])),
    databaseCache: !!(yield* tx
      .select({ account: JolliGroupChatCacheTable.account_id })
      .from(JolliGroupChatCacheTable)
      .limit(1)
      .get()),
  }
})

export type State = Effect.Success<ReturnType<typeof read>>

/** The legacy accounts this host manages: those its native credentials hold. */
export function managed(state: State) {
  return state.native.flatMap((row) => {
    const metadata = JolliCredentialIdentity.metadata(row.value)
    return metadata ? [metadata.legacyID] : []
  })
}

export function usable(state: State) {
  return (
    state.status === "ready" &&
    state.hash === state.baseline?.hash &&
    state.native.length <= 1 &&
    (state.native.length === 0 || !!state.credential)
  )
}

/** Call inside one read transaction so a normal refresh cannot split the native and mirror reads. */
export const readSnapshot = Effect.fn("JolliCredentialMirror.readSnapshot")(function* (
  tx: CredentialPolicy.Transaction,
) {
  const state = yield* read(tx)
  return {
    readable: usable(state),
    generation: state.takeover?.generation,
    credential: usable(state) ? state.credential : undefined,
  }
})

export const writeState = Effect.fn("JolliCredentialMirror.writeState")(function* (
  tx: CredentialPolicy.Transaction,
  takeover: Takeover,
  hash: string,
) {
  yield* tx
    .insert(KVTable)
    .values({ key: TAKEOVER_KEY, value: takeover })
    .onConflictDoUpdate({ target: KVTable.key, set: { value: takeover } })
    .run()
  yield* tx
    .insert(KVTable)
    .values({ key: MIRROR_KEY, value: { version: 1, hash } })
    .onConflictDoUpdate({ target: KVTable.key, set: { value: { version: 1, hash } } })
    .run()
})

/**
 * Replaces only the legacy rows this host manages: `retired`, the accounts its native credentials held when the
 * operation began, and the account it writes now. Every other legacy account stays for an older client after a
 * rollback, including one that client selected meanwhile, since its active pointer is not this host's to follow.
 */
export const write = Effect.fn("JolliCredentialMirror.write")(function* (
  tx: CredentialPolicy.Transaction,
  takeover: Takeover,
  value?: Credential.OAuth,
  retired: readonly string[] = [],
) {
  const previous = yield* tx.select().from(JolliCredentialTable).all()
  const metadata = JolliCredentialIdentity.metadata(value)
  const replaced = [...retired, ...(metadata ? [metadata.legacyID] : [])]
  yield* tx.delete(JolliCredentialStateTable).run()
  yield* tx.delete(JolliCredentialTable).where(inArray(JolliCredentialTable.id, replaced)).run()
  if (value && metadata) {
    yield* tx
      .insert(JolliCredentialTable)
      .values({
        id: metadata.legacyID,
        subject: metadata.subject ?? null,
        email: metadata.email ?? null,
        base_url: metadata.tenant ?? null,
        access_token: value.access,
        refresh_token: value.refresh || null,
        token_expiry: value.expires || null,
        cache_key: metadata.cacheIdentity,
        time_created: previous.find((row) => row.id === metadata.legacyID)?.time_created ?? Date.now(),
        time_updated: Date.now(),
      })
      .run()
  }
  yield* tx
    .insert(JolliCredentialStateTable)
    .values({ id: 1, active_credential_id: metadata?.legacyID ?? null })
    .run()
  yield* writeState(tx, takeover, (yield* read(tx)).hash)
})

export const forgetNative = Effect.fn("JolliCredentialMirror.forgetNative")(function* (
  tx: CredentialPolicy.Transaction,
) {
  yield* tx
    .delete(CredentialTable)
    .where(eq(CredentialTable.integration_id, JolliCredentialIdentity.integrationID))
    .run()
  yield* tx.delete(JolliGroupChatCacheTable).run()
})

export const invalidate = Effect.fn("JolliCredentialMirror.invalidate")(function* (
  tx: CredentialPolicy.Transaction,
  state: State,
) {
  yield* forgetNative(tx)
  yield* writeState(tx, { version: 1, generation: randomUUID() }, state.hash)
})
