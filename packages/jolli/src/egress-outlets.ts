/**
 * THE JOLLI CODE TOOLS WHOSE TEXT LEAVES THE STUDENT'S MACHINE, AND WHICH PART OF A CALL'S ARGUMENTS
 * IS THAT TEXT. Tool ids are the coding client's own: `webfetch`, `websearch` and `bash`.
 *
 * ⚠ A PORT OF THE GATEWAY'S ENGINE, AND IT MUST JUDGE ALIKE. The shared vectors in
 * `egress-rules/vectors.json` hold both to the same answers. The rule table supplies known network
 * programs, wrappers and interpreter options. The engine recognizes a small set of local shell builtins.
 *
 * The scanner can classify some ambiguous syntax conservatively. Runtime evaluation of shell
 * parameters and builtin arguments is outside its analysis. The host needs a separate policy for
 * execution where the outgoing data or network behavior cannot be established.
 */
export * as JolliEgressOutlets from "./egress-outlets.js"

import type { CompiledRules, CompiledWrapper } from "./egress-rules.js"

/** An outlet call, with the text it would send out. */
export interface OutletCall {
  readonly toolName: string
  readonly text: string
}

/** A variable assigned before a command (`KEY=value curl …`): a word to look past for the program. */
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/
/** A command's output can be empty and stays opaque in a literal argument. */
const COMMAND_RESULT = "\0"
/** Arithmetic always contributes a number. The NUL also marks it as dynamic to shell dispatch. */
const ARITHMETIC_RESULT = "\0\x01"

/**
 * The outlet a Jolli Code tool call is, with the text it carries, or undefined for any other tool and
 * for a shell command that runs no network program. A call whose text is missing or empty carries
 * nothing.
 */
export function outletOf(toolName: string, args: unknown, rules: CompiledRules): OutletCall | undefined {
  if (toolName === "bash") {
    const text = stringArg(args, "command")
    return text !== undefined && isNetworkCommand(text, rules) ? { toolName, text } : undefined
  }
  if (toolName !== "webfetch" && toolName !== "websearch") return undefined
  const text = stringArg(args, toolName === "webfetch" ? "url" : "query")
  return text === undefined ? undefined : { toolName, text }
}

/** Whether a shell command may communicate with the network, including dynamically sourced scripts. */
export function isNetworkCommand(line: string, rules: CompiledRules) {
  return networkCommandAt(line, 0, rules)
}

function stringArg(args: unknown, name: string) {
  if (typeof args !== "object" || args === null) return undefined
  // SAFETY: The object check permits a dynamic property read, whose value is still unknown.
  const value = (args as Record<string, unknown>)[name]
  return typeof value === "string" && value.length > 0 ? value : undefined
}

/** Whether a command line, run by a shell `depth` shells deep, runs any program that talks to the network. */
function networkCommandAt(line: string, depth: number, rules: CompiledRules, literals?: string[]): boolean {
  const parsed = simpleCommands(line)
  let network = parsed.ambiguous
  for (const command of parsed.commands) {
    if (literals) for (const word of argumentVariants(command)) literals.push(word)
    if (runsNetworkProgram(command, depth, rules, literals)) {
      if (!literals) return true
      network = true
    }
  }
  return network
}

/**
 * The simple commands of a command line: split at every `;`, `&`, `|`, line break, parenthesis,
 * brace and command substitution. Each substitution has its own quoting context even inside double
 * quotes. Its unknown result stays opaque in the surrounding word.
 */
type ShellFrame = { text: string; quote?: string | undefined; end?: string; arithmeticDepth?: number }
const REDIRECT = /^(?:&>>?|<<<|<<-|<<|<>|<&|>>|>&|>\||[<>])/

/** Match shell delimiters to identify a command substitution beginning with a parenthesized subshell. */
function groupedSubstitutions(line: string) {
  const grouped = new Map<number, "group" | "compound">()
  if (!line.includes("$((")) return grouped
  const frames: Array<{ end?: string; quote?: string | undefined; candidate?: number }> = [{}]
  for (let index = 0; index < line.length; index++) {
    const frame = frames[frames.length - 1]
    const literal = delimiterLiteral(frame, line, index)
    if (literal !== undefined) {
      index = literal
      continue
    }
    const char = line[index]
    if (frame.quote === undefined && char === frame.end) {
      frames.pop()
      if (frame.candidate !== undefined) {
        const closing = groupClosing(line, index + 1)
        if (closing !== "arithmetic") grouped.set(frame.candidate, closing)
      }
      continue
    }
    if (char === "`" || (char === "$" && line[index + 1] === "(")) {
      frames.push({ end: char === "`" ? "`" : ")" })
      if (char === "$") {
        index++
        if (line[index + 1] === "(") {
          frames.push({ end: ")", candidate: index - 1 })
          index++
        }
      }
      continue
    }
    if (frame.quote === undefined && char === "(") frames.push({ end: ")" })
  }
  return grouped
}

/** Consume quotes and literal bytes during delimiter matching. Substitutions remain visible inside double quotes. */
function delimiterLiteral(frame: { quote?: string | undefined }, line: string, index: number) {
  const char = line[index]
  if (char === "\\" && frame.quote !== "'") return index + 1
  if (frame.quote === "'" || frame.quote === "ansi") {
    if (char === "'") frame.quote = undefined
    return index
  }
  if (frame.quote === '"') {
    if (char !== '"') return
    frame.quote = undefined
    return index
  }
  if (line.startsWith("$'", index)) {
    frame.quote = "ansi"
    return index + 1
  }
  if (char === "'" || char === '"') {
    frame.quote = char
    return index
  }
}

/** Distinguish adjacent arithmetic delimiters, a single grouped command, and additional shell syntax. */
function groupClosing(line: string, start: number) {
  let spaced = false
  let next = start
  while (next < line.length) {
    if (line.startsWith("\\\n", next)) {
      next += 2
      continue
    }
    if (!" \t\n".includes(line[next])) break
    spaced = true
    next++
  }
  if (line[next] !== ")") return "compound"
  return spaced ? "group" : "arithmetic"
}

function simpleCommands(line: string) {
  const commands: Array<string> = []
  let ambiguous = false
  const grouped = groupedSubstitutions(line)
  const frames: ShellFrame[] = [{ text: "" }]
  for (let index = 0; index < line.length; index++) {
    const frame = frames[frames.length - 1]
    const char = line[index]
    if (char === "\\" && frame.quote !== "'" && index + 1 < line.length) {
      frame.text += char + line[++index]
      continue
    }
    const quotedEnd = dollarQuote(frame, line, index)
    if (quotedEnd !== undefined) {
      index = quotedEnd
      continue
    }
    if (frame.quote === undefined && char === frame.end) {
      commands.push(frame.text)
      frames.pop()
      continue
    }
    const group = grouped.get(index)
    const substitution = startSubstitution(frames, line, index, group !== undefined)
    if (substitution !== undefined) {
      // Keep checking compound substitutions conservatively while still collecting the group's literal arguments.
      if (group === "compound") ambiguous = true
      index = substitution
      continue
    }
    if (frame.arithmeticDepth !== undefined) {
      // A single closing parenthesis can change an arithmetic expansion into a subshell.
      if (char === "(") frame.arithmeticDepth++
      if (char === ")") frame.arithmeticDepth--
      if (char === ")" && frame.arithmeticDepth === 1 && groupClosing(line, index + 1) !== "arithmetic")
        ambiguous = true
      if (frame.arithmeticDepth === 0) frames.pop()
      continue
    }
    if (frame.quote !== undefined) {
      frame.text += char
      if (char === frame.quote) frame.quote = undefined
      continue
    }
    if (char === "'" || char === '"') {
      frame.quote = char
      frame.text += char
      continue
    }
    // Ampersands and pipes in a redirection operator do not separate commands.
    const operator = redirectAt(line, index)
    if (operator) {
      frame.text += operator
      index += operator.length - 1
      continue
    }
    if (commandSeparator(line, index)) {
      // PowerShell can invoke a script block or a .NET method without naming a program.
      if (char === "&" && line[index - 1] !== "&" && /^\s*[({]/.test(line.slice(index + 1)) && !frame.text.trim())
        ambiguous = true
      if (char === "(" && /(?:\]::|\.)[A-Za-z_]\w*\s*$/.test(frame.text)) ambiguous = true
      commands.push(frame.text)
      frame.text = ""
      if (char === "(") frames.push({ text: "", end: ")" })
      continue
    }
    frame.text += char
  }
  return {
    commands: commands.concat(frames.map((frame) => frame.text)).filter((command) => command.length > 0),
    ambiguous: ambiguous || frames.length > 1 || frames.some((frame) => frame.quote !== undefined),
  }
}

function commandSeparator(line: string, index: number) {
  const char = line[index]
  if (char !== "{" && char !== "}") return ";&|\n\r()".includes(char)
  // A brace is a shell grouping token only as a separate word. Preserve braces inside a parameter or argument.
  return /[\s;&|()<>]/.test(line[index - 1] ?? " ") && /[\s;&|()<>]/.test(line[index + 1] ?? " ")
}

function redirectAt(text: string, index: number) {
  return "<>&".includes(text[index]) ? REDIRECT.exec(text.slice(index))?.[0] : undefined
}

function dollarQuote(frame: ShellFrame, line: string, index: number) {
  if (frame.quote !== undefined || line[index] !== "$") return
  if (line[index + 1] === '"') {
    frame.text += '"'
    frame.quote = '"'
    return index + 1
  }
  if (line[index + 1] !== "'") return
  const quoted = ansiQuote(line.slice(index + 2))
  // Keep the decoded value one literal word, including any quote or operator it contains.
  frame.text += "'" + quoted.value.replaceAll("'", "'\\''") + "'"
  return index + 1 + quoted.consumed
}

function startSubstitution(frames: ShellFrame[], line: string, index: number, grouped: boolean) {
  const frame = frames[frames.length - 1]
  if (frame.quote === "'") return
  const char = line[index]
  if (char !== "`" && !(char === "$" && line[index + 1] === "(")) return
  if (char === "$" && line[index + 2] === "(" && !grouped) {
    frame.text += ARITHMETIC_RESULT
    frames.push({ text: "", arithmeticDepth: 2 })
    return index + 2
  }
  frame.text += COMMAND_RESULT
  frames.push({ text: "", end: char === "`" ? "`" : ")" })
  return char === "$" ? index + 1 : index
}

const ESCAPES: Readonly<Record<string, string>> = {
  a: "\x07",
  b: "\b",
  e: "\x1b",
  E: "\x1b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
  "\\": "\\",
  "'": "'",
  '"': '"',
  "?": "?",
}

/** Consume ANSI-C quoting as literal bytes, including adjacent UTF-8 byte escapes. */
function ansiQuote(input: string) {
  const chunks: Uint8Array[] = []
  let consumed = 0
  for (const [token] of input.matchAll(
    /'|[^'\\]+|\\(?:x[\da-fA-F]{1,2}|u[\da-fA-F]{1,4}|U[\da-fA-F]{1,8}|[0-7]{1,3}|c[\s\S]|[\s\S])|\\/g,
  )) {
    consumed += token.length
    if (token === "'") break
    chunks.push(ansiBytes(token))
  }
  const bytes = new Uint8Array(chunks.reduce((length, chunk) => length + chunk.length, 0))
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  const nul = bytes.indexOf(0)
  const value = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(0, nul < 0 ? bytes.length : nul))
  return { consumed, value }
}

function ansiBytes(token: string) {
  if (!token.startsWith("\\")) return new TextEncoder().encode(token)
  const escape = token[1]
  if (token.length > 2 && escape === "x") return Uint8Array.of(parseInt(token.slice(2), 16))
  if (/[0-7]/.test(escape)) return Uint8Array.of(parseInt(token.slice(1), 8))
  if (token.length > 2 && (escape === "u" || escape === "U")) {
    const code = parseInt(token.slice(2), 16)
    return new TextEncoder().encode(String.fromCodePoint(code <= 0x10ffff ? code : 0xfffd))
  }
  if (token.length > 2 && escape === "c") return Uint8Array.of(token[2] === "?" ? 127 : token.charCodeAt(2) & 31)
  return new TextEncoder().encode(ESCAPES[escape] ?? token)
}

/** Keep each argument separate, including its possible value when an expansion contributes no text. */
function argumentVariants(command: string) {
  const words = shellWords(command, false)
  if (!/[\0${]/.test(command)) return words
  return new Set([...words, ...shellWords(command, false, undefined, true, true)])
}

/** Possible argument values for matching. No expansion is evaluated. */
export function shellArguments(line: string, rules: CompiledRules) {
  const literals: string[] = []
  networkCommandAt(line, 0, rules, literals)
  return literals
}

/**
 * A simple command's words as the shell reads them: split at blanks outside quotes, quotes removed, a
 * backslash escape taken as the character it escapes (inside double quotes, only before `"`, `\\`,
 * `$`, a backtick and a newline). For program lookup only, also preserve unquoted Windows path
 * separators before letters and digits, so programNames can check both path conventions.
 */
function shellWords(
  command: string,
  preservePathSeparators: boolean,
  redirects?: string[],
  splitRedirections = true,
  emptyExpansions = false,
) {
  const words: Array<string> = []
  let word = ""
  let inWord = false
  let quote: string | undefined
  let redirect: "file" | "other" | undefined
  function finishWord(fileDescriptor = false) {
    if (!inWord) return
    if (redirect === "file") redirects?.push(word)
    if (!redirects || (!redirect && !fileDescriptor)) words.push(word)
    redirect = undefined
    word = ""
    inWord = false
  }
  for (let index = 0; index < command.length; index++) {
    const char = command[index]
    if (quote === "'") {
      if (char === "'") quote = undefined
      if (char !== "'") word += char
      continue
    }
    if (char === "\\" && index + 1 < command.length) {
      const next = command[index + 1]
      if (next === "\n") {
        index++
        continue
      }
      inWord = true
      if (keepBackslash(quote, next, preservePathSeparators && !redirect)) {
        word += char
        continue
      }
      word += next
      index++
      continue
    }
    if (emptyExpansions && quote !== "'") {
      const length = emptyExpansionLength(command, index, quote)
      if (length) {
        index += length - 1
        continue
      }
    }
    // Mark expandable parameters only in the program-lookup pass, before their quote context is removed.
    if (redirects && char === "$" && /^[A-Za-z0-9_{@*#?$!-]$/.test(command[index + 1] ?? "")) word += COMMAND_RESULT
    if (quote === '"') {
      if (char === '"') quote = undefined
      if (char !== '"') word += char
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      inWord = true
      continue
    }
    const operator = splitRedirections && redirectAt(command, index)
    if (operator) {
      finishWord(/^\d+$/.test(word))
      redirect = operator.startsWith("<<") ? "other" : "file"
      index += operator.length - 1
      continue
    }
    if (/\s/.test(char)) {
      finishWord()
      continue
    }
    word += char
    inWord = true
  }
  finishWord()
  return words
}

/** Named parameters and command output may be empty. Only unquoted brace lists expand. */
function emptyExpansionLength(command: string, index: number, quote: string | undefined) {
  const char = command[index]
  if (char === COMMAND_RESULT) return command[index + 1] === "\x01" ? 0 : 1
  if (char === "$") return /^\$(?:\{[A-Za-z_]\w*\}|[A-Za-z_]\w*)/.exec(command.slice(index))?.[0].length
  if (char !== "{" || quote !== undefined) return
  const match = /^\{([\w.-]*(?:,[\w.-]*)+)\}/.exec(command.slice(index))
  return match && match[1].split(",").includes("") ? match[0].length : undefined
}

function keepBackslash(quote: string | undefined, next: string, preservePathSeparators: boolean) {
  return quote === '"' ? !'"\\$`'.includes(next) : preservePathSeparators && /[A-Za-z0-9]/.test(next)
}

/**
 * The names a word may run a program by, lower case and `.exe` dropped: past its last `/` or `\` as a
 * path, and with its backslashes dropped as a POSIX shell reads an escape (`cu\rl`).
 */
function programNames(word: string) {
  const literal = word.replaceAll(COMMAND_RESULT, "")
  const base = literal.slice(Math.max(literal.lastIndexOf("/"), literal.lastIndexOf("\\")) + 1)
  const unescaped = literal.replaceAll("\\", "")
  return [base, unescaped.slice(unescaped.lastIndexOf("/") + 1)].map((name) => name.toLowerCase().replace(/\.exe$/, ""))
}

/** Where the command after a wrapper's own options and operands starts, from the word after the wrapper. */
function afterWrapper(
  words: ReadonlyArray<string>,
  start: number,
  wrapper: CompiledWrapper,
  names: ReadonlyArray<string>,
) {
  let index = start
  let operands = wrapper.operands
  while (index < words.length) {
    const word = words[index]
    if (word === "--") return index + 1
    // command -v and -V only query names; there is no program to run after their options.
    if (names.includes("command") && /^-[pVv]*[Vv][pVv]*$/.test(word)) return words.length
    if (names.includes("env") && /^(?:-S|--split-string(?:=|$))/.test(word)) {
      const separate = word === "-S" || word === "--split-string"
      const value = separate ? words[index + 1] : word.slice(word.startsWith("-S") ? 2 : "--split-string=".length)
      // env expands variables and has its own backslash dialect. Only statically split plain literal inputs.
      if (value === undefined || /[\\$]/.test(value)) return true
      return ["env", ...shellWords(value, false, undefined, false), ...words.slice(index + (separate ? 2 : 1))]
    }
    if (word.startsWith("-") && word.length > 1) {
      index += wrapper.valued.has(word) ? 2 : 1
      continue
    }
    if (ENV_ASSIGNMENT.test(word)) {
      index++
      continue
    }
    if (operands <= 0) return index
    operands--
    index++
  }
  return index
}

/** An inline command, or undefined when the program reads instructions from stdin, a file or a template. */
function shellCommandLine(shell: string, words: ReadonlyArray<string>, start: number, rules: CompiledRules) {
  if (words[start] === "--version" || words[start] === "--help") return ""
  if (rules.powerShells.has(shell)) return powerShellCommandLine(words, start, rules)
  if (shell === "parallel") return undefined
  if (shell === "cmd") {
    const index = words.findIndex((word, index) => index >= start && /^\/[ck]$/i.test(word))
    return index < 0 ? undefined : words.slice(index + 1).join(" ")
  }
  for (let index = start; index < words.length; index++) {
    const word = words[index]
    if (rules.shellValuedOptions.has(word)) {
      index++
      continue
    }
    if (word === "--command" || (shell === "su" && word === "--session-command") || /^-[a-zA-Z]*c[a-zA-Z]*$/.test(word))
      return words[index + 1]
    if (word.startsWith("--command=") || (shell === "su" && word.startsWith("--session-command=")))
      return word.slice(word.indexOf("=") + 1)
    if (word === "--" || !/^[-+]/.test(word)) return undefined
  }
  return undefined
}

/**
 * The command line PowerShell is given to run: what follows `-Command`, else what follows its own
 * options; nothing when it runs a script file or an encoded command. Its options start with `-` or
 * `/`, in any case.
 */
function powerShellCommandLine(words: ReadonlyArray<string>, start: number, rules: CompiledRules) {
  let index = start
  while (index < words.length && /^[-/]/.test(words[index])) {
    const option = words[index].slice(1).toLowerCase()
    if (rules.powerShellCommand.test(option))
      return words[index + 1] === "-" ? undefined : words.slice(index + 1).join(" ")
    if (rules.powerShellUnreadableOptions.has(option)) return undefined
    if ((option === "version" || option === "v") && index + 1 === words.length) return ""
    index += rules.powerShellValuedOptions.has(option) ? 2 : 1
  }
  return index === words.length ? undefined : words.slice(index).join(" ")
}

// These bare shell builtins have understood local behavior. A path or another executable is opaque.
const LOCAL_BUILTINS = new Set([":", "cd", "echo", "export", "false", "printf", "pwd", "true"])

/** Collect arguments inside a path-named interpreter even though selecting an executable path is opaque. */
function opaqueProgram(word: string, collectingArguments: boolean) {
  return word.replaceAll(ARITHMETIC_RESULT, "").includes(COMMAND_RESULT) || (!collectingArguments && /[\\/]/.test(word))
}

/** Repository configuration, aliases and external helpers can participate in ordinary Git operations. */
function gitMayRunPrograms(words: ReadonlyArray<string>, start: number, rules: CompiledRules) {
  return (
    words.length !== start + 1 ||
    !["version", "--version"].includes(words[start]) ||
    rules.gitRemoteCommands.has(words[start])
  )
}

/** Whether a simple command runs a network program, itself or through a wrapper or a shell it starts. */
function runsNetworkProgram(command: string, depth: number, rules: CompiledRules, literals?: string[]) {
  const redirects: string[] = []
  const words = shellWords(command, true, redirects)
  const program = runsWords(words, depth, rules, literals)
  return (
    program ||
    redirects.some((path) => path.includes(COMMAND_RESULT) || /^(?:\/dev\/(?:tcp|udp)\/|[\\/]{2})/.test(path))
  )
}

function runsWords(words: readonly string[], depth: number, rules: CompiledRules, literals?: string[]): boolean {
  let index = 0
  while (index < words.length) {
    const word = words[index]
    if (ENV_ASSIGNMENT.test(word) || rules.reservedWords.has(word)) {
      index++
      continue
    }
    if (opaqueProgram(word, literals !== undefined)) return true
    const names = programNames(word)
    const wrapper = rules.wrappers.get(names[0]) ?? rules.wrappers.get(names[1])
    if (wrapper !== undefined) {
      const next = afterWrapper(words, index + 1, wrapper, names)
      if (next === true) return true
      if (typeof next !== "number") {
        if (literals) for (const literal of next) literals.push(literal)
        return depth >= rules.maxShellDepth || runsWords(next, depth + 1, rules, literals)
      }
      if (names.includes("watch"))
        return depth >= rules.maxShellDepth || networkCommandAt(words.slice(next).join(" "), depth + 1, rules, literals)
      index = next
      continue
    }
    if (names.some((name) => rules.networkPrograms.has(name))) return true
    if (names.includes("source") || names.includes(".")) return true
    if (names.includes("busybox")) {
      index++
      continue
    }
    if (names.includes("eval")) {
      const script = words.slice(index + 1).join(" ")
      return (
        depth >= rules.maxShellDepth || networkCommandAt(script, depth + 1, rules, literals) || /[$`\0]/.test(script)
      )
    }
    if (names.includes("git")) return gitMayRunPrograms(words, index + 1, rules)
    if (names.includes("find")) {
      // Only the execution predicates run another program. Each action ends with a semicolon or plus.
      while (++index < words.length) {
        if (!/^-(?:exec|ok)(?:dir)?$/.test(words[index])) continue
        const start = ++index
        while (index < words.length && words[index] !== ";" && !(words[index] === "+" && words[index - 1] === "{}"))
          index++
        if (
          words[start]?.includes("{}") ||
          depth >= rules.maxShellDepth ||
          runsWords(words.slice(start, index), depth + 1, rules, literals)
        )
          return true
      }
      return false
    }
    const shell = names.find((name) => rules.shells.has(name))
    if (shell === undefined) return !LOCAL_BUILTINS.has(word)
    // An unresolved inner shell may reach the network. Stop parsing when the configured budget is spent.
    if (depth >= rules.maxShellDepth) return true
    const script = shellCommandLine(shell, words, index + 1, rules)
    return script === undefined || networkCommandAt(script, depth + 1, rules, literals)
  }
  return false
}
