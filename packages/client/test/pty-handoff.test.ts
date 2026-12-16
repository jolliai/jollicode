import { expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { PtyHandoff } from "../src/pty-handoff"

// Directory permissions cannot deny a lookup on Windows, nor anything to root.
const posix = process.platform === "win32" || process.getuid?.() === 0 ? test.skip : test

posix("discarding a ticket that cannot be removed reports the removal's own error", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pty-handoff-"))
  const state = path.join(root, "state")
  await mkdir(state)
  await writeFile(path.join(state, "service.json.pty-handoff"), "{}")
  // Neither removing nor looking up the ticket is allowed without search permission on its directory.
  await chmod(state, 0o600)
  try {
    const error = await PtyHandoff.discard(path.join(state, "service.json")).then(
      () => undefined,
      (error: { code?: string; syscall?: string }) => error,
    )
    expect(error?.code).toBe("EACCES")
    expect(error?.syscall).not.toBe("lstat")
  } finally {
    await chmod(state, 0o700)
    await rm(root, { recursive: true, force: true })
  }
})
