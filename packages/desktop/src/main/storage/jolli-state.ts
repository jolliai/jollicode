import { copyFileSync, existsSync, readdirSync, writeFileSync } from "node:fs"
import path from "node:path"

/** Written once every v1 file is copied, so a later launch copies nothing again. */
const COPIED = "jolli-v1-state.copied"

// JOLLI: Jolli Code v1 kept its Desktop state in the same userData directory under `jollicode.*` names: the settings
// file (with the WSL servers), the global and per-window renderer stores, drafts and the updater's state. v2 reads
// `opencode.*`, so each v1 file is copied once, before anything reads one. The v1 files stay, so going back to v1 finds
// them. A name v2 already has is never overwritten. A copy that fails (a file another program holds) leaves the pass
// unfinished, and the next launch tries again.
export function migrateJolliState(userData: string) {
  if (!existsSync(userData) || existsSync(path.join(userData, COPIED))) return []

  const results = readdirSync(userData)
    .filter((name) => name.startsWith("jollicode."))
    .map((name) => copy(userData, name))

  if (results.every((result) => result !== "failed")) writeFileSync(path.join(userData, COPIED), new Date().toISOString())

  return results.filter((result) => result !== "failed" && result !== "kept")
}

function copy(userData: string, name: string) {
  const target = `opencode.${name.slice("jollicode.".length)}`

  if (existsSync(path.join(userData, target))) {
    console.warn(`Kept ${target}; ${name} from Jolli Code v1 was not copied over it`)

    return "kept" as const
  }

  try {
    copyFileSync(path.join(userData, name), path.join(userData, target))
  } catch (cause) {
    console.warn(`Could not copy ${name} to ${target}`, cause)

    return "failed" as const
  }

  return target
}
