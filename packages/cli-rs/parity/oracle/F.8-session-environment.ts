import { Env } from "../../../cli/src/env.ts"
import { BrandEnv } from "../../../util/src/brand-env.ts"
import { records } from "../lib/records"

const input = {
  ...Object.fromEntries(BrandEnv.sensitiveKeys.map((key) => [key, "private"])),
  TERM: "xterm-256color",
  JOLLICODE_CONFIG_DIR: "/example/config",
  OPENCODE_PASSWORD_HINT: "keep",
  OTHER_JOLLI_TOKEN: "keep",
}
const file = new URL("../fixtures/F.8/session-environment.json", import.meta.url)
await Bun.write(file, records({ input, expected: Env.session(input) }, ["input.*", "expected.*"]))
