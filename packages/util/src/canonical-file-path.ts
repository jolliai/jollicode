import { readlink, realpath } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, sep } from "node:path"

/** Resolve existing ancestors and links even before the destination directories and file exist. */
export function canonicalFilePath(filename: string): Promise<string> {
  return resolveFilePath(filename, 0)
}

function resolveFilePath(filename: string, links: number): Promise<string> {
  return realpath(filename).catch(async (error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
    const directory = dirname(filename)
    if (directory === filename) throw error
    const parent = await resolveFilePath(directory, links)
    const file = join(parent, basename(filename))
    const target = await readlink(file).catch((cause: NodeJS.ErrnoException) => {
      if (cause.code !== "ENOENT" && cause.code !== "EINVAL") throw cause
      return undefined
    })
    if (target === undefined) return file
    // Missing ancestors can hide a symlink loop from realpath until those directories are created.
    if (links >= 40) throw Object.assign(new Error(`Too many symbolic links in ${filename}`), { code: "ELOOP" })
    const prefix = parent.endsWith(sep) ? parent : parent + sep
    return resolveFilePath(isAbsolute(target) ? target : prefix + target, links + 1)
  })
}
