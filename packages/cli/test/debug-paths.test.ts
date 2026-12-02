import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { isolatedEnv } from "./fixture/environment"

describe("debug paths command", () => {
  test("is included in troubleshooting help", async () => {
    const [debug, paths] = await Promise.all([cli(["debug", "--help"]), cli(["debug", "paths", "--help"])])

    expect(debug.exitCode).toBe(0)
    expect(debug.stdout).toContain("paths")
    expect(debug.stdout).toContain("Show global paths (data, config, cache, state)")
    expect(paths.exitCode).toBe(0)
    expect(paths.stdout).toContain("jollicode debug paths [flags]")
  })

  test("prints resolved global paths without starting a server", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-debug-paths-"))

    try {
      const result = await cli(["debug", "paths"], {
        XDG_DATA_HOME: path.join(root, "data"),
        XDG_CONFIG_HOME: path.join(root, "config"),
        XDG_CACHE_HOME: path.join(root, "cache"),
        XDG_STATE_HOME: path.join(root, "state"),
        JOLLICODE_DB: undefined,
        JOLLICODE_CONFIG_DIR: undefined,
        OPENCODE_DB: path.join(root, "opencode.db"),
        OPENCODE_CONFIG_DIR: path.join(root, "upstream"),
      })
      const paths = Object.fromEntries(
        result.stdout
          .trim()
          .split("\n")
          .map((line) => line.trim().split(/\s+/, 2)),
      )

      expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({ exitCode: 0, stderr: "" })
      expect(paths).toMatchObject({
        home: os.homedir(),
        data: path.join(root, "data", "jollicode"),
        config: path.join(root, "config", "jollicode"),
        cache: path.join(root, "cache", "jollicode"),
        state: path.join(root, "state", "jollicode"),
        bin: path.join(root, "cache", "jollicode", "bin"),
        log: path.join(root, "data", "jollicode", "log"),
        repos: path.join(root, "data", "jollicode", "repos"),
      })
      expect(path.dirname(paths.db)).toBe(paths.data)
      expect(paths.tmp).toBeTruthy()
      expect(await Bun.file(path.join(root, "state", "jollicode", "service-local.json")).exists()).toBe(false)
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  test("uses explicit Jolli path overrides", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "jolli-debug-paths-"))
    try {
      const env = {
        ...isolatedEnv(root),
        JOLLICODE_DB: "override/custom.db",
        OPENCODE_DB: path.join(root, "opencode.db"),
        OPENCODE_CONFIG_DIR: path.join(root, "upstream"),
      }
      const [db, config] = await Promise.all([
        cli(["debug", "paths", "db"], env),
        cli(["debug", "paths", "config"], env),
      ])

      expect(db.exitCode).toBe(0)
      expect(config.exitCode).toBe(0)
      expect(db.stdout.trim()).toBe(path.join(root, "data", "jollicode", "override", "custom.db"))
      expect(config.stdout.trim()).toBe(env.JOLLICODE_CONFIG_DIR)
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })
})

async function cli(args: string[], env?: Record<string, string | undefined>) {
  const child = Bun.spawn([process.execPath, "run", path.join(import.meta.dir, "../src/index.ts"), ...args], {
    cwd: path.join(import.meta.dir, ".."),
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, exitCode }
}
