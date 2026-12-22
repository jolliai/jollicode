export * as ProjectTrustContent from "./trust-content"

import { type ParseError, parse } from "jsonc-parser"
import { Schema } from "effect"
import fs from "fs/promises"
import path from "path"
import { fileURLToPath } from "url"
import { Brand } from "../brand"
import { ConfigSubstitution } from "../config/substitution"
import { Flag } from "../flag/flag"
import { FSUtil } from "../fs-util"
import type { Global } from "../global"
import { Glob } from "../util/glob"
import { Hash } from "../util/hash"
import { Module } from "../util/module"
import type { ProjectTrustRoot } from "./trust-root"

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
  readonly entries: Entries
  readonly fingerprint: string
}

export interface Replacement {
  readonly path: string
  /** The text it replaces, or undefined for a new file. */
  readonly from: string | undefined
  readonly to: string
}

export class ContentError extends Schema.TaggedErrorClass<ContentError>()("ProjectTrust.ContentError", {
  reason: Schema.Literals(["too_large", "unreadable"]),
  path: Schema.String,
}) {}

/** Embedded shell in a template. A placeholder can expand to nothing, so one may stand between `!` and the backtick. */
export const SHELL = /!(?:\$(?:\d+|ARGUMENTS))*`/

const VERSION = `${Brand.bin}-project-trust:1`
const MAX_FILES = 2_000
const MAX_BYTES = 20 * 1024 * 1024
/** A plugin may be named without these. */
const EXTENSIONS = ["", ".tsx", ".jsx", ".ts", ".mjs", ".js", ".cjs", ".mts", ".cts"]

/**
 * Finds everything in a project that a loader would run or that could loosen protection, and reads it once: the
 * fingerprint and the text callers inspect come from the same bytes.
 */
export async function read(
  target: ProjectTrustRoot.Target,
  global: Pick<Global.Interface, "home" | "config">,
): Promise<Content> {
  const base = target.worktree === path.parse(target.worktree).root ? target.directory : target.worktree
  const files = new Map<string, File>()
  const lines = new Map<string, string>()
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
    if (entry === path.join(root, "node_modules")) {
      for (const [file, item] of await attempt(entry, () => packages(entry))) record(file, item.type, item.value)
      return
    }
    if (++used.directories > MAX_FILES) throw new ContentError({ reason: "too_large", path: entry })
    const resolved = await attempt(entry, () => fs.realpath(entry))
    if (ancestors.includes(resolved)) return
    for (const name of await attempt(entry, () => fs.readdir(entry))) {
      const child = path.join(entry, name)
      if (role === "directory" && child === path.join(root, "plans")) continue
      if (role === "plugin" && child === path.join(root, ".git")) continue
      await walk(child, root, role, [...ancestors, resolved])
    }
  }

  const own = await userDirectories(global)
  const parents = up(target)
  const configured = Flag.OPENCODE_DISABLE_PROJECT_CONFIG ? [] : parents
  const directories: string[] = []

  for (const parent of configured) {
    const directory = path.join(parent, `.${Brand.bin}`)
    if ((await fs.stat(directory).catch(missing))?.isDirectory() && !own.has(await real(directory))) {
      directories.push(directory)
      await walk(directory, directory, "directory")
    }
    if (own.has(await real(parent))) continue
    for (const name of [Brand.bin, "tui"].flatMap((name) => [`${name}.json`, `${name}.jsonc`])) {
      const file = path.join(parent, name)
      if (!(await fs.lstat(file).catch(missing))) continue
      if ((await follow(file))?.isFile()) await load(file, named(file, "directory"))
    }
  }

  // The terminal UI looks for its settings all the way up, past the worktree.
  for (const parent of Flag.OPENCODE_DISABLE_PROJECT_CONFIG ? [] : above(target.worktree)) {
    for (const directory of [parent, path.join(parent, `.${Brand.bin}`)]) {
      if (own.has(await real(directory))) continue
      for (const name of ["tui.json", "tui.jsonc"]) {
        const file = path.join(directory, name)
        if (!(await fs.lstat(file).catch(missing))) continue
        if ((await follow(file))?.isFile()) await load(file, "tui")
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
      text: file.text,
      read: async (item) => {
        const known = included.get(item.token)
        if (known !== undefined) return known
        const bytes = (await fs.stat(item.path).catch(missing)) && (await bytesOf(item.path))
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
  for (const { file, values } of documents) {
    for (const spec of values.flatMap(plugins)) {
      const plugin = local(spec, path.dirname(file.path))
      if (!plugin) continue
      for (const candidate of EXTENSIONS.flatMap((extension) => [
        plugin + extension,
        // A name that ends in `.js` also finds the TypeScript file.
        plugin.replace(/js(x?)$/, "ts$1") + extension,
      ])) {
        if (await fs.lstat(candidate).catch(missing)) await walk(candidate, candidate, "plugin")
      }
    }
  }

  for (const parent of parents) {
    for (const name of [".claude", ".agents"]) {
      const directory = path.join(parent, name)
      if (own.has(await real(directory))) continue
      await skills(directory, "skills/**/SKILL.md")
    }
  }
  for (const { values } of documents.filter((document) => document.file.role === "config")) {
    for (const entry of values.flatMap(skillPaths)) {
      const expanded = entry.startsWith("~/") ? path.join(global.home, entry.slice(2)) : entry
      await skills(path.resolve(target.directory, expanded), "**/SKILL.md")
    }
  }

  async function skills(cwd: string, pattern: string) {
    if (!(await fs.stat(cwd).catch(missing))?.isDirectory()) return
    for (const file of await Glob.scan(pattern, { cwd, absolute: true, dot: true, symlink: true })) {
      await load(file, "skill", (text) => SHELL.test(text))
    }
  }

  return {
    base,
    directories,
    files: [...files.values()].toSorted((a, b) => compare(a.relative, b.relative)),
    entries: lines,
    fingerprint: Hash.sha256(
      [VERSION, ...[...lines].toSorted((a, b) => compare(a[0], b[0])).map((line) => JSON.stringify(line))].join("\n"),
    ),
  }
}

/**
 * Installed packages are too many to read, so each file counts with its size and modification time. A checkout updates
 * modification times, which is enough to notice it. Whole milliseconds, because copying a file keeps no more than that.
 */
export async function packages(directory: string) {
  const result = new Map<string, { readonly type: "link" | "package"; readonly value: string }>()
  async function walk(current: string): Promise<void> {
    await Promise.all(
      (await fs.readdir(current, { withFileTypes: true })).map(async (item) => {
        const file = path.join(current, item.name)
        if (item.isDirectory()) return walk(file)
        if (item.isSymbolicLink()) return result.set(file, { type: "link", value: await fs.readlink(file) })
        const stat = await fs.lstat(file)
        result.set(file, { type: "package", value: `${stat.size}:${Math.round(stat.mtimeMs)}` })
      }),
    )
  }
  await walk(directory)
  return result
}

/** Copies packages with the modification times that `packages` sees. The copy options alone keep them only roughly. */
export async function copyPackages(from: string, to: string) {
  await fs.cp(from, to, { recursive: true, verbatimSymlinks: true })
  await Promise.all(
    [...(await packages(from))].map(async ([file, item]) => {
      if (item.type === "link") return
      const time = new Date(Math.round((await fs.lstat(file)).mtimeMs))
      await fs.utimes(path.join(to, path.relative(from, file)), time, time)
    }),
  )
}

/**
 * The file that runs when a loader imports `file`, or undefined when the content does not cover it. That can be another
 * file than the one that the config names: a missing extension is added, and a `package.json` can point elsewhere.
 */
export async function entrypoint(content: Content, file: string) {
  const exact = (await fs.stat(file).catch(() => undefined))?.isFile()
  const target = await fs
    .realpath(exact ? file : (Module.resolve(file, path.dirname(file)) ?? file))
    .catch(() => undefined)
  if (!target) return
  const base = await real(content.base)
  if ((["file", "package"] as const).some((type) => content.entries.has(key(base, target, type)))) return target
  for (const item of content.files) if ((await real(item.path)) === target) return target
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

/** What the entries become when only these files are written and `node_modules` in `directory` is replaced. */
export function installed(
  content: Content,
  directory: string,
  files: readonly Replacement[],
  modules: Awaited<ReturnType<typeof packages>>,
): Entries | undefined {
  const next = replaced(content, files)
  if (!next) return
  const inside = JSON.stringify([`${relative(content.base, path.join(directory, "node_modules"))}/`]).slice(0, -2)
  return new Map([
    ...[...next].filter(([name]) => !name.startsWith(inside)),
    ...[...modules].map(([file, item]) => [key(content.base, file, item.type), item.value] as const),
  ])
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

function above(directory: string): string[] {
  const parent = path.dirname(directory)
  return parent === directory ? [] : [parent, ...above(parent)]
}

function up(target: ProjectTrustRoot.Target) {
  const result = [target.directory]
  while (result[result.length - 1] !== target.worktree) {
    const parent = path.dirname(result[result.length - 1])
    if (parent === result[result.length - 1]) break
    result.push(parent)
  }
  return result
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
