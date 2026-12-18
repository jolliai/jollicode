import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261215021659_jolli_revert_sync",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`jolli_revert_ack\` (
          \`session_id\` text NOT NULL,
          \`revision\` text NOT NULL,
          CONSTRAINT \`jolli_revert_ack_pk\` PRIMARY KEY(\`session_id\`, \`revision\`),
          CONSTRAINT \`fk_jolli_revert_ack_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`jolli_revert_pending\` (
          \`session_id\` text NOT NULL,
          \`revision\` text NOT NULL,
          \`seq\` integer NOT NULL,
          \`anchors\` text NOT NULL,
          CONSTRAINT \`jolli_revert_pending_pk\` PRIMARY KEY(\`session_id\`, \`revision\`),
          CONSTRAINT \`fk_jolli_revert_pending_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`jolli_revert_staged\` (
          \`session_id\` text PRIMARY KEY,
          \`boundary\` text NOT NULL,
          \`anchors\` text NOT NULL,
          CONSTRAINT \`fk_jolli_revert_staged_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
    })
  },
}

export default migration
