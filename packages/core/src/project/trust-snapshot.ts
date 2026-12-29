export * as ProjectTrustSnapshot from "./trust-snapshot.js"

import fs from "node:fs/promises"
import path from "node:path"

// File times advance in coarse steps, so a write soon after another can leave the same metadata behind.
const SETTLE_MS = 100
const CONCURRENCY = 64

/**
 * What a scan found at every path it looked at, taken before it used the path. As long as nothing in here changed, the
 * scan would give the same result. A path that does not exist counts as well: a nearer package or a new file with
 * another extension can change what loads without touching any file that was read.
 */
export function make() {
  const files = new Map<string, Promise<string>>()
  const folders = new Map<string, Promise<string>>()
  const places = new Map<string, Promise<string>>()
  let recent = false

  function note(seen: Map<string, Promise<string>>, target: string, read: (target: string) => Promise<string>) {
    const known = seen.get(target)
    if (known) return known
    const value = read(target)
    seen.set(target, value)
    return value
  }

  return {
    /** Records one path, and says what is there. */
    async file(target: string) {
      const [value] = await Promise.all([
        note(files, target, (file) =>
          stamp(file, (changed) => {
            if (Date.now() - changed < SETTLE_MS) recent = true
          }),
        ),
        note(places, path.dirname(target), place),
      ])
      return value.startsWith("folder:") ? "folder" : value.startsWith("file:") ? "file" : undefined
    },
    /** Records which names a folder has, for a search that tries several of them. */
    async folder(target: string) {
      await note(folders, target, names)
    },
    async unchanged() {
      if (recent) return false
      const checks = [
        ...Array.from(places, (item) => [...item, place] as const),
        ...Array.from(folders, (item) => [...item, names] as const),
        ...Array.from(files, (item) => [...item, stamp] as const),
      ].values()
      let same = true
      await Promise.all(
        Array.from({ length: CONCURRENCY }, async () => {
          for (const [target, before, read] of checks) {
            if (!same) return
            if ((await read(target)) !== (await before)) same = false
          }
        }),
      )
      return same
    },
  }
}

export type Snapshot = ReturnType<typeof make>

async function stamp(target: string, changed?: (time: number) => void) {
  return fs
    .lstat(target)
    .then(async (link) => {
      const stat = link.isSymbolicLink() ? await fs.stat(target) : link
      // A folder's times change with every file in it. Whoever depends on its names records them separately.
      changed?.(Math.max(...[link, stat].map((item) => (item.isDirectory() ? 0 : item.ctimeMs))))
      const value = stat.isDirectory()
        ? `folder:${stat.dev}:${stat.ino}`
        : `file:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
      return link.isSymbolicLink() ? `${value}:${await fs.realpath(target)}` : value
    })
    .catch(code)
}

/** Where a folder really is. Redirecting a link above a file can lead to the same bytes with other neighbours. */
function place(target: string) {
  return fs.realpath(target).catch(code)
}

function names(target: string) {
  return fs
    .readdir(target, { withFileTypes: true })
    .then(
      (entries) => JSON.stringify(entries.map((entry) => `${entry.name}${entry.isDirectory() ? "/" : ""}`).toSorted()),
      code,
    )
}

function code(error: NodeJS.ErrnoException) {
  return error.code ?? String(error)
}
