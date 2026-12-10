import { describe, expect, test } from "bun:test"
import {
  blockedText,
  compileDeviceSet,
  firstHit,
  matchesOf,
  phraseTokens,
  revisionOf,
  ruleTextsOf,
  type DeviceRule,
} from "../src/jolli/egress-data-rules"
import vectors from "./fixtures/data-rule-parity-vectors.json"

type VectorRule =
  | { readonly kind: "phrases"; readonly phrases: ReadonlyArray<string>; readonly countsTypedText?: boolean }
  | { readonly kind: "pattern"; readonly pattern: string; readonly countsTypedText?: boolean }

const parity = vectors as {
  readonly vectors: ReadonlyArray<{
    readonly name: string
    readonly rule: VectorRule
    readonly text: string
    readonly asker?: ReadonlyArray<string>
    readonly matches: ReadonlyArray<string>
  }>
}

function deviceRule(rule: VectorRule): DeviceRule {
  return {
    id: 1,
    title: "Rule",
    countsTypedText: rule.countsTypedText === true,
    match:
      rule.kind === "pattern"
        ? { kind: "pattern", pattern: rule.pattern }
        : { kind: "phrases", phrases: rule.phrases.map(phraseTokens) },
  }
}

/** The set the gateway's own compiler named `GATEWAY_REVISION`: two rules in Enforce on Jolli Code network calls. */
const RULES: ReadonlyArray<DeviceRule> = [
  { id: 7, title: "Student ID", countsTypedText: false, match: { kind: "pattern", pattern: "N#######" } },
  {
    id: 9,
    title: "Project Falcon",
    countsTypedText: true,
    match: { kind: "phrases", phrases: [["project", "falcon"]] },
  },
]
const GATEWAY_REVISION = "803f3cffbbab0fad"

describe("data rules on the student's machine", () => {
  for (const vector of parity.vectors) {
    test(`matches as the shared vector says: ${vector.name}`, () => {
      expect(matchesOf(deviceRule(vector.rule), [vector.text], vector.asker ?? [])).toEqual(vector.matches)
    })
  }

  test("names a set as the gateway does", () => {
    expect(revisionOf({ schemaVersion: 1, rules: RULES })).toBe(GATEWAY_REVISION)
    // The order of a rule's keys as served does not change its name.
    const reordered = RULES.map(({ match, title, id, countsTypedText }) => ({ match, title, id, countsTypedText }))
    expect(revisionOf({ schemaVersion: 1, rules: reordered })).toBe(GATEWAY_REVISION)
  })

  test("uses only a set that hashes to its revision, in the schema it reads, every rule of which compiles", () => {
    const served = { schemaVersion: 1, rules: RULES, institution: "Northfield" }
    expect(compileDeviceSet(GATEWAY_REVISION, served).rules.map(({ rule }) => rule.id)).toEqual([7, 9])
    expect(() => compileDeviceSet("0123456789abcdef", served)).toThrow()
    expect(() => compileDeviceSet(GATEWAY_REVISION, { ...served, schemaVersion: 2 })).toThrow()
    const broken = [{ ...RULES[0], match: { kind: "pattern" as const, pattern: "N#" } }]
    expect(() =>
      compileDeviceSet(revisionOf({ schemaVersion: 1, rules: broken }), { ...served, rules: broken }),
    ).toThrow()
  })

  test("names the first rule matched in rule order, excusing what the student typed unless the rule counts it", () => {
    const set = compileDeviceSet(GATEWAY_REVISION, { schemaVersion: 1, rules: RULES, institution: "Northfield" })
    expect(firstHit(set, ruleTextsOf("https://example.test/?q=N4821930+project+falcon"), [])?.id).toBe(7)
    expect(firstHit(set, ruleTextsOf("https://example.test/?q=N4821930"), ["my id is N4821930"])).toBeUndefined()
    expect(firstHit(set, ["project falcon budget"], ["project falcon"])?.id).toBe(9)
    expect(firstHit(set, ["curl -q https://example.test/a%20N4821930"], [])?.id).toBeUndefined()
    expect(firstHit(set, ruleTextsOf("curl -q https://example.test/a%20N4821930"), [])?.id).toBe(7)
  })

  test("words the refusal with the institution and the rule's title", () => {
    expect(blockedText("Northfield", "Student ID")).toBe(
      'Blocked: this call carried a match for Northfield\'s rule "Student ID".',
    )
  })
})
