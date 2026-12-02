import { createHash } from "node:crypto"
import { canonicalRules, type RuleData } from "@opencode/jolli/egress-rules"

const revisions = new WeakMap<RuleData, string>()

/** The name shared with the gateway for a table's canonical contents. */
export function revisionOf(rules: RuleData) {
  const known = revisions.get(rules)
  if (known !== undefined) return known
  const revision = createHash("sha256").update(canonicalRules(rules)).digest("hex").slice(0, 16)
  revisions.set(rules, revision)
  return revision
}
