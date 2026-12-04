export * as WindowsInteraction from "./windows-interaction.js"

import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import path from "node:path"
import { Redacted } from "effect"

function dpapi(operation: "Protect" | "Unprotect", input: string) {
  if (process.platform !== "win32") return Promise.reject(new Error("Windows interaction is unavailable"))
  const executable = path.join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  )
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Security",
    "$data = [Convert]::FromBase64String([Console]::ReadLine())",
    `$result = [Security.Cryptography.ProtectedData]::${operation}($data, $null, 'CurrentUser')`,
    "[Console]::Write([Convert]::ToBase64String($result))",
  ].join("\n")
  return new Promise<string>((resolve, reject) => {
    const child = spawn(executable, ["-NoProfile", "-NonInteractive", "-Command", script], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
      signal: AbortSignal.timeout(10_000),
    })
    let output = ""
    child.stdout.setEncoding("ascii")
    child.stdout.on("data", (chunk: string) => {
      output += chunk
    })
    const failed = () => reject(new Error("Windows could not protect or open the local interaction key"))
    child.on("error", failed)
    child.stdin.on("error", failed)
    child.on("close", (code) => {
      if (code === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(output)) return resolve(output)
      failed()
    })
    // The plaintext never goes through command-line arguments, environment variables or files.
    child.stdin.end(input + "\n")
  })
}

export async function create() {
  const key = Redacted.make(randomBytes(32).toString("base64"))
  const sealedKey = await dpapi("Protect", Redacted.value(key))
  return { key, sealedKey }
}

let opened: { readonly sealedKey: string; readonly key: Promise<Redacted.Redacted> } | undefined

export function open(sealedKey: string) {
  if (opened?.sealedKey === sealedKey) return opened.key
  const key = dpapi("Unprotect", sealedKey).then((value) => {
    if (Buffer.from(value, "base64").byteLength !== 32) throw new Error("Invalid Windows interaction key")
    return Redacted.make(value)
  })
  opened = { sealedKey, key }
  void key.catch(() => {
    if (opened?.key === key) opened = undefined
  })
  return key
}
