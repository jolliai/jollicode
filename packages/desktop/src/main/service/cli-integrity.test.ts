import { expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { copyFile, mkdtemp, mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Match } from "effect"
import { CliIntegrity } from "./cli-integrity"

test.each(["missing", "matching", "modified", "truncated", "modified tail"] as const)(
  "stages only bundled bytes when the existing executable is %s",
  async (existing) => {
    const root = await mkdtemp(path.join(tmpdir(), "jolli-cli-integrity-"))
    const source = path.join(root, "bundle")
    const destination = path.join(root, "staged", "cli")
    const bytes = Buffer.alloc(existing === "modified tail" ? 4 * 1024 * 1024 + 17 : 128 * 1024, 42)
    const timestamp = new Date("2020-01-01T00:00:00.000Z")

    try {
      await writeFile(source, bytes)

      if (existing !== "missing") {
        await mkdir(path.dirname(destination))
        await writeFile(
          destination,
          Match.value(existing).pipe(
            Match.when("matching", () => bytes),
            Match.when("modified", () => Buffer.alloc(bytes.length, 43)),
            Match.when("modified tail", () => Buffer.from(bytes).fill(43, bytes.length - 1)),
            Match.orElse(() => bytes.subarray(0, 10)),
          ),
        )
        await utimes(destination, timestamp, timestamp)
      }

      const validate = await CliIntegrity.stage(source, destination)
      expect(await readFile(destination)).toEqual(bytes)

      if (existing === "matching") expect((await stat(destination)).mtimeMs).toBe(timestamp.getTime())

      if (existing !== "matching" && process.platform !== "win32")
        expect((await stat(destination)).mode & 0o777).toBe(0o755)
      await writeFile(destination, Buffer.alloc(bytes.length, 99))
      await validate()
      expect(await readFile(destination)).toEqual(bytes)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
)

test.each(["in-place", "replacement"] as const)(
  "repairs %s tampering with the verified size and mtime on the next validation",
  async (mutation) => {
    const root = await mkdtemp(path.join(tmpdir(), "jolli-cli-integrity-"))
    const source = path.join(root, "bundle")
    const destination = path.join(root, "cli")
    const bytes = Buffer.alloc(128 * 1024, 42)
    const timestamp = new Date("2020-01-01T00:00:00.000Z")

    try {
      await writeFile(source, bytes)
      await writeFile(destination, bytes)
      await utimes(destination, timestamp, timestamp)
      const validate = await CliIntegrity.stage(source, destination)
      const verified = await stat(destination)
      const changed = mutation === "replacement" ? path.join(root, "replacement") : destination
      await writeFile(changed, Buffer.alloc(bytes.length, 99))
      await utimes(changed, verified.atime, verified.mtime)

      if (mutation === "replacement") await rename(changed, destination)
      expect((await stat(destination)).size).toBe(verified.size)
      expect((await stat(destination)).mtimeMs).toBe(verified.mtimeMs)

      await validate()
      expect(await readFile(destination)).toEqual(bytes)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
)

test("shares in-flight validation without retaining a successful or failed result", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jolli-cli-integrity-"))
  const source = path.join(root, "bundle")
  const destination = path.join(root, "cli")

  try {
    await writeFile(source, "trusted bundle")
    const validate = await CliIntegrity.stage(source, destination)
    const matching = validate()
    const shared = validate()
    await Promise.all([matching, shared])
    expect(shared).toBe(matching)

    await writeFile(destination, "tampered executable")
    await rm(source)
    const failed = validate()
    const sharedFailure = validate()
    await Promise.all([
      expect(failed).rejects.toMatchObject({ code: "ENOENT" }),
      expect(sharedFailure).rejects.toMatchObject({ code: "ENOENT" }),
    ])
    expect(sharedFailure).toBe(failed)

    await writeFile(source, "trusted bundle")
    await validate()
    expect(await readFile(destination, "utf8")).toBe("trusted bundle")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("never publishes a replacement that differs from the originally verified bundle", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jolli-cli-integrity-"))
  const source = path.join(root, "bundle")
  const destination = path.join(root, "cli")

  try {
    await writeFile(source, "trusted bundle")
    const validate = await CliIntegrity.stage(source, destination)
    await writeFile(destination, "tampered executable")
    await writeFile(source, "changed bundle")
    await expect(validate()).rejects.toThrow("CLI_INTEGRITY_MISMATCH")
    expect(await readFile(destination, "utf8")).toBe("tampered executable")
    await rm(source)
    await expect(CliIntegrity.stage(source, destination)).rejects.toMatchObject({ code: "ENOENT" })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("removes a displaced executable left by an earlier replacement", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jolli-cli-integrity-"))
  const source = path.join(root, "bundle")
  const destination = path.join(root, "cli")

  try {
    await writeFile(source, "trusted bundle")
    await writeFile(destination, "trusted bundle")
    await writeFile(`${destination}.previous.old`, "displaced executable")
    await writeFile(path.join(root, "other.old"), "unrelated")
    await CliIntegrity.stage(source, destination)
    expect((await readdir(root)).sort()).toEqual(["bundle", "cli", "other.old"])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test.skipIf(process.platform !== "win32")("replaces a staged executable that a running process maps", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jolli-cli-integrity-"))
  const system = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32")
  const source = path.join(root, "bundle.exe")
  const destination = path.join(root, "cli.exe")

  try {
    await copyFile(path.join(system, "whoami.exe"), source)
    await copyFile(path.join(system, "PING.EXE"), destination)
    const running = spawn(destination, ["-n", "30", "127.0.0.1"], { stdio: "ignore", windowsHide: true })
    const exited = new Promise((resolve) => running.once("exit", resolve))
    await new Promise((resolve) => running.once("spawn", resolve))

    const validate = await CliIntegrity.stage(source, destination)
    expect(await readFile(destination)).toEqual(await readFile(source))
    expect((await readdir(root)).filter((name) => name.endsWith(".old"))).toHaveLength(1)

    running.kill()
    await exited
    await validate()
    expect((await readdir(root)).filter((name) => name.endsWith(".old"))).toHaveLength(0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
