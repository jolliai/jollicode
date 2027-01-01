import assert from "node:assert/strict"
import { stripVTControlCharacters } from "node:util"

// The PTY inherits its host's environment. Start its host in the fixture's isolated home.
export async function approveProject(binary: string, directory: string, env: Record<string, string | undefined>) {
  const child = Bun.spawn([process.execPath, import.meta.path, binary], {
    cwd: directory,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    signal: AbortSignal.timeout(60_000),
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  assert.equal(code, 0, stderr)
  const output = stripVTControlCharacters(stdout)
  assert.match(output, /Project trusted\./)
  return output
}

if (import.meta.main) {
  const { spawn } = await import("../../core/src/pty/pty.bun")
  const terminal = spawn(process.argv[2], ["trust", "--yes"], { name: "xterm-256color", cols: 240 })
  const timer = setTimeout(() => terminal.kill(), 45_000)
  terminal.onData((data) => process.stdout.write(data))
  terminal.onExit(({ exitCode, signal }) => {
    clearTimeout(timer)
    process.exitCode = signal ? 1 : exitCode
  })
}
