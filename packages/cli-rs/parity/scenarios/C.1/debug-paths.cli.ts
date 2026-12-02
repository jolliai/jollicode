// `debug paths`: every global path from the sandbox's XDG roots. The database name depends on the
// channel, which TS embeds at build time (`local` from source) and Rust reads at run time; turning
// channel databases off makes both `jollicode.db` (deviation C09-db-channel).
import { defineCli } from "../../cli/run"

export default defineCli({
  args: ["debug", "paths"],
  env: {
    OPENCODE_CHANNEL: "local",
    JOLLICODE_DISABLE_CHANNEL_DB: "1",
    OPENCODE_DISABLE_CHANNEL_DB: "false",
    OPENCODE_DB: "upstream.db",
  },
})
