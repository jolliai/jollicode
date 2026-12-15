/**
 * The institution's data rule matcher with the SHA-256 a device set is named by, which the domain package leaves to
 * Core. The gateway's Bun check loads this module, so it keeps the names the gateway's tests import.
 */
export * as JolliEgressDataRuleSets from "./egress-data-rules.js"

import { createHash } from "node:crypto"
import { JolliEgressDataRules, type DeviceSet } from "@opencode/jolli/egress-data-rules"

export {
  blockedText,
  firstHit,
  matchedTextsOf,
  matchesOf,
  phraseTokens,
  ruleTextsOf,
  type CompiledDeviceSet,
  type DeviceRule,
  type DeviceSet,
} from "@opencode/jolli/egress-data-rules"

/** The first 16 hex characters of the SHA-256 of a device set's key-sorted JSON, as the gateway names it. */
export function revisionOf(set: DeviceSet) {
  if (set.rules.length === 0) return "empty"
  return createHash("sha256").update(JolliEgressDataRules.canonicalDeviceSet(set)).digest("hex").slice(0, 16)
}

/** A served set checked against `revision` and compiled; it throws as `JolliEgressDataRules.compileDeviceSet` does. */
export function compileDeviceSet(revision: string, served: DeviceSet & { readonly institution: string }) {
  return JolliEgressDataRules.compileDeviceSet(revision, served, revisionOf)
}
