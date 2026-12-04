export * as JolliCredentialMigration from "./credential-migration.js"

import { randomUUID } from "node:crypto"
import { link, mkdir, readdir, rm, stat, writeFile } from "node:fs/promises"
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

const MINUTE = 60_000
/** How long an unconfirmed backup is reused while the account data it protects is unchanged. */
const REUSE = 2 * MINUTE
const CHALLENGE = 5 * MINUTE
/** Longer than REUSE + CHALLENGE, so no confirmation still in progress can lose its backup. */
const STALE = 10 * MINUTE
const UNCONFIRMED = "jolli-before-login-"
const CHECKPOINT = "jolli-login-checkpoint-"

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
  let backup: { binding: string; hash: string; path: string; created: number } | undefined
  const inspect = Effect.fn("JolliCredentialMigration.inspect")(function* (
    challenge: { hash: string; binding: string } | undefined,
  ) {
    // Every login start passes here. A usable takeover needs no repair, so it is settled by a read without the cache
    // scan or the write lock the rest of this function takes.
    const settled = yield* database.db
      .transaction((tx) => JolliCredentialMirror.read(tx).pipe(Effect.map(JolliCredentialMirror.usable)), {
        behavior: "deferred",
      })
      .pipe(Effect.mapError(() => new Error("Unable to initialize Jolli credentials. Start sign-in again.")))
    if (settled) return undefined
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
          if (challenge) {
            // The confirmed backup is the takeover's rollback point. A second name marks it confirmed, and cleanup
            // keeps both names, so the path already shown to the user stays valid.
            const checkpoint = path.join(
              path.dirname(challenge.backupPath),
              path.basename(challenge.backupPath).replace(UNCONFIRMED, CHECKPOINT),
            )
            yield* Effect.promise(() =>
              link(challenge.backupPath, checkpoint).catch((error: NodeJS.ErrnoException) => {
                if (error.code !== "EEXIST") throw error
              }),
            ).pipe(
              Effect.catchDefect((defect) =>
                Effect.logWarning("Jolli login checkpoint was not protected from cleanup", { defect }),
              ),
            )
          }
          if (confirmation) challenges.delete(confirmation)
          return { status: "ready" as const }
        }

        // Reuse while the account data it protects is unchanged: the binding covers the native credentials and
        // takeover markers, the hash every legacy row. Unrelated writes, such as Sessions, are not in it, so it is
        // reused only briefly: with the challenge lifetime, a confirmed backup is at most REUSE + CHALLENGE old.
        const reusable =
          backup?.binding === state.binding && backup.hash === state.hash && now - backup.created < REUSE
            ? backup.path
            : undefined
        const backupPath =
          reusable &&
          (yield* Effect.promise(() =>
            stat(reusable).then(
              (info) => info.isFile(),
              () => false,
            ),
          ))
            ? reusable
            : path.join(global.data, "backups", `${UNCONFIRMED}${randomUUID()}.db`)
        if (backupPath !== reusable) {
          yield* Effect.tryPromise({
            try: async () => {
              await mkdir(path.dirname(backupPath), { recursive: true, mode: 0o700 })
              await writeFile(backupPath, "", { flag: "wx", mode: 0o600 })
            },
            catch: () => new Error("Unable to create the Jolli credential backup."),
          })
          yield* database.db.run(sql`VACUUM main INTO ${backupPath}`).pipe(
            Effect.mapError(() => new Error("Unable to create a consistent Jolli credential backup.")),
            Effect.onError(() => Effect.promise(() => rm(backupPath, { force: true }).catch(() => {}))),
          )
          backup = { binding: state.binding, hash: state.hash, path: backupPath, created: now }
          yield* removeUnconfirmed(backupPath)
        }
        const id = randomUUID()
        challenges.set(id, { hash: state.hash, binding: state.binding, expires: now + CHALLENGE, backupPath })
        return {
          status: "confirmation-required" as const,
          challenge: id,
          backupPath,
          message:
            "Stop the older Jolli CLI, Desktop, sidecar and automatic restart tasks, then confirm this backup to continue. Other old accounts stay in the rollback mirror; restoring this backup returns the database to the moment it was taken, so Sessions written after that are not in it.",
        }
      },
      (effect) => serial.withPermit(effect),
    ),
  }
}

/**
 * Unconfirmed backups are full plaintext copies of the database. Ages are compared on file times only, against the
 * backup just written, so this never mixes the filesystem clock with the Effect clock.
 */
const removeUnconfirmed = (current: string) =>
  Effect.promise(async () => {
    const directory = path.dirname(current)
    const written = (await stat(current)).mtimeMs
    const names = await readdir(directory)
    await Promise.all(
      names
        .filter((name) => name.startsWith(UNCONFIRMED) && name.endsWith(".db") && name !== path.basename(current))
        .map(async (name) => {
          const file = path.join(directory, name)
          const info = await stat(file)
          // A second link is the checkpoint of a confirmed takeover, whose first name the user was shown.
          if (info.nlink === 1 && info.mtimeMs < written - STALE) await rm(file, { force: true })
        }),
    )
  }).pipe(Effect.catchDefect((defect) => Effect.logWarning("Unable to remove old Jolli login backups", { defect })))
