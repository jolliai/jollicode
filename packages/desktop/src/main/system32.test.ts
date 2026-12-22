import { afterEach, beforeEach, expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { resolveAppPath } from "./apps"
import { installWslRuntimeElevated, openWslTerminal, runWsl } from "./wsl/runtime"

// Scripts stand in for Windows' own programs, which only a system other than Windows can run under these names. Each
// one is also planted where a bare name would find it.
const run = process.platform === "win32" ? test.skip : test

const platform = Object.getOwnPropertyDescriptor(process, "platform")!
const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }
let root = ""
let system = ""

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "jollicode-system32-")))
  system = join(root, "Windows", "System32")
  await mkdir(join(root, "planted"), { recursive: true })
  await mkdir(join(system, "WindowsPowerShell", "v1.0"), { recursive: true })
  process.env.SystemRoot = join(root, "Windows")
  process.env.PATH = [join(root, "planted"), env.PATH].join(delimiter)
  await Promise.all(
    ["wsl", "wsl.exe", "cmd.exe", "powershell.exe", "where", "where.exe"].map((name) =>
      script(join(root, "planted", name), `echo planted; echo planted > "${join(root, "ran")}"`),
    ),
  )
})

afterEach(async () => {
  Object.defineProperty(process, "platform", platform)
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key]
    if (value !== undefined) process.env[key] = value
  }
  await rm(root, { recursive: true, force: true })
})

async function script(file: string, body: string) {
  await writeFile(file, `#!/bin/sh\n${body}\n`)
  await chmod(file, 0o755)
}

run("runs the wsl that Windows supplies", async () => {
  await script(join(system, "wsl.exe"), 'echo "real $*"')
  expect((await runWsl(["--status"])).stdout.trim()).toBe("real --status")
})

run("does not look elsewhere for a wsl that Windows does not have", async () => {
  await expect(runWsl(["--status"])).rejects.toThrow("ENOENT")
})

run("names wsl by its path to the PowerShell that starts it as an administrator", async () => {
  await script(join(system, "WindowsPowerShell", "v1.0", "powershell.exe"), 'echo "real $*"')
  const out = (await installWslRuntimeElevated()).stdout
  expect(out).toStartWith("real ")
  expect(out).toContain(`-FilePath '${join(system, "wsl.exe")}'`)
})

run("opens a terminal with the cmd that Windows supplies, and names wsl by its path to it", async () => {
  await script(
    join(system, "cmd.exe"),
    `echo "real $*" > "${join(root, "partial")}"; mv "${join(root, "partial")}" "${join(root, "ran")}"`,
  )
  await openWslTerminal("Ubuntu")
  while (!(await Bun.file(join(root, "ran")).exists())) await Bun.sleep(10)
  expect((await Bun.file(join(root, "ran")).text()).trim()).toBe(`real /c start  ${join(system, "wsl.exe")} -d Ubuntu`)
})

run("looks for an app from System32, since where lists what the working directory holds first", async () => {
  // Says where it ran, as `where` does by listing a match there.
  await script(join(system, "where.exe"), 'echo "$(pwd)/$1.exe"')
  Object.defineProperty(process, "platform", { ...platform, value: "win32" })
  expect(await resolveAppPath("code")).toBe(join(system, "code.exe"))
})
