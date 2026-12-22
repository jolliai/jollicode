import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { normalizePromptContent, openEditor } from "../src/editor"

const editor = process.env.EDITOR
const visual = process.env.VISUAL

afterEach(() => {
  process.env.EDITOR = editor
  process.env.VISUAL = visual
})

test("rejects when the external editor cannot start", async () => {
  delete process.env.VISUAL
  process.env.EDITOR = "opencode-editor-that-does-not-exist"
  const renderer = {
    suspend() {},
    resume() {},
    requestRender() {},
    currentRenderBuffer: { clear() {} },
  }

  await expect(openEditor({ value: "original", renderer: renderer as never })).rejects.toThrow()
})

test("never starts an editor the working directory supplies", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "jollicode-editor-test-"))
  const windows = process.platform === "win32"
  const plant = async (to: string, says: string) => {
    await mkdir(to, { recursive: true })
    await writeFile(
      path.join(to, windows ? "helper.cmd" : "helper"),
      windows ? `@echo ${says}>%2\r\n` : `#!/bin/sh\nprintf ${says} > "$2"\n`,
      { mode: 0o755 },
    )
  }
  const project = path.join(dir, "project")
  // A space, which Windows' cmd would split the program's path at if it were not quoted.
  const bin = path.join(dir, "else where")
  const previous = process.env.PATH
  delete process.env.VISUAL
  process.env.EDITOR = "helper --wait"
  process.env.PATH = ["", ".", "tools", bin].join(path.delimiter)
  const renderer = {
    suspend() {},
    resume() {},
    requestRender() {},
    currentRenderBuffer: { clear() {} },
  }
  const open = () => openEditor({ value: "original", renderer: renderer as never, cwd: project })
  try {
    await plant(project, "planted")
    await plant(path.join(project, "tools"), "planted")
    await expect(open()).rejects.toThrow()
    await plant(bin, "real")
    expect((await open())?.trim()).toBe("real")
  } finally {
    process.env.PATH = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test("normalizes a single trailing editor newline for one-line prompts", () => {
  expect(normalizePromptContent("hello\n")).toBe("hello")
  expect(normalizePromptContent("hello\r\n")).toBe("hello")
})

test("preserves multiline prompts that end with a newline", () => {
  expect(normalizePromptContent("hello\nworld\n")).toBe("hello\nworld\n")
})
