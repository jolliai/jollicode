export * as TrustNotice from "./trust-notice"

import { ProjectTrustItems } from "@opencode-ai/core/project/trust-items"

const directories = new Set<string>()
let enabled = false

/** Remembers that the project in `directory` is open without the user's trust. Each one is reported once. */
export function restricted(directory: string) {
  if (directories.has(directory)) return
  directories.add(directory)
  if (enabled) print(directory)
}

/**
 * For commands that have no screen to ask on: reports restricted projects on stderr, also those already open. Off
 * otherwise, because a line on stderr would break the terminal UI.
 */
export function enable() {
  if (enabled) return
  enabled = true
  directories.forEach(print)
}

function print(directory: string) {
  process.stderr.write(
    `This project is not trusted, so Jolli Code does not run its code or use all of its settings: ${ProjectTrustItems.printable(directory)}. To review it, run "jollicode trust" there.\n`,
  )
}
