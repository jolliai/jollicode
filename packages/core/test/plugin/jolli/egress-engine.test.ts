import { describe, expect, test } from "bun:test"
import { compile, ENGINE_VERSION, SCHEMA_VERSION, supportsVector, type Vector } from "@opencode/jolli/egress-rules"
import { revisionOf } from "../../../src/plugin/jolli/egress-rules.js"
import schema1 from "../../../src/plugin/jolli/egress-rules/schema-1.json"
import vectors from "../../../src/plugin/jolli/egress-rules/vectors.json"
import { isNetworkCommand, shellArguments } from "@opencode/jolli/egress-outlets"
import {
  findSecretValues,
  matchSecrets,
  scanSecretSource,
  secretValuesOf,
  taskSecretValuesOf,
  vectorOutcome,
  vectorPasses,
} from "@opencode/jolli/egress-secrets"

/**
 * The revision the gateway computes for the bundled schema-1 table. It must match the gateway's: a
 * device that names another revision is judged by rules the gateway does not run.
 */
const GATEWAY_SCHEMA_1_REVISION = "5439284b3e87f0cd"

const rules = compile(schema1)
const engineVectors = (vectors as ReadonlyArray<Vector>).filter(supportsVector)

describe("coding egress engine", () => {
  test.each([
    ["printf fixture | sh", true],
    ["bash <<< 'printf fixture'", true],
    ["bash ./fixture.sh", true],
    ["bash /fixtures/script", true],
    ["sh -c 'printf fixture' positional", false],
    ["sh -c ''", false],
    ["bash --version", false],
    ["printf 'sh' | grep sh", true],
    ["pwsh -Command '& { Get-Location }'", true],
    ["& {Get-Location}", true],
    ["pwsh -c '[Fixture.Type]::Inspect()'", true],
    ["pwsh -c 'Get-Location'", true],
    ["printf fixture | pwsh", true],
    ["pwsh -NoLogo -Command -", true],
    ["pwsh -File -", true],
    ["pwsh -Version", false],
    ["printf '%s' '& {Get-Location}'", false],
    ["printf '%s' '[Fixture.Type]::Inspect()'", false],
    ["printf fixture && printf ok", false],
    ["find . -exec fixture-probe {} \\;", true],
    ["find . -exec printf {} \\; -execdir fixture-probe {} +", true],
    ["find . -exec printf {} +", false],
    ["find . -name fixture-probe", false],
    ["watch -n 2 'fixture-probe --version'", true],
    ["watch -n 2 'printf local'", false],
    ["setsid --wait fixture-probe", true],
    ["coproc fixture-probe", true],
    ["su -c 'fixture-probe' guest", true],
    ["su --command='fixture-probe' guest", true],
    ["su -c 'printf ok' guest", false],
    ["parallel ::: fixture-probe", true],
    ["parallel --version", false],
  ] as const)("checks command dispatch in %s", (command, expected) => {
    const fixture = { ...rules, networkPrograms: new Set(["fixture-probe"]) }
    expect(isNetworkCommand(command, fixture)).toBe(expected)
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

  test.each([
    ["$FIXTURE_PROGRAM --version", true],
    ['"${FIXTURE_PROGRAM}" --version', true],
    ["${FIXTURE_PROGRAM} --version", true],
    ["$(pwd) --version", true],
    ["command `pwd` --version", true],
    ["env FIXTURE=value $FIXTURE_PROGRAM", true],
    ['command -v "$FIXTURE_PROGRAM"', false],
    ['command -pV "$FIXTURE_PROGRAM"', false],
    ['command -p -- "$FIXTURE_PROGRAM"', true],
    ['command -v "$FIXTURE_PROGRAM"; fixture-probe', true],
    ['command -v "$(fixture-probe)"', true],
    ["'$FIXTURE_PROGRAM' --version", true],
    ["\\$FIXTURE_PROGRAM --version", true],
    ["$'$FIXTURE_PROGRAM' --version", true],
    ["printf ${FIXTURE_ARG} fixture-probe", false],
    ["printf $FIXTURE_ARG $(pwd)", false],
    ["printf $(pwd); { fixture-probe; }", true],
  ] as const)("checks unresolved shell program names in %s", (command, expected) => {
    const fixture = { ...rules, networkPrograms: new Set(["fixture-probe"]) }
    expect(isNetworkCommand(command, fixture)).toBe(expected)
  })

  test("recognizes a program whose command substitution may yield an empty string", () => {
    const fixture = { ...rules, networkPrograms: new Set(["fixtureprobe"]) }
    expect(isNetworkCommand("fixtureprobe$(pwd)", fixture)).toBe(true)
    expect(isNetworkCommand("fixtureprobe`pwd`", fixture)).toBe(true)
    expect(isNetworkCommand("printf fixtureprobe$(pwd)", fixture)).toBe(false)
    expect(shellArguments("printf prefix$(pwd)suffix", fixture)).toContain("prefixsuffix")
  })

  test.each([
    ["printf left$(true)right", true],
    ['printf "left${FIXTURE}right"', true],
    ["printf left{suffix,}right", true],
    ["printf 'left${FIXTURE}right'", false],
    ["printf 'left{suffix,}right'", false],
    ["printf left$((1))right", false],
    ["printf left right", false],
  ] as const)("checks possible argument values in %s", (line, possible) => {
    const result = matchSecrets(line, [{ id: "fixture", values: new Set(["leftright"]) }], rules, "bash")
    expect(result.matched).toBe(possible)
  })

  test("distinguishes an executed group from the operands of an arithmetic expansion", () => {
    const fixture = { ...rules, networkPrograms: new Set(["fixtureprobe"]) }
    expect(isNetworkCommand("printf $((fixtureprobe) )", fixture)).toBe(true)
    expect(isNetworkCommand("printf $((fixtureprobe + (fixtureprobe)))", fixture)).toBe(false)
    expect(isNetworkCommand("printf $((fixtureprobe)\\\n)", fixture)).toBe(false)
    expect(isNetworkCommand("printf $((1 + $(fixtureprobe)))", fixture)).toBe(true)
    expect(isNetworkCommand("printf $(('$(fixtureprobe)'))", fixture)).toBe(true)
    expect(isNetworkCommand("printf $((printf '$(fixtureprobe)') )", fixture)).toBe(false)
    expect(isNetworkCommand("fixtureprobe$((1))", fixture)).toBe(true)
    expect(shellArguments("printf $((fixtureprobe 'sample') )", fixture)).toContain("sample")
  })

  test.each([
    ['printf "$(fixture-program)"', true],
    ['printf "`fixture-program`"', true],
    ['printf "$(printf %s "$(fixture-program)")"', true],
    ["printf '$(fixture-program)'", false],
    ["printf '`fixture-program`'", false],
    ['printf "\\$(fixture-program)"', false],
    ['printf "\\`fixture-program\\`"', false],
    ["printf \"$(printf 'fixture-program')\"", false],
    ['printf "$(printf ok) ; fixture-program"', false],
    ['printf "$((fixture_program))"', false],
    ['printf "$((1 + $(fixture-program)))"', true],
    ['printf "fixture-program"', false],
  ] as const)("classifies shell substitutions in %s", (command, expected) => {
    expect(
      isNetworkCommand(command, { ...rules, networkPrograms: new Set(["fixture-program", "fixture_program"]) }),
    ).toBe(expected)
  })

  test.each([
    ["printf 'demo'1234", true],
    ['printf demo"12"34', true],
    ["printf demo\\1234", true],
    ["printf demo\\\n1234", true],
    ['printf "demo\\\n1234"', true],
    ['printf "demo\\1234"', false],
    ["printf 'demo\\1234'", false],
    ["printf demo 1234", false],
    ["printf demo;1234", false],
  ] as const)("matches individual literal shell arguments in %s", (text, expected) => {
    const sources = [{ id: "source", values: new Set(["demo1234"]) }]
    const result = matchSecrets(text, sources, rules, "bash")
    expect(result.matched).toBe(expected)
    if (expected)
      expect(result.spans).toEqual([{ kind: "secret", start: 0, end: text.length, sourceId: "source", size: 8 }])
    expect(matchSecrets(text, sources, rules, "websearch").matched).toBe(false)
  })

  test.each([
    ["$'fixture-program' --version", true],
    ['$"fixture-program" --version', true],
    ["env -S 'fixture-program --version'", true],
    ["env --split-string='fixture-program --version'", true],
    ["env -S 'printf ok'", false],
    ["env -S '-u NAME fixture-program'", true],
    ["2>output fixture-program", true],
    ["env printf -S fixture-program", false],
    ["eval 'fixture-program --version'", true],
    ["eval 'printf ok'", false],
    ["busybox fixture-program --version", true],
    ["busybox printf fixture-program", false],
    ["source ./fixture.sh", true],
    [". ./fixture.sh", true],
    ["printf value >/dev/tcp/", true],
    ["printf value >|/dev/tcp/", true],
    ["printf value >&/dev/tcp/", true],
    ["printf value &>>/dev/tcp/", true],
    ["printf value > '/dev/udp/'", true],
    ["printf '%s' '>/dev/tcp/'", false],
    ["printf '%s' /dev/udp/", false],
    ["printf '%s' $((fixture_program); true)", true],
    ["printf '%s' $((1 + (fixture_program)))", false],
  ] as const)("classifies static shell syntax in %s", (command, expected) => {
    expect(
      isNetworkCommand(command, { ...rules, networkPrograms: new Set(["fixture-program", "fixture_program"]) }),
    ).toBe(expected)
  })

  test.each([
    [String.raw`printf $'fi\x78ture'`, ["printf", "fixture"]],
    [String.raw`printf $'a\'b'c`, ["printf", "a'bc"]],
    [String.raw`printf $'\u03b2\303\251'`, ["printf", "βé"]],
    [String.raw`printf $'a\000b'c`, ["printf", "ac"]],
    [String.raw`printf '$"fixture"'`, ["printf", '$"fixture"']],
  ] as const)("decodes quoted shell argument in %s", (line, expected) => {
    expect(shellArguments(line, rules)).toEqual([...expected])
  })

  test.each([[String.raw`eval 'fixture-program dem"o"1234'`], [String.raw`env -S 'fixture-program dem"o"1234'`]])(
    "matches literal arguments of static nested dispatch in %s",
    (line) => {
      expect(matchSecrets(line, [{ id: "fixture", values: new Set(["demo1234"]) }], rules, "bash").matched).toBe(true)
    },
  )

  test("preserves valid text adjacent to a malformed encoded byte", () => {
    const match = matchSecrets("field=%FF%66%6f%6f", [{ id: "fixture", values: new Set(["foo"]) }], rules)
    expect(match.matched).toBe(true)
  })

  test("checks an unresolved shell at the configured depth limit", () => {
    const limited = { ...rules, maxShellDepth: 1 }
    expect(isNetworkCommand("sh -c 'sh -c true'", limited)).toBe(true)
    expect(isNetworkCommand("sh -c 'printf ok'", limited)).toBe(false)
    expect(isNetworkCommand("printf ok", { ...rules, maxShellDepth: 0 })).toBe(false)
  })

  test("reads the bundled schema with the current engine", () => {
    expect(SCHEMA_VERSION).toBe(1)
    expect(ENGINE_VERSION).toBe(8)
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
    expect(vectorPasses(vector, rules)).toBe(true)
  })

  test("refuses a matchAll rule without the g flag", () => {
    expect(() => compile({ ...schema1, assignment: { ...schema1.assignment, flags: "" } })).toThrow(/g flag/)
  })

  test("refuses a test rule with the g or y flag", () => {
    expect(() => compile({ ...schema1, placeholder: { ...schema1.placeholder, flags: "g" } })).toThrow(/neither/)
    expect(() => compile({ ...schema1, keyBodyLine: { ...schema1.keyBodyLine, flags: "y" } })).toThrow(/neither/)
  })
})
