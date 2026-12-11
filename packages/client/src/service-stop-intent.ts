export * as ServiceStopIntent from "./service-stop-intent.js"

import { mkdir, rm, stat, writeFile } from "node:fs/promises"
import { dirname } from "node:path"

export async function mark(file: string) {
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file + ".stopped", "", { mode: 0o600 })
}

export async function clear(file: string) {
  await rm(file + ".stopped", { force: true })
}

export function check(file: string) {
  return stat(file + ".stopped").then(
    () => {
      throw new Error("Background service was stopped. Start it again to reconnect.")
    },
    (error) => {
      if (error?.code !== "ENOENT") throw error
    },
  )
}
