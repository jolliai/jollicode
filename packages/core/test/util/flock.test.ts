import { describe, expect, test } from "bun:test"
import fs from "fs/promises"
import path from "path"
import os from "node:os"
import { Flock } from "@opencode/util/flock"
import { Hash } from "@opencode/util/hash"
import { runLockWorker, spawnLockWorker, stopLockWorker, waitForFile } from "../fixture/lock-worker"
import { tmpdir } from "../fixture/tmpdir"

type Msg = {
  key: string
  processBound?: boolean
  dir: string
  staleMs?: number
  timeoutMs?: number
  baseDelayMs?: number
  maxDelayMs?: number
  holdMs?: number
  ready?: string
  active?: string
  done?: string
}

const worker = path.join(import.meta.dir, "../fixture/flock-worker.ts")

function lock(dir: string, key: string) {
  return path.join(dir, Hash.fast(key) + ".lock")
}

async function exists(file: string) {
  return fs
    .stat(file)
    .then(() => true)
    .catch(() => false)
}

async function readJson<T>(p: string): Promise<T> {
  return JSON.parse(await fs.readFile(p, "utf8"))
}

describe("util.flock", () => {
  test("enforces mutual exclusion under process contention", async () => {
    await using tmp = await tmpdir("flock-test-")
    const dir = path.join(tmp.path, "locks")
    const done = path.join(tmp.path, "done.log")
    const active = path.join(tmp.path, "active")
    const key = "flock:stress"
    const n = 16

    const out = await Promise.all(
      Array.from({ length: n }, () =>
        runLockWorker(worker, {
          key,
          dir,
          done,
          active,
          holdMs: 30,
          staleMs: 1_000,
          timeoutMs: 15_000,
        } satisfies Msg),
      ),
    )

    expect(out.map((x) => x.code)).toEqual(Array.from({ length: n }, () => 0))
    expect(out.map((x) => x.stderr.toString()).filter(Boolean)).toEqual([])

    const lines = (await fs.readFile(done, "utf8"))
      .split("\n")
      .map((x) => x.trim())
      .filter(Boolean)
    expect(lines.length).toBe(n)
  }, 20_000)

  test("times out while waiting when lock is still healthy", async () => {
    await using tmp = await tmpdir("flock-test-")
    const dir = path.join(tmp.path, "locks")
    const key = "flock:timeout"
    const ready = path.join(tmp.path, "ready")
    const proc = spawnLockWorker(worker, {
      key,
      dir,
      ready,
      holdMs: 20_000,
      staleMs: 10_000,
      timeoutMs: 30_000,
    } satisfies Msg)

    try {
      await waitForFile(ready, 5_000)
      const seen: string[] = []
      const err = await Flock.withLock(key, async () => {}, {
        dir,
        staleMs: 10_000,
        timeoutMs: 1_000,
        onWait: (tick) => {
          seen.push(tick.key)
        },
      }).catch((err) => err)

      expect(err).toBeInstanceOf(Error)
      if (!(err instanceof Error)) throw err
      expect(err.message).toContain("Timed out waiting for lock")
      expect(seen.length).toBeGreaterThan(0)
      expect(seen.every((x) => x === key)).toBe(true)
    } finally {
      await stopLockWorker(proc).catch(() => undefined)
    }
  }, 15_000)

  test.each([false, true])(
    "recovers after a crashed owner (processBound=%s)",
    async (processBound) => {
      await using tmp = await tmpdir("flock-test-")
      const dir = path.join(tmp.path, "locks")
      const key = "flock:crash"
      const ready = path.join(tmp.path, "ready")
      const proc = spawnLockWorker(worker, {
        key,
        dir,
        ready,
        holdMs: 20_000,
        processBound,
        staleMs: 60_000,
        timeoutMs: 30_000,
      } satisfies Msg)

      try {
        await waitForFile(ready, 5_000)
        await stopLockWorker(proc)
        // The heartbeat contract depends on expiry; move the file clock instead of waiting for its minute-long TTL.
        if (!processBound) await fs.utimes(path.join(lock(dir, key), "heartbeat"), new Date(0), new Date(0))

        const result = { hit: false }
        await Flock.withLock(
          key,
          async () => {
            result.hit = true
          },
          {
            dir,
            processBound,
            staleMs: 60_000,
            timeoutMs: 0,
          },
        )

        expect(result.hit).toBe(true)
      } finally {
        await stopLockWorker(proc)
      }
    },
    20_000,
  )

  test("a live process keeps its lease after heartbeat expiry", async () => {
    await using tmp = await tmpdir("flock-process-live-")
    const dir = path.join(tmp.path, "locks")
    const key = "server-lifetime"
    await using _ = await Flock.acquire(key, { dir, processBound: true })
    await fs.utimes(path.join(lock(dir, key), "heartbeat"), new Date(0), new Date(0))
    await expect(Flock.acquire(key, { dir, processBound: true, timeoutMs: 0 })).rejects.toThrow("Timed out")
  })

  test("expired process leases recover after PID reuse or a hostname change", async () => {
    await using tmp = await tmpdir("flock-process-reused-")
    const dir = path.join(tmp.path, "locks")
    for (const hostname of [os.hostname(), "previous-hostname.invalid"]) {
      const key = `server:${hostname}`
      const directory = lock(dir, key)
      await fs.mkdir(directory, { recursive: true })
      await fs.writeFile(
        path.join(directory, "meta.json"),
        JSON.stringify({ pid: process.pid, hostname, identity: "previous-process" }),
      )
      await fs.writeFile(path.join(directory, "heartbeat"), "")
      await fs.utimes(path.join(directory, "heartbeat"), new Date(0), new Date(0))
      await using _lease = await Flock.acquire(key, { dir, processBound: true, timeoutMs: 0 })
      expect(await exists(path.join(directory, "heartbeat"))).toBe(true)
    }
  })

  test("old metadata recovers a reused own PID without expiring a live legacy owner", async () => {
    await using tmp = await tmpdir("flock-process-legacy-")
    const dir = path.join(tmp.path, "locks")
    const key = "legacy-pid"
    const directory = lock(dir, key)
    await fs.mkdir(directory, { recursive: true })
    await fs.writeFile(path.join(directory, "heartbeat"), "")
    await fs.writeFile(
      path.join(directory, "meta.json"),
      JSON.stringify({ pid: process.pid, hostname: os.hostname(), createdAt: new Date(0).toISOString() }),
    )
    await using _lease = await Flock.acquire(key, { dir, processBound: true, timeoutMs: 0 })
    const metadata = JSON.parse(await fs.readFile(path.join(directory, "meta.json"), "utf8"))
    delete metadata.identity
    await fs.writeFile(path.join(directory, "meta.json"), JSON.stringify(metadata))
    await fs.utimes(path.join(directory, "heartbeat"), new Date(0), new Date(0))
    await expect(Flock.acquire(key, { dir, processBound: true, timeoutMs: 0 })).rejects.toThrow("Timed out")
  })

  // A non-root Linux user can inspect PID 1's start identity but cannot signal it, producing real EPERM.
  test.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
    "recovers a reused PID even when kill(0) returns EPERM",
    async () => {
      await using tmp = await tmpdir("flock-permission-identity-")
      const dir = path.join(tmp.path, "locks")
      const key = "foreign-user-pid"
      const directory = lock(dir, key)
      expect(() => process.kill(1, 0)).toThrow()
      await fs.mkdir(directory, { recursive: true })
      await fs.writeFile(
        path.join(directory, "meta.json"),
        JSON.stringify({ pid: 1, hostname: os.hostname(), identity: "previous-process" }),
      )
      await fs.writeFile(path.join(directory, "heartbeat"), "")
      await using _lease = await Flock.acquire(key, { dir, processBound: true, timeoutMs: 0 })
      expect((await readJson<{ pid: number }>(path.join(directory, "meta.json"))).pid).toBe(process.pid)
    },
  )

  test("foreign-host process leases use the default minute-long heartbeat expiry", async () => {
    await using tmp = await tmpdir("flock-foreign-expiry-")
    const dir = path.join(tmp.path, "locks")
    const key = "foreign-owner"
    const directory = lock(dir, key)
    await fs.mkdir(directory, { recursive: true })
    await fs.writeFile(
      path.join(directory, "meta.json"),
      JSON.stringify({ pid: process.pid, hostname: "previous-hostname.invalid" }),
    )
    await fs.writeFile(path.join(directory, "heartbeat"), "")
    const fresh = new Date(Date.now() - 45_000)
    await fs.utimes(path.join(directory, "heartbeat"), fresh, fresh)
    await expect(Flock.acquire(key, { dir, processBound: true, timeoutMs: 0 })).rejects.toThrow("Timed out")
    const stale = new Date(Date.now() - 75_000)
    await fs.utimes(path.join(directory, "heartbeat"), stale, stale)
    await using _lease = await Flock.acquire(key, { dir, processBound: true, timeoutMs: 0 })
  })

  test("unidentified live PIDs keep expired leases unless their start time proves reuse", async () => {
    await using tmp = await tmpdir("flock-unidentified-")
    const directory = path.join(tmp.path, "locks")
    const key = "unidentified-owner"
    const owner = Bun.spawn([process.execPath, "-e", "await Bun.stdin.text()"], {
      stdin: "pipe",
      stdout: "ignore",
      stderr: "ignore",
    })
    try {
      await fs.mkdir(lock(directory, key), { recursive: true })
      const metadata = path.join(lock(directory, key), "meta.json")
      const write = (createdAt: Date) =>
        fs.writeFile(metadata, JSON.stringify({ pid: owner.pid, hostname: os.hostname(), createdAt }))
      const heartbeat = path.join(lock(directory, key), "heartbeat")
      await write(new Date())
      await fs.writeFile(heartbeat, "")
      await fs.utimes(heartbeat, new Date(0), new Date(0))
      await expect(Flock.acquire(key, { dir: directory, processBound: true, timeoutMs: 0 })).rejects.toThrow(
        "Timed out",
      )
      await write(new Date(0))
      await fs.utimes(heartbeat, new Date(), new Date())
      await expect(Flock.acquire(key, { dir: directory, processBound: true, timeoutMs: 0 })).rejects.toThrow(
        "Timed out",
      )
      await fs.utimes(heartbeat, new Date(0), new Date(0))
      await using _lease = await Flock.acquire(key, { dir: directory, processBound: true, timeoutMs: 0 })
      expect(owner.exitCode).toBeNull()
    } finally {
      owner.stdin.end()
      await owner.exited
    }
  })

  // macOS uses ps start times rather than Linux's boot ID and start ticks.
  test.skipIf(process.platform !== "darwin")(
    "legacy local-time identities cannot evict a live macOS owner",
    async () => {
      await using tmp = await tmpdir("flock-macos-timezone-")
      const key = "timezone-owner"
      await using _lease = await Flock.acquire(key, { dir: tmp.path, processBound: true })
      const metadata = path.join(lock(tmp.path, key), "meta.json")
      const owner = await readJson<Record<string, unknown>>(metadata)
      await fs.writeFile(metadata, JSON.stringify({ ...owner, identity: "legacy local timezone start time" }))
      await fs.utimes(path.join(lock(tmp.path, key), "heartbeat"), new Date(0), new Date(0))
      await expect(Flock.acquire(key, { dir: tmp.path, processBound: true, timeoutMs: 0 })).rejects.toThrow("Timed out")
    },
  )

  test("breaks stale lock dirs when heartbeat is missing", async () => {
    await using tmp = await tmpdir("flock-test-")
    const dir = path.join(tmp.path, "locks")
    const key = "flock:missing-heartbeat"
    const lockDir = lock(dir, key)

    await fs.mkdir(lockDir, { recursive: true })
    const old = new Date(Date.now() - 2_000)
    await fs.utimes(lockDir, old, old)

    let hit = false
    await Flock.withLock(
      key,
      async () => {
        hit = true
      },
      {
        dir,
        staleMs: 200,
        timeoutMs: 3_000,
      },
    )

    expect(hit).toBe(true)
  })

  test("recovers when a stale breaker claim was left behind", async () => {
    await using tmp = await tmpdir("flock-test-")
    const dir = path.join(tmp.path, "locks")
    const key = "flock:stale-breaker"
    const lockDir = lock(dir, key)
    const breaker = lockDir + ".breaker"

    await fs.mkdir(lockDir, { recursive: true })
    await fs.mkdir(breaker)

    const old = new Date(Date.now() - 2_000)
    await fs.utimes(lockDir, old, old)
    await fs.utimes(breaker, old, old)

    let hit = false
    await Flock.withLock(
      key,
      async () => {
        hit = true
      },
      {
        dir,
        staleMs: 200,
        timeoutMs: 3_000,
      },
    )

    expect(hit).toBe(true)
    expect(await exists(breaker)).toBe(false)
  })

  test("fails clearly if lock dir is removed while held", async () => {
    await using tmp = await tmpdir("flock-test-")
    const dir = path.join(tmp.path, "locks")
    const key = "flock:compromised"
    const lockDir = lock(dir, key)

    const err = await Flock.withLock(
      key,
      async () => {
        await fs.rm(lockDir, {
          recursive: true,
          force: true,
        })
      },
      {
        dir,
        staleMs: 1_000,
        timeoutMs: 3_000,
      },
    ).catch((err) => err)

    expect(err).toBeInstanceOf(Error)
    if (!(err instanceof Error)) throw err
    expect(err.message).toContain("compromised")

    let hit = false
    await Flock.withLock(
      key,
      async () => {
        hit = true
      },
      {
        dir,
        staleMs: 200,
        timeoutMs: 3_000,
      },
    )
    expect(hit).toBe(true)
  })

  test("supports acquire with await using", async () => {
    await using tmp = await tmpdir("flock-test-")
    const dir = path.join(tmp.path, "locks")
    const key = "flock:acquire"
    const lockDir = lock(dir, key)

    {
      await using _ = await Flock.acquire(key, {
        dir,
        staleMs: 1_000,
        timeoutMs: 3_000,
      })
      expect(await exists(lockDir)).toBe(true)
    }

    expect(await exists(lockDir)).toBe(false)
  })

  test("refuses token mismatch release and recovers from stale", async () => {
    await using tmp = await tmpdir("flock-test-")
    const dir = path.join(tmp.path, "locks")
    const key = "flock:token"
    const lockDir = lock(dir, key)
    const meta = path.join(lockDir, "meta.json")

    const err = await Flock.withLock(
      key,
      async () => {
        const json = await readJson<{ token?: string }>(meta)
        json.token = "tampered"
        await fs.writeFile(meta, JSON.stringify(json, null, 2))
      },
      {
        dir,
        staleMs: 500,
        timeoutMs: 3_000,
      },
    ).catch((err) => err)

    expect(err).toBeInstanceOf(Error)
    if (!(err instanceof Error)) throw err
    expect(err.message).toContain("token mismatch")
    expect(await exists(lockDir)).toBe(true)

    let hit = false
    await Flock.withLock(
      key,
      async () => {
        hit = true
      },
      {
        dir,
        staleMs: 500,
        timeoutMs: 6_000,
      },
    )
    expect(hit).toBe(true)
  })

  test("fails clearly on unwritable lock roots", async () => {
    if (process.platform === "win32") return

    await using tmp = await tmpdir("flock-test-")
    const dir = path.join(tmp.path, "locks")
    const key = "flock:perm"

    await fs.mkdir(dir, { recursive: true })
    await fs.chmod(dir, 0o500)

    try {
      const err = await Flock.withLock(key, async () => {}, {
        dir,
        staleMs: 100,
        timeoutMs: 500,
      }).catch((err) => err)

      expect(err).toBeInstanceOf(Error)
      if (!(err instanceof Error)) throw err
      const text = err.message
      expect(text.includes("EACCES") || text.includes("EPERM")).toBe(true)
    } finally {
      await fs.chmod(dir, 0o700)
    }
  })
})
