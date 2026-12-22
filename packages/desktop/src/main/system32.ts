import { join } from "node:path"

/**
 * The path of a program Windows itself supplies. Started by a bare name, it would be looked for in the working
 * directory first. That is the home directory (see `index.ts`), where an agent may be able to write.
 *
 * Not looked up along `PATH` when it is missing, so that starting it fails instead of finding another.
 */
export function system32(...segments: string[]) {
  return join(process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows", "System32", ...segments)
}
