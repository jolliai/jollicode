export * as JolliCredentialMigration from "./credential-migration.js"

import { randomUUID } from "node:crypto"
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { eq, ne, sql } from "drizzle-orm"
import { Clock, Effect, Semaphore } from "effect"
import { Credential } from "@opencode/schema/credential"
import type { Global } from "@opencode/util/global"
import { Hash } from "@opencode/util/hash"
import type { CredentialPolicy } from "../../credential-policy.js"
import type { Database } from "../../database/database.js"
import { CredentialTable } from "../../credential/sql.js"
import { JolliCredentialIdentity } from "./credential-identity.js"
import { JolliCredentialMirror } from "./credential-mirror.js"
import { JolliCredentialTable, JolliGroupChatCacheTable } from "./sql.js"
import { authOrigin } from "./environment.js"

/** A live legacy heartbeat is a refusal signal, never proof of cross-version exclusion. */
export const assertInactive = Effect.fn("JolliCredentialMigration.assertInactive")(function* (
  database: Database.Interface,
  global: Global.Interface,
) {
  const rows = yield* database.db
    .select({ id: JolliCredentialTable.id })
    .from(JolliCredentialTable)
    .all()
    .pipe(Effect.mapError(() => new Error("Unable to inspect the previous Jolli account.")))
  const now = yield* Clock.currentTimeMillis
  const locks = yield* Effect.tryPromise({
    try: () =>
      Promise.all(
        rows.map((row) =>
          stat(path.join(global.state, "locks", `${Hash.fast(`jolli-refresh:${row.id}`)}.lock`, "heartbeat"))
            .then((info) => info.mtimeMs)
            .catch((error: NodeJS.ErrnoException) => {
              if (error.code === "ENOENT") return undefined
              throw error
            }),
        ),
      ),
    catch: () => new Error("Unable to inspect the previous Jolli process state."),
  })
  if (locks.some((time) => time !== undefined && time > now - 60_000))
    return yield* Effect.fail(new Error("An older Jolli process is refreshing credentials. Stop it before continuing."))
})

export function make(
  database: Database.Interface,
  global: Global.Interface,
  check: CredentialPolicy.Adapter["check"],
): Pick<CredentialPolicy.Adapter, "preflight" | "initialize"> {
  const challenges = new Map<string, { hash: string; binding: string; expires: number; backupPath: string }>()
  const serial = Semaphore.makeUnsafe(1)
  let backup: { binding: string; hash: string; path: string } | undefined
  const inspect = Effect.fn("JolliCredentialMigration.inspect")(function* (
    challenge: { hash: string; binding: string } | undefined,
  ) {
    const now = yield* Clock.currentTimeMillis
    // Read outside the transaction; an unreadable directory only matters before the takeover, when the files
    // could be legacy account data.
    const files = yield* Effect.promise(() =>
      readdir(global.cache).catch((error: NodeJS.ErrnoException) =>
        error.code === "ENOENT" ? ([] as string[]) : undefined,
      ),
    )
    return yield* database.db
      .transaction((tx) =>
        Effect.gen(function* () {
          const state = yield* JolliCredentialMirror.read(tx)
          if (state.status === "ready") {
            yield* check(tx)
            return undefined
          }
          if (!files) return yield* Effect.fail(new Error("Unable to inspect the previous Jolli account cache."))
          const hasStoredData =
            state.native.length > 0 ||
            state.status === "invalid" ||
            state.rows.length > 0 ||
            state.states.some((row) => row.active_credential_id !== null) ||
            state.databaseCache ||
            files.some((file) => file.startsWith("jolli-catalog-"))
          if (!hasStoredData || challenge) {
            if (challenge && (challenge.hash !== state.hash || challenge.binding !== state.binding))
              return yield* Effect.fail(new Error("Jolli account data changed. Start sign-in again before confirming."))
            if (state.status === "invalid") {
              // A damaged marker needs the same backup/confirmation as any other legacy data.
              // Repair it without silently reviving either stored identity.
              yield* tx
                .delete(CredentialTable)
                .where(eq(CredentialTable.integration_id, JolliCredentialIdentity.integrationID))
                .run()
              yield* JolliCredentialMirror.writeState(tx, { version: 1, generation: randomUUID() }, state.hash)
              return undefined
            }
            const value =
              state.credential?.value.type === "oauth"
                ? state.credential.value
                : !state.credential && state.active
                  ? JolliCredentialIdentity.fromLegacy(state.active, authOrigin(process.env), now)
                  : undefined
            yield* tx
              .delete(CredentialTable)
              .where(eq(CredentialTable.integration_id, JolliCredentialIdentity.integrationID))
              .run()
            if (value) {
              yield* tx
                .insert(CredentialTable)
                .values({
                  id: state.credential?.id ?? Credential.ID.create(),
                  integration_id: JolliCredentialIdentity.integrationID,
                  label: state.credential?.label ?? JolliCredentialIdentity.metadata(value)?.email ?? "Jolli",
                  value,
                  active: true,
                })
                .run()
            }
            yield* tx
              .delete(JolliGroupChatCacheTable)
              .where(
                value
                  ? ne(
                      JolliGroupChatCacheTable.account_id,
                      JolliCredentialIdentity.metadata(value)?.cacheIdentity ?? "",
                    )
                  : undefined,
              )
              .run()
            // Before the takeover this host manages no legacy account, so only the imported one is replaced.
            yield* JolliCredentialMirror.write(tx, { version: 1, generation: randomUUID() }, value)
            return undefined
          }
          return state
        }),
      )
      .pipe(Effect.mapError(() => new Error("Unable to initialize Jolli credentials. Start sign-in again.")))
  })
  return {
    // Every login entry starts here, so a new database never needs the CLI-only preflight round trip.
    // Existing account data is left untouched for preflight's backup and confirmation.
    initialize: serial.withPermit(inspect(undefined).pipe(Effect.asVoid)),
    preflight: Effect.fn("JolliCredentialMigration.preflight")(
      function* (confirmation) {
        const now = yield* Clock.currentTimeMillis
        Array.from(challenges)
          .filter(([, value]) => value.expires <= now)
          .forEach(([key]) => challenges.delete(key))
        const challenge = confirmation ? challenges.get(confirmation) : undefined
        if (confirmation && !challenge)
          return yield* Effect.fail(new Error("Login confirmation expired. Start sign-in again."))
        yield* assertInactive(database, global)
        const state = yield* inspect(challenge)
        if (!state) {
          if (confirmation) challenges.delete(confirmation)
          return { status: "ready" as const }
        }

        const reusable = backup?.binding === state.binding && backup.hash === state.hash ? backup.path : undefined
        // Only as long as a challenge lives: the prompt promises the state just before sign-in, so an older copy
        // would lose every Session written since.
        const backupPath =
          reusable &&
          (yield* Effect.promise(() =>
            stat(reusable).then(
              (info) => info.isFile() && info.mtimeMs > now - 300_000,
              () => false,
            ),
          ))
            ? reusable
            : path.join(global.data, "backups", `jolli-before-login-${randomUUID()}.db`)
        if (backupPath !== reusable) {
          yield* Effect.tryPromise({
            try: async () => {
              await mkdir(path.dirname(backupPath), { recursive: true, mode: 0o700 })
              await writeFile(backupPath, "", { flag: "wx", mode: 0o600 })
            },
            catch: () => new Error("Unable to create the Jolli credential backup."),
          })
          // Reuse while the account data it protects is unchanged: the binding covers the native credentials and
          // takeover markers, the hash every legacy row. Unrelated writes, such as Sessions, keep it for a few
          // minutes, so retrying an unconfirmed login does not copy the whole database each time. Keep the
          // successful checkpoint after confirmation or cancellation so rollback remains possible.
          yield* database.db.run(sql`VACUUM main INTO ${backupPath}`).pipe(
            Effect.mapError(() => new Error("Unable to create a consistent Jolli credential backup.")),
            Effect.onError(() => Effect.promise(() => rm(backupPath, { force: true }).catch(() => {}))),
          )
          backup = { binding: state.binding, hash: state.hash, path: backupPath }
        }
        const id = randomUUID()
        challenges.set(id, { hash: state.hash, binding: state.binding, expires: now + 300_000, backupPath })
        return {
          status: "confirmation-required" as const,
          challenge: id,
          backupPath,
          message:
            "Stop the older Jolli CLI, Desktop, sidecar and automatic restart tasks, then confirm this backup to continue. Other old accounts stay in the rollback mirror; restore this backup to return to the exact state before sign-in.",
        }
      },
      (effect) => serial.withPermit(effect),
    ),
  }
}
