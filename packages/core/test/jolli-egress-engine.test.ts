import { describe, expect, test } from "bun:test"
import {
  compile,
  ENGINE_VERSION,
  revisionOf,
  SCHEMA_VERSION,
  supportsVector,
  type Vector,
} from "../src/jolli/egress-rules"
import schema1 from "../src/jolli/egress-rules/schema-1.json"
import vectors from "../src/jolli/egress-rules/vectors.json"
import { isNetworkCommand, outletOf } from "../src/jolli/egress-outlets"
import {
  findSecretValues,
  matchSecrets,
  matchSecretsForCall,
  scanSecretSource,
  secretValuesOf,
  taskSecretValuesOf,
  vectorOutcome,
  vectorPasses,
} from "../src/jolli/egress-secrets"

/**
 * The revision the gateway computes for the bundled schema-1 table. It must match the gateway's: a
 * device that names another revision is judged by rules the gateway does not run.
 */
const GATEWAY_SCHEMA_1_REVISION = "5439284b3e87f0cd"

const rules = compile(schema1)
const engineVectors = (vectors as ReadonlyArray<Vector>).filter(supportsVector)

describe("coding egress engine", () => {
  test.each([
    ["printf fixture", false],
    ['echo "fixture # note" >> .env', true],
    ["printf -v field fixture", true],
    ["sh -c 'printf fixture'", true],
    ["fixture-program --version", true],
    ["echo local > /dev/tcp/test/1", true],
    ["echo local > /dev/udp/test/1", true],
    ["echo local > notes.txt", true],
    ["cd //host/share", true],
    ["cd FileSystem:://host/share", true],
    ["find fixtures -name note", true],
    ["find //host/share -name note", true],
    ["find fixtures -print", true],
    ["printf fixture # note", true],
    ["printf ${FIELD}", true],
    ["printf 'incomplete", true],
  ] as const)("classifies the entire command %s", (line, outlet) => {
    expect(isNetworkCommand(line, rules)).toBe(outlet)
  })

  test.each([
    ['cat demo"12"34', true, false],
    [String.raw`cat demo\1234`, true, false],
    ["cat demo 1234", false, false],
    ["cat ${field:-demo}1234", false, true],
    ["cat {1..50000} demo1234", true, false],
    ["cat {1..50000} absent", false, true],
    ["cat demo'12'34 # comment", false, true],
  ] as const)("distinguishes a match from an unchecked command in %s", (text, matched, unchecked) => {
    const result = matchSecrets(text, [{ id: "source", values: new Set(["demo1234"]) }], rules, "bash")
    expect(result.matched).toBe(matched)
    expect(result.unchecked ?? false).toBe(unchecked)
    expect(result.sourceIds).toEqual(matched ? ["source"] : [])
  })

  test("matches at most two layers of URL encoding in opaque shell text and keeps all sources", () => {
    const text = "cat ${LABEL} Marker%2546ixture9"
    const sources = ["left", "right"].map((id) => ({ id, values: new Set(["MarkerFixture9"]) }))
    expect(matchSecrets(text, sources, rules, "bash")).toEqual({
      matched: true,
      spans: [{ kind: "secret", start: 0, end: text.length, sourceId: "left", size: 14 }],
      sourceIds: ["left", "right"],
    })
    expect(matchSecrets("cat ${LABEL} Marker%252546ixture9", sources, rules, "bash").unchecked).toBe(true)
  })

  test("checks remote directory evidence separately and bounds decoding across both fields", () => {
    const sources = [{ id: "directory", values: new Set(["MarkerFixture9"]) }]
    function check(command: string, workdir: string) {
      const call = outletOf("bash", { command, workdir }, rules)
      return matchSecrets(command, sources, rules, "bash", call?.shell)
    }
    expect(check("pwd", "/net/fixture/Marker%2546ixture9").sourceIds).toEqual(["directory"])
    const directory = "/net/fixture/".padEnd(65_530, "x")
    expect(check("pwd", `${directory}MarkerFixture9`).matched).toBe(true)
    expect(check("pwd", `${directory}Marker%46ixture9`).unchecked).toBe(true)
    expect(check("Fixture9", "/net/fixture/Marker").unchecked).toBe(true)
  })

  test("checks a complete over-limit command for raw evidence without decoding its prefix", () => {
    const sources = [{ id: "fixture", values: new Set(["MarkerFixture9"]) }]
    const limit = "cat ${LABEL} Marker%46ixture9".padEnd(65_536)
    expect(matchSecrets(limit, sources, rules, "bash").matched).toBe(true)
    expect(matchSecrets(limit + "x", sources, rules, "bash").unchecked).toBe(true)
    expect(matchSecrets(limit + "MarkerFixture9", sources, rules, "bash").sourceIds).toEqual(["fixture"])
  })

  test("lets an opaque call through after a complete scan with no protected values", () => {
    const result = matchSecrets("cat ${field}", [{ id: "source", values: new Set() }], rules, "bash")
    expect(result.matched).toBe(false)
    expect(result.unchecked ?? false).toBe(false)
  })

  test("yields to the event loop while checking a call and preserves the synchronous verdict", async () => {
    const text = "x".repeat(70_000) + "FixtureMarker2026"
    const sources = [{ id: "source", values: new Set(["AbsentMarker2026", "FixtureMarker2026"]) }]
    let ran = false
    const turn = new Promise<void>((resolve) =>
      setImmediate(() => {
        ran = true
        resolve()
      }),
    )
    const result = await matchSecretsForCall(text, sources, rules, "bash")
    expect(ran).toBe(true)
    await turn
    expect(result).toEqual(matchSecrets(text, sources, rules, "bash"))
  })

  test("stops an in-progress scan at its next yield", async () => {
    const controller = new AbortController()
    const sources = [{ id: "source", values: new Set(["AbsentMarker2026"]) }]
    const scan = matchSecretsForCall("x".repeat(70_000), sources, rules, "bash", controller.signal)
    controller.abort()
    await expect(scan).rejects.toThrow()
  })

  test("stops a cancelled call scan", async () => {
    const result = matchSecretsForCall("fixture", [], rules, "bash", AbortSignal.abort())
    await expect(result).rejects.toThrow()
  })

  test("distinguishes a complete result at its limit from another distinct value", () => {
    const limited = { ...rules, maxValuesPerResult: 2 }
    const content = "TOKEN=Marker1001 TOKEN=Marker1001 TOKEN=Marker2002"
    expect([...findSecretValues(content, limited)]).toEqual(["Marker1001", "Marker2002"])
    expect(() => findSecretValues(content + " TOKEN=Marker3003", limited)).toThrow(RangeError)
    expect([...secretValuesOf(content + " TOKEN=Marker3003", ["Marker1001"], limited)]).toEqual([
      "Marker2002",
      "Marker3003",
    ])
    expect(() => taskSecretValuesOf(content + " Marker3003", [], ["Marker3003"], limited)).toThrow(RangeError)
    const partial = { id: "large", ...scanSecretSource(content + " TOKEN=Marker3003", [], limited) }
    expect(partial.incomplete).toBe(true)
    expect(() => matchSecrets("Marker3003", [partial], limited)).toThrow(RangeError)
    const small = { id: "small", ...scanSecretSource("TOKEN=Marker4004", [], limited) }
    expect(matchSecrets("Marker4004", [partial, small], limited).sourceIds).toEqual(["small"])
  })

  test("preserves valid text adjacent to a malformed encoded byte", () => {
    const match = matchSecrets("field=%FF%66%6f%6f", [{ id: "fixture", values: new Set(["foo"]) }], rules)
    expect(match.matched).toBe(true)
  })

  test("reads the bundled schema with the current engine", () => {
    expect(SCHEMA_VERSION).toBe(1)
    expect(ENGINE_VERSION).toBe(11)
  })

  test("names the bundled table by the gateway's revision", () => {
    expect(revisionOf(schema1)).toBe(GATEWAY_SCHEMA_1_REVISION)
  })

  test("names every vector differently and covers agent-written texts", () => {
    const names = vectors.map((vector) => vector.name)
    expect(new Set(names).size).toBe(names.length)
    expect(engineVectors.some((vector) => vector.agentTexts !== undefined && vector.inherited !== undefined)).toBe(true)
  })

  test.each(engineVectors.map((vector) => [vector.name, vector] as const))("%s", (_name, vector) => {
    const outcome = vectorOutcome(vector, rules)

    expect(outcome.secrets).toEqual([...vector.expectSecrets].sort())
    expect(outcome.matched).toBe(vector.expectMatched)
    expect(outcome.unchecked).toBe(vector.expectUnchecked ?? false)
    expect(vectorPasses(vector, rules)).toBe(true)
  })

  test("refuses a matchAll rule without the g flag", () => {
    expect(() => compile({ ...schema1, assignment: { ...schema1.assignment, flags: "" } })).toThrow(/g flag/)
  })

  test("refuses a test rule with the g or y flag", () => {
    expect(() => compile({ ...schema1, powerShellCommand: { ...schema1.powerShellCommand, flags: "y" } })).toThrow(
      /neither/,
    )
    expect(() => compile({ ...schema1, placeholder: { ...schema1.placeholder, flags: "g" } })).toThrow(/neither/)
    expect(() => compile({ ...schema1, keyBodyLine: { ...schema1.keyBodyLine, flags: "y" } })).toThrow(/neither/)
  })
})
