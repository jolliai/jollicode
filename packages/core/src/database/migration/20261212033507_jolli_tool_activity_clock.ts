import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261212033507_jolli_tool_activity_clock",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE \`jolli_tool_activity_event\` ADD \`clock_boot\` text;`)
      yield* tx.run(`ALTER TABLE \`jolli_tool_activity_event\` ADD \`clock_base\` integer;`)
    })
  },
} satisfies DatabaseMigration.Migration
