/**
 * READING THE ONE JSON OBJECT A SHORT MODEL CALL WAS ASKED TO WRITE AS TEXT.
 *
 * Used by the course turn's source selection (`JolliSources.select`), whose reply is JSON rather
 * than a tool call: a tool call would hand the object over already separated from prose, but a call
 * that keeps the student's own model and reasoning setting cannot force one on every provider, so
 * the object is read out of the text instead.
 *
 * ⚠ THE COURSE INTENT CLASSIFICATION THAT ONCE SHARED THIS IS GONE FROM THIS PROCESS. A course
 * session's turns are decided by the Jolli gateway now, on the server, so the selection is the only
 * reader here. The quote repair is kept for it: the failure it was ported for — a model quoting words
 * with plain double quotes — breaks a selection reply just the same.
 */
export * as JolliReplyJson from "./reply-json.js"

import { Option, Schema } from "effect"

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

const OPEN_REASONING = "<think>"
const CLOSE_REASONING = "</think>"
const MAX_OBJECT_CANDIDATES = 64

/**
 * The reply without the reasoning a model wrote inline, as R1- and QwQ-style models do over an
 * OpenAI-compatible endpoint. Reasoning a provider reports as reasoning never reaches the reply text.
 *
 * Three shapes are dropped: a closed `<think>…</think>` block; everything up to a closing tag that
 * has no opening one, because a chat template that opens the block itself sends only its end; and an
 * opening tag still waiting for its end, because that is reasoning still being written.
 */
export function withoutInlineReasoning(text: string) {
  const visible: string[] = []
  let start = 0
  for (;;) {
    const open = text.indexOf(OPEN_REASONING, start)
    if (open === -1) break
    const close = text.indexOf(CLOSE_REASONING, open + OPEN_REASONING.length)
    if (close === -1) break
    visible.push(text.slice(start, open))
    start = close + CLOSE_REASONING.length
  }
  visible.push(text.slice(start))
  const closed = visible.join("")
  const orphan = closed.lastIndexOf(CLOSE_REASONING)
  const after = orphan === -1 ? closed : closed.slice(orphan + CLOSE_REASONING.length)
  const open = after.indexOf(OPEN_REASONING)
  return open === -1 ? after : after.slice(0, open)
}

type ParsedObject<A> =
  | { readonly kind: "ok"; readonly value: A }
  | { readonly kind: "missing" }
  | { readonly kind: "invalid" }

type UnexpectedObject = { readonly kind: "unexpected"; readonly value: unknown }

/** Reads the first matching JSON object, past inline reasoning and braces in the surrounding prose. */
export function parseObject(text: string): ParsedObject<unknown>
export function parseObject<A>(
  text: string,
  decode: (value: unknown) => Option.Option<A>,
): ParsedObject<A> | UnexpectedObject
export function parseObject<A>(
  text: string,
  decode?: (value: unknown) => Option.Option<A>,
): ParsedObject<unknown> | UnexpectedObject {
  const reply = withoutInlineReasoning(text)
  let offset = 0
  let invalid = false
  let unexpected: UnexpectedObject | undefined
  // Unmatched prose braces may force another scan from a later opening. Bound the number of scans.
  for (let count = 0; count < MAX_OBJECT_CANDIDATES; count++) {
    const start = reply.indexOf("{", offset)
    if (start === -1) break
    const candidate = readCandidate(reply, start)
    if (candidate.kind === "ok") {
      const value = decode ? decode(candidate.value) : Option.some(candidate.value)
      if (Option.isSome(value)) return { kind: "ok", value: value.value }
      unexpected ??= { kind: "unexpected", value: candidate.value }
      // A nested object inside valid JSON is not another top-level reply.
      offset = candidate.end
      continue
    }
    invalid ||= candidate.kind === "invalid"
    // Braces in prose can be bypassed. Once an object starts with a quoted key, its child
    // objects are part of that candidate even when the object is malformed or incomplete.
    if (afterWhitespace(reply, start + 1) === '"') {
      if (candidate.kind === "missing") break
      offset = candidate.end
      continue
    }
    offset = start + 1
  }
  return unexpected ?? { kind: invalid ? "invalid" : "missing" }
}

/** The first balanced JSON object in a reply, ignoring braces inside strings, or undefined. */
export function extractObject(text: string) {
  return objectAt(text, text.indexOf("{"), false)?.json
}

function readCandidate(
  text: string,
  start: number,
):
  | { readonly kind: "ok"; readonly value: unknown; readonly end: number }
  | { readonly kind: "invalid"; readonly end: number }
  | { readonly kind: "missing" } {
  const strict = objectAt(text, start, false)
  if (strict) {
    const value = decodeJson(strict.json)
    if (Option.isSome(value)) return { kind: "ok", value: value.value, end: strict.end }
  }
  const repaired = objectAt(text, start, true)
  if (repaired) {
    const value = decodeJson(repaired.json)
    if (Option.isSome(value)) return { kind: "ok", value: value.value, end: repaired.end }
  }
  if (!strict && !repaired) return { kind: "missing" }
  return { kind: "invalid", end: Math.max(strict?.end ?? start, repaired?.end ?? start) }
}

/**
 * Find a balanced span, repairing stray quotes only after strict JSON parsing failed. The repair
 * treats a quote inside a string as content when no JSON delimiter or end follows it, matching how
 * the course search accepts a model's ordinary double-quoted quotations.
 */
function objectAt(text: string, start: number, repair: boolean) {
  if (start === -1) return undefined
  let depth = 0
  let inString = false
  let escaped = false
  let repaired = ""
  let copied = start
  for (let index = start; index < text.length; index++) {
    const char = text[index]
    if (escaped) {
      escaped = false
      continue
    }
    if (inString) {
      escaped = char === "\\"
      if (char === '"' && repair && strayQuote(text, index)) {
        repaired += text.slice(copied, index) + "\\"
        copied = index
        continue
      }
      inString = char !== '"'
      continue
    }
    if (char === '"') {
      inString = true
      continue
    }
    if (char === "{") depth++
    if (char === "}" && --depth === 0) return { json: repaired + text.slice(copied, index + 1), end: index + 1 }
  }
  return undefined
}

function strayQuote(text: string, index: number) {
  const next = afterWhitespace(text, index + 1)
  return next !== undefined && !",}]:".includes(next)
}

function afterWhitespace(text: string, index: number) {
  while (index < text.length && /\s/u.test(text[index])) index++
  return index < text.length ? text[index] : undefined
}
