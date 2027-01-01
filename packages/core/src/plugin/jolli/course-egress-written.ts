import type { Payload } from "./course-egress-evidence.js"

/**
 * Text the model cannot have written. Output of other tools does not count: the model can copy what it saw in a PDF
 * into a file, a command or a local page, and have it read back as if it had always been there.
 */
export interface Written {
  readonly student: ReadonlyArray<string>
  /** Results of the web search tool. */
  readonly web: ReadonlyArray<string>
}

/**
 * Whether everything the model chose in a call was already written out by the student or a web search. After a tool
 * returned a PDF or image, whose content is not checked, only such a call is known to carry none of it. This is the
 * rule of Claude's web fetch tool, which only fetches addresses that already appeared in the conversation.
 *
 * A shell command never is: any path it opens can lead to a remote mount, and curl follows redirects without asking.
 */
export function alreadyWritten(payload: Payload, written: Written) {
  if (payload.query !== undefined) {
    const query = payload.query
    // Only a whole student-supplied line can authorize a search, never a sequence of fragments.
    if (!/\S.*\S/u.test(query)) return false
    return written.student.some((text) => text.split(/\r\n?|\n|\u2028|\u2029/).includes(query))
  }
  if (!payload.address) return false
  const target = URL.parse(payload.address.url)
  if (!target) return false
  // The server chose a redirect's address. Staying on its site tells that site nothing it did not write itself, while
  // a page the model wrote to a local server could name any other.
  const from = payload.address.redirectedFrom && URL.parse(payload.address.redirectedFrom)
  if (from && site(from) === site(target)) return true
  const address = sent(target)
  return [...written.student, ...written.web].some((text) => names(text, address))
}

const site = (url: URL) => url.hostname.replace(/^www\./, "")

/** The address a request carries. A fragment stays in the client. */
function sent(url: URL) {
  url.hash = ""
  return url.href
}

const MAX_ADDRESS = 8192

/** An address runs to whitespace or an angle bracket, or to the comma before the next address. */
const ADDRESS = /https?:\/\/(?:(?![,;|]https?:\/\/)[^\s<>]){1,8192}/gi

/**
 * Where an address may end or go on: at an emoji, at any character outside ASCII but letters, digits and accents (`〇`
 * is a digit, `①` is not), and before the next address when no ASCII character separates them. Chinese text puts these
 * directly after an address, but page titles contain them too. Every other character continues it, Chinese letters
 * included: a longer address never vouches for its beginning.
 */
const MARK =
  /[#*\d]\uFE0F?\u20E3|\p{Extended_Pictographic}|[^!-~\p{L}\p{Nd}\p{Nl}\p{Mn}\p{Mc}]|(?<=[^!-~])(?=https?:\/\/)/giu

const MAX_MARKS = 8

/** What closes an address that directly follows one of these, as in a Markdown link or a quoted string. */
const CLOSING = new Map([
  ["(", ")"],
  ["[", "]"],
  ["{", "}"],
  ['"', '"'],
  ["'", "'"],
  ["`", "`"],
  ["|", "|"],
])

/** Whether a text names an address. Both are read as addresses, so any spelling of the same one is recognized. */
function names(text: string, address: string) {
  ADDRESS.lastIndex = 0
  for (let match = ADDRESS.exec(text); match; match = ADDRESS.exec(text)) {
    const end = closedAt(match[0], text[match.index - 1])
    const written = end === undefined ? match[0] : match[0].slice(0, end)
    // A paired wrapper establishes the entire destination, including any final punctuation
    // or balanced parentheses in the path. Only prose needs alternative endings.
    if (end !== undefined) {
      ADDRESS.lastIndex = match.index + end + 1
      const url = URL.parse(written)
      if (url && spellings(sent(url)).includes(address)) return true
      continue
    }
    const marks = [...written.matchAll(MARK).take(MAX_MARKS)].map((mark) => mark.index)
    // Another address may follow the first mark.
    ADDRESS.lastIndex = match.index + (marks[0] ?? written.length)
    const readings = marks.map((mark) => written.slice(0, mark))
    if (written.length <= MAX_ADDRESS) readings.push(written)
    if (
      readings.flatMap(endings).some((ending) => {
        const url = URL.parse(ending)
        return url && spellings(sent(url)).includes(address)
      })
    )
      return true
  }
  return false
}

/**
 * Percent-encoding means the same in either case. Only one case throughout counts, as a choice for each letter could
 * carry a message.
 */
function spellings(address: string) {
  const encoded = /%[0-9a-f]{2}/gi
  return [
    address,
    address.replace(encoded, (code) => code.toUpperCase()),
    address.replace(encoded, (code) => code.toLowerCase()),
  ]
}

function closedAt(text: string, opening = "") {
  const closing = CLOSING.get(opening)
  if (!closing) return
  let depth = 1
  for (let index = 0; index < text.length; index++) {
    if (text[index] === closing && --depth === 0) return index
    if (text[index] === opening) depth++
  }
}

/** Punctuation at the very end may belong to the sentence or to the address. */
function endings(address: string) {
  const trailing = /[.,;:!?"'`|*_~]{0,8}$/.exec(address)?.[0].length ?? 0
  return Array.from({ length: trailing + 1 }, (_, cut) => address.slice(0, address.length - cut))
}
