import path from "path"
import fs from "node:fs/promises"
import { Effect } from "effect"
import { InstanceState } from "@/effect/instance-state"
import type * as Tool from "./tool"
import { containsPath, type InstanceContext } from "../project/instance-context"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Global } from "@opencode-ai/core/global"
import { Permission } from "../permission"
import { TRUNCATION_DIR } from "./truncation-dir"

type Kind = "file" | "directory"

type Options = {
  bypass?: boolean
  kind?: Kind
}

export const assertExternalDirectoryEffect = Effect.fn("Tool.assertExternalDirectory")(function* (
  ctx: Tool.Context,
  target?: string,
  options?: Options,
) {
  if (!target) return false

  if (options?.bypass) return false

  const ins = yield* InstanceState.context
  const managed = Flag.JOLLICODE_MANAGED_CLI
  const requested = managed ? absolutePath(ins.directory, target) : FSUtil.normalizePath(target)
  const resolved = yield* Effect.tryPromise({
    try: () => (managed ? resolveTarget(requested) : followLinks(requested, ins)),
    catch: (cause) => new Error(`Could not resolve ${requested} for external-directory approval`, { cause }),
  }).pipe(Effect.orDie)
  const external = resolved.filter((full) => !containsPath(full, ins))
  if (containsPath(requested, ins) && external.length === 0) return false

  const kind = options?.kind ?? "file"
  const directory = (full: string) => (kind === "directory" ? full : path.dirname(full))
  const full = external[0] ?? resolved[0]
  const patterns = [
    ...new Set((external.length ? external : resolved).map((full) => directoryPattern(directory(full)))),
  ]
  const builtIn = managed
    ? yield* Effect.promise(() => builtInDirectory(ctx.agent, requested, resolved, directory))
    : undefined
  const request = {
    permission: "external_directory",
    patterns,
    always: patterns,
    metadata: {
      filepath: full,
      parentDir: directory(full),
    },
    ...(builtIn && { [Permission.BuiltInExternalDirectory]: builtIn }),
  }
  yield* ctx.ask(request)
  return true
})

function directoryPattern(directory: string) {
  const glob = path.join(directory, "*")
  return process.platform === "win32" ? FSUtil.normalizePathPattern(glob) : glob.replaceAll("\\", "/")
}

async function builtInDirectory(
  agent: string,
  requested: string,
  resolved: readonly string[],
  directory: (full: string) => string,
) {
  const roots = [TRUNCATION_DIR, Global.Path.tmp, ...(agent === "plan" ? [path.join(Global.Path.data, "plans")] : [])]
  for (const root of roots) {
    // Trust the fixed child of the canonical parent, keeping any link at the child itself outside the exception.
    const parent = await fs.realpath(path.dirname(root)).catch(() => undefined)
    if (parent === undefined) continue
    const canonical = path.join(parent, path.basename(root))
    if (!FSUtil.contains(root, requested) && !FSUtil.contains(canonical, requested)) continue
    if (!resolved.every((full) => FSUtil.contains(canonical, directory(full)))) continue
    return {
      grant: path.join(root, "*"),
      aliases: new Map(
        resolved.map((full) => [
          directoryPattern(directory(full)),
          path.join(root, path.relative(canonical, directory(full)), "*"),
        ]),
      ),
    }
  }
}

function absolutePath(directory: string, target: string) {
  const native = FSUtil.windowsPath(target)
  return path.isAbsolute(native) ? native : `${directory}${path.sep}${native}`
}

/** The path as given, or the one that it leads to when a link in the project takes it out of the project. */
async function followLinks(target: string, ctx: InstanceContext) {
  if (!containsPath(target, ctx)) return [target]
  const [directory, worktree] = await Promise.all(
    [ctx.directory, ctx.worktree].map((item) => fs.realpath(item).catch(() => item)),
  )
  const real = await resolveExistingParent(target).catch(() => destination(target))
  return [containsPath(real, { ...ctx, directory, worktree }) ? target : real]
}

/** Where a path leads that cannot be resolved as a whole, such as one through a link to something that is not there. */
async function destination(target: string) {
  const split = (file: string) =>
    file.slice(path.parse(file).root.length).split(process.platform === "win32" ? /[\\/]+/ : /\/+/)
  const rest = split(target)
  // As many links as the system follows before it gives up. Nothing can be opened through a path with more of them.
  const links = { left: 40 }
  let real = path.parse(target).root
  while (rest.length > 0) {
    const segment = rest.shift()
    const next = path.join(real, segment ?? "")
    const link = segment === ".." ? undefined : await fs.readlink(next).catch(() => undefined)
    if (link === undefined) {
      real = next
      continue
    }
    if (links.left-- === 0) return target
    if (path.isAbsolute(link)) real = path.resolve(real, path.parse(link).root)
    rest.unshift(...split(link))
  }
  // Without links in it. What is there gets the name that it has on the disk.
  return resolveExistingParent(real).catch(() => real)
}

async function resolveTarget(target: string) {
  const canonical = await resolvePathSegments(target)
  const normalized = path.resolve(target)
  // Some runtime paths normalize lexically before opening. Require approval for either destination.
  if (normalized === target) return [canonical]
  return [...new Set([canonical, await resolveExistingParent(normalized)])]
}

/** Resolves an absolute path with links applied before any parent segments. */
export async function resolvePathSegments(target: string) {
  const root = path.parse(target).root
  const segments = target.slice(root.length).split(process.platform === "win32" ? /[\\/]+/ : /\/+/)
  if (!segments.includes("..")) return resolveExistingParent(target)

  let canonical = root
  for (const segment of segments) {
    if (!segment || segment === ".") continue
    canonical = segment === ".." ? path.dirname(canonical) : await resolveExistingParent(path.join(canonical, segment))
  }
  return canonical
}

/** Resolves an absolute, normalized path, retaining any suffix that does not exist yet. */
export async function resolveExistingParent(target: string) {
  let anchor = target
  while (true) {
    try {
      const canonical = await fs.realpath(anchor)
      return path.resolve(canonical, path.relative(anchor, target))
    } catch (error) {
      if (!isMissing(error)) throw error
      // A dangling symlink is different from a missing leaf. Its destination is uncertain.
      const stat = await fs.lstat(anchor).catch((cause: unknown) => {
        if (!isMissing(cause)) throw cause
      })
      const parent = path.dirname(anchor)
      if (stat || parent === anchor) throw error
      anchor = parent
    }
  }
}

function isMissing(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "ENOENT"
}

export async function assertExternalDirectory(ctx: Tool.Context, target?: string, options?: Options) {
  return Effect.runPromise(assertExternalDirectoryEffect(ctx, target, options))
}
