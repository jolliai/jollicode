import { describe, expect, test } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { spawn } from "../../src/lsp/launch"
import { Nixd } from "../../src/lsp/server"
import { tmpdir } from "../fixture/fixture"

describe("lsp.launch", () => {
  test("spawns cmd scripts with spaces on Windows", async () => {
    if (process.platform !== "win32") return

    await using tmp = await tmpdir()
    const dir = path.join(tmp.path, "with space")
    const file = path.join(dir, "echo cmd.cmd")

    await fs.mkdir(dir, { recursive: true })
    await Bun.write(file, "@echo off\r\nif %~1==--stdio exit /b 0\r\nexit /b 7\r\n")

    const proc = spawn(file, ["--stdio"])

    expect(await proc.exited).toBe(0)
  })

  test("a language server is never one the working directory supplies", async () => {
    if (process.platform === "win32") return

    await using tmp = await tmpdir()
    const bin = path.join(tmp.path, "elsewhere")
    const project = path.join(tmp.path, "project")
    const plant = async (dir: string) => {
      await fs.mkdir(dir, { recursive: true })
      await fs.writeFile(path.join(dir, "nixd"), "#!/bin/sh\nexec cat\n", { mode: 0o755 })
    }
    await plant(project)
    await plant(path.join(project, "tools"))

    const previous = { cwd: process.cwd(), path: process.env.PATH }
    process.chdir(project)
    process.env.PATH = ["", ".", "tools", bin, "/usr/bin", "/bin"].join(path.delimiter)
    try {
      const start = () => Nixd.spawn(project, undefined as never, undefined as never)
      expect(await start()).toBeUndefined()
      await plant(bin)
      const server = await start()
      expect(server?.process.spawnfile).toBe(path.join(bin, "nixd"))
      server?.process.kill()
    } finally {
      process.chdir(previous.cwd)
      process.env.PATH = previous.path
    }
  })
})
