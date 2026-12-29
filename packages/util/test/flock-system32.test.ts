import { expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

test.skipIf(process.platform === "win32")("process identity uses System32 when native FFI is unavailable", async () => {
  const root = await mkdtemp(join(tmpdir(), "flock-system-"))
  try {
    const shell = join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    await mkdir(dirname(shell), { recursive: true })
    await Bun.write(shell, "#!/bin/sh\necho 123456\n")
    await chmod(shell, 0o755)
    // Exercise the fallback in a separate process with the repository's FFI-free runtime.
    const result = Bun.spawnSync(
      [
        process.execPath,
        "--conditions=workerd",
        "-e",
        `
        import { processIdentity } from "./src/flock.ts"
        Object.defineProperty(process, "platform", { value: "win32" })
        console.log(await processIdentity(42))
      `,
      ],
      { cwd: join(import.meta.dir, ".."), env: { ...process.env, SystemRoot: root, PATH: "" } },
    )
    expect(result.exitCode).toBe(0)
    expect(result.stdout.toString().trim()).toBe("123456")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
