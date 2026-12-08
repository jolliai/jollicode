import { Config, Effect, Option } from "effect"

export function truthy(key: string) {
  const value = process.env[key]?.toLowerCase()
  return value === "true" || value === "1"
}

const CANONICAL_PREFIX = "JOLLICODE_"
const LEGACY_PREFIX = "OPENCODE_"

/**
 * Resolve an env var by suffix, preferring the canonical JOLLICODE_ prefix and
 * falling back to the deprecated OPENCODE_ prefix.
 * `suffix` excludes the prefix, e.g. env("CONFIG") => JOLLICODE_CONFIG ?? OPENCODE_CONFIG.
 * OPENCODE_ fallback is silent for now; reintroduce a logger-based deprecation surface before external release (see env-sweep follow-on).
 */
export function env(suffix: string): string | undefined {
  const canonical = process.env[CANONICAL_PREFIX + suffix]
  if (canonical !== undefined) return canonical
  return process.env[LEGACY_PREFIX + suffix]
}

/**
 * Which env var actually supplied `suffix` — the canonical key when set, else the legacy alias,
 * else undefined. Lets callers report the real source (and is the seam for the deprecation warning
 * promised above: a value coming back on the LEGACY_PREFIX is a legacy read).
 */
export function envKey(suffix: string): string | undefined {
  if (process.env[CANONICAL_PREFIX + suffix] !== undefined) return CANONICAL_PREFIX + suffix
  if (process.env[LEGACY_PREFIX + suffix] !== undefined) return LEGACY_PREFIX + suffix
  return undefined
}

export function truthyEnv(suffix: string): boolean {
  const value = env(suffix)?.toLowerCase()
  return value === "true" || value === "1"
}

/**
 * The Effect `Config` counterpart of `env()`, for values read through a ConfigProvider:
 * envConfig(Config.boolean, "PURE") reads JOLLICODE_PURE, falling back to OPENCODE_PURE.
 * Only a missing canonical key falls back; an invalid canonical value fails instead of being
 * silently replaced by the legacy alias (Config.orElse would catch every ConfigError).
 */
export function envConfig<A>(make: (name: string) => Config.Config<A>, suffix: string) {
  const canonical = Config.option(make(CANONICAL_PREFIX + suffix))
  return Config.make((provider) =>
    canonical.parse(provider).pipe(
      Effect.flatMap(
        Option.match({
          onSome: Effect.succeed,
          onNone: () => make(LEGACY_PREFIX + suffix).parse(provider),
        }),
      ),
    ),
  )
}

const copy = env("EXPERIMENTAL_DISABLE_COPY_ON_SELECT")
const fff = env("DISABLE_FFF")

function enabledByExperimental(suffix: string) {
  return env(suffix) === undefined ? truthyEnv("EXPERIMENTAL") : truthyEnv(suffix)
}

let gatewayPin: string | undefined

/** Pin the Jolli gateway for this process. Called only by the desktop sidecar; see `Flag.JOLLICODE_GATEWAY_URL`. */
export function pinGateway(url: string | undefined): void {
  gatewayPin = url?.trim() || undefined
}

export const Flag = {
  OTEL_EXPORTER_OTLP_ENDPOINT: process.env["OTEL_EXPORTER_OTLP_ENDPOINT"],
  OTEL_EXPORTER_OTLP_HEADERS: process.env["OTEL_EXPORTER_OTLP_HEADERS"],

  OPENCODE_AUTO_HEAP_SNAPSHOT: truthyEnv("AUTO_HEAP_SNAPSHOT"),
  OPENCODE_GIT_BASH_PATH: env("GIT_BASH_PATH"),
  OPENCODE_CONFIG: env("CONFIG"),
  // Evaluated at access time (not module load) because tests, the CLI, the
  // desktop gateway, and the SDK all set JOLLICODE_/OPENCODE_CONFIG_CONTENT at
  // runtime before config loads and expect it to be observed.
  get OPENCODE_CONFIG_CONTENT() {
    return env("CONFIG_CONTENT")
  },
  // Evaluated at access time (not module load) because the new test plan for
  // this flag sets JOLLICODE_DISABLE_AUTOUPDATE at runtime and expects it to
  // be observed immediately.
  get OPENCODE_DISABLE_AUTOUPDATE() {
    return truthyEnv("DISABLE_AUTOUPDATE")
  },
  /**
   * Whether this process is the shipped Jolli Code product rather than a bare library consumer.
   *
   * ⚠ THE LOCKDOWN IS THE PRODUCT'S, NOT THE LIBRARY'S, WHICH IS THE WHOLE REASON THIS FLAG EXISTS.
   * `enabled_providers: ["jolli"]` applied unconditionally inside the config loader makes "only
   * Jolli exists" true for every consumer of that module, which is wrong for a library and breaks
   * the upstream provider tests that legitimately exercise other providers. The `jollicode` entry
   * point sets this; nothing else does.
   *
   * It also gates the provider ceiling (see `JOLLICODE_LOCKDOWN_STRICT`), so the plain CLI cannot
   * use personal keys.
   *
   * Evaluated at access time because the entry point sets it at runtime, before config loads.
   */
  get JOLLICODE_LOCKDOWN() {
    return truthyEnv("LOCKDOWN")
  },
  /**
   * THE CEILING, AS OPPOSED TO THE FLOOR.
   *
   * ⚠ THE CEILING RUNS AFTER EVERY LAYER HAS MERGED AND TAKES THINGS BACK: no config-supplied
   * `apiKey`, the tenant's own `baseURL`, and no Jolli provider at all while signed out. It runs
   * whenever `JOLLICODE_LOCKDOWN` is set; this flag remains for the desktop and managed launches
   * that may not go through the CLI entry.
   *
   * The desktop enables this automatically. Managed CLI deployments get the same policy through
   * their own flag, without the desktop's build-pinned gateway exception.
   */
  get JOLLICODE_LOCKDOWN_STRICT() {
    return truthyEnv("LOCKDOWN_STRICT") || truthyEnv("MANAGED_CLI")
  },
  /** Require the signed-in Jolli gateway in a managed CLI launch. */
  get JOLLICODE_MANAGED_CLI() {
    return truthyEnv("MANAGED_CLI")
  },
  /**
   * THE GATEWAY THIS BUILD IS PINNED TO, WHEN THE SURFACE IS ONE THAT MAY BE PINNED AT ALL.
   *
   * ⚠ IT IS AN IN-PROCESS VALUE, NOT AN ENVIRONMENT VARIABLE. Only the desktop sidecar
   * (`sidecar.ts`) sets it, through the server bundle's `pinGateway` export before `Server.listen`.
   * Nothing reads it from the environment, so the CLI entry, `run`, the TUI worker and library users
   * never have one. `createSidecarEnv()` still carries the build's value to the sidecar process,
   * which takes it out of `process.env` and pins it.
   *
   * ⚠ A pinned gateway is not merely a URL: `gateway-config.ts` exempts it from the origin allowlist
   * and `plugin/jolli.ts` therefore attaches the student's credential to it. An environment variable
   * is somewhere a student could send that credential, which is why the pin never comes from one.
   * Managed CLI ignores the build pin.
   */
  get JOLLICODE_GATEWAY_URL() {
    if (truthyEnv("MANAGED_CLI")) return undefined
    return gatewayPin
  },
  OPENCODE_ALWAYS_NOTIFY_UPDATE: truthyEnv("ALWAYS_NOTIFY_UPDATE"),
  OPENCODE_DISABLE_PRUNE: truthyEnv("DISABLE_PRUNE"),
  OPENCODE_DISABLE_TERMINAL_TITLE: truthyEnv("DISABLE_TERMINAL_TITLE"),
  OPENCODE_SHOW_TTFD: truthyEnv("SHOW_TTFD"),
  OPENCODE_DISABLE_AUTOCOMPACT: truthyEnv("DISABLE_AUTOCOMPACT"),
  OPENCODE_DISABLE_MODELS_FETCH: truthyEnv("DISABLE_MODELS_FETCH"),
  OPENCODE_DISABLE_MOUSE: truthyEnv("DISABLE_MOUSE"),
  OPENCODE_FAKE_VCS: env("FAKE_VCS"),
  OPENCODE_SERVER_PASSWORD: env("SERVER_PASSWORD"),
  OPENCODE_SERVER_USERNAME: env("SERVER_USERNAME"),
  OPENCODE_DISABLE_FFF: fff === undefined ? process.platform === "win32" : truthyEnv("DISABLE_FFF"),

  // Experimental
  OPENCODE_EXPERIMENTAL_FILEWATCHER: envConfig(Config.boolean, "EXPERIMENTAL_FILEWATCHER").pipe(
    Config.withDefault(false),
  ),
  OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER: envConfig(Config.boolean, "EXPERIMENTAL_DISABLE_FILEWATCHER").pipe(
    Config.withDefault(false),
  ),
  OPENCODE_EXPERIMENTAL_DISABLE_COPY_ON_SELECT:
    copy === undefined ? process.platform === "win32" : truthyEnv("EXPERIMENTAL_DISABLE_COPY_ON_SELECT"),
  OPENCODE_MODELS_URL: env("MODELS_URL"),
  OPENCODE_MODELS_PATH: env("MODELS_PATH"),
  OPENCODE_DB: env("DB"),

  OPENCODE_WORKSPACE_ID: env("WORKSPACE_ID"),
  OPENCODE_EXPERIMENTAL_WORKSPACES: enabledByExperimental("EXPERIMENTAL_WORKSPACES"),

  // Evaluated at access time (not module load) because tests, the CLI, and
  // external tooling set these env vars at runtime.
  get OPENCODE_DISABLE_PROJECT_CONFIG() {
    return truthyEnv("DISABLE_PROJECT_CONFIG")
  },
  get OPENCODE_EXPERIMENTAL_REFERENCES() {
    return enabledByExperimental("EXPERIMENTAL_REFERENCES")
  },
  get OPENCODE_TUI_CONFIG() {
    return env("TUI_CONFIG")
  },
  get OPENCODE_CONFIG_DIR() {
    return env("CONFIG_DIR")
  },
  get OPENCODE_PURE() {
    return truthyEnv("PURE")
  },
  get OPENCODE_PERMISSION() {
    return env("PERMISSION")
  },
  get OPENCODE_PLUGIN_META_FILE() {
    return env("PLUGIN_META_FILE")
  },
  get OPENCODE_CLIENT() {
    return env("CLIENT") ?? "cli"
  },
}
