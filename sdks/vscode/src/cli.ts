import { execFile } from "node:child_process"
import { homedir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"

const exec = promisify(execFile)

export function terminalCommand(binary: string, platform = process.platform) {
  if (platform !== "win32" || !binary.toLowerCase().endsWith(".cmd")) return { shellPath: binary, shellArgs: [] }
  if (/["%!\r\n]/.test(binary)) throw new Error("Unsupported characters in CLI shim path")
  return {
    shellPath: process.env.ComSpec ?? "cmd.exe",
    // node-pty passes a string through verbatim; an array re-escapes cmd's nested quotes.
    shellArgs: `/d /s /c ""${binary}""`,
  }
}

export function versionCommand(binary: string, platform = process.platform) {
  const command = terminalCommand(binary, platform)
  return {
    binary: command.shellPath,
    args: typeof command.shellArgs === "string" ? ["/d", "/s", "/c", `""${binary}" --version"`] : ["--version"],
    options: { timeout: 10_000, windowsVerbatimArguments: typeof command.shellArgs === "string" },
  }
}

export async function findCli() {
  const found =
    process.platform === "win32"
      ? (
          await Promise.all(
            ["jollicode.exe", "jollicode.cmd"].map((name) =>
              exec("where.exe", [name], { timeout: 10_000 }).then(
                (result) => result.stdout.trim().split(/\r?\n/),
                () => [],
              ),
            ),
          )
        ).flat()
      : ["jollicode"]
  const candidates = [
    ...found,
    path.join(homedir(), ".jollicode", "bin", process.platform === "win32" ? "jollicode.exe" : "jollicode"),
  ]
  for (const binary of candidates) {
    const command = versionCommand(binary)
    if (
      await exec(command.binary, command.args, command.options).then(
        () => true,
        () => false,
      )
    )
      return terminalCommand(binary)
  }
}
