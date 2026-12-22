import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261222060758_project_trust",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`project_trust\` (
          \`root\` text NOT NULL,
          \`fingerprint\` text NOT NULL,
          \`decision\` text NOT NULL,
          \`time_created\` integer NOT NULL,
          CONSTRAINT \`project_trust_pk\` PRIMARY KEY(\`root\`, \`fingerprint\`)
        );
      `)
    })
  },
} satisfies DatabaseMigration.Migration
