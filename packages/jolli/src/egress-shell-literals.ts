/** The gateway and device must return identical literal arguments and segment boundaries. */
export * as JolliEgressShellLiterals from "./egress-shell-literals.js"

export const MAX_LITERAL_SHELL_CHARS = 65_536

/** Additional punctuation is safe inside a complete double-quoted static URL. */
function quotedAddress(token: string) {
  return /^"https?:\/\/[A-Za-z0-9._~:/?&=+#,%@-]+"$/i.test(token)
}

function literalPart(token: string) {
  if (token.startsWith("\\")) return token.slice(1)
  if (!token.startsWith("'") && !token.startsWith('"')) return token
  if (/[^-\p{L}\p{M}\p{N}_./:@%+,= \t#'"]/u.test(token)) return undefined
  // A double quote within POSIX single quotes still changes the quoting state in cmd.
  if (token.startsWith("'") && token.includes('"')) return undefined
  return token.slice(1, -1)
}

function readWord(
  word: string | undefined,
  token: string,
  next: string,
  program: string | undefined,
  redirect: boolean,
) {
  if (word === undefined && /^[=@]/.test(token)) return undefined
  // `find` matches a quoted pattern itself, so the shell never expands it.
  if (program === "find" && !redirect && /^(["'])\*\.[A-Za-z0-9]+\1$/.test(token)) {
    return word === undefined && /^[ \t;&|<>]?$/.test(next) ? token.slice(1, -1) : undefined
  }
  const special = token.startsWith("*") || token.startsWith("~") || quotedAddress(token)
  if (special) {
    // A special operand cannot acquire a prefix or suffix through quote concatenation.
    if (word !== undefined || !/^[ \t;&|<>]?$/.test(next)) return undefined
    if (token.startsWith("*") && (redirect || program !== "ls")) return undefined
    if (token.startsWith("~") && !redirect && program !== "cd") return undefined
    if (!redirect && program === undefined) return undefined
    return token.startsWith('"') ? token.slice(1, -1) : token
  }
  // An unquoted backslash in a path can be a Windows directory separator.
  if ((redirect || program === "find" || program === "cd") && token.startsWith("\\")) return undefined
  const part = literalPart(token)
  if (part === undefined) return undefined
  if (!redirect && program === undefined && part !== token) return undefined
  return (word ?? "") + part
}

function segment(piped: boolean) {
  const words: Array<string> = []
  const redirects: Array<string> = []
  return { words, redirects, piped }
}

/**
 * Read one bounded list of literal commands. A gap in the sticky tokenizer discards the
 * entire result. A separator is recognized only between complete words outside quotes.
 */
export function literalShellCommands(line: string) {
  if (line.length > MAX_LITERAL_SHELL_CHARS || /(?!\t)[\p{Cc}\p{Zl}\p{Zp}]/u.test(line)) return undefined
  if (line.indexOf("%") !== line.lastIndexOf("%")) return undefined

  const tokens =
    /[ \t]+|&&|[;|]|>>?|<|\*\.[A-Za-z0-9]+|~\/[\p{L}\p{M}\p{N}_./-]+|[-\p{L}\p{M}\p{N}_./:@%+,=]+|'[^']*'|"[^"]*"|\\[ \t\p{L}\p{N}]/uy
  const commands: Array<ReturnType<typeof segment>> = []
  let command = segment(false)
  let redirect = false
  let word: string | undefined

  function finishWord() {
    if (word === undefined) return
    const values = redirect ? command.redirects : command.words
    values.push(word)
    word = undefined
    redirect = false
  }

  while (tokens.lastIndex < line.length) {
    const token = tokens.exec(line)?.[0]
    if (!token) return undefined
    if (/^[ \t]/.test(token)) {
      finishWord()
      continue
    }
    if (token === ";" || token === "|" || token === "&&") {
      finishWord()
      if (redirect || command.words.length === 0) return undefined
      commands.push(command)
      command = segment(token === "|")
      continue
    }
    if (token === "<" || token.startsWith(">")) {
      if (word !== undefined && /^[0-9]+$/.test(word)) return undefined
      finishWord()
      if (redirect) return undefined
      redirect = true
      continue
    }
    word = readWord(word, token, line.charAt(tokens.lastIndex), command.words[0], redirect)
    if (word === undefined) return undefined
  }

  finishWord()
  if (redirect) return undefined
  // An empty final segment after a separator leaves a dangling operator.
  if (!command.words.length && !command.redirects.length) return commands.length ? undefined : commands
  commands.push(command)
  return commands
}
