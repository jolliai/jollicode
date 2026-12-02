// The Jolli database override resolves against each data directory and is independent of the upstream override.
import { defineCli } from "../../cli/run"

export default defineCli({
  args: ["debug", "paths", "db"],
  env: { JOLLICODE_DB: "../custom/./my.db", OPENCODE_DB: "../upstream/other.db" },
})
