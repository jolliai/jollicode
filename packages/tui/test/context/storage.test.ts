import { afterEach, expect, spyOn, test } from "bun:test"
import fs from "fs"
import { mkdtempSync, rmSync } from "fs"
import { tmpdir } from "os"
import path from "path"
import { createStorage } from "../../src/context/storage"

afterEach(() => {
  spyOn(fs, "watch").mockRestore()
})

test("createStorage degrades gracefully when fs.watch throws (e.g. ENOSPC)", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "storage-test-"))
  // fs.watch throws synchronously when inotify_add_watch fails (e.g. the watch
  // limit is exhausted). Simulate that scoped to this test only.
  spyOn(fs, "watch").mockImplementation(() => {
    throw Object.assign(new Error("ENOSPC: no space left on device, watch '/some/dir'"), { code: "ENOSPC" })
  })

  try {
    let result: ReturnType<typeof createStorage> | undefined
    expect(() => {
      result = createStorage(dir, "next")
    }).not.toThrow()

    // storage should still be usable even though the live-reload watcher failed to attach
    const [store, update] = result!.storage.store("kv", { initial: { count: 0 } })
    expect(store.count).toBe(0)
    await update((draft) => {
      draft.count = 1
    })
    expect(store.count).toBe(1)
    expect(() => result!.close()).not.toThrow()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("flush recovers a fresh lock left by an exited TUI and saves the pending update", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "storage-lock-"))
  const instance = createStorage(dir, "next")
  try {
    const file = path.join(dir, "next", "tui", "tabs.json")
    const locks = path.join(dir, "next", "locks")
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
      import { Flock } from "@opencode/util/flock"
      await Flock.acquire(${JSON.stringify(file)}, { dir: ${JSON.stringify(locks)} })
      process.exit(0)
    `,
      ],
      { stderr: "pipe" },
    )
    expect(await new Response(child.stderr).text()).toBe("")
    expect(await child.exited).toBe(0)
    const [, update] = instance.storage.store("tabs", { initial: { selected: 0 } })
    const pending = update((draft) => {
      draft.selected = 1
    })
    await instance.storage.flush()
    expect(await Bun.file(file).json()).toEqual({ selected: 1 })
    await pending
  } finally {
    instance.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
