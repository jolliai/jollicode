import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261203061754_session_admission_origin",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`jolli_session_egress\` (
          \`session_id\` text PRIMARY KEY,
          \`first\` integer NOT NULL,
          \`seen\` integer DEFAULT 0 NOT NULL,
          \`closed\` integer DEFAULT 0 NOT NULL,
          CONSTRAINT \`fk_jolli_session_egress_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_admission\` (
          \`sequence\` integer PRIMARY KEY AUTOINCREMENT,
          \`message_id\` text NOT NULL,
          \`session_id\` text NOT NULL,
          \`origin\` text NOT NULL
        );
      `)
      yield* tx.run(
        `ALTER TABLE \`session_inbox\` ADD \`admission_seq\` integer REFERENCES session_admission(sequence);`,
      )
      yield* tx.run(
        `ALTER TABLE \`session_message\` ADD \`admission_seq\` integer REFERENCES session_admission(sequence);`,
      )
      yield* tx.run(
        `CREATE INDEX \`session_admission_message_session_idx\` ON \`session_admission\` (\`message_id\`,\`session_id\`);`,
      )
    })
  },
}

export default migration
