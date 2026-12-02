import { sql } from "drizzle-orm"
import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261202094440_jolli_legacy_storage",
  up(tx) {
    return Effect.gen(function* () {
      if (yield* inspectLegacyJolliTables(tx)) {
        yield* tx.run(sql`DROP TABLE ${sql.identifier(cacheLayout.name)}`)
      }
      yield* tx.run(`
        CREATE TABLE IF NOT EXISTS \`jolli_credential_state\` (
          \`id\` integer PRIMARY KEY,
          \`active_credential_id\` text,
          CONSTRAINT \`fk_jolli_credential_state_active_credential_id_jolli_credential_id_fk\` FOREIGN KEY (\`active_credential_id\`) REFERENCES \`jolli_credential\`(\`id\`) ON DELETE SET NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE IF NOT EXISTS \`jolli_credential\` (
          \`id\` text PRIMARY KEY,
          \`subject\` text,
          \`email\` text,
          \`base_url\` text,
          \`access_token\` text NOT NULL,
          \`refresh_token\` text,
          \`token_expiry\` integer,
          \`cache_key\` text NOT NULL,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE IF NOT EXISTS \`jolli_group_chat_cache\` (
          \`account_id\` text NOT NULL,
          \`chat_id\` text NOT NULL,
          \`course_id\` text NOT NULL,
          \`payload\` text NOT NULL,
          \`validated_at\` integer NOT NULL,
          \`accessed_at\` integer NOT NULL,
          \`confirmed\` integer NOT NULL,
          \`truncated\` integer NOT NULL,
          CONSTRAINT \`jolli_group_chat_cache_pk\` PRIMARY KEY(\`account_id\`, \`chat_id\`)
        );
      `)
    })
  },
}

export default migration

type Reader = Pick<Parameters<DatabaseMigration.Migration["up"]>[0], "all">
type Column = readonly [name: string, type: string, notNull: number, primaryKey: number]

interface TableLayout {
  name: string
  columns: readonly Column[]
  indexKey: readonly string[]
}

const credentialLayouts = [
  {
    name: "jolli_credential",
    columns: [
      ["id", "TEXT", 0, 1],
      ["subject", "TEXT", 0, 0],
      ["email", "TEXT", 0, 0],
      ["base_url", "TEXT", 0, 0],
      ["access_token", "TEXT", 1, 0],
      ["refresh_token", "TEXT", 0, 0],
      ["token_expiry", "INTEGER", 0, 0],
      ["cache_key", "TEXT", 1, 0],
      ["time_created", "INTEGER", 1, 0],
      ["time_updated", "INTEGER", 1, 0],
    ],
    indexKey: ["id"],
  },
  {
    name: "jolli_credential_state",
    columns: [
      ["id", "INTEGER", 0, 1],
      ["active_credential_id", "TEXT", 0, 0],
    ],
    indexKey: [],
  },
] satisfies TableLayout[]

const cacheLayout = {
  name: "jolli_group_chat_cache",
  columns: [
    ["account_id", "TEXT", 1, 1],
    ["chat_id", "TEXT", 1, 2],
    ["course_id", "TEXT", 1, 0],
    ["payload", "TEXT", 1, 0],
    ["validated_at", "INTEGER", 1, 0],
    ["accessed_at", "INTEGER", 1, 0],
    ["confirmed", "INTEGER", 1, 0],
    ["truncated", "INTEGER", 1, 0],
  ],
  indexKey: ["account_id", "chat_id"],
} satisfies TableLayout

/** Check that the legacy schema can be adopted and report whether the offline cache needs rebuilding. */
export function inspectLegacyJolliTables(db: Reader) {
  return Effect.gen(function* () {
    const objects = yield* db.all<{ name: string; type: string }>(sql`
      SELECT lower(name) AS name, type FROM sqlite_master
      WHERE type IN ('table', 'view', 'index') AND name COLLATE NOCASE IN (
        ${sql.join(
          [...credentialLayouts, cacheLayout].map((table) => sql`${table.name}`),
          sql`, `,
        )}
      )
    `)
    for (const layout of credentialLayouts) {
      const object = objects.find((object) => object.name === layout.name)
      if (!object) continue
      const mismatch = object.type === "table" ? yield* tableMismatch(db, layout) : "expected a table"
      if (mismatch)
        return yield* Effect.fail(
          new Error(
            `Cannot adopt ${layout.name}: ${mismatch}. Close Jolli Code and back up its data directory. Contact support with this error and the Jolli Code version that last opened the database.`,
          ),
        )
    }

    const cached = objects.find((object) => object.name === cacheLayout.name)
    if (!cached) return false
    if (cached.type !== "table")
      return yield* Effect.fail(new Error(`Cannot adopt ${cacheLayout.name}: expected a table`))
    if (!(yield* tableMismatch(db, cacheLayout))) return false
    // DROP TABLE can cascade through references even when the replaced table only stores cached rows.
    const references = yield* db.all<{ name: string }>(sql`
      SELECT schema.name FROM sqlite_master AS schema, pragma_foreign_key_list(schema.name) AS relation
      WHERE schema.type = 'table' AND schema.name COLLATE NOCASE <> ${cacheLayout.name}
        AND relation."table" COLLATE NOCASE = ${cacheLayout.name}
      LIMIT 1
    `)
    if (references.length > 0) {
      return yield* Effect.fail(new Error(`Cannot rebuild ${cacheLayout.name}: referenced by ${references[0].name}`))
    }
    return true
  })
}

function tableMismatch(db: Reader, layout: TableLayout) {
  return Effect.gen(function* () {
    const columns = yield* db.all<{
      name: string
      type: string
      notnull: number
      pk: number
      dflt_value: string | null
    }>(sql`PRAGMA table_info(${sql.identifier(layout.name)})`)
    if (
      columns.length !== layout.columns.length ||
      layout.columns.some(
        ([name, type, notNull, primaryKey]) =>
          !columns.some(
            (column) =>
              column.name === name &&
              column.type.toUpperCase() === type &&
              column.notnull === notNull &&
              column.pk === primaryKey,
          ),
      )
    )
      return "incompatible columns or primary key"
    if (columns.some((column) => column.dflt_value !== null)) return "incompatible column defaults"

    const indexes = yield* db.all<{
      name: string
      origin: string
      unique: number
      partial: number
    }>(sql`PRAGMA index_list(${sql.identifier(layout.name)})`)
    const unique = indexes.filter((index) => index.unique === 1)
    if (unique.length !== Number(layout.indexKey.length > 0)) {
      return "incompatible unique indexes"
    }
    const index = unique[0]
    if (index) {
      const keys = yield* db.all<{ name: string }>(sql`PRAGMA index_info(${sql.identifier(index.name)})`)
      if (
        index.origin !== "pk" ||
        index.partial !== 0 ||
        keys.length !== layout.indexKey.length ||
        keys.some((key, i) => key.name !== layout.indexKey[i])
      ) {
        return "incompatible primary index"
      }
    }

    const foreign = yield* db.all<{
      table: string
      from: string
      to: string
      on_delete: string
      on_update: string
    }>(sql`PRAGMA foreign_key_list(${sql.identifier(layout.name)})`)
    const relation = foreign[0]
    const supported =
      layout.name === "jolli_credential_state"
        ? foreign.length === 1 &&
          relation.table === "jolli_credential" &&
          relation.from === "active_credential_id" &&
          relation.to === "id" &&
          relation.on_delete === "SET NULL" &&
          relation.on_update === "NO ACTION"
        : foreign.length === 0
    if (!supported) return "incompatible foreign keys"
  })
}
