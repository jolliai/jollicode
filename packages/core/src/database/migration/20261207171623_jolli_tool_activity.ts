import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261207171623_jolli_tool_activity",
  up(tx) {
    return Effect.gen(function* () {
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
          \`claimed_until\` integer DEFAULT 0 NOT NULL
        );
      `)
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
      yield* tx.run(`
        CREATE TABLE \`jolli_tool_activity_session\` (
          \`session_id\` text PRIMARY KEY,
          \`known_at\` integer NOT NULL
        );
      `)
      yield* tx.run(
        `CREATE INDEX \`jolli_tool_activity_event_account_scope_idx\` ON \`jolli_tool_activity_event\` (\`account\`,\`scope\`,\`id\`);`,
      )
    })
  },
} satisfies DatabaseMigration.Migration
