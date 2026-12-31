import { describe, expect, test } from "bun:test"
import { prepareRuleCheck, type BuiltInMatch } from "@opencode/jolli/egress-data-rules"
import {
  blockedText,
  compileDeviceSet,
  firstHit,
  matchedTextsOf,
  matchesOf,
  phraseTokens,
  revisionOf,
  ruleTextsOf,
  type DeviceRule,
} from "../../../src/plugin/jolli/egress-data-rules.js"
import catalog from "../../fixtures/data-rule-catalog.json"
import vectors from "../../fixtures/data-rule-parity-vectors.json"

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
  readonly compileErrors: ReadonlyArray<{ readonly name: string; readonly rule: VectorRule; readonly error: string }>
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

/** The catalog's entries, as the gateway's release ships them, each with its own vectors. */
const CATALOG = catalog as {
  readonly entries: ReadonlyArray<{
    readonly id: string
    readonly patterns: ReadonlyArray<string>
    readonly validator: "payment_card" | "us_ssn" | null
    readonly vectors: ReadonlyArray<{ readonly text: string; readonly matches: ReadonlyArray<string> }>
  }>
}

/** An entry as the gateway's compiled set holds it: its patterns, its validator and the validator's version 1. */
function builtIn(id: string): BuiltInMatch {
  const entry = CATALOG.entries.find((each) => each.id === id)
  if (!entry) throw new Error(`No catalog entry ${id}`)
  return {
    kind: "built_in",
    catalogId: entry.id,
    patterns: entry.patterns,
    validator: entry.validator,
    validatorVersion: entry.validator === null ? null : 1,
  }
}

function builtInRule(id: string, countsTypedText = false): DeviceRule {
  return { id: 12, title: "Built-in", countsTypedText, match: builtIn(id) }
}

/** The schema 2 set the gateway's own compiler named `GATEWAY_BUILT_IN_REVISION`: a pattern and a built-in entry. */
const BUILT_IN_RULES: ReadonlyArray<DeviceRule> = [
  RULES[0],
  { id: 12, title: "US Social Security numbers", countsTypedText: false, match: builtIn("us_ssn") },
]
const GATEWAY_BUILT_IN_REVISION = "0161a3b541dfbc6c"

describe("data rules on the student's machine", () => {
  for (const vector of parity.vectors) {
    test(`matches as the shared vector says: ${vector.name}`, () => {
      expect(matchesOf(deviceRule(vector.rule), [vector.text], vector.asker ?? [])).toEqual(vector.matches)
    })
  }

  for (const failure of parity.compileErrors) {
    test(`refuses a rule the gateway would not compile: ${failure.name}`, () => {
      const rule = deviceRule(failure.rule)
      expect(matchesOf(rule, ["N1234567 !!!"], [])).toBeUndefined()
      const served = { schemaVersion: 1, rules: [rule], institution: "Northfield" }
      expect(() => compileDeviceSet(revisionOf(served), served)).toThrow("device rule 1 does not compile")
    })
  }

  test("names a set as the gateway does", () => {
    expect(revisionOf({ schemaVersion: 1, rules: RULES })).toBe(GATEWAY_REVISION)
    // The order of a rule's keys as served does not change its name.
    const reordered = RULES.map((rule) => ({
      match: rule.match,
      title: rule.title,
      id: rule.id,
      countsTypedText: rule.countsTypedText,
    }))
    expect(revisionOf({ schemaVersion: 1, rules: reordered })).toBe(GATEWAY_REVISION)
  })

  test("uses only a set that hashes to its revision, in the schema it reads, every rule of which compiles", () => {
    const served = { schemaVersion: 1, rules: RULES, institution: "Northfield" }
    expect(compileDeviceSet(GATEWAY_REVISION, served).rules.map((compiled) => compiled.rule.id)).toEqual([7, 9])
    expect(() => compileDeviceSet("0123456789abcdef", served)).toThrow()
    expect(() => compileDeviceSet(GATEWAY_REVISION, { ...served, schemaVersion: 3 })).toThrow()
    const broken = [{ ...RULES[0], match: { kind: "pattern" as const, pattern: "N#" } }]
    expect(() =>
      compileDeviceSet(revisionOf({ schemaVersion: 1, rules: broken }), { ...served, rules: broken }),
    ).toThrow()
  })

  test("names the first rule matched in rule order, excusing what the student typed unless the rule counts it", () => {
    const set = compileDeviceSet(GATEWAY_REVISION, { schemaVersion: 1, rules: RULES, institution: "Northfield" })
    const check = prepareRuleCheck(["my id is N4821930", "project falcon"])
    expect(check(set, ["N4821930"])).toBeUndefined()
    expect(check(set, ["N4821931"])?.id).toBe(7)
    expect(check(set, ["project falcon"])?.id).toBe(9)
    expect(check({ ...set, rules: [] }, ["project falcon"])).toBeUndefined()
    expect(firstHit(set, ruleTextsOf("https://example.test/?q=N4821930+project+falcon"), [])?.id).toBe(7)
    expect(firstHit(set, ruleTextsOf("https://example.test/?q=N4821930"), ["my id is N4821930"])).toBeUndefined()
    expect(firstHit(set, ["project falcon budget"], ["project falcon"])?.id).toBe(9)
    expect(firstHit(set, ["curl -q https://example.test/a%20N4821930"], [])?.id).toBeUndefined()
    expect(firstHit(set, ruleTextsOf("curl -q https://example.test/a%20N4821930"), [])?.id).toBe(7)
  })

  for (const entry of CATALOG.entries) {
    for (const vector of entry.vectors) {
      test(`finds ${JSON.stringify(vector.matches)} in ${JSON.stringify(vector.text)} for ${entry.id}`, () => {
        expect(matchedTextsOf(builtInRule(entry.id), vector.text)).toEqual(vector.matches)
      })
    }
  }

  test("names a schema 2 set holding a built-in entry as the gateway does", () => {
    expect(revisionOf({ schemaVersion: 2, rules: BUILT_IN_RULES })).toBe(GATEWAY_BUILT_IN_REVISION)
    const served = { schemaVersion: 2, rules: BUILT_IN_RULES, institution: "Northfield" }
    const set = compileDeviceSet(GATEWAY_BUILT_IN_REVISION, served)
    expect(set.rules.map((compiled) => compiled.rule.id)).toEqual([7, 12])
    expect(firstHit(set, ["https://example.test/?q=536-90-4399"], [])?.id).toBe(12)
    expect(firstHit(set, ["https://example.test/?q=666-12-3456"], [])).toBeUndefined()
  })

  test("reads a schema 2 set of phrases and patterns alone, and schema 1 sets as before", () => {
    const served = { schemaVersion: 2, rules: RULES, institution: "Northfield" }
    expect(compileDeviceSet(revisionOf(served), served).rules).toHaveLength(2)
  })

  test("refuses a built-in entry in a schema 1 set, which the gateway never writes", () => {
    const served = { schemaVersion: 1, rules: BUILT_IN_RULES, institution: "Northfield" }
    expect(() => compileDeviceSet(revisionOf(served), served)).toThrow("device rule 12 does not compile")
  })

  test("refuses, without matching, a set naming a match kind, an entry, a validator or a validator version it does not run", () => {
    const unknown: ReadonlyArray<unknown> = [
      { kind: "regex", source: "\\d+" },
      { ...builtIn("us_ssn"), validatorVersion: 2 },
      { ...builtIn("us_ssn"), validator: "iban", validatorVersion: 1 },
      { ...builtIn("us_ssn"), validator: "toString", validatorVersion: 1 },
      { ...builtIn("us_ssn"), validator: null, validatorVersion: 1 },
      { ...builtIn("us_ssn"), patterns: [] },
      { ...builtIn("us_ssn"), patterns: ["#"] },
      { ...builtIn("us_ssn"), patterns: "###-##-####" },
      { ...builtIn("us_ssn"), catalogId: "" },
      { ...builtIn("us_ssn"), catalogId: 7 },
      { kind: "built_in", patterns: ["###-##-####"], validator: null, validatorVersion: null },
      { kind: "phrases" },
      { kind: "pattern", pattern: 7 },
      null,
    ]
    for (const match of unknown) {
      const rule = { ...RULES[0], match } as DeviceRule
      expect(matchesOf(rule, ["536-90-4399"], [])).toBeUndefined()
      const served = { schemaVersion: 2, rules: [rule], institution: "Northfield" }
      expect(() => compileDeviceSet(revisionOf(served), served)).toThrow("device rule 7 does not compile")
    }
  })

  test("runs an entry with no validator on its patterns alone", () => {
    const rule: DeviceRule = {
      ...builtInRule("us_ssn"),
      match: { ...builtIn("us_ssn"), validator: null, validatorVersion: null },
    }
    expect(matchesOf(rule, ["666-12-3456"], [])).toEqual(["666123456"])
  })

  test("finds a card number just after a lookalike of the same shape", () => {
    expect(matchedTextsOf(builtInRule("payment_card"), "exp 2024 4111 1111 1111 1111")).toEqual(["4111 1111 1111 1111"])
  })

  test("keeps the earlier and then the longer of two patterns' overlapping matches", () => {
    const rule: DeviceRule = {
      ...builtInRule("us_ssn"),
      match: {
        kind: "built_in",
        catalogId: "test",
        patterns: ["####", "#### ####"],
        validator: null,
        validatorVersion: null,
      },
    }
    expect(matchedTextsOf(rule, "id 1234 5678")).toEqual(["1234 5678"])
    expect(matchesOf(rule, ["id 1234 5678"], [])).toEqual(["12345678"])
  })

  test("excuses a number the student typed, however they spaced it or whichever script's digits it is in", () => {
    const rule = builtInRule("payment_card")
    expect(matchesOf(rule, ["search 4111-1111-1111-1111"], ["my card is 4111 1111 1111 1111"])).toEqual([])
    expect(matchesOf(rule, ["search ٤١١١ ١١١١ ١١١١ ١١١١"], ["my card is 4111 1111 1111 1111"])).toEqual([])
    expect(
      matchesOf(builtInRule("payment_card", true), ["search 4111-1111-1111-1111"], ["4111 1111 1111 1111"]),
    ).toEqual(["4111111111111111"])
  })

  test("still counts a number the agent filled in after what the student typed", () => {
    expect(matchesOf(builtInRule("us_ssn"), ["SSN: 536-90-4399"], ["look up my SSN:"])).toEqual(["536904399"])
  })

  test("words the refusal with the institution and the rule's title", () => {
    expect(blockedText("Northfield", "Student ID")).toBe(
      'Blocked: this call carried a match for Northfield\'s rule "Student ID".',
    )
  })
})
