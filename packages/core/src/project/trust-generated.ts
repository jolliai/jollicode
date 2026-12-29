export * as ProjectTrustGenerated from "./trust-generated.js"

import fs from "node:fs/promises"
import path from "node:path"
import { FSUtil } from "@opencode/util/fs-util"

/** Picks the files that were made on this computer. Takes and returns real paths. */
export type Find = (files: readonly string[]) => Promise<ReadonlySet<string>>

/**
 * Git ignores what a build writes and does not track it, so a checkout or a pull never brings such a file. Without a
 * repository, or when Git cannot tell, every file counts as the project's own.
 *
 * Names are relative to the worktree. `ignored` can include tracked files that a pattern matches.
 */
export function find(
  worktree: string,
  git: {
    ignored: (names: readonly string[]) => Promise<ReadonlySet<string>>
    tracked: () => Promise<readonly string[]>
  },
): Find {
  return async (files) => {
    if (!files.length) return new Set()
    const root = await fs.realpath(worktree)
    const names = new Map(
      files
        .filter((file) => FSUtil.contains(root, file))
        .map((file) => [path.relative(root, file).split(path.sep).join("/"), file]),
    )
    const ignored = await git.ignored([...names.keys()]).catch(() => new Set<string>())
    if (!ignored.size) return new Set()
    const tracked = await git.tracked().catch(() => undefined)
    // Windows also finds a file by a short name such as `GENERA~1`, which says little about the real one.
    if (!tracked || tracked.some((name) => /~\d/.test(name))) return new Set()
    const known = new Set(comparable(tracked.join("\0")).split("\0"))
    return new Set(
      Array.from(names).flatMap(([name, file]) => {
        // Git lists a submodule as one entry, so look for the folders above the file too.
        const parts = comparable(name).split("/")
        if (parts.some((_, index) => known.has(parts.slice(0, index + 1).join("/")))) return []
        return ignored.has(name) ? [file] : []
      }),
    )
  }
}

/**
 * Pulling `Dist/x.js` overwrites an ignored `dist/x.js` where the file system ignores case. Some also ignore how an
 * accent is encoded, invisible characters, or dots and spaces at the end. Drop all of these on every platform. Names
 * that differ in nothing else count as the same file, and so as the project's own.
 */
function comparable(name: string) {
  return name
    .normalize("NFKD")
    .toUpperCase()
    .toLowerCase()
    .replace(/[^\0-\x7f]/g, "")
    .replace(/[. ]+(?=[/\0]|$)/g, "")
}
