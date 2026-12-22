export * as ProjectTrustItems from "./trust-items"

import { Schema } from "effect"
import { braceExpand } from "minimatch"
import path from "path"
import { FSUtil } from "../fs-util"
import { ProjectTrustContent } from "./trust-content"
import type { ProjectTrustRoot } from "./trust-root"

export const Kind = Schema.Literals([
  "plugin",
  "tool",
  "mcp",
  "lsp",
  "formatter",
  "tui_plugin",
  "command",
  "agent",
  "skill",
  "setting",
  "variable",
  "dependencies",
])
export type Kind = typeof Kind.Type

export const Item = Schema.Struct({
  kind: Kind,
  path: Schema.String,
  /** The full command, address, package or field name. Untrusted text: pass it through `printable` before showing it. */
  detail: Schema.optional(Schema.String),
})
export type Item = typeof Item.Type

/**
 * Fields that cannot run code or loosen protection. Anything else needs trust, so a field added upstream is held back
 * until someone decides that it belongs here.
 */
export const CONFIG_FIELDS: readonly string[] = [
  "$schema",
  "model",
  "small_model",
  "instructions",
  "skills",
  "watcher",
  "compaction",
]
export const TUI_FIELDS: readonly string[] = [
  "$schema",
  "theme",
  "keybinds",
  "leader_timeout",
  "prompt",
  "scroll_speed",
  "scroll_acceleration",
  "diff_style",
  "cursor",
  "mouse",
]

const FILES: readonly (readonly [Kind, RegExp])[] = [
  ["plugin", /^plugins?\/[^/]+\.(?:ts|js)$/],
  ["tool", /^tools?\/[^/]+\.(?:ts|js)$/],
  ["agent", /^agents?\/.+\.md$/],
  ["agent", /^modes?\/[^/]+\.md$/],
  ["dependencies", /^\.npmrc$/],
]
const TEMPLATES: readonly (readonly [Kind, RegExp])[] = [
  ["command", /^commands?\/.+\.md$/],
  ["skill", /^skills?\/(?:.+\/)?skill\.md$/],
]

/** What needs the user's trust. An empty list means that the project can be used as it is. */
export function list(content: ProjectTrustContent.Content, target: ProjectTrustRoot.Target): readonly Item[] {
  return content.files.flatMap((file): Item[] => {
    const item = (kind: Kind, detail?: string): Item => ({
      kind,
      path: file.relative,
      ...(detail === undefined ? {} : { detail }),
    })
    if (file.role === "skill") return [item("skill")]
    // The config file that names a plugin already lists it.
    if (file.role === "plugin") return []
    if (file.role === "directory") return directoryFile(file, content.directories).map((kind) => item(kind))

    // Variables are replaced before the file is parsed, so they count wherever they appear.
    const variables = /\{(?:env|file):/.test(file.text) ? [item("variable")] : []
    if (!file.text.trim()) return variables
    const document = ProjectTrustContent.json(file.expanded ?? file.text)
    if (!ProjectTrustContent.isRecord(document)) return [...variables, item("setting", "unreadable")]
    return [
      ...variables,
      ...Object.entries(document).flatMap(([field, value]) => {
        const setting = [item("setting", typeof value === "string" ? `${field}: ${value}` : field)]
        if (field === "plugin" || (field === "plugins" && file.role === "config")) {
          const specs = ProjectTrustContent.plugins({ [field]: value })
          const kind = file.role === "tui" ? "tui_plugin" : "plugin"
          const complete = Array.isArray(value) && value.length > 0 && value.length === specs.length
          return [...specs.map((spec) => item(kind, spec)), ...(complete ? [] : setting)]
        }
        if (file.role === "tui") return TUI_FIELDS.includes(field) ? [] : setting
        if (field === "mcp" || field === "lsp" || field === "formatter") {
          const programs = commands(field, value)
          return programs.length ? programs.map((detail) => item(field, detail)) : setting
        }
        if (field === "instructions") return instructionsStay(value) ? [] : [item("setting", field)]
        if (field === "skills") return skillsStay(value, target) ? [] : [item("setting", field)]
        return CONFIG_FIELDS.includes(field) ? [] : setting
      }),
    ]
  })
}

/** Makes text from a project safe to show: nothing in it can move the cursor, hide itself or reorder what follows. */
export function printable(text: string) {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (character) =>
    Array.from({ length: character.length }, (_, index) => character.charCodeAt(index))
      .map((code) => `\\u${code.toString(16).padStart(4, "0")}`)
      .join(""),
  )
}

function directoryFile(file: ProjectTrustContent.File, directories: readonly string[]) {
  const directory = directories.find((item) => FSUtil.contains(item, file.path))
  if (!directory) return []
  const name = ProjectTrustContent.canonical(path.relative(directory, file.path)).split(path.sep).join("/")
  if (name === "package.json") return generated(file.text) ? [] : (["dependencies"] as const)
  const kind =
    FILES.find((entry) => entry[1].test(name))?.[0] ??
    (ProjectTrustContent.SHELL.test(file.text) ? TEMPLATES.find((entry) => entry[1].test(name))?.[0] : undefined)
  return kind ? [kind] : []
}

/** Jolli Code writes this file into every `.jollicode` directory it opens, so it says nothing about the project. */
function generated(text: string) {
  const manifest = ProjectTrustContent.json(text)
  if (!ProjectTrustContent.isRecord(manifest) || Object.keys(manifest).join() !== "dependencies") return false
  if (!ProjectTrustContent.isRecord(manifest.dependencies)) return false
  const [entry, ...rest] = Object.entries(manifest.dependencies)
  if (!entry || rest.length || entry[0] !== "@opencode-ai/plugin") return false
  return typeof entry[1] === "string" && /^[\^~]?\d[\w.+-]*$/.test(entry[1])
}

function commands(field: "mcp" | "lsp" | "formatter", value: unknown) {
  if (!ProjectTrustContent.isRecord(value)) return []
  const servers = field === "mcp" && ProjectTrustContent.isRecord(value.servers) ? value.servers : value
  return Object.entries(servers).map(([name, entry]) => {
    if (!ProjectTrustContent.isRecord(entry)) return `${name}: ${JSON.stringify(entry)}`
    if (typeof entry.url === "string") return `${name}: ${entry.url}`
    if (!Array.isArray(entry.command)) return `${name}: ${JSON.stringify(entry)}`
    const environment = entry.environment ?? entry.env
    return [
      `${name}:`,
      ...(ProjectTrustContent.isRecord(environment)
        ? Object.entries(environment).map(([key, item]) => `${key}=${quote(item)}`)
        : []),
      ...entry.command.map(quote),
      ...(entry.cwd === undefined ? [] : [`(in ${quote(entry.cwd)})`]),
    ].join(" ")
  })
}

function quote(value: unknown) {
  return typeof value === "string" && /^[^\s"'\\]+$/.test(value) ? value : JSON.stringify(value)
}

function instructionsStay(value: unknown) {
  // Each entry is a pattern, matched in every folder up to the worktree, so any step upwards can leave the project. A
  // backslash hides one, because in a pattern it only escapes what follows.
  return (
    Array.isArray(value) &&
    value.every(
      (entry) =>
        plain(entry) &&
        !entry.includes("\\") &&
        braceExpand(entry).every((item) => plain(item) && !path.posix.normalize(item).startsWith("..")),
    )
  )
}

function skillsStay(value: unknown, target: ProjectTrustRoot.Target) {
  if (!ProjectTrustContent.isRecord(value) || Object.keys(value).some((key) => key !== "paths")) return false
  const boundary = target.worktree === path.parse(target.worktree).root ? target.directory : target.worktree
  return (
    Array.isArray(value.paths) &&
    value.paths.every((entry) => plain(entry) && FSUtil.contains(boundary, path.resolve(target.directory, entry)))
  )
}

/** A relative path, rather than an address, an absolute path or one in the user's home. */
function plain(entry: unknown): entry is string {
  return typeof entry === "string" && !/^(?:~|[\\/]|[a-z][a-z\d+.-]*:)/i.test(entry)
}
