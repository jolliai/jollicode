import { isAbsolute, join } from "node:path"

/** Windows system programs must never fall back to a search in the working directory. */
export function system32(...segments: string[]) {
  const root = [process.env.SystemRoot, process.env.windir].find((value) => value && isAbsolute(value))
  return join(root ?? "C:\\Windows", "System32", ...segments)
}

export function windowsPowerShell() {
  return system32("WindowsPowerShell", "v1.0", "powershell.exe")
}
