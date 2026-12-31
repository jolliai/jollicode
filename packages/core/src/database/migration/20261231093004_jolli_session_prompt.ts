import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261231093004_jolli_session_prompt",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`jolli_session_prompt\` (
          \`session_id\` text NOT NULL,
          \`message_id\` text NOT NULL,
          \`attempt_id\` text NOT NULL,
          \`hash\` text NOT NULL,
          \`confirmed\` integer DEFAULT false NOT NULL,
          \`incomplete\` integer DEFAULT false NOT NULL,
          CONSTRAINT \`jolli_session_prompt_pk\` PRIMARY KEY(\`message_id\`, \`attempt_id\`, \`hash\`),
          CONSTRAINT \`fk_jolli_session_prompt_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(
        `CREATE INDEX \`jolli_session_prompt_session_message_idx\` ON \`jolli_session_prompt\` (\`session_id\`,\`message_id\`,\`confirmed\`);`,
      )
    })
  },
}

export default migration
