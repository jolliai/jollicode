import { Brand } from "./brand.js"

export const legacyPrefix = "OPENCODE_"

// An inherited OpenCode path could open or migrate the other application's state.
const jolliOnly = new Set(["CONFIG_DIR", "DB"])

export function get(suffix: string | readonly string[], source = process.env) {
  return getEntry(suffix, source)?.value
}

export function getEntry(suffix: string | readonly string[], source = process.env) {
  const names = typeof suffix === "string" ? [suffix] : suffix
  for (const name of names) {
    const key = Brand.envPrefix + name
    const value = source[key]
    if (value !== undefined) return { key, value }
  }
  for (const name of names) {
    if (jolliOnly.has(name)) continue
    const key = legacyPrefix + name
    const value = source[key]
    if (value !== undefined) return { key, value }
  }
}

export const passwordKeys = [Brand.envPrefix, legacyPrefix].flatMap((prefix) => [
  prefix + "PASSWORD",
  prefix + "SERVER_PASSWORD",
])

export const sensitiveKeys: readonly string[] = [
  ...passwordKeys,
  "JOLLICODE_EDITOR_AUTH_TOKEN",
  // The developer credential adapter reads only JOLLICODE_JOLLI_TOKEN. Filter its old-prefixed spelling as well.
  ...[Brand.envPrefix, legacyPrefix].flatMap((prefix) =>
    ["AUTH_CONTENT", "CONFIG_CONTENT", "CLI_CONFIG_CONTENT", "JOLLI_TOKEN"].map((name) => prefix + name),
  ),
]

const sensitive = new Set(sensitiveKeys)

export function isSensitive(key: string) {
  return sensitive.has(process.platform === "win32" ? key.toUpperCase() : key)
}

export function childEnv(source = process.env) {
  return Object.fromEntries(
    Object.entries(source).filter(
      (entry): entry is [string, string] => entry[1] !== undefined && !isSensitive(entry[0]),
    ),
  )
}

export * as BrandEnv from "./brand-env.js"
