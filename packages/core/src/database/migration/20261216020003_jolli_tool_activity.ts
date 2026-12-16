import { sql } from "drizzle-orm"
import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

/**
 * THE SCHOOL ACTIVITY QUEUE, TAKEN OVER WHERE V1 LEFT IT.
 *
 * ⚠ A V1 DATABASE ALREADY HAS THESE TABLES, AND THEIR ROWS MATTER. v1 created them in this same file
 * (`20261207171623_jolli_tool_activity`), then added the clock columns (`20261212033507_jolli_tool_activity_clock`);
 * its journal records those ids, which this migration does not reuse, so an upgraded v1 database runs this one too.
 * A table that is there is checked and kept: its scope rows hold the notice version the student saw and its event rows
 * are reports not yet sent. One from before the clock migration gets the two clock columns, empty, which is how a v1
 * client read a row queued before them. A layout neither v1 version wrote stops the upgrade rather than being
 * replaced. A database with none of them (fresh, or upgraded by an earlier v2) gets them created.
 */
const migration: DatabaseMigration.Migration = {
  id: "20261216020003_jolli_tool_activity",
  up(tx) {
    return Effect.gen(function* () {
      const tables = new Set(
        (yield* tx.all<{ name: string }>(sql`
          SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (
            'jolli_tool_activity_event', 'jolli_tool_activity_scope', 'jolli_tool_activity_session'
          )
        `)).map((table) => table.name),
      )
      if (tables.has("jolli_tool_activity_event")) {
        const missing = yield* adopt(tx, eventLayout)
        if (missing.includes("clock_boot"))
          yield* tx.run(`ALTER TABLE \`jolli_tool_activity_event\` ADD \`clock_boot\` text;`)
        if (missing.includes("clock_base"))
          yield* tx.run(`ALTER TABLE \`jolli_tool_activity_event\` ADD \`clock_base\` integer;`)
      }
      if (!tables.has("jolli_tool_activity_event"))
        yield* tx.run(`
          CREATE TABLE \`jolli_tool_activity_event\` (
            \`id\` integer PRIMARY KEY AUTOINCREMENT,
            \`account\` text NOT NULL,
            \`scope\` text NOT NULL,
            \`org_tenant\` text,
            \`org_slug\` text,
            \`session_id\` text NOT NULL,
            \`execution_id\` text NOT NULL UNIQUE,
            \`since\` text NOT NULL,
            \`ended_at\` integer NOT NULL,
            \`bytes\` integer NOT NULL,
            \`payload\` text NOT NULL,
            \`claimed_until\` integer DEFAULT 0 NOT NULL,
            \`clock_boot\` text,
            \`clock_base\` integer
          );
        `)
      if (tables.has("jolli_tool_activity_scope")) yield* adopt(tx, scopeLayout)
      if (!tables.has("jolli_tool_activity_scope"))
        yield* tx.run(`
          CREATE TABLE \`jolli_tool_activity_scope\` (
            \`account\` text NOT NULL,
            \`scope\` text NOT NULL,
            \`enabled\` integer DEFAULT false NOT NULL,
            \`since\` text,
            \`confirmed_at\` integer,
            \`notice_version\` integer,
            \`dropped\` integer DEFAULT 0 NOT NULL,
            \`dropped_claimed\` integer DEFAULT 0 NOT NULL,
            \`dropped_claimed_until\` integer DEFAULT 0 NOT NULL,
            CONSTRAINT \`jolli_tool_activity_scope_pk\` PRIMARY KEY(\`account\`, \`scope\`)
          );
        `)
      if (tables.has("jolli_tool_activity_session")) yield* adopt(tx, sessionLayout)
      if (!tables.has("jolli_tool_activity_session"))
        yield* tx.run(`
          CREATE TABLE \`jolli_tool_activity_session\` (
            \`session_id\` text PRIMARY KEY,
            \`known_at\` integer NOT NULL
          );
        `)
      yield* tx.run(
        `CREATE INDEX IF NOT EXISTS \`jolli_tool_activity_event_account_scope_idx\` ON \`jolli_tool_activity_event\` (\`account\`,\`scope\`,\`id\`);`,
      )
    })
  },
}

export default migration

type Transaction = Parameters<DatabaseMigration.Migration["up"]>[0]
/** Name, declared type, NOT NULL, position in the primary key; `optional` columns are the clock columns v1 added later. */
type Column = readonly [name: string, type: string, notNull: number, primaryKey: number, optional?: true]

interface Layout {
  readonly name: string
  readonly columns: readonly Column[]
  /** A column that must carry its own unique index: the event's execution id, which `enqueue` deduplicates on. */
  readonly unique?: string
}

const eventLayout: Layout = {
  name: "jolli_tool_activity_event",
  columns: [
    ["id", "INTEGER", 0, 1],
    ["account", "TEXT", 1, 0],
    ["scope", "TEXT", 1, 0],
    ["org_tenant", "TEXT", 0, 0],
    ["org_slug", "TEXT", 0, 0],
    ["session_id", "TEXT", 1, 0],
    ["execution_id", "TEXT", 1, 0],
    ["since", "TEXT", 1, 0],
    ["ended_at", "INTEGER", 1, 0],
    ["bytes", "INTEGER", 1, 0],
    ["payload", "TEXT", 1, 0],
    ["claimed_until", "INTEGER", 1, 0],
    ["clock_boot", "TEXT", 0, 0, true],
    ["clock_base", "INTEGER", 0, 0, true],
  ],
  unique: "execution_id",
}

const scopeLayout: Layout = {
  name: "jolli_tool_activity_scope",
  columns: [
    ["account", "TEXT", 1, 1],
    ["scope", "TEXT", 1, 2],
    ["enabled", "INTEGER", 1, 0],
    ["since", "TEXT", 0, 0],
    ["confirmed_at", "INTEGER", 0, 0],
    ["notice_version", "INTEGER", 0, 0],
    ["dropped", "INTEGER", 1, 0],
    ["dropped_claimed", "INTEGER", 1, 0],
    ["dropped_claimed_until", "INTEGER", 1, 0],
  ],
}

const sessionLayout: Layout = {
  name: "jolli_tool_activity_session",
  columns: [
    ["session_id", "TEXT", 0, 1],
    ["known_at", "INTEGER", 1, 0],
  ],
}

/** Checks a table v1 wrote against its layout, and answers the optional columns it lacks. */
function adopt(tx: Transaction, layout: Layout) {
  return Effect.gen(function* () {
    const columns = yield* tx.all<{ name: string; type: string; notnull: number; pk: number }>(
      sql`PRAGMA table_info(${sql.identifier(layout.name)})`,
    )
    const matches = (column: Column) =>
      columns.some(
        (found) =>
          found.name === column[0] &&
          found.type.toUpperCase() === column[1] &&
          found.notnull === column[2] &&
          found.pk === column[3],
      )
    const missing = layout.columns.filter((column) => column[4] && !columns.some((found) => found.name === column[0]))
    const unknown = columns.filter((found) => !layout.columns.some((column) => column[0] === found.name))
    if (unknown.length > 0 || layout.columns.some((column) => !missing.includes(column) && !matches(column)))
      return yield* incompatible(layout.name, "incompatible columns or primary key")
    if (layout.unique && !(yield* uniquelyIndexed(tx, layout.name, layout.unique)))
      return yield* incompatible(layout.name, `no unique index on ${layout.unique}`)
    return missing.map((column) => column[0])
  })
}

function uniquelyIndexed(tx: Transaction, table: string, column: string) {
  return Effect.gen(function* () {
    const indexes = yield* tx.all<{ name: string; unique: number; partial: number }>(
      sql`PRAGMA index_list(${sql.identifier(table)})`,
    )
    const keys = yield* Effect.forEach(
      indexes.filter((index) => index.unique === 1 && index.partial === 0),
      (index) => tx.all<{ name: string }>(sql`PRAGMA index_info(${sql.identifier(index.name)})`),
    )
    return keys.some((key) => key.length === 1 && key[0].name === column)
  })
}

function incompatible(table: string, reason: string) {
  return Effect.fail(
    new Error(
      `Cannot adopt ${table}: ${reason}. Close Jolli Code and back up its data directory. Contact support with this error and the Jolli Code version that last opened the database.`,
    ),
  )
}
