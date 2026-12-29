export * as ConfigTrust from "./trust.js"

import { type Effect, Schema } from "effect"
import { type Directory, Document, type Entry, type Info } from "@opencode/schema/config"

// Keep only names, never project-supplied connection or OAuth details. Include them in reload comparisons.
export class RestrictedDocument extends Document.extend<RestrictedDocument>("Config.RestrictedDocument")({
  disabledMcp: Schema.Array(Schema.String),
}) {}

// Provenance stays host-local: serialized config cannot grant itself authority.
export const limited = new WeakSet<Entry>()
export const limitedAgents = new WeakMap<Directory, Pick<Info, "agents" | "permissions">[]>()
const trusted = new WeakSet<Entry>()

export function trust<A extends Entry>(entry: A): A {
  trusted.add(entry)
  return entry
}

export function isTrusted(entry: Entry) {
  return trusted.has(entry)
}

// Keep the check with the source object, including snapshots retained by a running plugin.
const guards = new WeakMap<object, Effect.Effect<boolean>>()

export function guard<A extends object>(entry: A, restricted?: Effect.Effect<boolean>): A {
  if (restricted) guards.set(entry, restricted)
  return entry
}

export function restriction(entry: object) {
  return guards.get(entry)
}
