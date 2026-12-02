import { BrandEnv } from "@opencode/util/brand-env"
import { Config, ConfigProvider, Effect, Redacted } from "effect"

// Every environment variable the CLI reads, in one place. Consumers yield
// these instead of touching process.env so the full surface stays visible,
// typed, and redacted where secret.

// The opencode server password: sent by clients connecting to an explicit
// --server, and adopted by a manually run or standalone server. The legacy
// name is still honored.
const passwordConfig = BrandEnv.passwordKeys
  .map((key) => Config.Redacted(key).pipe(Config.map((value) => ({ key, value }))))
  .reduce((preferred, fallback) => preferred.pipe(Config.orElse(() => fallback)))
  .pipe(Config.withDefault(undefined))

export function password(source = process.env) {
  return passwordConfig.parse(ConfigProvider.fromEnvRecord(source, { preserveEmptyStrings: true })).pipe(
    Effect.flatMap((setting) => {
      if (setting && Redacted.value(setting.value) === "")
        return Effect.fail(new Error(`${setting.key} is empty. Set a password or unset the variable.`))
      return Effect.succeed(setting?.value)
    }),
  )
}

export function session(source = process.env) {
  return BrandEnv.childEnv(source)
}

export * as Env from "./env"
