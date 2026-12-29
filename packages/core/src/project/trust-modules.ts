export * as ProjectTrustModules from "./trust-modules.js"

import { createRequire, isBuiltin } from "node:module"
import fs from "node:fs/promises"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import type { Node } from "@babel/types"
import { Brand } from "@opencode/util/brand"
import { FSUtil } from "@opencode/util/fs-util"
import { Hash } from "@opencode/util/hash"
import { resolveModule } from "@opencode/util/runtime-import"
import { type ParseError, findNodeAtLocation, parse, parseTree } from "jsonc-parser"
import type { ProjectTrustGenerated } from "./trust-generated.js"
import { ProjectTrustSnapshot } from "./trust-snapshot.js"

const script = /\.[cm]?[jt]sx?$/i
/** `specs` load together with the file. The rest loads when its code gets there, possibly after it built the target. */
type Imports = {
  specs: readonly string[]
  loaded: readonly string[]
  commands: readonly Input[]
  limited: boolean
}
const cache = new Map<string, Imports | null>()
// Additional literal inputs to path and file APIs. Ordinary strings and log messages aren't dependencies.
const fileCalls = new Set(["Worker", "load", "dlopen"])
// Longer than any supported path or a Windows command line.
const maxLength = 32768
const programs = new Set(["spawn", "spawnSync", "fork", "exec", "execSync", "execFile", "execFileSync"])
// Shell setup that can't write code for a later command to run. Leave out echo, cp and mv, which can.
const setup = new Set(["mkdir", "rm", "chmod", "export", "set", "sleep"])

// Keep the runner and task name until resolution. Config and plugin commands must use
// the same rules even when the plugin AST was cached in an earlier check.
type Task = { cwd: string; name: string; preferFile: boolean }
export type Input = { file: string; runner?: string; task?: Task; target?: string } | { spec: string; cwd: string }

const bunExtensions = [".tsx", ".jsx", ".mts", ".ts", ".mjs", ".js", ".cts", ".cjs", ".json"]
const bunMainExtensions = [".js", ".cjs", ".cts", ".tsx", ".ts", ".jsx", ".json"]
const nodeExtensions = [".js", ".json", ".node"]
// Bun runs these itself, whatever scripts and folders the project has.
const bunCommands = new Set([
  ...["add", "audit", "ci", "create", "exec", "info", "init", "install", "link", "outdated", "patch", "pm"],
  ...["publish", "remove", "repl", "test", "unlink", "update", "upgrade", "why"],
])
const buildValues = new Set([
  "-e",
  "--external",
  "--packages",
  "--outfile",
  "--outdir",
  "--format",
  "--root",
  "--public-path",
  "--banner",
  "--footer",
  "--conditions",
  "--entry-naming",
  "--chunk-naming",
  "--asset-naming",
])

function runnerName(program: string) {
  return path
    .basename(program)
    .replace(/\.exe$/i, "")
    .toLowerCase()
}

// Runners take one script followed by user arguments. Bun build accepts multiple entries.
export function command(args: readonly string[], cwd: string, limit = Infinity) {
  const files: Input[] = []
  const program = args[0]
  if (!program) return files
  if (!program.includes("\0") && /[/\\]/.test(program)) files.push({ file: path.resolve(cwd, program) })
  let index = 1
  let runner = runnerName(program)
  if (runner === "bun" && args[index] === "x") {
    runner = "bunx"
    index++
  }
  if (runner === "npx" || runner === "bunx") {
    while (args[index]?.startsWith("-")) index++
    runner = path.basename(args[index++] ?? "").split("@")[0]
  }
  if (!/^(?:node|bun|deno|tsx|ts-node|sh|bash|zsh|python(?:\d+(?:\.\d+)?)?)$/.test(runner)) return files
  const shell = ["sh", "bash", "zsh"].includes(runner)
  const python = runner.startsWith("python")
  const bun = runner === "bun"
  const deno = runner === "deno"
  let directory = cwd
  const entries: string[] = []
  const preloads: string[] = []
  let target = "browser"
  const add = (arg: string | undefined, task?: Task) => {
    if (arg && !arg.includes("\0")) files.push({ file: path.resolve(directory, arg), runner, task })
  }
  let subcommand = ""
  for (; index < args.length && files.length + entries.length + preloads.length < limit; index++) {
    const arg = args[index]
    if (shell && arg === "-c") {
      const word = args[index + 1]?.split(/\s+/)[0]
      if (word && /[/\\]/.test(word)) add(word)
      break
    }
    if (python && (arg === "-m" || arg === "-c")) break
    if ((shell && /^-[a-zA-Z]*o$/.test(arg)) || (python && (arg === "-X" || arg === "-W"))) {
      index++
      continue
    }
    if (!shell && !python) {
      if ((arg === "-e" && subcommand !== "build") || arg === "--eval") break
      if (!subcommand) {
        if (deno && arg === "task") break
        if (
          (bun && (arg === "run" || arg === "build")) ||
          (deno && (arg === "run" || arg === "serve")) ||
          (runner === "tsx" && arg === "watch")
        ) {
          subcommand = arg
          continue
        }
      }
      // Deno's optional --env-file path requires "=". Only consume separate values
      // for flags that take them in this runner.
      const flag = arg.split("=", 1)[0]
      if (deno && flag === "-r") continue
      const value = () => (arg === flag ? args[++index] : arg.slice(flag.length + 1))
      if (bun && flag === "--cwd") {
        const dir = value()
        if (dir) directory = path.resolve(cwd, dir)
        continue
      }
      if (subcommand === "build" && flag === "--target") {
        target = value() ?? target
        continue
      }
      if (
        (!deno && flag === "--env-file") ||
        (runner === "node" && flag === "--env-file-if-exists") ||
        ((bun || subcommand === "serve") && flag === "--port") ||
        (subcommand === "serve" && flag === "--host") ||
        (bun && (flag === "-d" || flag === "--define")) ||
        (subcommand === "build" && buildValues.has(flag))
      ) {
        value()
        continue
      }
      if (["-r", "--require", "--import", "--loader", "--preload"].includes(flag)) {
        const spec = value()
        if (spec && !spec.includes("\0")) preloads.push(spec)
        continue
      }
      if ((deno && (flag === "-c" || flag === "--import-map")) || flag === "--config" || flag === "--tsconfig") {
        add(value())
        continue
      }
    }
    if (arg.startsWith("-")) continue
    if (subcommand === "build") {
      entries.push(arg)
      continue
    }
    if (bun && !subcommand && bunCommands.has(arg)) break
    const task = bun && !path.isAbsolute(arg) && !/^\.\.?(?:[/\\]|$)/.test(arg)
    add(arg, task ? { cwd: directory, name: arg, preferFile: !subcommand && script.test(arg) } : undefined)
    break
  }
  // --cwd applies to earlier preloads too. Only bare names and URLs need module resolution.
  for (const spec of preloads) {
    if (path.isAbsolute(spec) || /^\.\.?(?:[/\\]|$)/.test(spec)) add(spec)
    else files.push({ spec, cwd: directory })
  }
  // Build options can follow the entries and affect every directory in the build.
  for (const entry of entries) {
    if (entry && !entry.includes("\0")) files.push({ file: path.resolve(directory, entry), runner, target })
  }
  return files
}

type Trace = Awaited<ReturnType<typeof trace>>
const traces = new Map<
  string,
  { inputs: string; snapshot: ProjectTrustSnapshot.Snapshot; asked: ReadonlyMap<string, boolean>; value: Trace }
>()

/**
 * Trace literal imports from their real importer. Every check of a trusted project needs the result, so the last one is
 * used again as long as nothing changed at any path that the trace looked at.
 */
export async function collect(
  base: string,
  cwd: string,
  commands: readonly Input[],
  files: ReadonlyMap<string, { text: string; role: string }>,
  links: ReadonlyMap<string, string>,
  hash: (file: string, size: number) => Promise<string>,
  generated: ProjectTrustGenerated.Find = async () => new Set(),
): Promise<Trace> {
  const key = JSON.stringify([base, cwd])
  const inputs = Hash.sha256(
    JSON.stringify([commands, Array.from(files, ([file, input]) => [file, input.role, input.text]), [...links]]),
  )
  const previous = traces.get(key)
  if (previous?.inputs === inputs && (await previous.snapshot.unchanged())) {
    // Tracking a file, or no longer ignoring it, changes nothing at its own path.
    const found = await generated([...previous.asked.keys()])
    if (Array.from(previous.asked).every(([file, value]) => found.has(file) === value)) return previous.value
  }
  const snapshot = ProjectTrustSnapshot.make()
  const asked = new Map<string, boolean>()
  const value = await trace(base, cwd, commands, files, links, hash, snapshot, async (candidates) => {
    const found = await generated(candidates)
    for (const file of candidates) asked.set(file, found.has(file))
    return found
  })
  traces.delete(key)
  if (traces.size >= 16) traces.delete(traces.keys().next().value!)
  traces.set(key, { inputs, snapshot, asked, value })
  return value
}

// Installing a nearer copy of a dependency can change what loads without changing any importer. Go through `disk` and
// `resolve` for every lookup, so the snapshot also holds the places that had nothing.
async function trace(
  base: string,
  cwd: string,
  commands: readonly Input[],
  files: ReadonlyMap<string, { text: string; role: string }>,
  links: ReadonlyMap<string, string>,
  hash: (file: string, size: number) => Promise<string>,
  snapshot: ProjectTrustSnapshot.Snapshot,
  generated: ProjectTrustGenerated.Find,
) {
  const disk = observe(snapshot)
  const { resolve, resolveRequire } = resolver(snapshot)
  const root = (await disk.realpath(base)) ?? base
  const directory = (await disk.realpath(cwd)) ?? cwd
  const result = new Map<string, string>()
  const unparsed: string[] = []
  const limited: string[] = []
  const seen = new Set<string>()
  const checked = new Set<string>()
  const queue = new Set<string>()
  // What the code itself runs or loads later. A build that it starts first can write these files, so recording that
  // output would revoke an approval as soon as the approved code ran. Leave out the ones that `generated` finds.
  const later = new Set<string>()
  const manifests = new Set<string>()
  const packages = new Map<string, { scripts: Map<string, string>; selected: Map<string, string> }>()
  for (const input of commands) await enqueue(input, queue)
  async function enqueue(input: Input, into: Set<string>) {
    // Only reuse resolution within this scan. The runner and task can change the selected file.
    const key = JSON.stringify(input)
    if (checked.has(key)) return
    checked.add(key)
    if ("spec" in input) {
      if (!input.cwd.includes("\0")) await dependency(input.spec, path.join(input.cwd, "package.json"), into)
      return
    }
    const file = input.file
    if (file.includes("\0") || input.task?.cwd.includes("\0")) return
    const stat = await disk.stat(file)
    if (input.task && !(input.task.preferFile && stat?.isFile()) && (await selectTask(input.task))) return
    if (stat?.isFile()) {
      into.add(file)
      return
    }
    // A freshly spawned runner may prefer a new sibling file to a cached directory entry.
    const sibling = await withExtension(disk, file, input.runner)
    if (sibling) {
      into.add(sibling)
      return
    }
    if (stat?.isDirectory()) {
      const folder = await disk.realpath(file)
      if (!folder || !FSUtil.contains(root, folder)) return
      const manifest = path.join(folder, "package.json")
      const bytes = await disk.readFile(manifest)
      if (bytes) {
        if (into === later) manifests.add(manifest)
        else result.set(path.join(base, path.relative(root, manifest)), Hash.sha256(bytes))
        const text = bytes.toString()
        const entries =
          input.runner === "bun"
            ? (bunPackage(text, input.target)?.entries ?? [])
            : [{ name: "main", value: parse(text)?.main }]
        for (const entry of entries) {
          if (typeof entry.value !== "string" || !entry.value) continue
          const resolved = await packageEntry(disk, folder, entry.value, input.runner, entry.name === "main")
          if (resolved) {
            into.add(resolved)
            return
          }
        }
      }
      const index = await withExtension(disk, path.join(folder, "index"), input.runner)
      if (index) {
        into.add(index)
        return
      }
    }
    const resolved = await resolveRequire(file, path.join(directory, "package.json"))
    if (resolved) into.add(resolved)
  }

  // Bun stops at the nearest package and reads the first scripts object.
  // Only a nonempty task takes precedence over a file or directory entry.
  async function selectTask(task: Task) {
    const start = await disk.realpath(task.cwd)
    if (!start) return false
    for (let dir = start; FSUtil.contains(root, dir); dir = path.dirname(dir)) {
      const manifest = await disk.realpath(path.join(dir, "package.json"))
      if (!manifest) {
        if (dir === root) break
        continue
      }
      if (!FSUtil.contains(root, manifest)) return false
      let pkg = packages.get(manifest)
      if (!pkg) {
        const text = (await disk.readFile(manifest))?.toString()
        const info = text === undefined ? undefined : bunPackage(text)
        if (!info) {
          if (dir === root) break
          continue
        }
        pkg = { scripts: info.scripts, selected: new Map() }
        packages.set(manifest, pkg)
      }
      if (!pkg.scripts.has(task.name)) return false
      for (const name of ["pre" + task.name, task.name, "post" + task.name]) {
        const value = pkg.scripts.get(name)
        if (value) pkg.selected.set(name, value)
      }
      return true
    }
    return false
  }

  const known = new Map<string, string>()
  for (const [file, input] of files) {
    if (input.role === "config" || input.role === "tui") {
      const config = await disk.realpath(file)
      if (config) seen.add(config)
      continue
    }
    if (input.role !== "plugin" && input.role !== "directory") continue
    if (!script.test(file) && path.extname(file) && path.basename(file) !== "package.json") continue
    const source = await disk.realpath(file)
    if (!source) continue
    known.set(source, input.text)
    queue.add(source)
  }
  const aliases = [...links].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  for (const [, target] of aliases) queue.add(target)

  while (queue.size) {
    for (const file of queue) {
      const source = await disk.realpath(file)
      if (!source || !FSUtil.contains(root, source) || seen.has(source)) continue
      seen.add(source)
      const stat = await disk.stat(source)
      if (!stat) continue
      if (stat.isDirectory()) {
        queue.add(path.join(source, "package.json"))
        for (const name of ["index", "server", "tui", "gui-experimental"]) {
          const target = await resolve("./" + name, path.join(source, "package.json"))
          if (target) queue.add(target)
        }
        continue
      }
      if (!stat.isFile()) continue
      const manifest = path.basename(source) === "package.json"
      const alias = aliases.find(([, target]) => FSUtil.contains(target, source))
      const key = alias
        ? path.join(alias[0], path.relative(alias[1], source))
        : path.join(base, path.relative(root, source))
      if (!manifest && !script.test(source) && path.extname(source)) {
        const value = await hash(source, stat.size).catch(missing)
        if (value) result.set(key, value)
        continue
      }
      const bytes = known.get(source) ?? (await disk.readFile(source))
      if (bytes === undefined) continue
      const text = bytes.toString()
      const digest = Hash.sha256(bytes)
      if (!known.has(source)) result.set(key, digest)
      if (manifest) {
        const info = parse(text)
        if (!info || typeof info !== "object") continue
        for (const entry of [info.main, info.module, info.bin, info.exports]) {
          for (const spec of paths(entry)) {
            const target = path.resolve(path.dirname(source), spec)
            if (FSUtil.contains(path.dirname(source), target)) queue.add((await resolve(target, source)) ?? target)
          }
        }
        for (const name of Object.keys(info.dependencies ?? {})) await dependency(name, source, queue)
        continue
      }
      const trace = await imports(source, text, digest, directory)
      if (!trace) {
        // Without an extension it can be anything, such as a license or a program, unless it names its interpreter.
        if (script.test(source) || /^#!.*\b(?:node|bun|deno|tsx|ts-node)\b/.test(text)) unparsed.push(key)
        continue
      }
      if (trace.limited) limited.push(key)
      for (const spec of trace.specs) await dependency(spec, source, queue)
      for (const spec of trace.loaded) await dependency(spec, source, later)
      for (const input of trace.commands) await enqueue(input, later)
    }
    queue.clear()
    const sources = new Set<string>()
    for (const file of later) {
      const source = await disk.realpath(file)
      if (source && FSUtil.contains(root, source) && !seen.has(source)) sources.add(source)
    }
    // Git usually ignores installed packages too, and it may ignore a personal project configuration.
    const skip = await generated(
      [...sources, ...manifests].filter((file) => {
        const parts = path.relative(root, file).split(path.sep)
        return !parts.includes("node_modules") && !parts.includes(`.${Brand.bin}`)
      }),
    )
    for (const file of sources) if (!skip.has(file)) queue.add(file)
    for (const file of manifests) {
      const bytes = skip.has(file) ? undefined : await disk.readFile(file)
      if (bytes) result.set(path.join(base, path.relative(root, file)), Hash.sha256(bytes))
    }
    later.clear()
    manifests.clear()
  }
  for (const [file, pkg] of packages) {
    const key = path.join(base, path.relative(root, file))
    if (pkg.selected.size && !result.has(key)) result.set(key, Hash.sha256(JSON.stringify([...pkg.selected].sort())))
  }
  return { result, unparsed, limited }

  async function dependency(spec: string, importer: string, into: Set<string>) {
    if (!spec || spec.includes("\0") || isBuiltin(spec)) return
    if (spec.startsWith(".") || spec.startsWith("file:") || path.isAbsolute(spec)) {
      // require uses the literal filename, while an ESM URL can have a query, fragment or escapes.
      const literal = path.resolve(path.dirname(importer), spec)
      const local = localPath(spec, importer)
      if (local && !local.includes("\0") && FSUtil.contains(root, local))
        into.add((await resolve(local, importer)) ?? local)
      if (spec.startsWith(".") && literal !== local && FSUtil.contains(root, literal))
        into.add((await resolveRequire(literal, importer)) ?? literal)
      return
    }
    if (spec.includes(":")) return
    const targets = new Set([await resolve(spec, importer), await resolveRequire(spec, importer)])
    // A tsconfig alias can take precedence over an installed package of the same name.
    for (const target of targets) {
      if (
        target &&
        FSUtil.contains(root, target) &&
        !path.relative(root, target).split(path.sep).includes("node_modules")
      )
        into.add(target)
    }
    const parts = spec.split("/")
    const count = spec.startsWith("@") ? 2 : 1
    const name = parts.slice(0, count).join("/")
    for (let dir = path.dirname(importer); FSUtil.contains(root, dir); dir = path.dirname(dir)) {
      const modules = path.join(dir, "node_modules")
      const location = await disk.realpath(modules)
      if (!location) continue
      if (!FSUtil.contains(root, location)) {
        result.set(path.join(base, path.relative(root, modules)), location)
        if (await disk.lstat(path.join(location, name))) return
        continue
      }
      const folder = path.join(location, name)
      const real = await disk.realpath(folder)
      if (!real) continue
      if (!FSUtil.contains(root, real)) {
        result.set(path.join(base, path.relative(root, folder)), real)
        return
      }
      // The runtime resolver may cache a previously hoisted path. A fresh lookup must win when
      // a closer installation appears or a workspace symlink is redirected.
      queue.add(path.join(real, "package.json"))
      const matches = [...targets].filter((target) => target && FSUtil.contains(real, target))
      if (matches.length) {
        for (const target of matches) if (target) queue.add(target)
        return
      }
      const requested = path.join(real, ...parts.slice(count))
      queue.add((await resolve(requested, importer)) ?? requested)
      return
    }
    for (const target of targets) if (target) into.add(target)
  }
}

// Bun reads the first complete object, ignoring a BOM and trailing input.
// A zero-byte file stops package lookup, while an incomplete object does not.
function bunPackage(text: string, target = "bun") {
  const source = text === "" ? "{}" : text.replace(/^\uFEFF/, "")
  const errors: ParseError[] = []
  const tree = parseTree(source, errors, { allowTrailingComma: true })
  if (tree?.type !== "object") return
  const end = tree.offset + tree.length
  if (source[end - 1] !== "}" || errors.some((error) => error.offset < end || error.offset === source.length)) return
  const fields =
    target === "browser"
      ? ["browser", "module", "main", "jsnext:main"]
      : target === "node"
        ? ["main", "module", "jsnext:main"]
        : ["module", "main", "jsnext:main"]
  const entries = fields.map((name) => ({
    name,
    value: findNodeAtLocation(tree, [name])?.value,
  }))
  const scripts = new Map<string, string>()
  // Top-level fields use the first occurrence. Tasks use the last non-empty string.
  const field = findNodeAtLocation(tree, ["scripts"])
  for (const property of field?.type === "object" ? (field.children ?? []) : []) {
    const key = property.children?.[0]
    const value = property.children?.[1]
    if (key?.type === "string" && value?.type === "string" && value.value) scripts.set(key.value, value.value)
  }
  return { entries, scripts }
}

async function packageEntry(disk: Disk, folder: string, entry: string, runner: string | undefined, main: boolean) {
  if (entry.includes("\0")) return
  const target = path.resolve(folder, entry)
  if (runner !== "bun" || !/[/\\]$/.test(entry)) {
    if ((await disk.stat(target))?.isFile()) return target
    const sibling = await withExtension(disk, target, runner, main)
    if (sibling) return sibling
    // Bun can run a TypeScript source named by its emitted JavaScript path.
    if (runner === "bun" && /\.[cm]?jsx?$/.test(target)) {
      const ext = path.extname(target)
      const base = target.slice(0, -ext.length)
      for (const suffix of ext === ".mjs" ? [".mts"] : ext === ".cjs" ? [".cts"] : [".ts", ".tsx", ".mts"]) {
        if ((await disk.stat(base + suffix))?.isFile()) return base + suffix
      }
    }
  }
  // A directory named by main uses its index, without resolving a second package.json.
  return withExtension(disk, path.join(target, "index"), runner, main)
}

async function withExtension(disk: Disk, file: string, runner?: string, main = false) {
  const extensions =
    runner === "bun"
      ? main
        ? bunMainExtensions
        : bunExtensions
      : runner === "tsx"
        ? [...nodeExtensions, ".ts", ".tsx", ".mts", ".cts"]
        : nodeExtensions
  for (const extension of extensions) {
    const candidate = file + extension
    if ((await disk.stat(candidate))?.isFile()) return candidate
  }
}

function localPath(spec: string, importer: string) {
  if (path.isAbsolute(spec)) return spec
  try {
    return fileURLToPath(new URL(spec, pathToFileURL(importer)))
  } catch {
    // A path passed to fs or require can contain a literal percent sign.
    if (spec.startsWith(".")) return path.resolve(path.dirname(importer), spec)
  }
}

type Disk = ReturnType<typeof observe>

function observe(snapshot: ProjectTrustSnapshot.Snapshot) {
  return {
    async realpath(file: string) {
      await snapshot.file(file)
      return fs.realpath(file).catch(missing)
    },
    async stat(file: string) {
      await snapshot.file(file)
      return fs.stat(file).catch(missing)
    },
    async lstat(file: string) {
      await snapshot.file(file)
      return fs.lstat(file).catch(missing)
    },
    async readFile(file: string) {
      await snapshot.file(file)
      return fs.readFile(file).catch(missing)
    },
  }
}

// The runtime's own resolvers do not say where they looked, so record every place that can change their answer first.
function resolver(snapshot: ProjectTrustSnapshot.Snapshot) {
  const searched = new Set<string>()
  const settings = new Map<string, Promise<readonly Aliases[]>>()

  async function search(spec: string, importer: string) {
    const from = path.dirname(importer)
    if (spec.startsWith(".") || spec.startsWith("file:") || path.isAbsolute(spec)) {
      for (const target of new Set([path.resolve(from, spec), localPath(spec, importer)]))
        if (target && !target.includes("\0")) await around(target)
      return
    }
    const name = spec
      .split("/")
      .slice(0, spec.startsWith("@") ? 2 : 1)
      .join("/")
    for (let dir = from; ; dir = path.dirname(dir)) {
      // The rest of the way up was already recorded for this package.
      const key = JSON.stringify([dir, spec])
      if (searched.has(key)) return
      searched.add(key)
      const found = await configured(dir)
      const bases = found.flatMap((item) => item.base ?? [])
      const targets = found.flatMap((item) => item.paths.flatMap(([name, list]) => substitute(spec, name, list)))
      // A path can be relative to a file that inherits it or to an inherited `baseUrl`, so look in each of them.
      for (const folder of [...bases, ...found.map((item) => item.folder)])
        for (const target of targets) await around(path.resolve(folder, target))
      for (const base of bases) await around(path.resolve(base, spec))
      reread(dir)
      const modules = path.join(dir, "node_modules")
      if (await snapshot.file(modules)) {
        await snapshot.file(path.join(modules, name))
        await around(path.join(modules, spec))
      }
      if (dir === path.dirname(dir)) return
    }
  }

  /** The path itself, its names with another extension and, for a folder, its manifest and index. */
  async function around(target: string) {
    if (searched.has(target)) return
    searched.add(target)
    const [found] = await Promise.all([snapshot.file(target), snapshot.folder(path.dirname(target))])
    reread(path.dirname(target))
    if (found !== "folder") return
    await Promise.all([snapshot.folder(target), snapshot.file(path.join(target, "package.json"))])
    reread(target)
  }

  /**
   * Bun keeps the folder listings that it read, so a running service would not see a new file that a new process loads
   * instead of an approved one. A failed lookup makes it read the folder again, and the tsconfig file in it. It copies
   * the import aliases of a folder to those below, so start at the top.
   */
  function reread(folder: string) {
    if (searched.has(folder + path.sep)) return
    searched.add(folder + path.sep)
    if (path.dirname(folder) !== folder) reread(path.dirname(folder))
    lookup(path.join(folder, `.${Brand.bin}-missing`), path.join(folder, "package.json"))
  }

  /** What the files that can hold import aliases for everything below a folder say. */
  function configured(dir: string) {
    const known = settings.get(dir)
    if (known) return known
    const found: Aliases[] = []
    const seen = new Set<string>()
    const value = Promise.all(
      ["package.json", "jsconfig.json", "tsconfig.json"].map((name) => config(path.join(dir, name), found, seen)),
    ).then(() => found)
    settings.set(dir, value)
    return value
  }

  async function config(file: string, found: Aliases[], seen: Set<string>): Promise<void> {
    if (seen.has(file)) return
    seen.add(file)
    if (!(await snapshot.file(file)) || path.basename(file) === "package.json") return
    const value = parse((await fs.readFile(file, "utf8").catch(missing)) ?? "", [], { allowTrailingComma: true })
    const base: unknown = value?.compilerOptions?.baseUrl
    found.push({
      folder: path.dirname(file),
      base: typeof base === "string" && !base.includes("\0") ? path.resolve(path.dirname(file), base) : undefined,
      paths: Object.entries(value?.compilerOptions?.paths ?? {}).map(([name, targets]) => [name, strings(targets)]),
    })
    for (const parent of strings(value?.extends)) {
      if (!/^(?:\.|[/\\]|[a-z]:)/i.test(parent)) continue
      const target = path.resolve(path.dirname(file), parent)
      await config(target, found, seen)
      if (!target.endsWith(".json")) await config(target + ".json", found, seen)
    }
  }

  async function resolveRequire(spec: string, importer: string) {
    await search(spec, importer)
    return lookupRequire(spec, importer)
  }

  async function resolve(spec: string, importer: string) {
    await search(spec, importer)
    return lookup(spec, importer)
  }

  return { resolve, resolveRequire }
}

type Aliases = {
  readonly folder: string
  readonly base: string | undefined
  readonly paths: readonly (readonly [string, readonly string[]])[]
}

/** The targets of one entry of a tsconfig's `paths`, if it matches. */
function substitute(spec: string, name: string, targets: readonly string[]) {
  const [start, end] = name.split("*")
  if (start === undefined || end === undefined) return name === spec ? targets : []
  if (spec.length < start.length + end.length || !spec.startsWith(start) || !spec.endsWith(end)) return []
  return targets.map((target) => target.replace("*", () => spec.slice(start.length, spec.length - end.length)))
}

function strings(value: unknown) {
  return (Array.isArray(value) ? value : [value]).filter(
    (item): item is string => typeof item === "string" && !item.includes("\0"),
  )
}

function lookup(spec: string, importer: string) {
  try {
    return fileURLToPath(resolveModule(spec, path.dirname(importer)))
  } catch {
    return lookupRequire(spec, importer)
  }
}

// CommonJS can select different conditional exports and resolve extensionless JSON or native modules.
function lookupRequire(spec: string, importer: string) {
  try {
    return createRequire(importer).resolve(spec)
  } catch {
    return undefined
  }
}

function paths(value: unknown): string[] {
  if (typeof value === "string") return value.includes("*") || value.includes("\0") ? [] : [value]
  if (!value || typeof value !== "object") return []
  return Object.values(value).flatMap(paths)
}

async function imports(file: string, text: string, digest: string, cwd: string) {
  const key = JSON.stringify([file, cwd, digest])
  const cached = cache.get(key)
  if (cached !== undefined) return cached
  const { parse } = await import("@babel/parser")
  const { VISITOR_KEYS, isNode, isFunction } = await import("@babel/types")
  // The source decides how often a value is read and how long it is. Charge every scope lookup, expansion,
  // string and list to one allowance, so the analysis stays proportional to the parse whatever the source does.
  let limited = false
  let work = Math.max(1 << 18, text.length * 4)
  function spend(amount: number) {
    work -= amount
    if (work < 0) limited = true
    return work >= 0
  }
  const specs = new Set<string>()
  const loaded = new Set<string>()
  const commands: Input[] = []
  const ast = await Promise.resolve()
    .then(() =>
      parse(text, {
        sourceType: "unambiguous",
        errorRecovery: true,
        plugins: ["decorators-legacy", "typescript", ...(/\.[cm]?ts$/i.test(file) ? [] : ["jsx" as const])],
      }),
    )
    .catch(() => undefined)
  type Scope = { parent?: Scope; bindings: Map<string, Node[]>; function: boolean }
  const hoisted = new WeakSet<Node>()
  const pathNames = new Set(["path", "posix", "win32"])
  const scopes = new WeakMap<Node, Scope>()
  const calls: Extract<Node, { type: "CallExpression" | "OptionalCallExpression" | "NewExpression" }>[] = []
  // Walk iteratively. Even small generated files can contain thousands of chained calls.
  const pending: Node[] = ast ? [ast] : []
  if (ast) scopes.set(ast, { bindings: new Map(), function: true })
  while (pending.length) {
    const node = pending.pop()!
    const parent = scopes.get(node)!
    const scope: Scope =
      node.type === "BlockStatement" || isFunction(node)
        ? { parent, bindings: new Map(), function: isFunction(node) }
        : parent
    const visit = (child: Node) => {
      scopes.set(child, scope)
      pending.push(child)
    }
    const fields = VISITOR_KEYS[node.type] ?? []
    for (const [field, value] of Object.entries(node)) {
      if (!fields.includes(field)) continue
      if (Array.isArray(value)) {
        for (const child of value) if (isNode(child)) visit(child)
      }
      if (isNode(value)) visit(value)
    }
    if (node.type === "ImportDeclaration" && node.importKind !== "type") specs.add(node.source.value)
    if (
      (node.type === "ExportAllDeclaration" || node.type === "ExportNamedDeclaration") &&
      node.exportKind !== "type" &&
      node.source
    )
      specs.add(node.source.value)
    if (
      node.type === "TSImportEqualsDeclaration" &&
      node.importKind !== "type" &&
      node.moduleReference.type === "TSExternalModuleReference"
    )
      specs.add(node.moduleReference.expression.value)
    if (node.type === "ImportDeclaration" && ["node:path", "path"].includes(node.source.value)) {
      for (const spec of node.specifiers) pathNames.add(spec.local.name)
    }
    if (node.type === "VariableDeclaration" && node.kind === "var")
      for (const declaration of node.declarations) hoisted.add(declaration)
    if (node.type === "VariableDeclarator" && node.id.type === "Identifier" && node.init) {
      let owner = scope
      if (hoisted.has(node)) while (!owner.function && owner.parent && spend(1)) owner = owner.parent
      const init = node.init
      if (
        init.type === "CallExpression" &&
        name(init.callee) === "require" &&
        init.arguments[0]?.type === "StringLiteral" &&
        ["node:path", "path"].includes(init.arguments[0].value)
      )
        pathNames.add(node.id.name)
      const previous = owner.bindings.get(node.id.name)
      if (previous) previous.push(init)
      else owner.bindings.set(node.id.name, [init])
    }
    if (node.type === "CallExpression" || node.type === "OptionalCallExpression" || node.type === "NewExpression")
      calls.push(node)
  }

  function name(node: Node) {
    const callee = node.type === "MemberExpression" ? node.property : node
    if (callee.type === "Import") return "import"
    if (callee.type === "Identifier") return callee.name
    return ""
  }

  function binding(node: Node) {
    if (node.type !== "Identifier") return
    for (let scope = scopes.get(node); scope && spend(1); scope = scope.parent) {
      const bound = scope.bindings.get(node.name)
      if (bound) return bound
    }
  }

  function loader(node: Node) {
    if (["import", "require"].includes(name(node))) return true
    const factory = binding(node)?.[0] ?? node
    return factory.type === "CallExpression" && name(factory.callee) === "createRequire"
  }

  function moduleResolve(node: Node) {
    return (
      node.type === "MemberExpression" &&
      name(node) === "resolve" &&
      (node.object.type === "MetaProperty" || loader(node.object))
    )
  }

  // Scalar paths never expand arrays. A process argument list is read once, one level deep.
  // Bound nesting for shared or cyclic bindings and conditional expressions.
  const paths = new Map<Node[], string[]>()
  function expand<T>(node: Node, read: (item: Node, depth: number) => T[], active: Map<Node[], T[]>, depth = 0): T[] {
    if (!spend(16) || depth > 16) {
      limited = true
      return []
    }
    const choices = node.type === "ConditionalExpression" ? [node.consequent, node.alternate] : binding(node)
    if (!choices) return read(node, depth)
    // The AST walk collects declarations backwards. Evaluate them once in source order.
    // A self-reference reads a bounded snapshot of the earlier values, including branches.
    const prior = active.get(choices)
    if (prior) {
      if (prior.length > 16) limited = true
      return prior.slice(-16)
    }
    const result: T[] = []
    active.set(choices, result)
    for (let i = choices.length - 1; i >= 0; i--) {
      if (!spend(1)) break
      const choice = choices[i]
      if (node.type === "Identifier" && choice.type === "Identifier" && choice.name === node.name) continue
      for (const value of expand(choice, read, active, depth + 1)) result.push(value)
    }
    active.delete(choices)
    if (!result.length && node.type === "Identifier" && node.name === "__dirname") return read(node, depth)
    return result
  }

  function values(node: Node, depth = 0): string[] {
    // Callers read each value a fixed number of times. No path or portable command line is longer than this.
    return expand(node, scalar, paths, depth).filter((item) => {
      if (item.length <= maxLength) return spend(item.length)
      limited = true
      return false
    })
  }

  function scalar(node: Node, depth: number): string[] {
    const next = (arg: Node) => values(arg, depth + 1)
    if (node.type === "StringLiteral") return [node.value]
    if (node.type === "TemplateLiteral" && !node.expressions.length) return [node.quasis[0].value.cooked ?? ""]
    if (node.type === "Identifier" && node.name === "__dirname") return [path.dirname(file)]
    if (node.type === "MemberExpression") {
      const field = name(node)
      if (node.object.type === "MetaProperty") {
        if (field === "dir" || field === "dirname") return [path.dirname(file)]
        if (field === "url" || field === "filename") return [file]
      }
      if (field === "execPath" && name(node.object) === "process") return [process.versions.bun ? "bun" : "node"]
      if (field === "href" || field === "pathname") return next(node.object)
    }
    if (node.type === "NewExpression" && name(node.callee) === "URL" && node.arguments[0])
      return next(node.arguments[0]).flatMap((arg) => localPath(arg, file) ?? [])
    if (node.type !== "CallExpression" || moduleResolve(node.callee)) return []
    const fn = name(node.callee)
    if (fn === "fileURLToPath" && node.arguments[0]) return next(node.arguments[0])
    if (node.callee.type === "MemberExpression" && !pathNames.has(name(node.callee.object))) return []
    if (fn === "dirname" && node.arguments[0]) return next(node.arguments[0]).map((item) => path.dirname(item))
    if (fn !== "join" && fn !== "resolve") return []
    const parts: string[][] = [[]]
    let size = 0
    for (const arg of node.arguments) {
      const choices = next(arg)
      size += choices.reduce((max, part) => Math.max(max, part.length + 1), 0)
      if (size > maxLength) {
        limited = true
        return []
      }
      if (!append(parts, choices)) return []
    }
    if (!spend(parts.length * size)) return []
    return parts.map((args) => (fn === "join" ? path.join(...args) : path.resolve(cwd, ...args)))
  }

  // A conditional path segment or argument can have several values. Keep shared suffixes
  // without allowing independent branches to expand indefinitely.
  function append(variants: string[][], values: string[]) {
    if (!values.length) return false
    const choices = [...new Set(values)]
    if (variants.length * choices.length > 16) {
      limited = true
      return false
    }
    const count = variants.length
    for (let index = 0; index < count; index++) {
      const args = variants[index]
      for (let i = 1; i < choices.length; i++) variants.push([...args, choices[i]])
      args.push(choices[0])
    }
    return true
  }

  function alternatives(node: Node) {
    return unique(expand(node, (item) => [item], new Map<Node[], Node[]>()))
  }

  function property(node: Extract<Node, { type: "ObjectExpression" }>, key: string) {
    if (!spend(node.properties.length)) return
    const prop = node.properties.find((prop) => prop.type === "ObjectProperty" && name(prop.key) === key)
    if (prop?.type === "ObjectProperty") return prop.value
  }

  function unique<T>(items: T[]) {
    const result = [...new Set(items)]
    if (result.length > 16) limited = true
    return result.slice(0, 16)
  }

  function directories(node: Extract<Node, { type: "ObjectExpression" }>) {
    const dir = property(node, "cwd")
    const dirs = dir ? values(dir) : []
    return dirs.length ? unique(dirs.map((item) => path.resolve(cwd, item))) : [cwd]
  }

  function argumentsOf(list: Node | undefined, prefix: string[]) {
    const variants = [prefix]
    if (list?.type === "ArrayExpression" && spend(list.elements.length)) {
      for (const element of list.elements) {
        if (element?.type === "SpreadElement") continue
        if (!element || !append(variants, values(element))) break
      }
    }
    return variants
  }

  // Charge every process API against the same per-source budget before expanding the next variant.
  // Counting empty attempts also bounds combinations that yield no files.
  let budget = 256
  function emit(args: string[], base: string) {
    if (budget <= 0 || !spend(args.reduce((sum, arg) => sum + arg.length + 1, base.length))) {
      limited = true
      return false
    }
    const inputs = command(args, base, budget + 1)
    commands.push(...inputs.slice(0, budget))
    budget -= Math.max(1, inputs.length)
    if (budget < 0) limited = true
    return budget >= 0
  }

  function argv(list: Node | undefined, prefix: string[], bases: string[], scripts?: string[]) {
    const variants = argumentsOf(list, prefix)
    for (const base of bases) {
      for (const args of variants) {
        if (scripts?.length) {
          for (const script of scripts) if (!emit([...args, script], base)) return false
        } else if (!emit(args, base)) return false
      }
    }
    return true
  }

  function fork(input: Node, second?: Node, third?: Node) {
    // fork(module, options) uses the second argument even if a trailing argument was forwarded.
    const args = second ? alternatives(second) : []
    const options: (Node | undefined)[] = args.filter((node) => node.type === "ObjectExpression")
    if (!args.length || options.length !== args.length) options.push(...(third ? alternatives(third) : [undefined]))
    const scripts = unique(values(input).filter((arg) => arg && !arg.includes("\0")))
    const host = process.versions.bun ? "bun" : "node"
    for (const item of options.length ? options : [undefined]) {
      const option = item?.type === "ObjectExpression" ? item : undefined
      const executable = option && property(option, "execPath")
      const programs = executable
        ? alternatives(executable).flatMap((value) => {
            if (value.type === "Identifier" && value.name === "undefined") return [host]
            const names = values(value)
            return names.length ? names : ["bun", "node"]
          })
        : [host]
      const flags = option && property(option, "execArgv")
      const lists = flags ? alternatives(flags) : []
      const bases = option ? directories(option) : [cwd]
      for (const program of programs.length ? unique(programs) : ["node", "bun"]) {
        const runner = runnerName(program)
        const known = ["node", "bun", "tsx", "ts-node"].includes(runner)
        if (!known && /[/\\]/.test(program) && !argv(undefined, [program], bases)) return
        // Keep execArgv with the script so flags such as Bun's --cwd apply to the child entry.
        for (const runtime of known ? [program] : ["node", "bun"]) {
          for (const list of lists.length ? lists : [undefined]) {
            if (!argv(list, [runtime], bases, scripts)) return
          }
        }
      }
    }
  }

  // Read imports first. Other calls can spend the allowance on long text that only shares a method name, such as SQL.
  const others: typeof calls = []
  for (const call of calls) {
    const input = call.arguments[0]
    if (!input) continue
    if (!loader(call.callee) && !moduleResolve(call.callee)) {
      others.push(call)
      continue
    }
    for (const spec of values(input)) loaded.add(spec)
  }
  for (const call of others) {
    const fn = name(call.callee)
    const input = call.arguments[0]
    // Ordinary reads, writes and path calculations are not evidence of code loading.
    if (fileCalls.has(fn)) {
      const target =
        fn === "dlopen" && call.callee.type === "MemberExpression" && name(call.callee.object) === "process"
          ? call.arguments[1]
          : input
      if (target) {
        for (const arg of values(target))
          if (arg) loaded.add(path.resolve(fn === "Worker" ? cwd : path.dirname(file), arg))
      }
      continue
    }
    if (!programs.has(fn)) continue
    if (budget <= 0) {
      limited = true
      continue
    }
    if (fn === "fork") {
      fork(input, call.arguments[1], call.arguments[2])
      continue
    }
    processCall(fn, input, call.arguments.slice(1, 3))
  }

  function processCall(fn: string, input: Node, args: Node[]) {
    const rest = args.flatMap(alternatives)
    const options = rest.filter((node) => node.type === "ObjectExpression")
    const lists = rest.filter((node) => node.type === "ArrayExpression")
    const bases = options.length ? unique(options.flatMap(directories)) : [cwd]
    for (const item of alternatives(input)) {
      if (item.type === "ObjectExpression") {
        const cmd = property(item, "cmd")
        if (cmd) {
          for (const list of alternatives(cmd)) if (!argv(list, [], directories(item))) return
        }
        continue
      }
      if (item.type === "ArrayExpression") {
        if (!argv(item, [], bases)) return
        continue
      }
      for (const arg of values(item)) {
        if (!arg || arg.includes("\0")) continue
        if (fn === "exec" || fn === "execSync") {
          const { words, dirs } = shellCommand(arg)
          if (!words.length) continue
          for (const base of bases) if (!emit(words, path.resolve(base, ...dirs))) return
          continue
        }
        for (const list of lists.length ? lists : [undefined]) if (!argv(list, [arg], bases)) return
      }
    }
  }
  if (cache.size >= 65_536) cache.delete(cache.keys().next().value!)
  const result = ast ? { specs: [...specs], loaded: [...loaded], commands, limited } : null
  cache.set(key, result)
  return result
}

// Read the first command of a literal shell string after any directory changes and setup. Later commands can
// run files that this one builds. Recording those would revoke an approval as soon as its command ran.
function shellCommand(text: string) {
  // Keep 2>&1 and &> in one redirection. Any other & ends a command, and cmd runs the next one afterwards.
  const tokens = text.matchAll(/&>>?|\d*(?:>>?|<)&?|(?:[^\s"'&;|<>]|"[^"]*"|'[^']*')+|&&?|[;|\n]/g)
  const dirs: string[] = []
  let words: string[] = []
  let stdin = ""
  for (const [token] of tokens) {
    if (/^(?:&|\d*)[<>]/.test(token)) {
      const target = tokens.next().value?.[0]
      if (target && /^0?</.test(token)) stdin = unquote(target)
      continue
    }
    if (/^[;&|\n]/.test(token)) {
      const change = words.length === 2 && words[0] === "cd"
      if (words.length && (token === "|" || (!change && !setup.has(words[0])))) break
      // A value from $(…) or backticks runs a command first, which can write code after all.
      if (words.some((word) => /`|\$\(/.test(word))) break
      // Outside cmd, & moves the change of directory to another shell.
      if (change && (token !== "&" || process.platform === "win32")) dirs.push(words[1])
      words = []
      stdin = ""
      continue
    }
    if (!words.length && /^[A-Za-z_]\w*=/.test(token)) continue
    words.push(unquote(token))
  }
  if (
    stdin &&
    words.length &&
    ["sh", "bash", "zsh"].includes(runnerName(words[0])) &&
    words.slice(1).every((arg) => arg.startsWith("-"))
  )
    words.push(stdin)
  return { words, dirs }

  function unquote(token: string) {
    return token.replace(/"([^"]*)"|'([^']*)'/g, "$1$2")
  }
}

function missing(error: NodeJS.ErrnoException) {
  if (["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP", "ENAMETOOLONG"].includes(error.code ?? "")) return
  throw error
}
