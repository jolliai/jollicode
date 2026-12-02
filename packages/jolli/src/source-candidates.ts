import { Option, Schema } from "effect"
import type { CompiledRules } from "./egress-rules.js"
import { scanSecretSource } from "./egress-secrets.js"

const MAX_STRING_VALUE_DEPTH = 8

/**
 * The secrets of a parent's tool result, read as the gateway reads one it recorded: which protocol carried it is not
 * known, so one that parses as a JSON object is read both as it is and as its string values.
 */
export function persistedSecretScan(content: string, rules: CompiledRules, askerTexts: ReadonlyArray<string>) {
  const raw = scanSecretSource(content, askerTexts, rules)
  const unwrapped = objectStringValues(content)
  if (unwrapped === undefined) return raw
  const inner = scanSecretSource(unwrapped, askerTexts, rules)
  return { values: new Set([...raw.values, ...inner.values]), incomplete: raw.incomplete || inner.incomplete }
}

/** The string values of `content` when it is a JSON object, one per line; undefined for anything else. */
export function objectStringValues(content: string) {
  if (!content.trimStart().startsWith("{")) return undefined
  const parsed = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))(content)
  return Option.isNone(parsed) ? undefined : stringValuesOf(parsed.value)
}

/** Every string a value holds, at any depth up to a bound, one per line in document order. Keys are left out. */
function stringValuesOf(value: unknown): string {
  const strings: Array<string> = []
  const collect = (item: unknown, depth: number) => {
    if (typeof item === "string") return void strings.push(item)
    if (depth >= MAX_STRING_VALUE_DEPTH || typeof item !== "object" || item === null) return
    for (const child of Array.isArray(item) ? item : Object.values(item)) collect(child, depth + 1)
  }
  collect(value, 0)
  return strings.join("\n")
}

export * as JolliSourceCandidates from "./source-candidates.js"
