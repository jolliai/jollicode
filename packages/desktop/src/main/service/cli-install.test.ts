import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

describe.skipIf(process.platform === "win32")("desktop CLI installer", () => {
  test.each([
    { args: ["--jolli", "--help"], status: 0, expected: "Jolli Code" },
    { args: ["--help", "--jolli"], status: 0, expected: "Jolli Code" },
    { args: ["--jolli"], status: 1, expected: "A local binary is required" },
    { args: ["--jolli", "--binary", "missing"], status: 1, expected: "Binary not found" },
    { args: ["--jolli", "--binary", "/bin/bash"], status: 0, expected: "Jolli Code" },
  ])("reports the right command for $args", ({ args, status, expected }) => {
    const home = mkdtempSync(path.join(tmpdir(), "jollicode-installer-"))

    try {
      const result = Bun.spawnSync(["/bin/bash", path.resolve(import.meta.dir, "../../../../../install"), ...args], {
        cwd: home,
        env: { HOME: home, PATH: "/usr/bin:/bin", SHELL: "/bin/bash" },
      })

      const output = result.stdout.toString() + result.stderr.toString()
      expect(result.exitCode).toBe(status)
      expect(output).toContain(expected)
      expect(output).not.toMatch(/opencode/i)

      if (status || args.includes("--help")) return
      const installed = path.join(home, ".jollicode/bin/jollicode")
      expect(Bun.spawnSync([installed, "-c", "echo installed"]).stdout.toString()).toBe("installed\n")
      expect(output).toContain("jollicode")
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})
