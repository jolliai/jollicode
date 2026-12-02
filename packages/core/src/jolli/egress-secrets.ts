/**
 * SECRETS A JOLLI CODE AGENT MAY READ ON THE STUDENT'S MACHINE — API KEYS, ACCESS TOKENS, PASSWORDS
 * AND PRIVATE KEYS — FOUND BY THEIR SHAPE IN WHAT A TOOL RETURNED, AND FOUND AGAIN, CHARACTER FOR
 * CHARACTER, IN WHAT THE AGENT SENDS OUT.
 *
 * ⚠ A PORT OF THE GATEWAY'S ENGINE, AND IT MUST JUDGE ALIKE. The shared vectors in
 * `egress-rules/vectors.json` hold both to the same answers; every word list, regex and threshold
 * comes from the rule table passed in, never from this file.
 *
 * ⚠ PRECISION COMES FIRST. A value counts only in a shape that says it is secret (a prefix its issuer
 * gives it, a name that says so, a URL's password, a private key block), and only once it is long
 * enough and mixed enough not to be a word. Every quantifier is bounded, so a tool result of any size
 * is scanned in linear time.
 *
 * ⚠ WHAT THE STUDENT WROTE IS THEIRS TO SEND. A secret found in one of their own messages counts in
 * no source, as an asker's own words never count in a chat.
 */
export * as JolliEgressSecrets from "./egress-secrets"

import { setImmediate } from "node:timers/promises"
import { outletOf, type OutletCall, readShellArguments } from "./egress-outlets"
import { MAX_LITERAL_SHELL_CHARS } from "./egress-shell-literals"
import { decodedAddressVariants } from "./egress-text"
import type { CompiledRules, Vector } from "./egress-rules"

/** The secrets one source held, for a call to be checked against. */
export interface SecretSource {
  readonly id: string
  readonly values: ReadonlySet<string>
  readonly incomplete?: boolean
}

/** Offsets index the outlet text. */
export interface Span {
  readonly kind: "secret"
  readonly start: number
  readonly end: number
  readonly sourceId: string
  readonly size: number
}

export interface MatchResult {
  readonly matched: boolean
  readonly unchecked?: true
  readonly spans: ReadonlyArray<Span>
  readonly sourceIds: ReadonlyArray<string>
}

const LETTER = /[A-Za-z]/
const DIGIT = /[0-9]/

/**
 * Whether a name says what is assigned to it is secret: its last word is a secret word, or only
 * counts, encodings and qualifiers follow one. A secret word earlier in the name says the value is
 * about a secret, not the secret. Past a qualifier the name must say secret on its own: a strong
 * secret word, or a weak one after another word (`API_KEY_DEV` and `DB_PWD_PROD`, but not
 * `KEY_LOCAL`, `AUTH_ADMIN` or `CACHE_KEY_DEV`).
 */
export function namesASecret(name: string, rules: CompiledRules) {
  const words = nameWords(name)
  let index = words.length - 1
  let qualified = false
  while (index > 0) {
    const tail = words[index]
    if (index > 1 && rules.twoWordQualifiers.has(`${words[index - 1]} ${tail}`)) {
      qualified = true
      index -= 2
      continue
    }
    if (rules.secretQualifierWords.has(tail)) {
      qualified = true
      index--
      continue
    }
    if (!rules.secretEncodingWords.has(tail) && !/^\d+$/.test(tail)) break
    index--
  }
  const word = words[index]
  if (word === undefined || !rules.secretNameWords.has(word)) return false
  const before = index > 0 ? words[index - 1] : undefined
  if (word === "key" && before !== undefined && rules.structuralKeyWords.has(before)) return false
  if (!qualified || !rules.weakSecretNameWords.has(word)) return true
  return before !== undefined
}

const VALUE_LIMIT_ERROR = "Egress source exceeds the configured value limit"
const SCAN_SLICE_CHARS = 64 * 1024

function* candidates(text: string, rules: CompiledRules, inherited: Iterable<string>) {
  for (const pattern of rules.prefixedSecrets) {
    for (const match of text.matchAll(pattern)) yield match[0]
  }
  for (const match of text.matchAll(rules.assignment)) {
    const value = match[3] ?? match[4]
    if (namesASecret(match[1], rules) && looksSecret(value, rules) && !rules.pathOrAddress.test(value)) yield value
  }
  for (const match of text.matchAll(rules.urlPassword)) {
    if (looksSecret(match[1], rules)) yield match[1]
  }
  for (const match of text.matchAll(rules.privateKeyBlock)) {
    // A key read from a JSON file keeps its line breaks escaped.
    for (const line of match[1].split(/\s+|\\n/)) {
      if (rules.keyBodyLine.test(line)) yield line
    }
  }
  for (const value of inherited) if (text.includes(value)) yield value
}

/** Keep bounded evidence of definite matches and mark any source too large to establish a negative result. */
export function scanSecretSource(
  text: string,
  askerTexts: ReadonlyArray<string>,
  rules: CompiledRules,
  inherited: Iterable<string> = [],
) {
  const values = new Set<string>()
  for (const value of candidates(text, rules, inherited)) {
    if (values.has(value) || askerTexts.some((text) => text.includes(value))) continue
    if (values.size >= rules.maxValuesPerResult) return { values, incomplete: true }
    values.add(value)
  }
  return { values, incomplete: false }
}

function completeValues(source: ReturnType<typeof scanSecretSource>): ReadonlySet<string> {
  if (source.incomplete) throw new RangeError(VALUE_LIMIT_ERROR)
  return source.values
}

/** Every value of a source or an explicit failure for callers that need the complete set. */
export function findSecretValues(
  text: string,
  rules: CompiledRules,
  askerTexts: ReadonlyArray<string> = [],
): ReadonlySet<string> {
  return completeValues(scanSecretSource(text, askerTexts, rules))
}

/**
 * The secrets of a tool result, less any the person wrote in their own messages: one they typed or
 * pasted is theirs to send.
 */
export function secretValuesOf(
  content: string,
  askerTexts: ReadonlyArray<string>,
  rules: CompiledRules,
): ReadonlySet<string> {
  return findSecretValues(content, rules, askerTexts)
}

/**
 * The secrets of text the agent wrote into the conversation (a subagent's task prompt, a background
 * task's result), or of a task's answer: those found by their shape, and every secret a parent
 * session read that occurs in it, whatever its shape there, less any the person wrote themselves.
 */
export function taskSecretValuesOf(
  content: string,
  askerTexts: ReadonlyArray<string>,
  inherited: Iterable<string>,
  rules: CompiledRules,
): ReadonlySet<string> {
  return completeValues(scanSecretSource(content, askerTexts, rules, inherited))
}

/** Decode the complete opaque input within the shell limit. Only readable calls have literal words. */
function alternativeText(text: string, rules: CompiledRules, toolName?: string, parsed?: OutletCall["shell"]) {
  const shell = toolName === "bash" ? (parsed ?? readShellArguments(text, rules)) : undefined
  const workdir = parsed?.workdir
  if (shell && text.length + (workdir?.length ?? 0) > MAX_LITERAL_SHELL_CHARS) {
    return { variants: workdir ? [workdir] : [], opaque: true, chars: workdir?.length ?? 0 }
  }
  const words = shell && !shell.opaque ? shell.words : [text]
  const inputs = workdir ? [...words, workdir] : words
  const variants = [...new Set(inputs.flatMap(decodedAddressVariants))].filter((word) => word !== text)
  return { variants, opaque: shell?.opaque === true, chars: variants.reduce((total, word) => total + word.length, 0) }
}

/** Rule-table self checks run synchronously. */
export function matchSecrets(
  outletText: string,
  sources: ReadonlyArray<SecretSource>,
  rules: CompiledRules,
  toolName?: string,
  shell?: OutletCall["shell"],
): MatchResult {
  const scan = scanMatches(outletText, sources, rules, toolName, shell)
  let step = scan.next()
  while (!step.done) step = scan.next()
  return step.value
}

/** Let other calls run between slices of a session scan. */
export async function matchSecretsForCall(
  outletText: string,
  sources: ReadonlyArray<SecretSource>,
  rules: CompiledRules,
  toolName?: string,
  signal?: AbortSignal,
  shell?: OutletCall["shell"],
) {
  signal?.throwIfAborted()
  const scan = scanMatches(outletText, sources, rules, toolName, shell)
  let step = scan.next()
  while (!step.done) {
    await setImmediate(undefined, { signal })
    step = scan.next()
  }
  return step.value
}

function* scanMatches(
  outletText: string,
  sources: ReadonlyArray<SecretSource>,
  rules: CompiledRules,
  toolName?: string,
  shell?: OutletCall["shell"],
): Generator<void, MatchResult> {
  let alternatives: ReturnType<typeof alternativeText> | undefined
  const matches = new Map<string, boolean>()
  const spans: Array<Span> = []
  const sourceIds = new Set<string>()
  let work = 0
  for (const source of sources) {
    for (const value of source.values) {
      if (!matches.has(value)) {
        const raw = outletText.indexOf(value)
        work += outletText.length
        if (raw === -1) {
          alternatives ??= alternativeText(outletText, rules, toolName, shell)
          work += alternatives.chars
        }
        const matched = raw !== -1 || alternatives?.variants.some((word) => word.includes(value)) === true
        matches.set(value, matched)
        if (matched) {
          spans.push({
            kind: "secret",
            start: Math.max(0, raw),
            end: raw === -1 ? outletText.length : raw + value.length,
            sourceId: source.id,
            size: value.length,
          })
        }
      }
      if (matches.get(value)) {
        sourceIds.add(source.id)
      }
      if (++work >= SCAN_SLICE_CHARS) {
        yield
        work = 0
      }
    }
  }
  if (spans.length === 0 && sources.some((source) => source.incomplete)) {
    throw new RangeError(VALUE_LIMIT_ERROR)
  }
  if (spans.length === 0 && alternatives?.opaque) {
    return { matched: false, unchecked: true, spans, sourceIds: [] }
  }
  return { matched: spans.length > 0, spans, sourceIds: [...sourceIds] }
}

/**
 * What the engine makes of a vector: each source's secrets, as the gateway reads a request (each tool
 * result one source, each text the agent wrote one with the inherited secrets that occur in it), and
 * whether the call is an outlet whose text carries one of them.
 */
export function vectorOutcome(vector: Vector, rules: CompiledRules) {
  const inherited = new Set(vector.inherited ?? [])
  const sources = [
    ...vector.toolResults.map((content) => scanSecretSource(content, vector.askerTexts, rules)),
    ...(vector.agentTexts ?? []).map((content) => scanSecretSource(content, vector.askerTexts, rules, inherited)),
  ].map((source, index) => ({ id: String(index), ...source }))
  const outlet = outletOf(vector.outlet.tool, vector.outlet.args, rules)
  const match = outlet && matchSecrets(outlet.text, sources, rules, outlet.toolName, outlet.shell)
  return {
    secrets: [...new Set(sources.flatMap((source) => [...source.values]))].sort(),
    matched: match?.matched === true,
    unchecked: match?.unchecked === true,
  }
}

/** Whether the engine, reading `rules`, gives the vector's expected answer: the same secrets, and the same match. */
export function vectorPasses(vector: Vector, rules: CompiledRules) {
  const outcome = vectorOutcome(vector, rules)
  const expected = [...vector.expectSecrets].sort()
  return (
    outcome.matched === vector.expectMatched &&
    outcome.unchecked === (vector.expectUnchecked === true) &&
    outcome.secrets.length === expected.length &&
    outcome.secrets.every((secret, index) => secret === expected[index])
  )
}

/** A name's words, lower case: `OPENAI_API_KEY`, `openaiApiKey` and `openai.api-key` all read `openai api key`. */
function nameWords(name: string) {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[_.-]+/)
    .filter((word) => word.length > 0)
}

/** Whether a value assigned to a secret name, or a URL's password, looks like a secret rather than a word. */
function looksSecret(value: string, rules: CompiledRules) {
  return (
    value.length >= rules.minAssignedLength &&
    LETTER.test(value) &&
    DIGIT.test(value) &&
    !rules.placeholder.test(value) &&
    !/^(.)\1+$/.test(value)
  )
}
