export * as ProjectTrustItems from "./trust-items.js"

import type { ProjectTrustSchema } from "@opencode/schema/project-trust"
import { braceExpand } from "minimatch"
import path from "path"
import { FSUtil } from "@opencode/util/fs-util"
import { ProjectTrustContent } from "./trust-content.js"
import type { ProjectTrustRoot } from "./trust-root.js"

export type Item = ProjectTrustSchema.Item
export type Kind = ProjectTrustSchema.Kind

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
/** Fields that can only turn something off when they are `false`. A restricted project keeps them. */
export const OFF_FIELDS: readonly string[] = ["automations", "formatter", "snapshots"]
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
  // A plugin directory is a package. Only its manifest and conventional entry points are loaded directly. An entry point
  // can be a directory with an index or its own manifest.
  [
    "plugin",
    /^plugins?\/[^/]+\/(?:package\.json|(?:server|tui|rpc|gui-experimental|index)(?:\/package\.json|(?:\/index)?(?:\.[^/]+)?))$/,
  ],
  ["tool", /^tools?\/[^/]+\.(?:ts|js)$/],
  ["agent", /^agents?\/.+\.md$/s],
  ["agent", /^modes?\/[^/]+\.md$/],
  ["dependencies", /^\.npmrc$/],
]
/** Folders whose files load by their place in them. A link inside can put any file of the project there. */
const FOLDERS: readonly (readonly [Kind, RegExp])[] = [
  ["plugin", /^plugins?(?:\/|$)/],
  ["tool", /^tools?(?:\/|$)/],
  ["agent", /^(?:agent|mode)s?(?:\/|$)/],
  ["command", /^commands?(?:\/|$)/],
  ["skill", /^skills?(?:\/|$)/],
]
const TEMPLATES: readonly (readonly [Kind, RegExp])[] = [
  ["command", /^commands?\/.+\.md$/s],
  ["skill", /^skills?\/(?:.+\/)?skill\.md$/s],
]

/** What needs the user's trust. An empty list means that the project can be used as it is. */
export function list(content: ProjectTrustContent.Content, target: ProjectTrustRoot.Target): readonly Item[] {
  const items = content.files.flatMap((file): Item[] => {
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
        if (value === false && OFF_FIELDS.includes(field)) return []
        if (field === "mcp" || field === "lsp" || field === "formatter") {
          const programs = commands(field, value)
          return programs.length
            ? programs.map((detail) => (detail ? item(field, detail) : item("setting", field)))
            : setting
        }
        if (field === "instructions") return instructionsStay(value) ? [] : [item("setting", field)]
        if (field === "skills") return skillsStay(value, target) ? [] : [item("setting", field)]
        return CONFIG_FIELDS.includes(field) ? [] : setting
      }),
    ]
  })
  // The loaders decide what runs. A name that the patterns above miss still counts.
  for (const plugin of content.plugins ?? []) {
    if (!items.some((item) => item.kind === "plugin" && item.path.startsWith(plugin + "/")))
      items.push({ kind: "plugin", path: plugin })
  }
  for (const link of content.loops ?? []) {
    const name = place(path.join(content.base, link), content.directories)
    const kind = FOLDERS.find((entry) => name !== undefined && entry[1].test(name))?.[0]
    if (kind && !items.some((item) => item.path === link)) items.push({ kind, path: link })
  }
  if (!items.length) return items
  for (const file of content.partial ?? []) {
    items.push({
      kind: "dependencies",
      path: file,
      detail:
        "This folder is too large to check in full. Files that its entry points do not import may change without another prompt.",
    })
  }
  for (const file of content.limited ?? []) {
    items.push({
      kind: "dependencies",
      path: file,
      detail: "Dependency tracing reached its limit. Some imports may change without another prompt.",
    })
  }
  if (content.unparsed?.length) {
    for (const file of content.unparsed) {
      items.push({
        kind: "dependencies",
        path: file,
        detail: "Could not parse this file. Its imports may change without another prompt.",
      })
    }
  }
  return items
}

function directoryFile(file: ProjectTrustContent.File, directories: readonly string[]) {
  const name = place(file.path, directories)
  if (name === undefined) return []
  if (name === "package.json") return generated(file.text) ? [] : (["dependencies"] as const)
  const kind =
    FILES.find((entry) => entry[1].test(name))?.[0] ??
    (ProjectTrustContent.SHELL.test(file.text) ? TEMPLATES.find((entry) => entry[1].test(name))?.[0] : undefined)
  return kind ? [kind] : []
}

/** A path inside a project's `.jollicode`, as the loaders' patterns see it. */
function place(file: string, directories: readonly string[]) {
  const directory = directories.find((item) => FSUtil.contains(item, file))
  if (!directory) return
  return ProjectTrustContent.canonical(path.relative(directory, file)).split(path.sep).join("/")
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
  return ProjectTrustContent.commandEntries(field, value).map(([name, entry]) => {
    if (!ProjectTrustContent.isRecord(entry)) return
    const url = entry.type === "remote" && typeof entry.url === "string" ? [entry.url] : []
    if (!Array.isArray(entry.command) && !url.length) {
      if (typeof entry.enabled === "boolean") return `${name}: ${JSON.stringify(entry)}`
      return
    }
    return [
      `${name}:`,
      ...url,
      ...[entry.environment, entry.env]
        .filter(ProjectTrustContent.isRecord)
        .flatMap((environment) => Object.entries(environment).map(([key, item]) => `${key}=${quote(item)}`)),
      ...(Array.isArray(entry.command) ? entry.command.map(quote) : []),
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
  const paths =
    ProjectTrustContent.isRecord(value) && Object.keys(value).every((key) => key === "paths") ? value.paths : value
  const boundary = target.worktree === path.parse(target.worktree).root ? target.directory : target.worktree
  return (
    Array.isArray(paths) &&
    paths.every((entry) => plain(entry) && FSUtil.contains(boundary, path.resolve(target.directory, entry)))
  )
}

/** A relative path, rather than an address, an absolute path or one in the user's home. */
function plain(entry: unknown): entry is string {
  return typeof entry === "string" && !/^(?:~|[\\/]|[a-z][a-z\d+.-]*:)/i.test(entry)
}
