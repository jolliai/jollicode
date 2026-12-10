/**
 * THE INSTITUTION'S DATA RULES, AS JOLLI CODE CHECKS THEM ON THE STUDENT'S MACHINE BEFORE A NETWORK CALL LEAVES IT.
 *
 * A data rule looks for words or phrases (each a run of word tokens) or a fixed-length pattern (`#` a digit, `@` a
 * letter, `?` a letter or a digit, `\` makes the next character literal). The gateway sends a step's device set, only
 * its rules in Enforce on Jolli Code network calls, and this module matches a call against it.
 *
 * ⚠ A PORT OF THE GATEWAY'S MATCHER, AND IT MUST MATCH ALIKE. Text is NFKC-folded and lower-cased in the smallest runs
 * that normalize alike together and apart, each Han, Hiragana, Katakana or Hangul letter its own token, exactly as the
 * gateway folds it. The shared parity vectors (`test/fixtures/data-rule-parity-vectors.json`, copied from jolliedu's
 * `common/src/agentsecurity/DataRuleParityVectors.json`) hold the two together; a
 * change here without the same change at the gateway is a call the two judge differently.
 *
 * ⚠ A SET IS NAMED BY ITS CONTENT. Its revision is the first 16 hex characters of the SHA-256 of the key-sorted JSON
 * of `{ schemaVersion, rules }`, as the gateway computes it; a set that hashes to anything else, or has a rule that does
 * not compile, is never used.
 *
 * ⚠ NO RULE CONTENT IS EVER LOGGED OR REPORTED: a phrase is the institution's, and may itself be personal data.
 */
export * as JolliEgressDataRules from "./egress-data-rules"

import { createHash } from "node:crypto"
import { decodedAddressVariants } from "./egress-text"

/** The device set layout this engine reads. */
export const DEVICE_SET_SCHEMA = 1

/** The revision a set with no rule for the machine is named by. */
export const NO_DEVICE_RULES = "none"

/** One rule of a device set, as the gateway sends it. */
export interface DeviceRule {
  readonly id: number
  readonly title: string
  readonly countsTypedText: boolean
  readonly match:
    | { readonly kind: "phrases"; readonly phrases: ReadonlyArray<ReadonlyArray<string>> }
    | { readonly kind: "pattern"; readonly pattern: string }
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

/** A match: the matched text, normalized, which typed text is compared by. */
interface TextMatch {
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
    if (character.charCodeAt(0) < 0x80) {
      startCluster(character, character)
    } else {
      const characterFolded = character.normalize("NFKC")
      const joined =
        cluster !== "" && clusterCharacters < MAX_CLUSTER_CHARACTERS
          ? (cluster + character).normalize("NFKC")
          : undefined
      if (joined !== undefined && joined !== folded + characterFolded) {
        cluster += character
        folded = joined
        clusterCharacters++
      } else {
        startCluster(character, characterFolded)
      }
    }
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

  for (const { piece, start, end } of foldedPieces(raw)) {
    if (isCjkWordCharacter(piece)) {
      flushWord()
      tokens.push(piece)
      starts.push(start)
      ends.push(end)
    } else if (WORD_CHARACTER.test(piece)) {
      if (word === "") wordStart = start
      word += piece
      wordEnd = end
    } else {
      flushWord()
    }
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
    for (const { piece } of foldedPieces(literals)) positions.push({ kind: "literal", character: piece })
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

/** A rule's matcher, or undefined when it does not compile: a set holding one is never used. */
function matcherOf(rule: DeviceRule): Matcher | undefined {
  if (rule.match.kind === "pattern") {
    const positions = parsePattern(rule.match.pattern)
    return positions && { kind: "pattern", positions }
  }
  const phrases = rule.match.phrases
  if (phrases.length === 0 || phrases.length > MAX_PHRASES) return undefined
  if (phrases.some((phrase) => phrase.length === 0 || phrase.length > MAX_PHRASE_WORDS)) return undefined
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

function patternMatches(text: PreparedText, positions: ReadonlyArray<PatternPosition>): Array<TextMatch> {
  const characters = text.pieces().map((each) => each.piece)
  const matches: Array<TextMatch> = []
  const length = positions.length
  let start = 0
  while (start + length <= characters.length) {
    let matched = !joinsMatch(characters[start - 1]) && !joinsMatch(characters[start + length])
    for (let index = 0; matched && index < length; index++)
      matched = positionMatches(positions[index], characters[start + index])
    if (!matched) {
      start++
      continue
    }
    matches.push({ value: characters.slice(start, start + length).join("") })
    // Matches never overlap: the next one starts after this one.
    start += length
  }
  return matches
}

function phraseMatches(text: PreparedText, phrases: ReadonlyArray<ReadonlyArray<string>>): Array<TextMatch> {
  const { tokens, starts, ends } = text.tokens()
  const matches: Array<TextMatch & { start: number; end: number }> = []
  for (const phrase of phrases) {
    for (let start = 0; start + phrase.length <= tokens.length; start++) {
      let matched = true
      for (let index = 0; matched && index < phrase.length; index++) matched = tokens[start + index] === phrase[index]
      if (matched) matches.push({ value: phrase.join(" "), start: starts[start], end: ends[start + phrase.length - 1] })
    }
  }
  return matches.sort((left, right) => left.start - right.start || right.end - left.end)
}

function findMatches(text: PreparedText, matcher: Matcher): Array<TextMatch> {
  return matcher.kind === "phrases" ? phraseMatches(text, matcher.phrases) : patternMatches(text, matcher.positions)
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

function valuesOf(
  { rule, matcher }: CompiledDeviceRule,
  texts: ReadonlyArray<PreparedText>,
  askers: ReadonlyArray<PreparedText>,
): Array<string> {
  let typed: Set<string> | undefined
  const seen = new Set<string>()
  const values: Array<string> = []
  for (const [index, text] of texts.entries()) {
    for (const { value } of findMatches(text, matcher)) {
      if (index > 0 && seen.has(value)) continue
      if (!rule.countsTypedText) {
        typed ??= new Set(askers.flatMap((asker) => findMatches(asker, matcher).map((match) => match.value)))
        if (typed.has(value)) continue
      }
      seen.add(value)
      values.push(value)
    }
  }
  return values
}

/** The first 16 hex characters of the SHA-256 of a device set's key-sorted JSON, as the gateway names it. */
export function revisionOf(set: DeviceSet) {
  if (set.rules.length === 0) return "empty"
  return createHash("sha256")
    .update(JSON.stringify({ schemaVersion: set.schemaVersion, rules: set.rules }, sortKeys))
    .digest("hex")
    .slice(0, 16)
}

function sortKeys(_key: string, value: unknown) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value
  return Object.fromEntries(Object.entries(value).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)))
}

/**
 * A served set checked and compiled. Throws when it is not the revision asked for, is a schema this engine does not
 * read, or holds a rule that does not compile: a set the gateway would not have written is never used in part.
 */
export function compileDeviceSet(
  revision: string,
  served: DeviceSet & { readonly institution: string },
): CompiledDeviceSet {
  if (served.schemaVersion !== DEVICE_SET_SCHEMA) throw new Error(`device set schema ${served.schemaVersion}`)
  const set = { schemaVersion: served.schemaVersion, rules: served.rules }
  if (revisionOf(set) !== revision) throw new Error("device set does not hash to its revision")
  const rules = set.rules.map((rule) => {
    const matcher = matcherOf(rule)
    if (!matcher) throw new Error(`device rule ${rule.id} does not compile`)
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
  return [text, ...embedded.flatMap(([address]) => decodedAddressVariants(address).slice(1))]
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
  const prepared = texts.map(prepare)
  const askers = askerTexts.map(prepare)
  return set.rules.find((compiled) => valuesOf(compiled, prepared, askers).length > 0)?.rule
}

/** What a call refused for a data rule carries after its marker. */
export function blockedText(institution: string, title: string) {
  return `Blocked: this call carried a match for ${institution}'s rule "${title}".`
}
