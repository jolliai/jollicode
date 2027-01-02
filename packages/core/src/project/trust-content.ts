export * as ProjectTrustContent from "./trust-content.js"

import { type ParseError, parse } from "jsonc-parser"
import { Schema } from "effect"
import fs from "fs/promises"
import { createReadStream } from "node:fs"
import { createHash } from "node:crypto"
import path from "path"
import { fileURLToPath } from "url"
import { Brand } from "@opencode/util/brand"
import { ConfigNormalize } from "../config/normalize.js"
import { ConfigSubstitution } from "../config/substitution.js"
import type { ConfigDiscovery } from "../config/discovery.js"
import { PluginSourceDirectory } from "../plugin/source-directory.js"
import { Host } from "@opencode/plugin/host"
import { FSUtil } from "@opencode/util/fs-util"
import type { Global } from "@opencode/util/global"
import { Glob } from "@opencode/util/glob"
import { Hash } from "@opencode/util/hash"
import type { ProjectTrustGenerated } from "./trust-generated.js"
import { ProjectTrustModules } from "./trust-modules.js"
import type { ProjectTrustRoot } from "./trust-root.js"

/** Which loader uses the file: `directory` is anything in a project's `.jollicode` that is not a config file. */
export type Role = "config" | "tui" | "directory" | "skill" | "plugin"

export interface File {
  readonly path: string
  /** Relative to the worktree, or to the opened directory outside a repository, with `/` on every platform. */
  readonly relative: string
  readonly role: Role
  readonly text: string
  /** A config's text with the project's own files in place of `{file:…}`, if it takes in any. */
  readonly expanded?: string
}

/** What the fingerprint is made of: a value for each path and type, with keys from `key`. */
export type Entries = ReadonlyMap<string, string>

export interface Content {
  /** Paths in `File.relative` and in `entries` start here. */
  readonly base: string
  /** The project's `.jollicode` directories, closest first. */
  readonly directories: readonly string[]
  readonly files: readonly File[]
  readonly unparsed?: readonly string[]
  readonly limited?: readonly string[]
  /** Folders in a project's `.jollicode` that the plugin loader finds something to run in. */
  readonly plugins?: readonly string[]
  /** Links in a project's `.jollicode` that lead back to a folder they are in. */
  readonly loops?: readonly string[]
  /** Configured plugin folders that are over the limits, of which only the entry points and their imports count. */
  readonly partial?: readonly string[]
  readonly entries: Entries
  readonly fingerprint: string
}

export interface Replacement {
  readonly path: string
  /** The text it replaces, or undefined for a new file. */
  readonly from: string | undefined
  readonly to: string
}

export class ContentError extends Schema.TaggedError<ContentError>()("ProjectTrust.ContentError", {
  reason: Schema.Literals(["too_large", "unreadable"]),
  path: Schema.String,
}) {}

/** Embedded shell in a template. A placeholder can expand to nothing, so one may stand between `!` and the backtick. */
export const SHELL = /!(?:\$(?:\d+|ARGUMENTS))*`/

const VERSION = "v2:2"
const MAX_FILES = 2_000
const MAX_BYTES = 20 * 1024 * 1024
/** A plugin may be named without these. */
const EXTENSIONS = ["", ".tsx", ".jsx", ".ts", ".mjs", ".js", ".cjs", ".mts", ".cts"]

/**
 * Fingerprint the discovered configuration and statically resolved inputs. Plugins can load additional
 * code at runtime. The fingerprint and the text callers inspect come from the same bytes.
 */
export async function read(
  target: ProjectTrustRoot.Target,
  global: Pick<Global.Interface, "home" | "config">,
  sources: ConfigDiscovery.Sources,
  isolated = false,
  generated?: ProjectTrustGenerated.Find,
): Promise<Content> {
  const base = target.worktree === path.parse(target.worktree).root ? target.directory : target.worktree
  const root = await real(base)
  const files = new Map<string, File>()
  const lines = new Map<string, string>()
  const dependencies = new Set<string>()
  const explicit = new Set<string>()
  const loops: string[] = []
  const used = { files: 0, directories: 0, bytes: 0 }

  function record(file: string, type: "file" | "link" | "package", value: string) {
    lines.set(key(base, file, type), value)
  }

  async function bytesOf(file: string) {
    const stat = await attempt(file, () => fs.stat(file))
    if (!stat.isFile()) throw new ContentError({ reason: "unreadable", path: file })
    if (used.bytes + stat.size > MAX_BYTES) throw new ContentError({ reason: "too_large", path: file })
    return attempt(file, () => fs.readFile(file))
  }

  function count(file: string, bytes: Buffer) {
    used.files++
    used.bytes += bytes.length
    if (used.files > MAX_FILES || used.bytes > MAX_BYTES) throw new ContentError({ reason: "too_large", path: file })
  }

  async function load(file: string, role: Role, include: (text: string) => boolean = () => true) {
    if (role === "plugin") explicit.add(file)
    if (files.has(file)) return
    const bytes = await bytesOf(file)
    const text = bytes.toString("utf8")
    if (!include(text)) return
    count(file, bytes)
    files.set(file, { path: file, relative: relative(base, file), role, text })
    record(file, "file", Hash.sha256(bytes))
  }

  /** Records a link's own target as well, so pointing it elsewhere counts as a change. False for a broken link. */
  async function follow(file: string) {
    const stat = await attempt(file, () => fs.lstat(file))
    if (!stat.isSymbolicLink()) return stat
    record(file, "link", await attempt(file, () => fs.readlink(file)))
    return fs.stat(file).catch(missing)
  }

  async function walk(entry: string, root: string, role: Role, ancestors: readonly string[] = []): Promise<void> {
    const stat = await follow(entry)
    if (!stat) return
    if (!stat.isDirectory()) return load(entry, path.dirname(entry) === root ? named(entry, role) : role)
    // Commands recurse through node_modules, and plugin(s)/node_modules can itself be a plugin.
    if (
      path.basename(entry) === "node_modules" &&
      entry !== root &&
      (role === "plugin" ||
        !/^(?:commands?\/|plugins?\/node_modules$)/.test(canonical(relative(root, entry))) ||
        // Packages installed next to the plugins, with nothing in the folder itself that would load as one.
        (/^plugins?\//.test(canonical(relative(root, entry))) && entrypoints(entry)?.length === 0))
    ) {
      dependencies.add(entry)
      return
    }
    if (++used.directories > MAX_FILES) throw new ContentError({ reason: "too_large", path: entry })
    const resolved = await attempt(entry, () => fs.realpath(entry))
    if (ancestors.includes(resolved)) {
      // The files are read under their first name. A loader can also reach them through this link, under another one.
      if (role === "directory") loops.push(entry)
      return
    }
    for (const name of await attempt(entry, () => fs.readdir(entry))) {
      const child = path.join(entry, name)
      if (role === "directory" && child === plans(root)) continue
      if (role === "plugin" && child === path.join(root, ".git")) continue
      await walk(child, root, role, [...ancestors, resolved])
    }
  }

  const own = await userDirectories(global)
  // Follow precisely the project layers that v2 discovers, including configuration above the worktree.
  // The personal project overlay is added later, separately from these sources.
  const directories: string[] = []
  for (const entry of sources.project.toReversed()) {
    if (!entry.present || own.has(await real(entry.path))) continue
    directories.push(entry.path)
    const before = loops.length
    await walk(entry.path, entry.path, "directory")
    // Nothing loads from here, unless a link makes it part of another folder.
    if (loops.length > before && (await fs.lstat(plans(entry.path)).catch(missing)))
      await walk(plans(entry.path), entry.path, "directory")
  }
  for (const file of sources.direct) {
    if (!(await fs.lstat(file).catch(missing))) continue
    if ((await follow(file))?.isFile()) await load(file, "config")
  }
  for (const parent of new Set(sources.direct.map((file) => path.dirname(file)))) {
    for (const name of ["tui.json", "tui.jsonc"]) {
      const file = path.join(parent, name)
      if (!(await fs.lstat(file).catch(missing))) continue
      if ((await follow(file))?.isFile()) await load(file, "tui")
    }
  }

  const commands: ProjectTrustModules.Input[] = []
  const found: string[] = []
  for (const directory of directories) {
    for (const source of PluginSourceDirectory.names) {
      for (const name of (await fs.readdir(path.join(directory, source)).catch(missing)) ?? []) {
        const plugin = path.join(directory, source, name)
        if (!(await fs.stat(plugin).catch(missing))?.isDirectory()) continue
        const starts = entrypoints(plugin)
        if (starts?.length === 0) continue
        found.push(plugin)
        // Its files can be anywhere in the project, so trace them even if they do not look like a plugin's.
        commands.push(...(starts ?? []).map((file) => ({ file })))
      }
    }
  }

  /** Each text that a loader may see: one of them replaces variables first, the other does not. */
  const documents: { readonly file: File; readonly values: readonly unknown[] }[] = []
  for (const file of [...files.values()]) {
    if (file.role !== "config" && file.role !== "tui") continue
    if (!/\{(?:env|file):/.test(file.text)) {
      documents.push({ file, values: [json(file.text)] })
      continue
    }
    const included = new Map<string, string>()
    const own = new Set<string>()
    const input = { directory: path.dirname(file.path), home: global.home }
    const complete = await ConfigSubstitution.substitute({
      ...input,
      isolated,
      text: file.text,
      read: async (item) => {
        const known = included.get(item.token)
        if (known !== undefined) return known
        const bytes = (await fs.stat(item.path).catch(missing))?.isFile() ? await bytesOf(item.path) : undefined
        if (bytes) count(item.path, bytes)
        lines.set(JSON.stringify([file.relative, "include", item.token]), bytes ? Hash.sha256(bytes) : "missing")
        const text = bytes ? bytes.toString("utf8") : ""
        included.set(item.token, text)
        if (FSUtil.contains(await real(base), await real(item.path))) own.add(item.token)
        return text
      },
    })
    // Files elsewhere belong to the user, who may keep a secret in one, so their text is never shown.
    const expanded = [...own].reduce(
      (text, token) => text.replaceAll(token, () => JSON.stringify(included.get(token)?.trim()).slice(1, -1)),
      file.text,
    )
    if (own.size) files.set(file.path, { ...file, expanded })
    documents.push({ file, values: [json(file.text), json(complete)] })
  }
  const partial = new Set<string>()
  for (const { file, values } of documents) {
    for (const spec of values.flatMap(plugins)) {
      const plugin = local(spec, path.dirname(file.path))
      if (!plugin) continue
      for (const candidate of EXTENSIONS.flatMap((extension) => [
        plugin + extension,
        // A name that ends in `.js` also finds the TypeScript file.
        plugin.replace(/js(x?)$/, "ts$1") + extension,
      ])) {
        if (!(await fs.lstat(candidate).catch(missing))) continue
        const starts = (await oversized(candidate)) ? entrypoints(candidate) : undefined
        if (!starts) {
          await walk(candidate, candidate, "plugin")
          continue
        }
        partial.add(candidate)
        // An approval of the whole folder must not carry over to this weaker check.
        lines.set(JSON.stringify([relative(base, candidate), "partial"]), "")
        commands.push(...[path.join(candidate, "package.json"), ...starts].map((file) => ({ file })))
      }
    }
  }

  for (const directory of [...sources.claude, ...sources.agents]) {
    if (!own.has(await real(directory))) await skills(directory, "skills/**/SKILL.md")
  }
  for (const { values } of documents.filter((document) => document.file.role === "config")) {
    for (const entry of values.flatMap(skillPaths)) {
      const expanded = entry.startsWith("~/") ? path.join(global.home, entry.slice(2)) : entry
      await skills(path.resolve(target.directory, expanded), "**/SKILL.md")
    }
  }

  /**
   * Whether a plugin folder has more in it than can be read on every check. Only looks at metadata, and stops as soon as
   * it is too much. The tracer does not follow a folder outside the project, so that one stays subject to the limits.
   */
  async function oversized(folder: string) {
    if (!(await fs.stat(folder).catch(missing))?.isDirectory() || !FSUtil.contains(root, await real(folder)))
      return false
    const total = { ...used }
    const over = () => total.files > MAX_FILES || total.directories > MAX_FILES || total.bytes > MAX_BYTES
    async function add(entry: string, ancestors: readonly string[]): Promise<boolean> {
      const stat = await fs.stat(entry).catch(() => undefined)
      if (!stat || files.has(entry)) return false
      if (!stat.isDirectory()) {
        total.files++
        total.bytes += stat.size
        return over()
      }
      if (entry !== folder && (path.basename(entry) === "node_modules" || entry === path.join(folder, ".git")))
        return false
      const resolved = await real(entry)
      if (ancestors.includes(resolved)) return false
      total.directories++
      for (const name of await fs.readdir(entry).catch(() => []))
        if (await add(path.join(entry, name), [...ancestors, resolved])) return true
      return over()
    }
    return add(folder, [])
  }

  async function skills(cwd: string, pattern: string) {
    if (!(await fs.stat(cwd).catch(missing))?.isDirectory()) return
    for (const file of await Glob.scan(pattern, { cwd, absolute: true, dot: true, symlink: true })) {
      await load(file, "skill", (text) => SHELL.test(text))
    }
  }

  const links = new Map<string, string>()
  const parents = await Promise.all(
    directories
      .filter((dir) => FSUtil.contains(path.dirname(dir), base))
      .map(async (dir) => path.join(await real(path.dirname(dir)), path.basename(dir))),
  )
  const project = { base: root, parents, links }
  for (const entry of dependencies) {
    const modules = await attempt(entry, () => packages(entry, project))
    for (const [file, item] of modules) record(file, item.type, item.value)
  }
  for (const { values } of documents) {
    for (const document of values) {
      if (!isRecord(document)) continue
      for (const field of ["mcp", "formatter", "lsp"] as const) {
        for (const [, item] of commandEntries(field, document[field])) {
          if (!isRecord(item) || !Array.isArray(item.command)) continue
          // Match FileAccess.resolvePath for local MCP commands without loading the permission service here.
          const dir = field === "mcp" && typeof item.cwd === "string" ? FSUtil.windowsPath(item.cwd) : ""
          const cwd =
            dir === "~" || dir.startsWith("~/") || (process.platform === "win32" && dir.startsWith("~\\"))
              ? path.join(global.home, dir.slice(2))
              : path.resolve(target.directory, dir)
          if (item.command.every((arg): arg is string => typeof arg === "string"))
            commands.push(...ProjectTrustModules.command(item.command, cwd))
        }
      }
    }
  }
  const roots = new Map(
    [...files].filter(([file, input]) => {
      if (input.role !== "directory" || explicit.has(file)) return true
      const directory = directories.find((dir) => FSUtil.contains(dir, file))
      return directory && /^(plugins?|tools?)\//.test(canonical(relative(directory, file)))
    }),
  )
  const imported = await attempt(base, () =>
    ProjectTrustModules.collect(base, target.directory, commands, roots, links, packageHash, generated),
  )
  for (const [file, value] of imported.result) record(file, "package", value)

  return {
    base,
    directories,
    files: [...files.values()].toSorted((a, b) => compare(a.relative, b.relative)),
    limited: imported.limited.map((file) => relative(base, file)),
    plugins: found.map((file) => relative(base, file)),
    loops: loops.map((file) => relative(base, file)),
    partial: Array.from(partial, (file) => relative(base, file)),
    unparsed: imported.unparsed.map((file) => relative(base, file)),
    entries: lines,
    fingerprint: fingerprint(lines),
  }
}

function plans(directory: string) {
  return path.join(directory, "plans")
}

/** What the loaders would run in a plugin folder, or undefined when they cannot tell without failing. */
function entrypoints(directory: string) {
  try {
    return Object.values(Host.resolve({ directory })).flatMap((entry) => (entry ? [fileURLToPath(entry)] : []))
  } catch {
    return
  }
}

export function fingerprint(lines: Entries) {
  return VERSION + ":" + digest(VERSION, lines)
}

// A v1 decision is only a lookup candidate. Never project out new inputs to make an old decision match.
// Some files already counted as bytes in v1 but were not listed as executable (notably plugin packages).
export function legacyFingerprint(content: Content) {
  if (
    content.entries.size !== content.files.length ||
    content.plugins?.length ||
    content.loops?.length ||
    content.partial?.length ||
    content.limited?.length ||
    content.unparsed?.length ||
    !content.files.every(reviewedInV1)
  )
    return
  return digest("jollicode-project-trust:1", content.entries)
}

function reviewedInV1(file: File) {
  if (file.relative.startsWith("../") || /[\r\n\u2028\u2029]/.test(file.relative)) return false
  if (file.role === "directory") {
    // Directory entry points gained new meanings in v2. Only the original single-file layouts carry over.
    return /(?:^|\/)\.jollicode\/(?:(?:plugins?|tools?)\/[^/]+\.(?:ts|js)|(?:agents?|commands?|skills?)\/.+\.md|modes?\/[^/]+\.md)$/.test(
      file.relative,
    )
  }
  if (file.role === "plugin" || file.role === "skill") return true
  if (file.role !== "config" || /\{(?:env|file):/.test(file.text)) return false
  const document = json(file.text)
  // Changed command/environment and path expansion rules require a fresh review.
  return isRecord(document) && Object.keys(document).every((key) => V1_FIELDS.has(key))
}

const V1_FIELDS = new Set(["$schema", "model", "small_model", "commands", "agents", "permissions", "plugins"])

function digest(version: string, lines: Entries) {
  return Hash.sha256(
    [version, ...[...lines].toSorted((a, b) => compare(a[0], b[0])).map((line) => JSON.stringify(line))].join("\n"),
  )
}

// Only content enters the fingerprint. Metadata lets repeated execution checks skip unchanged files.
const digests = new Map<string, { stamp: string; value: string }>()

async function packages(
  directory: string,
  project?: { base: string; parents: readonly string[]; links: Map<string, string> },
) {
  const result = new Map<string, { readonly type: "link" | "package"; readonly value: string }>()
  // A shared installation can contain every workspace in a monorepo. Trace imports into it instead.
  if ((await fs.lstat(directory)).isSymbolicLink()) return result
  const root = await fs.realpath(directory)
  if (
    project &&
    !FSUtil.contains(project.base, root) &&
    !project.parents.some((parent) => FSUtil.contains(parent, root))
  )
    return result
  const pending: { file: string; stamp: string; size: number }[] = []

  async function walk(current: string): Promise<void> {
    const items = await fs.readdir(current, { withFileTypes: true }).catch(missing)
    if (!items) return
    await Promise.all(
      items.map(async (item) => {
        if (path.basename(current) === "node_modules" && [".vite", ".cache", ".package-lock.json"].includes(item.name))
          return
        const file = path.join(current, item.name)
        if (item.isDirectory()) return walk(file)
        if (item.isSymbolicLink()) {
          const link = await fs.readlink(file).catch(unavailable)
          if (!link) return
          const target = await fs.realpath(file).catch(unavailable)
          const local = project && target && FSUtil.contains(project.base, target)
          const value = local && path.isAbsolute(link) ? relative(project.base, target) : link
          // Record a redirected destination even if the first hop uses an alias of the worktree.
          const indirect =
            project && target && !local && path.resolve(root, path.relative(directory, current), link) !== target
          result.set(file, { type: "link", value: indirect ? JSON.stringify([value, target]) : value })
          if (local && !FSUtil.contains(root, target)) project.links.set(file, target)
          return
        }
        const stat = await fs.lstat(file).catch(missing)
        if (!stat) return
        if (!stat.isFile()) throw new ContentError({ reason: "unreadable", path: file })
        const stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
        const cached = digests.get(file)
        if (cached?.stamp === stamp) return result.set(file, { type: "package", value: cached.value })
        pending.push({ file, stamp, size: stat.size })
      }),
    )
  }

  await walk(directory)
  // Bound open files and memory on the first scan of a dependency tree.
  const files = pending.values()
  await Promise.all(
    Array.from({ length: Math.min(8, pending.length) }, async () => {
      for (const item of files) {
        const value = await packageHash(item.file, item.size).catch(missing)
        if (!value) continue
        if (digests.size >= 65_536) digests.delete(digests.keys().next().value!)
        digests.set(item.file, { stamp: item.stamp, value })
        result.set(item.file, { type: "package", value })
      }
    }),
  )
  return result
}

function unavailable(error: NodeJS.ErrnoException) {
  if (error.code === "ELOOP" || error.code === "EACCES" || error.code === "EPERM") return
  return missing(error)
}

async function packageHash(file: string, size: number) {
  if (size <= 1024 * 1024) return Hash.sha256(await fs.readFile(file))
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest("hex")
}

export function key(base: string, file: string, type: "file" | "link" | "package") {
  return JSON.stringify([relative(base, file), type])
}

/**
 * What the entries become when only these files are written. Undefined when a replaced text is not the one that was
 * checked, because the result would then carry someone else's change.
 */
export function replaced(content: Content, files: readonly Replacement[]): Entries | undefined {
  const entries = new Map(content.entries)
  for (const file of files) {
    if (content.files.find((item) => item.path === file.path)?.text !== file.from) return
    const name = canonical(path.basename(file.path))
    const covered =
      content.directories.some((directory) => FSUtil.contains(directory, file.path)) ||
      // Also one that this change creates.
      path.relative(content.base, file.path).split(path.sep).includes(`.${Brand.bin}`) ||
      [Brand.bin, "tui"].some((item) => name === `${item}.json` || name === `${item}.jsonc`)
    if (covered) entries.set(key(content.base, file.path, "file"), Hash.sha256(file.to))
  }
  return entries
}

export function same(a: Entries, b: Entries) {
  return a.size === b.size && [...a].every(([name, value]) => b.get(name) === value)
}

/** Real paths of the directories that hold the user's own settings, even when a search from a project reaches them. */
export async function userDirectories(global: Pick<Global.Interface, "home" | "config">) {
  return new Set(
    await Promise.all(
      [
        global.config,
        ...[`.${Brand.bin}`, ".claude", ".agents"].map((directory) => path.join(global.home, directory)),
      ].map(real),
    ),
  )
}

/** The parsed file, or undefined when it is not valid JSON with comments. */
export function json(text: string): unknown {
  const errors: ParseError[] = []
  const value: unknown = parse(text, errors, { allowTrailingComma: true })
  return errors.length ? undefined : value
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** The packages and paths a config document asks to load, in every form either loader accepts. */
export function plugins(document: unknown) {
  if (!isRecord(document)) return []
  return [document.plugin, document.plugins].filter(Array.isArray).flatMap((list: unknown[]) =>
    list.flatMap((item) => {
      const spec = Array.isArray(item) ? item[0] : isRecord(item) ? item.package : item
      return typeof spec === "string" ? [spec] : []
    }),
  )
}

export function commandEntries(field: "mcp" | "lsp" | "formatter", value: unknown) {
  if (!isRecord(value)) return []
  return Object.entries(value).flatMap(([name, entry]): [string, unknown][] => {
    if (field !== "mcp" || ConfigNormalize.isDirectLegacyMcp(entry)) return [[name, entry]]
    if (name === "timeout") return []
    if (name === "servers" && isRecord(entry)) return Object.entries(entry)
    return [[name, entry]]
  })
}

export function skillPaths(document: unknown) {
  if (!isRecord(document)) return []
  const list = isRecord(document.skills) ? document.skills.paths : document.skills
  return Array.isArray(list) ? list.filter((item): item is string => typeof item === "string") : []
}

/**
 * The name as a case-insensitive file system compares it. On macOS and Windows a loader that asks for `plugin/a.ts`
 * also gets `Plugin/a.TS`, so matching the exact spelling would miss files that run.
 */
export function canonical(name: string) {
  return name
    .normalize("NFKC")
    .replace(/\p{Cf}/gu, "")
    .toLowerCase()
}

function local(spec: string, directory: string) {
  if (URL.canParse(spec) && new URL(spec).protocol === "file:") {
    try {
      return fileURLToPath(spec)
    } catch {
      return
    }
  }
  if (spec.startsWith(".") || path.isAbsolute(spec)) return path.resolve(directory, spec)
}

function named(file: string, role: Role): Role {
  if (role !== "directory") return role
  const name = canonical(path.basename(file))
  if (name === `${Brand.bin}.json` || name === `${Brand.bin}.jsonc`) return "config"
  if (name === "tui.json" || name === "tui.jsonc") return "tui"
  return role
}

function relative(base: string, file: string) {
  return path.relative(base, file).split(path.sep).join("/")
}

function real(target: string) {
  return fs.realpath(target).catch(() => target)
}

function compare(a: string, b: string) {
  if (a === b) return 0
  return a < b ? -1 : 1
}

async function attempt<A>(file: string, run: () => Promise<A>) {
  return run().catch(() => {
    throw new ContentError({ reason: "unreadable", path: file })
  })
}

function missing(error: unknown) {
  if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return
  throw error
}
