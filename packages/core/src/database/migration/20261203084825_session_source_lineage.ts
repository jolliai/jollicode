import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261203084825_session_source_lineage",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(
        `ALTER TABLE \`session_v2\` ADD \`source_session_id\` text REFERENCES session_v2(id) ON DELETE SET NULL;`,
      )
      yield* tx.run(`CREATE INDEX \`session_v2_source_idx\` ON \`session_v2\` (\`source_session_id\`);`)
    })
  },
}

export default migration
