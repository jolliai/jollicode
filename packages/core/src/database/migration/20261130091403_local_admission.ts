import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261130091403_local_admission",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`session_egress\` (
          \`session_id\` text PRIMARY KEY,
          \`first\` integer,
          \`seen\` integer DEFAULT 0 NOT NULL,
          \`closed\` integer DEFAULT -1 NOT NULL,
          CONSTRAINT \`fk_session_egress_session_id_session_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`student_admission\` (
          \`seq\` integer PRIMARY KEY AUTOINCREMENT,
          \`message_id\` text NOT NULL UNIQUE,
          \`origin_id\` text NOT NULL,
          CONSTRAINT \`fk_student_admission_message_id_message_id_fk\` FOREIGN KEY (\`message_id\`) REFERENCES \`message\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`ALTER TABLE \`message\` ADD \`pending_command_event\` text;`)
      yield* tx.run(`ALTER TABLE \`message\` ADD \`student_admission\` integer;`)
    })
  },
} satisfies DatabaseMigration.Migration
