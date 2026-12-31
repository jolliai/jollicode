import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261231111436_jolli_session_reverted",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`jolli_session_reverted\` (
          \`id\` text PRIMARY KEY,
          \`session_id\` text NOT NULL,
          \`evidence\` text NOT NULL,
          CONSTRAINT \`fk_jolli_session_reverted_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(
        `CREATE INDEX \`jolli_session_reverted_session_idx\` ON \`jolli_session_reverted\` (\`session_id\`);`,
      )
    })
  },
}

export default migration
