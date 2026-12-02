import { TypedText } from "./typed-text.js"

/**
 * A command's template expanded with the arguments the student typed after it, keeping where in the result
 * those arguments landed.
 *
 * The Jolli gateway checks what the student wrote for personal data, and a command's message is the
 * command file's own text with the arguments spliced in. The ranges say which parts are the student's,
 * so the command file's words — or a skill's whole body — are not read as something the student typed.
 * Ranges are kept in UTF-16 offsets as each argument is appended.
 */

// Match [Image N] as single token, quoted strings, or non-space sequences
const ARGS = /(?:\[Image\s+\d+\]|"[^"]*"|'[^']*'|[^\s"']+)/gi
const QUOTE_TRIM = /^["']|["']$/g

/**
 * The placeholders a command template takes: `$1`..`$n`, whose number is the first group, and `$ARGUMENTS`.
 */
export const PLACEHOLDER = /\$(?:ARGUMENTS|([1-9]\d*))/g

/**
 * Fills `$1`..`$n` and `$ARGUMENTS` with the arguments; the highest numbered placeholder takes every
 * argument from its position on. A template with no placeholder gets the arguments after a blank line.
 *
 * Only the template's own text is searched for placeholders: an argument is inserted as the student
 * typed it, even when it happens to contain `$ARGUMENTS` or `$1` itself.
 */
export function substitute(template: string, raw: string): TypedText.Info {
  const placeholders = Array.from(template.matchAll(PLACEHOLDER))
  if (placeholders.length === 0)
    return raw.trim()
      ? TypedText.trim(TypedText.join([template, "\n\n", TypedText.typed(raw)]))
      : { text: template.trim(), ranges: [] }

  const args = (raw.match(ARGS) ?? []).map((arg) => arg.replace(QUOTE_TRIM, ""))
  const last = placeholders.reduce((highest, match) => Math.max(highest, Number(match[1] ?? 0)), 0)
  const tail = last === 0 ? "" : args.slice(last - 1).join(" ")
  const pieces: string[] = []
  const ranges: TypedText.Range[] = []
  let cursor = 0
  let length = 0
  for (const match of placeholders) {
    const position = Number(match[1])
    const value = match[1] === undefined ? raw : position === last ? tail : (args[position - 1] ?? "")
    pieces.push(template.slice(cursor, match.index), value)
    length += match.index - cursor
    if (value.length > 0) ranges.push([length, length + value.length])
    length += value.length
    cursor = match.index + match[0].length
  }
  pieces.push(template.slice(cursor))
  return TypedText.trim({ text: pieces.join(""), ranges })
}

/** A `` !`command` `` of the template, to be replaced by what the shell prints for it. */
export interface ShellCommand {
  readonly start: number
  readonly end: number
  readonly command: string
}

/**
 * The template's `` !`command` ``s, in order.
 *
 * Only delimiters owned by the template count. This identifies spans, and the host must reject
 * a span that contains any student input before executing it. An opening delimiter from an
 * argument must not hide a command the template opens after it.
 */
export function shellCommands(expansion: TypedText.Info): ShellCommand[] {
  const typed = (index: number) => expansion.ranges.some((range) => range[0] <= index && index < range[1])
  // Every place a command opens, overlapping ones included: one passed over leaves the next place after its
  // start to be read, and one that starts inside a command already taken is part of it.
  const opens = expansion.text.matchAll(new RegExp(`(?=(${/!`([^`]+)`/g.source}))`, "g"))
  return Array.from(opens).reduce<ShellCommand[]>((commands, match) => {
    const start = match.index
    const end = start + match[1].length
    if (start < (commands.at(-1)?.end ?? 0) || typed(start) || typed(start + 1) || typed(end - 1)) return commands
    return [...commands, { start, end, command: match[2] }]
  }, [])
}

/** Replaces each command {@link shellCommands} found with its output, which is the shell's text, not the student's. */
export function withShellOutput(
  expansion: TypedText.Info,
  ran: ReadonlyArray<ShellCommand & { readonly output: string }>,
): TypedText.Info {
  return ran
    .toReversed()
    .reduce((current, shell) => TypedText.splice(current, shell.start, shell.end, shell.output), expansion)
}

export * as CommandTemplate from "./command-template.js"
