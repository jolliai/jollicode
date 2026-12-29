import { afterEach, beforeEach, expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { NodeFileSystem, NodePath } from "@effect/platform-node"
import { Effect, Layer } from "effect"
import { openPowerShell, resolveAppPath } from "./files/apps"

// Scripts stand in for Windows' own programs, which only a system other than Windows can run under these names. Each
// one is also planted where a bare name would find it.
const run = process.platform === "win32" ? test.skip : test

const platform = Object.getOwnPropertyDescriptor(process, "platform")!

const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, windir: process.env.windir }

let root = ""

let system = ""

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "jollicode-system32-")))
  system = join(root, "Windows", "System32")
  await mkdir(join(root, "planted"), { recursive: true })
  await mkdir(system, { recursive: true })
  process.env.SystemRoot = join(root, "Windows")
  process.env.PATH = [join(root, "planted"), env.PATH].join(delimiter)
  await Promise.all(
    ["cmd.exe", "where.exe"].map((name) =>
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

run("opens PowerShell from the selected directory through the system cmd.exe", async () => {
  await script(join(system, "cmd.exe"), `echo "$(pwd) $*" > "${join(root, "ran")}"`)
  await openPowerShell(join(system, "powershell.exe"), join(root, "planted"))
  expect((await Bun.file(join(root, "ran")).text()).trim()).toBe(
    `${join(root, "planted")} /d /c start  ${join(system, "powershell.exe")} -NoExit`,
  )
})

run("finds the system command processor through windir when SystemRoot is absent", async () => {
  delete process.env.SystemRoot
  process.env.windir = join(root, "Windows")
  await script(join(system, "cmd.exe"), `echo system > "${join(root, "ran")}"`)
  await openPowerShell("powershell.exe", root)
  expect((await Bun.file(join(root, "ran")).text()).trim()).toBe("system")
})

run("fails if the system command processor is missing", async () => {
  await expect(openPowerShell("powershell.exe", join(root, "planted"))).rejects.toThrow()
  expect(await Bun.file(join(root, "ran")).exists()).toBe(false)
})

run("runs where from System32 to avoid implicit working directory matches", async () => {
  await script(join(system, "where.exe"), 'echo "$(pwd)/$1.exe"')
  Object.defineProperty(process, "platform", { ...platform, value: "win32" })

  const result = await Effect.runPromise(
    resolveAppPath("code").pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer))),
  )

  expect(result).toBe(join(system, "code.exe"))
})
