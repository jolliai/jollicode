import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261207084059_jolli_session_course_idx",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(
        `CREATE INDEX \`session_v2_jolli_course_idx\` ON \`session_v2\` (json_extract("metadata", '$.jolli.courseId'),\`time_updated\`,\`id\`) WHERE "session_v2"."parent_id" is null and json_extract("session_v2"."metadata", '$.jolli.courseId') is not null;`,
      )
    })
  },
}

export default migration
