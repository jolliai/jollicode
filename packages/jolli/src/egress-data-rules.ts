/**
 * THE INSTITUTION'S DATA RULES, AS JOLLI CODE CHECKS THEM ON THE STUDENT'S MACHINE BEFORE A NETWORK CALL LEAVES IT.
 *
 * A data rule looks for words or phrases (each a run of word tokens), a fixed-length pattern (`#` a digit, `@` a
 * letter, `?` a letter or a digit, `\` makes the next character literal), or a built-in entry of Jolli's catalog (US
 * Social Security numbers, payment card numbers): the entry's patterns, each match of which must pass the entry's
 * validator (a card number's checksum, say). The gateway sends a step's device set, only its rules in Enforce on Jolli
 * Code network calls, and this module matches a call against it.
 *
 * ⚠ A PORT OF THE GATEWAY'S MATCHER, AND IT MUST MATCH ALIKE. Text is NFKC-folded and lower-cased in the smallest runs
 * that normalize alike together and apart, each Han, Hiragana, Katakana or Hangul letter its own token, exactly as the
 * gateway folds it. The shared parity vectors (Core's `test/fixtures/data-rule-parity-vectors.json`, copied from
 * jolliedu's `common/src/agentsecurity/DataRuleParityVectors.json`) and the catalog's own vectors
 * (`test/fixtures/data-rule-catalog.json`, copied from its `common/src/agentsecurity/DataRuleCatalog.json`) hold the
 * two together; a change here without the same change at the gateway is a call the two judge differently.
 *
 * ⚠ A VALIDATOR IS ENGINE CODE, NAMED WITH ITS VERSION. A built-in rule names its validator and the version the
 * gateway's release runs (`VALIDATOR_VERSIONS`); a rule naming one this engine does not have, at that version, does not
 * compile, so its set is never used rather than checked by a validator that judges differently.
 *
 * ⚠ A SET IS NAMED BY ITS CONTENT. Its revision is the first 16 hex characters of the SHA-256 of the key-sorted JSON
 * of `{ schemaVersion, rules }` (`canonicalDeviceSet`), as the gateway computes it; Core does the hashing. A set that
 * hashes to anything else, or has a rule that does not compile, is never used.
 *
 * ⚠ NO RULE CONTENT IS EVER LOGGED OR REPORTED: a phrase is the institution's, and may itself be personal data.
 */
export * as JolliEgressDataRules from "./egress-data-rules.js"

import { decodedAddressVariants } from "./egress-text.js"

/**
 * The device set layouts this engine reads: schema 1 holds phrases and patterns, schema 2 also built-in entries. The
 * gateway writes a set in schema 1 unless it holds a built-in entry, so a set an older engine reads keeps its revision.
 */
export const DEVICE_SET_SCHEMAS: ReadonlySet<number> = new Set([1, 2])

/** The first device set schema whose rules may look for a built-in entry. */
const BUILT_IN_SCHEMA = 2

/** The validators this engine runs, at the version each judges as. */
export const VALIDATOR_VERSIONS: Readonly<Record<ValidatorName, number>> = {
  payment_card: 1,
  us_ssn: 1,
}

/** The revision a set with no rule for the machine is named by. */
export const NO_DEVICE_RULES = "none"

/** A check a built-in entry's matches must pass beyond their shape. */
export type ValidatorName = "payment_card" | "us_ssn"

/** A built-in catalog entry as a device set holds it: its patterns and validator, as the gateway's release ships them. */
export interface BuiltInMatch {
  readonly kind: "built_in"
  readonly catalogId: string
  readonly patterns: ReadonlyArray<string>
  /** The validator's name, as served: one this engine does not run ({@link ValidatorName}) fails the set's compile. */
  readonly validator: string | null
  /** The validator's version; null with no validator. */
  readonly validatorVersion: number | null
}

/** One rule of a device set, as the gateway sends it. */
export interface DeviceRule {
  readonly id: number
  readonly title: string
  readonly countsTypedText: boolean
  readonly match:
    | { readonly kind: "phrases"; readonly phrases: ReadonlyArray<ReadonlyArray<string>> }
    | { readonly kind: "pattern"; readonly pattern: string }
    | BuiltInMatch
}

/** A device set as the gateway serves it. */
export interface DeviceSet {
  readonly schemaVersion: number
  readonly rules: ReadonlyArray<DeviceRule>
}

/** A rule ready to match: the rule, with its matcher parsed once. */
export interface CompiledDeviceRule {
  readonly rule: DeviceRule
  readonly matcher: Matcher
}

/** A device set checked against its revision and compiled, with the institution its refusal names. */
export interface CompiledDeviceSet {
  readonly revision: string
  readonly institution: string
  readonly rules: ReadonlyArray<CompiledDeviceRule>
}

type PatternPosition =
  | { readonly kind: "digit" }
  | { readonly kind: "letter" }
  | { readonly kind: "letter_or_digit" }
  | { readonly kind: "literal"; readonly character: string }

type Matcher =
  | { readonly kind: "phrases"; readonly phrases: ReadonlyArray<ReadonlyArray<string>> }
  | { readonly kind: "pattern"; readonly positions: ReadonlyArray<PatternPosition> }
  | {
      readonly kind: "built_in"
      readonly patterns: ReadonlyArray<ReadonlyArray<PatternPosition>>
      readonly validator: ValidatorName | null
    }

interface FoldedPiece {
  readonly piece: string
  readonly start: number
  readonly end: number
}

interface Tokens {
  readonly tokens: ReadonlyArray<string>
  readonly starts: ReadonlyArray<number>
  readonly ends: ReadonlyArray<number>
}

/** A text the rules run over, folded and tokenized at most once however many rules read it. */
interface PreparedText {
  tokens(): Tokens
  pieces(): ReadonlyArray<FoldedPiece>
}

/** A match: where it stands in the raw text, and the matched text, normalized, which typed text is compared by. */
interface TextMatch {
  readonly start: number
  readonly end: number
  readonly value: string
}

const MIN_PATTERN_LENGTH = 4
const MAX_PATTERN_LENGTH = 64
const MAX_PATTERN_CHARACTERS = 100
const MAX_PHRASES = 50
const MAX_PHRASE_WORDS = 200

/** The most raw characters normalized together, so a long run of combining marks stays linear. */
const MAX_CLUSTER_CHARACTERS = 32

const CJK_WORD_CHARACTER =
  /^(?=[\p{L}\p{N}])[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}]$/u
const WORD_CHARACTER = /^[\p{L}\p{N}\p{M}]$/u
const DIGIT = /^\p{Nd}$/u
const LETTER = /^\p{L}$/u
const LETTER_OR_DIGIT = /^[\p{L}\p{N}]$/u

const PLACEHOLDERS: Readonly<Record<string, "digit" | "letter" | "letter_or_digit">> = {
  "#": "digit",
  "@": "letter",
  "?": "letter_or_digit",
}

/** A web address, which the gateway reads in its decoded forms too. */
const ADDRESS = /^https?:\/\//i
const EMBEDDED_ADDRESS = /https?:\/\/[^\s"'`<>]+/gi
const MAX_EMBEDDED_ADDRESSES = 32

function isCjkWordCharacter(character: string) {
  return CJK_WORD_CHARACTER.test(character)
}

/** Text NFKC-folded and lower-cased, one code point at a time, each pointing at the raw span it came from. */
function foldedPieces(raw: string): Array<FoldedPiece> {
  const pieces: Array<FoldedPiece> = []
  let cluster = ""
  let folded = ""
  let clusterStart = 0
  let clusterCharacters = 0
  let index = 0

  function flushCluster() {
    for (const piece of folded.toLowerCase()) pieces.push({ piece, start: clusterStart, end: index })
  }

  function startCluster(character: string, characterFolded: string) {
    if (cluster !== "") flushCluster()
    cluster = character
    folded = characterFolded
    clusterStart = index
    clusterCharacters = 1
  }

  for (const character of raw) {
    const ascii = character.charCodeAt(0) < 0x80
    const characterFolded = ascii ? character : character.normalize("NFKC")
    const joined =
      !ascii && cluster !== "" && clusterCharacters < MAX_CLUSTER_CHARACTERS
        ? (cluster + character).normalize("NFKC")
        : undefined
    if (joined !== undefined && joined !== folded + characterFolded) {
      cluster += character
      folded = joined
      clusterCharacters++
      index += character.length
      continue
    }
    startCluster(character, characterFolded)
    index += character.length
  }
  if (cluster !== "") flushCluster()
  return pieces
}

/** Lower-cased, NFKC-folded word tokens, each CJK letter or number its own token, as the gateway tokenizes text. */
function tokenize(raw: string): Tokens {
  const tokens: Array<string> = []
  const starts: Array<number> = []
  const ends: Array<number> = []
  let word = ""
  let wordStart = -1
  let wordEnd = -1

  function flushWord() {
    if (word !== "") {
      tokens.push(word.normalize("NFKC").toLowerCase())
      starts.push(wordStart)
      ends.push(wordEnd)
    }
    word = ""
    wordStart = -1
    wordEnd = -1
  }

  for (const folded of foldedPieces(raw)) {
    if (isCjkWordCharacter(folded.piece)) {
      flushWord()
      tokens.push(folded.piece)
      starts.push(folded.start)
      ends.push(folded.end)
      continue
    }
    if (!WORD_CHARACTER.test(folded.piece)) {
      flushWord()
      continue
    }
    if (word === "") wordStart = folded.start
    word += folded.piece
    wordEnd = folded.end
  }
  flushWord()
  return { tokens, starts, ends }
}

function prepare(raw: string): PreparedText {
  let tokens: Tokens | undefined
  let pieces: ReadonlyArray<FoldedPiece> | undefined
  return {
    tokens: () => (tokens ??= tokenize(raw)),
    pieces: () => (pieces ??= foldedPieces(raw)),
  }
}

/** A pattern without the spaces around it, keeping a trailing one a `\` escapes. */
function trimPattern(pattern: string) {
  const characters = [...pattern.trimStart()]
  let end = characters.length
  while (end > 0 && /\s/u.test(characters[end - 1])) {
    let escapes = 0
    while (end - 2 - escapes >= 0 && characters[end - 2 - escapes] === "\\") escapes++
    if (escapes % 2 === 1) break
    end--
  }
  return characters.slice(0, end).join("")
}

/** A pattern's positions, or undefined when it is no pattern the gateway would have compiled. */
function parsePattern(pattern: string): ReadonlyArray<PatternPosition> | undefined {
  const positions: Array<PatternPosition> = []
  const characters = [...trimPattern(pattern)]
  if (characters.length === 0 || characters.length > MAX_PATTERN_CHARACTERS) return undefined
  let literals = ""
  function flushLiterals() {
    for (const folded of foldedPieces(literals)) positions.push({ kind: "literal", character: folded.piece })
    literals = ""
  }
  for (let index = 0; index < characters.length; index++) {
    const character = characters[index]
    if (character === "\\") {
      const next = characters[index + 1]
      if (next === undefined) return undefined
      literals += next
      index++
      continue
    }
    const placeholder = PLACEHOLDERS[character]
    if (placeholder === undefined) {
      literals += character
      continue
    }
    flushLiterals()
    positions.push({ kind: placeholder })
    if (positions.length > MAX_PATTERN_LENGTH) return undefined
  }
  flushLiterals()
  if (positions.length > MAX_PATTERN_LENGTH || positions.length < MIN_PATTERN_LENGTH) return undefined
  return positions
}

function isStringArray(value: unknown): value is ReadonlyArray<string> {
  return Array.isArray(value) && value.every((each) => typeof each === "string")
}

/** The validators this engine runs, by name, at their versions. */
const VALIDATORS: ReadonlyMap<string, { readonly name: ValidatorName; readonly version: number }> = new Map(
  (["payment_card", "us_ssn"] as const).map((name) => [name, { name, version: VALIDATOR_VERSIONS[name] }]),
)

/**
 * The validator a match names, or null for none, when this engine runs it at that version; undefined otherwise, as
 * any other judges differently or is unknown here.
 */
function validatorOf(validator: unknown, version: unknown): ValidatorName | null | undefined {
  if (validator === null) return version === null ? null : undefined
  const known = typeof validator === "string" ? VALIDATORS.get(validator) : undefined
  return known !== undefined && known.version === version ? known.name : undefined
}

/** A served match's fields, each unchecked until read: the set is the gateway's JSON. */
interface ServedMatch {
  readonly kind?: unknown
  readonly catalogId?: unknown
  readonly pattern?: unknown
  readonly phrases?: unknown
  readonly patterns?: unknown
  readonly validator?: unknown
  readonly validatorVersion?: unknown
}

/**
 * A built-in entry's matcher, or undefined when it names no entry, a pattern does not parse, or its validator is not one
 * this engine runs.
 */
function builtInMatcherOf(match: ServedMatch): Matcher | undefined {
  if (typeof match.catalogId !== "string" || match.catalogId === "") return undefined
  if (!isStringArray(match.patterns) || match.patterns.length === 0) return undefined
  const validator = validatorOf(match.validator, match.validatorVersion)
  if (validator === undefined) return undefined
  const patterns: Array<ReadonlyArray<PatternPosition>> = []
  for (const pattern of match.patterns) {
    const positions = parsePattern(pattern)
    if (!positions) return undefined
    patterns.push(positions)
  }
  return { kind: "built_in", patterns, validator }
}

/**
 * A rule's matcher, or undefined when it does not compile: a set holding one is never used. The set is the gateway's
 * JSON, so a kind or a field this engine does not know is no rule it compiles, never one it guesses at.
 */
function matcherOf(rule: DeviceRule): Matcher | undefined {
  const served: unknown = rule.match
  if (typeof served !== "object" || served === null) return undefined
  const match: ServedMatch = served
  if (match.kind === "pattern") {
    const positions = typeof match.pattern === "string" ? parsePattern(match.pattern) : undefined
    return positions && { kind: "pattern", positions }
  }
  if (match.kind === "built_in") return builtInMatcherOf(match)
  if (match.kind !== "phrases") return undefined
  const phrases = match.phrases
  if (!Array.isArray(phrases) || phrases.length === 0 || phrases.length > MAX_PHRASES) return undefined
  if (phrases.some((phrase) => !isStringArray(phrase) || phrase.length === 0 || phrase.length > MAX_PHRASE_WORDS))
    return undefined
  return { kind: "phrases", phrases }
}

/** Whether a character next to a match keeps it from being one: a letter or digit, unless it is a CJK character. */
function joinsMatch(character: string | undefined) {
  return character !== undefined && LETTER_OR_DIGIT.test(character) && !isCjkWordCharacter(character)
}

function positionMatches(position: PatternPosition, character: string) {
  switch (position.kind) {
    case "digit":
      return DIGIT.test(character)
    case "letter":
      return LETTER.test(character) && !isCjkWordCharacter(character)
    case "letter_or_digit":
      return LETTER_OR_DIGIT.test(character) && !isCjkWordCharacter(character)
    case "literal":
      return character === position.character
  }
}

function patternMatches(
  text: PreparedText,
  positions: ReadonlyArray<PatternPosition>,
  accepts?: (value: string) => boolean,
): Array<TextMatch> {
  const pieces = text.pieces()
  const characters = pieces.map((each) => each.piece)
  const matches: Array<TextMatch> = []
  const length = positions.length
  let start = 0
  while (start + length <= characters.length) {
    let matched = !joinsMatch(characters[start - 1]) && !joinsMatch(characters[start + length])
    for (let index = 0; matched && index < length; index++)
      matched = positionMatches(positions[index], characters[start + index])
    const value = matched ? characters.slice(start, start + length).join("") : ""
    // A shape `accepts` refuses (a validator's lookalike) is no match, so a match may still start inside it.
    if (!matched || (accepts !== undefined && !accepts(value))) {
      start++
      continue
    }
    matches.push({ start: pieces[start].start, end: pieces[start + length - 1].end, value })
    // Matches never overlap: the next one starts after this one.
    start += length
  }
  return matches
}

function phraseMatches(text: PreparedText, phrases: ReadonlyArray<ReadonlyArray<string>>): Array<TextMatch> {
  const tokens = text.tokens()
  const matches: Array<TextMatch> = []
  for (const phrase of phrases) {
    for (let start = 0; start + phrase.length <= tokens.tokens.length; start++) {
      let matched = true
      for (let index = 0; matched && index < phrase.length; index++)
        matched = tokens.tokens[start + index] === phrase[index]
      if (matched)
        matches.push({
          value: phrase.join(" "),
          start: tokens.starts[start],
          end: tokens.ends[start + phrase.length - 1],
        })
    }
  }
  return matches.sort((left, right) => left.start - right.start || right.end - left.end)
}

/** A decimal digit in any script. */
const DECIMAL_DIGIT = /^\p{Nd}$/u

/**
 * A decimal digit's value, in any script. Unicode encodes each script's digits 0 to 9 in one ascending run (some runs
 * sit back to back, as the mathematical digits do), so a digit's value is how far it stands from the start of its run,
 * counted in tens.
 */
function digitValue(character: string) {
  const point = character.codePointAt(0) ?? 0
  let start = point
  while (start > 0 && point - start < 100 && DECIMAL_DIGIT.test(String.fromCodePoint(start - 1))) start--
  return (point - start) % 10
}

/** A matched text's decimal digits as ASCII, everything else (spaces, dashes) left out. */
function asciiDigitsOf(text: string) {
  let digits = ""
  for (const character of text) if (DECIMAL_DIGIT.test(character)) digits += String(digitValue(character))
  return digits
}

/**
 * What a built-in match is compared by, so the same number counts as the same value however it was written: its
 * letters, and its decimal digits as ASCII (so "٤١١١" is "4111"); spaces, dashes and other separators left out.
 */
function builtInValueOf(text: string) {
  let value = ""
  for (const character of text) {
    if (DECIMAL_DIGIT.test(character)) {
      value += String(digitValue(character))
      continue
    }
    if (LETTER.test(character)) value += character
  }
  return value
}

/** The Luhn checksum every payment card number carries in its last digit. */
function passesLuhn(digits: string) {
  let sum = 0
  for (let index = 0; index < digits.length; index++) {
    let digit = Number(digits[digits.length - 1 - index])
    if (index % 2 === 1) {
      digit *= 2
      if (digit > 9) digit -= 9
    }
    sum += digit
  }
  return digits.length > 0 && sum % 10 === 0
}

function between(value: number, low: number, high: number) {
  return value >= low && value <= high
}

/**
 * Whether a number is a length some card brand issues with that prefix: Visa, Mastercard, American Express, Discover,
 * JCB, Diners Club and UnionPay. A number no brand issues ("0000 0000 0000 0000" passes Luhn) is not a card.
 */
function isCardBrandNumber(digits: string) {
  const length = digits.length
  const two = Number(digits.slice(0, 2))
  const three = Number(digits.slice(0, 3))
  const four = Number(digits.slice(0, 4))
  if (digits.startsWith("4")) return length === 13 || length === 16 || length === 19
  if (between(two, 51, 55) || between(four, 2221, 2720)) return length === 16
  if (two === 34 || two === 37) return length === 15
  if (digits.startsWith("6011") || two === 65 || between(three, 644, 649) || between(four, 3528, 3589) || two === 62)
    return between(length, 16, 19)
  if (between(three, 300, 305) || two === 36 || two === 38 || two === 39) return between(length, 14, 19)
  return false
}

/**
 * Whether a nine-digit number is one the Social Security Administration issues: never area 000, 666 or 900 to 999,
 * group 00 or serial 0000, nor the two numbers printed on sample cards and in advertising.
 */
function isIssuedSsn(digits: string) {
  if (digits.length !== 9 || digits === "078051120" || digits === "219099999") return false
  const area = Number(digits.slice(0, 3))
  return area !== 0 && area !== 666 && area < 900 && digits.slice(3, 5) !== "00" && digits.slice(5) !== "0000"
}

/** Whether a match of a built-in entry passes the entry's validator. */
function passesValidator(validator: ValidatorName, matchedText: string) {
  const digits = asciiDigitsOf(matchedText)
  switch (validator) {
    case "payment_card":
      return isCardBrandNumber(digits) && passesLuhn(digits)
    case "us_ssn":
      return isIssuedSsn(digits)
  }
}

/**
 * A built-in entry's matches: each pattern's, in order. Its validator runs as each pattern scans, so a lookalike just
 * before a real number ("exp 2024 4111 1111 1111 1111") never hides it. Where two patterns match overlapping text the
 * earlier match is kept (the longer one where both start together), so a number is found once.
 */
function builtInMatches(
  text: PreparedText,
  patterns: ReadonlyArray<ReadonlyArray<PatternPosition>>,
  validator: ValidatorName | null,
): Array<TextMatch> {
  const accepts = (value: string) => validator === null || passesValidator(validator, value)
  const found = patterns
    .flatMap((positions) => patternMatches(text, positions, accepts))
    .sort((left, right) => left.start - right.start || right.end - left.end)
  const kept: Array<TextMatch> = []
  for (const match of found) {
    const last = kept.at(-1)
    if (last !== undefined && match.start < last.end) continue
    kept.push({ ...match, value: builtInValueOf(match.value) })
  }
  return kept
}

function findMatches(text: PreparedText, matcher: Matcher): Array<TextMatch> {
  switch (matcher.kind) {
    case "phrases":
      return phraseMatches(text, matcher.phrases)
    case "pattern":
      return patternMatches(text, matcher.positions)
    case "built_in":
      return builtInMatches(text, matcher.patterns, matcher.validator)
  }
}

/** A phrase as the gateway compiles it: the token run it matches. */
export function phraseTokens(phrase: string): ReadonlyArray<string> {
  return tokenize(phrase.trim()).tokens
}

/**
 * A rule's matched values in any of a call's texts, as the gateway's hit holds them, or undefined when the rule does
 * not compile. A decoded form repeating what an earlier form found adds nothing; unless the rule counts typed text, a
 * value the student typed themselves is excused.
 */
export function matchesOf(
  rule: DeviceRule,
  texts: ReadonlyArray<string>,
  askerTexts: ReadonlyArray<string>,
): ReadonlyArray<string> | undefined {
  const matcher = matcherOf(rule)
  return matcher && valuesOf({ rule, matcher }, texts.map(prepare), askerTexts.map(prepare))
}

/** The raw text of each of a rule's matches in a text, in order, or undefined when the rule does not compile. */
export function matchedTextsOf(rule: DeviceRule, text: string): ReadonlyArray<string> | undefined {
  const matcher = matcherOf(rule)
  return matcher && findMatches(prepare(text), matcher).map((match) => text.slice(match.start, match.end))
}

function valuesOf(
  compiled: CompiledDeviceRule,
  texts: ReadonlyArray<PreparedText>,
  askers: ReadonlyArray<PreparedText>,
): Array<string> {
  let typed: Set<string> | undefined
  const seen = new Set<string>()
  const values: Array<string> = []
  for (const [index, text] of texts.entries()) {
    for (const match of findMatches(text, compiled.matcher)) {
      if (index > 0 && seen.has(match.value)) continue
      if (!compiled.rule.countsTypedText) {
        typed ??= new Set(askers.flatMap((asker) => findMatches(asker, compiled.matcher).map((each) => each.value)))
        if (typed.has(match.value)) continue
      }
      seen.add(match.value)
      values.push(match.value)
    }
  }
  return values
}

/**
 * The key-sorted JSON of a device set's `{ schemaVersion, rules }`, whose SHA-256 names a set with rules. Core hashes
 * it; a set without rules is named `empty`.
 */
export function canonicalDeviceSet(set: DeviceSet) {
  return JSON.stringify({ schemaVersion: set.schemaVersion, rules: set.rules }, sortKeys)
}

function sortKeys(_key: string, value: unknown) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value
  return Object.fromEntries(Object.entries(value).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)))
}

/**
 * A served set checked and compiled. Throws when it is not the revision asked for (named by `revisionOf`), is a schema
 * this engine does not read, or holds a rule that does not compile or that its schema cannot hold: a set the gateway
 * would not have written is never used in part. The rule store turns the throw into a `guard_error` report and refuses
 * the step's outlet calls as unchecked.
 */
export function compileDeviceSet(
  revision: string,
  served: DeviceSet & { readonly institution: string },
  revisionOf: (set: DeviceSet) => string,
): CompiledDeviceSet {
  if (!DEVICE_SET_SCHEMAS.has(served.schemaVersion)) throw new Error(`device set schema ${served.schemaVersion}`)
  const set = { schemaVersion: served.schemaVersion, rules: served.rules }
  if (revisionOf(set) !== revision) throw new Error("device set does not hash to its revision")
  const rules = set.rules.map((rule) => {
    const matcher = matcherOf(rule)
    if (!matcher || (matcher.kind === "built_in" && set.schemaVersion < BUILT_IN_SCHEMA))
      throw new Error(`device rule ${rule.id} does not compile`)
    return { rule, matcher }
  })
  return { revision, institution: served.institution, rules }
}

/**
 * The texts a call's rules run over, as the gateway reads them: an address and its decoded forms, or a text with the
 * decoded forms of the addresses inside it.
 */
export function ruleTextsOf(text: string): ReadonlyArray<string> {
  if (ADDRESS.test(text)) return decodedAddressVariants(text)
  const embedded = [...text.matchAll(EMBEDDED_ADDRESS)].slice(0, MAX_EMBEDDED_ADDRESSES)
  return [text, ...embedded.flatMap((address) => decodedAddressVariants(address[0]).slice(1))]
}

/**
 * The first rule, in rule order, that matches any of a call's texts, or undefined. Unless the rule counts typed text,
 * a match is excused when the student typed that same value themselves.
 */
export function firstHit(
  set: CompiledDeviceSet,
  texts: ReadonlyArray<string>,
  askerTexts: ReadonlyArray<string>,
): DeviceRule | undefined {
  return prepareRuleCheck(askerTexts)(set, texts)
}

/** Reuse the student's normalized text across calls while checking each payload against its current rule set. */
export function prepareRuleCheck(askerTexts: ReadonlyArray<string>) {
  const askers = askerTexts.map(prepare)
  return (set: CompiledDeviceSet, texts: ReadonlyArray<string>) => {
    const prepared = texts.map(prepare)
    return set.rules.find((compiled) => valuesOf(compiled, prepared, askers).length > 0)?.rule
  }
}

/** What a call refused for a data rule carries after its marker. */
export function blockedText(institution: string, title: string) {
  return `Blocked: this call carried a match for ${institution}'s rule "${title}".`
}
