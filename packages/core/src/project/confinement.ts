export * as Confinement from "./confinement"

import { realpathSync } from "fs"
import { FSUtil } from "../fs-util"

/** Projects that are open in this process, with how many times each is open, and how many of those are restricted. */
const opened = new Map<string, { total: number; restricted: number }>()

/** Marks a project as open for code that only knows a path, such as Git commands. Returns how to undo it. */
export function open(directory: string, restricted: boolean) {
  const directories = [...new Set([directory, real(directory)])]
  const add = (amount: 1 | -1) => {
    for (const item of directories) {
      const count = opened.get(item) ?? { total: 0, restricted: 0 }
      count.total += amount
      if (restricted) count.restricted += amount
      if (count.total) opened.set(item, count)
      if (!count.total) opened.delete(item)
    }
  }
  add(1)
  let active = true
  return () => {
    if (!active) return
    active = false
    add(-1)
  }
}

/** Whether a path belongs to a restricted project. In projects inside each other, that is the innermost open one. */
export function confines(directory: string) {
  if (![...opened.values()].some((item) => item.restricted)) return false
  return [directory, real(directory)].some((path) => {
    const innermost = [...opened.keys()]
      .filter((item) => FSUtil.contains(item, path))
      .reduce((longest, item) => (item.length > longest.length ? item : longest), "")
    return Boolean(opened.get(innermost)?.restricted)
  })
}

function real(directory: string) {
  try {
    return realpathSync(directory)
  } catch {
    return directory
  }
}
