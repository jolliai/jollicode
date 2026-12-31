export * as DatabaseMigration from "./migration.js"

import { sql } from "drizzle-orm"
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { supportsForeignKeyToggle } from "#sqlite"
import { EffectDrizzleSqlite } from "./drizzle.js"
import { migrations } from "./migration.gen.js"
import legacyCredentials from "./migration/20260805200742_import_legacy_credentials.js"
import jolliLegacyStorage, { inspectLegacyJolliTables } from "./migration/20261202094440_jolli_legacy_storage.js"
import jolliTrackedTriggers from "./migration/20261231151800_jolli_session_tracked_triggers.js"
import schema from "./schema.gen.js"
import { Global } from "@opencode/util/global"
import { StorageFailure } from "./storage-failure.js"

type Database = EffectDrizzleSqlite.EffectSQLiteDatabase & { readonly $client?: SqlClient.SqlClient }
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0]
const immediate = { behavior: "immediate" } as const

export type Migration = {
  id: string
  foreignKeys?: boolean
  up: (tx: Transaction) => Effect.Effect<void, unknown, Global.Service>
}

export function apply(db: Database, options = { legacyCredentials: true }) {
  return Effect.gen(function* () {
    // A current WAL database can serve reads while another connection is writing.
    const current = yield* db
      .transaction(
        (tx) =>
          Effect.gen(function* () {
            const tables = yield* applicationTables(tx)
            if (!hasSessionTable(tables) || !tables.has("migration")) return false
            const completed = yield* readMigrationIds(tx)
            return migrations.every((migration) => completed.has(migration.id))
          }),
        { behavior: "deferred" },
      )
      .pipe(Effect.retry(StorageFailure.startupRetry))
    if (current) return

    const started = Date.now()
    // Inspect the schema behind the write lock so no two bootstraps see the same empty snapshot.
    const completed = yield* db
      .transaction(
        (tx) =>
          Effect.gen(function* () {
            const tables = yield* applicationTables(tx)
            if (hasSessionTable(tables)) {
              const jolliStorageAdopted =
                tables.has("migration") &&
                (yield* tx.get(sql`SELECT id FROM migration WHERE id = ${jolliLegacyStorage.id}`))
              // Reject incompatible credentials before even creating or seeding the migration journal.
              if (!jolliStorageAdopted) yield* inspectLegacyJolliTables(tx)
              return yield* prepareJournal(tx, migrations)
            }
            if (tables.size > 0) return yield* Effect.die(new Error("Database is not empty and has no session table"))

            yield* Effect.logInfo("database schema bootstrap started", { migrations: migrations.length })
            yield* schema.up(tx)
            // The generated schema holds tables and indexes only.
            yield* jolliTrackedTriggers.up(tx)
            if (options.legacyCredentials) yield* legacyCredentials.up(tx)
            yield* tx.run(
              sql`CREATE TABLE ${sql.identifier("migration")} (id TEXT PRIMARY KEY, time_completed INTEGER NOT NULL)`,
            )
            yield* Effect.forEach(migrations, (migration) => recordMigration(tx, migration.id), { discard: true })
          }),
        immediate,
      )
      .pipe(Effect.retry(StorageFailure.startupRetry))

    if (completed) return yield* applyPending(db, migrations, completed)
    yield* Effect.logInfo("database schema bootstrap completed", {
      migrations: migrations.length,
      durationMs: Date.now() - started,
    })
  })
}

export function applyOnly(db: Database, input: Migration[]) {
  return Effect.gen(function* () {
    const completed = yield* db
      .transaction((tx) => prepareJournal(tx, input), immediate)
      .pipe(Effect.retry(StorageFailure.startupRetry))
    yield* applyPending(db, input, completed)
  })
}

function applicationTables(tx: Transaction) {
  // Embedders can own underscore-prefixed tables without affecting bootstrap.
  const tables = tx.all<{ name: string }>(sql`
    SELECT name FROM sqlite_master
    WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND substr(name, 1, 1) <> '_'
  `)
  return tables.pipe(Effect.map((rows) => new Set(rows.map((row) => row.name))))
}

function hasSessionTable(tables: ReadonlySet<string>) {
  return tables.has("session") || tables.has("session_v2")
}

function readMigrationIds(tx: Transaction) {
  return tx
    .all<{ id: string }>(sql`SELECT id FROM ${sql.identifier("migration")}`)
    .pipe(Effect.map((rows) => new Set(rows.map((row) => row.id))))
}

function prepareJournal(tx: Transaction, input: Migration[]) {
  return Effect.gen(function* () {
    yield* tx.run(
      sql`CREATE TABLE IF NOT EXISTS ${sql.identifier("migration")} (id TEXT PRIMARY KEY, time_completed INTEGER NOT NULL)`,
    )
    const readCompleted = readMigrationIds(tx)
    const completed = yield* readCompleted
    if (completed.size > 0) return completed
    // Seed both formats of the legacy journal atomically. A concurrent opener must not see
    // an incompletely seeded journal and replay migrations already recorded by Drizzle.
    if (!(yield* tx.get(sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'`)))
      return completed
    const named = (yield* tx.all<{ name: string }>(
      sql`SELECT name FROM pragma_table_info('__drizzle_migrations')`,
    )).some((column) => column.name === "name")

    if (named) {
      yield* tx.run(sql`
        INSERT OR IGNORE INTO ${sql.identifier("migration")} (id, time_completed)
        SELECT name, ${Date.now()}
        FROM ${sql.identifier("__drizzle_migrations")}
        WHERE name IS NOT NULL
      `)
      return yield* readCompleted
    }

    const entries = yield* tx.all<{ created_at: number; prefix: string | null }>(sql`
      SELECT created_at, strftime('%Y%m%d%H%M%S', created_at / 1000, 'unixepoch') AS prefix
      FROM ${sql.identifier("__drizzle_migrations")}
      WHERE created_at IS NOT NULL
    `)
    for (const entry of entries) {
      const migration = input.find((item) => item.id.startsWith(`${entry.prefix}_`))
      if (!migration)
        return yield* Effect.die(
          new Error(`Legacy migration timestamp ${entry.created_at} does not match any known migration`),
        )
      yield* tx.run(sql`
        INSERT OR IGNORE INTO ${sql.identifier("migration")} (id, time_completed)
        VALUES (${migration.id}, ${Date.now()})
      `)
    }
    return yield* readCompleted
  })
}

function recordMigration(tx: Transaction, id: string) {
  return tx.run(sql`INSERT INTO ${sql.identifier("migration")} (id, time_completed) VALUES (${id}, ${Date.now()})`)
}

function applyPending(db: Database, input: Migration[], completed: ReadonlySet<string>) {
  return Effect.gen(function* () {
    const toggleForeignKeys =
      supportsForeignKeyToggle &&
      !(db.$client !== undefined && EffectDrizzleSqlite.managesTransactionsNatively(db.$client))
    for (const migration of input) {
      if (completed.has(migration.id)) continue
      const started = Date.now()
      const apply = db.transaction(
        (tx) =>
          Effect.gen(function* () {
            // Another process may finish a migration while we wait for the write lock.
            if (yield* tx.get(sql`SELECT id FROM ${sql.identifier("migration")} WHERE id = ${migration.id}`))
              return false
            if (migration.foreignKeys === false && !toggleForeignKeys)
              yield* tx.run(sql`PRAGMA defer_foreign_keys = ON`)
            yield* Effect.logInfo("database migration started", { migration: migration.id })
            yield* migration.up(tx)
            yield* recordMigration(tx, migration.id)
            return true
          }),
        immediate,
      )
      const run =
        migration.foreignKeys === false && toggleForeignKeys
          ? Effect.acquireUseRelease(
              db.run(sql`PRAGMA foreign_keys = OFF`),
              () => apply,
              () => db.run(sql`PRAGMA foreign_keys = ON`).pipe(Effect.orDie),
            )
          : apply
      const applied = yield* run.pipe(
        Effect.retry(StorageFailure.startupRetry),
        Effect.tapError((error) =>
          Effect.logError("database migration failed", {
            migration: migration.id,
            durationMs: Date.now() - started,
            error,
          }),
        ),
      )
      if (applied)
        yield* Effect.logInfo("database migration completed", {
          migration: migration.id,
          durationMs: Date.now() - started,
        })
    }
  })
}
