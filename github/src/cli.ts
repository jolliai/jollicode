import { spawn } from "node:child_process"
import { access, chmod, copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir, homedir } from "node:os"
import path from "node:path"
import { parseReleaseVersion } from "../../packages/util/src/release-version"
import { environment } from "./environment"

export async function command(
  argv: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal },
  encoding: BufferEncoding = "utf8",
) {
  return await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(argv[0]!, argv.slice(1), { ...options, stdio: ["ignore", "pipe", "pipe"] })
    const output = { stdout: "", stderr: "" }
    child.stdout.setEncoding(encoding).on("data", (chunk: string) => {
      output.stdout += chunk
      if (output.stdout.length > 16_000_000) child.kill()
    })
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      output.stderr += chunk
      if (output.stderr.length > 1_000_000) child.kill()
    })
    // Wait for close after abort/spawn errors so cleanup does not race a still-running CLI.
    const state: { failure?: Error } = {}
    child.once("error", (error) => {
      state.failure = error
    })
    child.once("close", (code, signal) => {
      if (options.signal?.aborted) {
        reject(options.signal.reason)
        return
      }
      if (state.failure) {
        reject(state.failure)
        return
      }
      if (code === 0) {
        resolve(output)
        return
      }
      const detail = [
        output.stderr.trim(),
        ...jsonEvents(output.stdout)
          .filter((event) => event.type === "error")
          .map((event) => JSON.stringify(event.error)),
      ]
        .filter(Boolean)
        .join("\n")
        .slice(-8192)
      reject(new Error(`Command ${path.basename(argv[0]!)} failed (${signal ?? code})${detail ? `\n${detail}` : ""}`))
    })
  })
}

export async function resolveCli(version: string, cwd: string, signal?: AbortSignal) {
  if (!parseReleaseVersion(version) || version !== version.trim() || version.startsWith("v"))
    throw new Error("cli_version must be an exact version")
  if (process.env.RUNNER_TOOL_CACHE && !path.isAbsolute(process.env.RUNNER_TOOL_CACHE))
    throw new Error("RUNNER_TOOL_CACHE must be an absolute path")
  const worktree = await realpath(cwd)
  const cache = path.join(
    process.env.RUNNER_TOOL_CACHE ?? path.join(homedir(), ".cache"),
    "jollicode-action",
    version,
    `${process.platform}-${process.arch}`,
  )
  const binary = path.join(cache, process.platform === "win32" ? "jollicode.exe" : "jollicode")
  const executable = process.platform === "win32" ? "jollicode.exe" : "jollicode"
  for (const candidate of [
    binary,
    ...(process.env.PATH ?? "")
      .split(path.delimiter)
      .filter((dir) => path.isAbsolute(dir))
      .map((dir) => path.join(dir, executable)),
  ]) {
    if (
      !(await access(candidate).then(
        () => true,
        () => false,
      ))
    )
      continue
    const resolved = await realpath(candidate).catch(() => undefined)
    if (!resolved || resolved === worktree || resolved.startsWith(worktree + path.sep)) continue
    const result = await command([resolved, "--version"], { cwd, signal, env: environment() }).catch(() => undefined)
    if (result?.stdout.trim().split(/\s+/).at(-1)?.replace(/^v/, "") === version)
      return { binary: resolved, key: `jollicode-${process.platform}-${process.arch}-${version}` }
  }
  if (process.platform === "win32") throw new Error("Preinstall the pinned Jolli CLI with Git Bash on this runner")
  const installer = await fetch("https://jolli.ai/install", { signal })
  if (!installer.ok) throw new Error(`Installer returned HTTP ${installer.status}`)
  await installCli(await installer.text(), version, binary, signal)
  return { binary, key: `jollicode-${process.platform}-${process.arch}-${version}` }
}

/** Install downloaded Jolli script bytes into an isolated HOME and copy only the verified binary to the cache. */
export async function installCli(installer: string, version: string, binary: string, signal?: AbortSignal) {
  const stage = await mkdtemp(path.join(tmpdir(), "jolli-action-install-"))
  try {
    await mkdir(path.dirname(binary), { recursive: true })
    await writeFile(path.join(stage, "install"), installer)
    await command(["bash", path.join(stage, "install"), "--version", version, "--no-modify-path"], {
      cwd: stage,
      signal,
      env: { ...environment(), HOME: stage, USERPROFILE: stage },
    })
    const installed = path.join(stage, ".jollicode", "bin", "jollicode")
    const checked = await command([installed, "--version"], { cwd: stage, signal, env: environment() })
    if (checked.stdout.trim().split(/\s+/).at(-1)?.replace(/^v/, "") !== version)
      throw new Error("Installed CLI does not match cli_version")
    await copyFile(installed, binary)
    await chmod(binary, 0o755)
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

export async function runCli(input: {
  binary: string
  cwd: string
  prompt: string
  model?: string
  variant?: string
  agent?: string
  signal: AbortSignal
}) {
  const model = input.model ? `${input.model}${input.variant ? `#${input.variant}` : ""}` : undefined
  if (input.variant && !model) throw new Error("variant requires model")
  const result = await command(
    [
      input.binary,
      "run",
      "--format",
      "json",
      "--auto",
      ...(model ? ["--model", model] : []),
      ...(input.agent ? ["--agent", input.agent] : []),
      "--",
      input.prompt,
    ],
    { cwd: input.cwd, env: environment(), signal: input.signal },
  )
  const output: string[] = []
  for (const value of jsonEvents(result.stdout)) {
    if (value.type === "error")
      throw new Error(
        `Jolli CLI reported a task failure${"error" in value ? `: ${JSON.stringify(value.error).slice(0, 8192)}` : ""}${result.stderr.trim() ? `\n${result.stderr.trim().slice(-8192)}` : ""}`,
      )
    if (value.type !== "text" || !("part" in value)) continue
    const part = value.part
    if (part && typeof part === "object" && "text" in part && typeof part.text === "string") output.push(part.text)
  }
  if (!output.join("").trim()) throw new Error("Jolli CLI returned no task result")
  return output.join("")
}

function jsonEvents(output: string) {
  return output.split(/\r?\n/).flatMap((line) => {
    try {
      const value: unknown = JSON.parse(line)
      if (
        !value ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        !("type" in value) ||
        typeof value.type !== "string"
      )
        return []
      // The type field is the event envelope; payloads are validated by each event's consumer.
      return [value as Record<string, unknown> & { type: string }]
    } catch {
      return []
    }
  })
}
