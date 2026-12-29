import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261229033719_project_trust",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE IF NOT EXISTS \`project_trust\` (
          \`root\` text NOT NULL,
          \`fingerprint\` text NOT NULL,
          \`decision\` text NOT NULL,
          \`time_created\` integer NOT NULL,
          CONSTRAINT \`project_trust_pk\` PRIMARY KEY(\`root\`, \`fingerprint\`)
        );
      `)
    })
  },
}

export default migration
