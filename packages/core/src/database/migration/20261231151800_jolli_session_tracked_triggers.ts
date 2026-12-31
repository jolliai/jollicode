import { sql } from "drizzle-orm"
import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

// The database takes a Session off the list, so this also happens when an older release that shares the file removes
// something. See `JolliSessionTrackedTable`.
export default {
  id: "20261231151800_jolli_session_tracked_triggers",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(sql`
        CREATE TRIGGER jolli_session_tracked_message_delete
        AFTER DELETE ON session_message
        BEGIN
          DELETE FROM jolli_session_tracked WHERE session_id = OLD.session_id;
        END
      `)
      // Older releases could replace the content of an answer.
      yield* tx.run(sql`
        CREATE TRIGGER jolli_session_tracked_part_delete
        AFTER DELETE ON session_part
        BEGIN
          DELETE FROM jolli_session_tracked WHERE session_id = OLD.session_id;
        END
      `)
      // A file, or a report to the parent, may still hold what the deleted child read.
      yield* tx.run(sql`
        CREATE TRIGGER jolli_session_tracked_child_delete
        AFTER DELETE ON session_v2
        WHEN OLD.parent_id IS NOT NULL
        BEGIN
          DELETE FROM jolli_session_tracked WHERE session_id = OLD.parent_id;
        END
      `)
    })
  },
} satisfies DatabaseMigration.Migration
