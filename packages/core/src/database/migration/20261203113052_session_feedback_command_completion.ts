import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261203113052_session_feedback_command_completion",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE \`session_admission\` ADD \`command\` text;`)
      yield* tx.run(`
        CREATE TABLE \`session_command\` (
          \`message_id\` text PRIMARY KEY,
          \`session_id\` text NOT NULL,
          \`name\` text NOT NULL,
          \`admission_seq\` integer,
          \`dispatched\` integer DEFAULT false NOT NULL,
          \`completed_message_id\` text,
          \`abandoned\` integer DEFAULT false NOT NULL,
          CONSTRAINT \`fk_session_command_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE,
          CONSTRAINT \`fk_session_command_admission_seq_session_admission_sequence_fk\` FOREIGN KEY (\`admission_seq\`) REFERENCES \`session_admission\`(\`sequence\`)
        );
      `)
      yield* tx.run(`CREATE INDEX \`session_command_session_idx\` ON \`session_command\` (\`session_id\`);`)
      yield* tx.run(`
        CREATE TABLE \`session_tool_feedback\` (
          \`message_id\` text NOT NULL,
          \`call_id\` text NOT NULL,
          \`proof\` text NOT NULL,
          CONSTRAINT \`session_tool_feedback_pk\` PRIMARY KEY(\`message_id\`, \`call_id\`),
          CONSTRAINT \`fk_session_tool_feedback_message_id_session_message_id_fk\` FOREIGN KEY (\`message_id\`) REFERENCES \`session_message\`(\`id\`) ON DELETE CASCADE
        );
      `)
    })
  },
}

export default migration
