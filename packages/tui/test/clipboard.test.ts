import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { command, copyCommand } from "../src/clipboard"

test("prefers Wayland clipboard when available", () => {
  expect(copyCommand("linux", true, (name) => name === "wl-copy")).toEqual(["wl-copy"])
})

test("uses osascript on macOS", () => {
  expect(copyCommand("darwin", false, (name) => name === "osascript")).toEqual(["osascript"])
})

test("falls back through X11 clipboard commands", () => {
  expect(copyCommand("linux", true, (name) => name === "xclip")).toEqual(["xclip", "-selection", "clipboard"])
  expect(copyCommand("linux", false, (name) => name === "xsel")).toEqual(["xsel", "--clipboard", "--input"])
})

test("returns undefined when native clipboard is unavailable", () => {
  expect(copyCommand("linux", false, () => false)).toBeUndefined()
})

test("never starts a clipboard program the working directory supplies", async () => {
  if (process.platform === "win32") return
  const dir = await mkdtemp(path.join(tmpdir(), "jollicode-clipboard-test-"))
  const bin = path.join(dir, "elsewhere")
  const previous = { cwd: process.cwd(), path: process.env.PATH }
  const plant = async (to: string, says: string) => {
    await mkdir(to, { recursive: true })
    await writeFile(path.join(to, "helper"), `#!/bin/sh\necho ${says}\n`, { mode: 0o755 })
  }
  await plant(path.join(dir, "tools"), "planted")
  process.chdir(dir)
  process.env.PATH = `:tools:${bin}`
  try {
    await expect(command("helper")).rejects.toThrow()
    await plant(bin, "real")
    expect((await command("helper")).toString()).toBe("real\n")
  } finally {
    process.chdir(previous.cwd)
    process.env.PATH = previous.path
    await rm(dir, { recursive: true, force: true })
  }
})
