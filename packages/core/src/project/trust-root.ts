export * as ProjectTrustRoot from "./trust-root.js"

import fs from "fs/promises"
import path from "path"
import { AbsolutePath } from "../schema.js"

export interface Target {
  readonly directory: string
  /** The filesystem root when the directory is not in a Git repository. */
  readonly worktree: string
}

/**
 * The directory that trust records belong to: the Git directory shared by a repository's worktrees, or the project
 * directory itself.
 *
 * `git rev-parse --git-common-dir` cannot answer this. A project controls its own `.git`, and Git follows it to any
 * repository it names, so an untrusted directory could pass for a trusted one. A shared directory counts only when
 * that repository lists the worktree itself.
 */
export async function resolve(target: Target) {
  if (target.worktree === path.parse(target.worktree).root) return real(target.directory)
  const marker = path.join(target.worktree, ".git")
  const stat = await fs.lstat(marker).catch(missing)
  if (stat?.isDirectory() && !(await exists(path.join(marker, "commondir")))) return real(marker)
  return (stat?.isFile() && (await registered(marker))) || real(target.worktree)
}

async function registered(marker: string) {
  const pointer = /^gitdir: (.+)$/m.exec(await fs.readFile(marker, "utf8"))?.[1]?.trim()
  if (!pointer) return
  const entry = path.resolve(path.dirname(marker), pointer)
  const [common, back] = await Promise.all([read(path.join(entry, "commondir")), read(path.join(entry, "gitdir"))])
  if (!common || !back) return
  const shared = await real(path.resolve(entry, common)).catch(missing)
  const listed = await real(path.resolve(entry, back)).catch(missing)
  if (!shared || listed !== (await real(marker))) return
  if (path.dirname(await real(entry)) !== path.join(shared, "worktrees")) return
  return shared
}

async function real(target: string) {
  return AbsolutePath.make(await fs.realpath(target))
}

function read(file: string) {
  return fs.readFile(file, "utf8").then((text) => text.trim(), missing)
}

function exists(target: string) {
  return fs.lstat(target).then(() => true, missing)
}

function missing(error: unknown) {
  if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return
  throw error
}
