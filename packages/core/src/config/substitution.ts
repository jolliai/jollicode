export * as ConfigSubstitution from "./substitution"

import path from "path"

export interface Input {
  readonly text: string
  /** Relative paths start here. */
  readonly directory: string
  readonly home: string
  readonly env?: Record<string, string>
  readonly read: (file: { readonly token: string; readonly path: string }) => Promise<string>
}

/**
 * Applies {env:VAR} and {file:path} to config text. The trust check uses it too, so that what the user trusts is what
 * the loader reads.
 */
export async function substitute(input: Input) {
  const text = input.text.replace(/\{env:([^}]+)\}/g, (_, name) => (input.env?.[name] ?? process.env[name]) || "")
  let out = ""
  let cursor = 0
  for (const match of text.matchAll(/\{file:([^}]+)\}/g)) {
    const token = match[0]
    out += text.slice(cursor, match.index)
    cursor = match.index + token.length
    const line = text.slice(text.lastIndexOf("\n", match.index - 1) + 1, match.index)
    if (line.trimStart().startsWith("//")) {
      out += token
      continue
    }
    const name = match[1].startsWith("~/") ? path.join(input.home, match[1].slice(2)) : match[1]
    const content = await input.read({ token, path: path.resolve(input.directory, name) })
    out += JSON.stringify(content.trim()).slice(1, -1)
  }
  return out + text.slice(cursor)
}
