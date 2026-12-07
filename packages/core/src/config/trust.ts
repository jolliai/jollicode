export * as ConfigTrust from "./trust.js"

import type { Entry } from "@opencode/schema/config"

// Provenance stays host-local: serialized config cannot grant itself authority.
const trusted = new WeakSet<Entry>()

export function trust<A extends Entry>(entry: A): A {
  trusted.add(entry)
  return entry
}

export function isTrusted(entry: Entry) {
  return trusted.has(entry)
}
