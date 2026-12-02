import { sql } from "drizzle-orm"
import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

export default {
  id: "20261203055100_jolli_archive_cleanup",
  up(tx) {
    return Effect.gen(function* () {
      const archive = yield* tx.get(sql`
        SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_jolli_v1_session_message'
      `)
      if (!archive) return

      // The archive can exist before its V2 sessions. Tie cleanup to actual deletes, including project cascades.
      yield* tx.run(sql`
        CREATE TRIGGER IF NOT EXISTS _jolli_v1_session_message_delete
        AFTER DELETE ON session_v2
        BEGIN
          DELETE FROM _jolli_v1_session_message WHERE session_id = OLD.id;
        END
      `)
    })
  },
} satisfies DatabaseMigration.Migration
