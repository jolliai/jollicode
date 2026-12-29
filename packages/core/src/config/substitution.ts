export * as ConfigSubstitution from "./substitution.js"

import path from "path"
import { BrandEnv } from "@opencode/util/brand-env"
import { type ParseError, parse } from "jsonc-parser"

export interface Input {
  readonly text: string
  /** Relative paths start here. */
  readonly directory: string
  readonly home: string
  readonly env?: Record<string, string>
  readonly isolated?: boolean
  readonly read: (file: { readonly token: string; readonly path: string }) => Promise<string>
}

export function value(name: string, env: Input["env"], isolated: boolean, blocked?: Set<string>) {
  if (isolated && BrandEnv.isSensitive(name)) {
    blocked?.add(name)
    return ""
  }
  return env?.[name] ?? process.env[name] ?? ""
}

/**
 * Applies {env:VAR} and {file:path} to config text. The trust check uses it too, so that what the user trusts is what
 * the loader reads.
 */
export async function substitute(input: Input) {
  const env = (name: string) => value(name, input.env, !!input.isolated)
  const raw = await substituteFiles(input, environment(input.text, env, false))
  return needsEscape(input.text, raw) ? substituteFiles(input, environment(input.text, env, true)) : raw
}

export function environment(text: string, get: (name: string) => string, escape: boolean) {
  return text.replace(/\{env:([^}]+)\}/g, (_, name) => {
    const value = get(name)
    return escape ? JSON.stringify(value).slice(1, -1) : value
  })
}

// Keep valid raw JSON fragments intact. Retry with escaped values for paths such as Windows home directories.
export function needsEscape(text: string, raw: string) {
  if (!text.includes("{env:")) return false
  const errors: ParseError[] = []
  parse(raw, errors, { allowTrailingComma: true })
  return errors.length > 0
}

async function substituteFiles(input: Input, text: string) {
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
