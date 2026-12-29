import path from "path"
import os from "os"
import { randomBytes, randomUUID } from "crypto"
import { mkdir, open, readFile, rm, stat, utimes, writeFile } from "fs/promises"
import { Effect, Option, Schema } from "effect"
import { windowsPowerShell } from "./system32.js"
import { Hash } from "./hash.js"
import { execFile } from "node:child_process"
import { promisify } from "node:util"

const exec = promisify(execFile)
const processState: { identity?: Promise<string | undefined> } = {}
const windowsFileTimeOffset = 504911232000000000n
const unixTicksOffset = 621355968000000000n

async function psIdentity(pid: number) {
  const result = await exec("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
    timeout: 3_000,
    env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
  }).catch(() => undefined)
  return result?.stdout.trim() || undefined
}

async function windowsIdentity(pid: number) {
  const ffi = await import("#ffi-rs")
  const library = "opencode-flock-" + randomUUID()
  const t = ffi.DataType
  ffi.open({ library, path: "kernel32.dll" })
  try {
    const handle = ffi.load({
      library,
      funcName: "OpenProcess",
      retType: t.I64,
      paramsType: [t.U32, t.I32, t.U32],
      paramsValue: [0x1000, 0, pid], // PROCESS_QUERY_LIMITED_INFORMATION
    })
    if (!handle) return
    try {
      const created = Buffer.alloc(8)
      const ok = ffi.load({
        library,
        funcName: "GetProcessTimes",
        retType: t.I32,
        paramsType: [t.I64, t.U8Array, t.U8Array, t.U8Array, t.U8Array],
        paramsValue: [handle, created, Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8)],
      })
      // Retain the DateTime tick format written by earlier PowerShell-based owners.
      if (ok) return String(created.readBigUInt64LE() + windowsFileTimeOffset)
    } finally {
      ffi.load({ library, funcName: "CloseHandle", retType: t.I32, paramsType: [t.I64], paramsValue: [handle] })
    }
  } finally {
    ffi.close(library)
  }
}

/** Read the operating system's start identity for this PID. */
export async function processIdentity(pid: number): Promise<string | undefined> {
  if (process.platform === "linux") {
    const data = await Promise.all([
      readFile("/proc/sys/kernel/random/boot_id", "utf8"),
      readFile(`/proc/${pid}/stat`, "utf8"),
    ]).catch(() => undefined)
    if (!data) return
    const start = data[1]
      .slice(data[1].lastIndexOf(")") + 2)
      .trim()
      .split(/\s+/)[19]
    return start ? `${data[0].trim()}:${start}` : undefined
  }
  if (process.platform !== "win32") return psIdentity(pid)
  const native = await windowsIdentity(pid).catch(() => undefined)
  if (native !== undefined) return native
  const result = await exec(
    windowsPowerShell(),
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`,
    ],
    { timeout: 3_000, windowsHide: true },
  ).catch(() => undefined)
  return result?.stdout.trim() || undefined
}

/** Start time in Unix milliseconds. An unavailable process identity leaves the result unknown. */
async function processStartedAt(pid: number) {
  if (process.platform !== "win32") {
    const start = await psIdentity(pid)
    if (start === undefined) return
    const time = Date.parse(start + " UTC")
    return Number.isFinite(time) ? time : undefined
  }
  const ticks = await processIdentity(pid)
  if (ticks && /^\d+$/.test(ticks)) return Number((BigInt(ticks) - unixTicksOffset) / 10_000n)
}

function ownIdentity() {
  return (processState.identity ??= processIdentity(process.pid))
}

export type FlockGlobal = {
  state: string
}

export namespace Flock {
  export class TimeoutError extends Error {
    constructor(key: string) {
      super(`Timed out waiting for lock: ${key}`)
    }
  }

  let global: FlockGlobal | undefined

  export function setGlobal(g: FlockGlobal) {
    global = g
  }

  const root = () => {
    if (!global) throw new Error("Flock global not set")
    return path.join(global.state, "locks")
  }

  // Defaults for callers that do not provide timing options.
  const defaultOpts = {
    staleMs: 60_000,
    timeoutMs: 5 * 60_000,
    baseDelayMs: 100,
    maxDelayMs: 2_000,
  }

  export interface WaitEvent {
    key: string
    attempt: number
    delay: number
    waited: number
  }

  export type Wait = (input: WaitEvent) => void | Promise<void>

  export interface Options {
    /** Local process lifetime owns the lease; recover a dead PID without waiting for heartbeat expiry. */
    processBound?: boolean
    dir?: string
    signal?: AbortSignal
    staleMs?: number
    timeoutMs?: number
    baseDelayMs?: number
    maxDelayMs?: number
    onWait?: Wait
  }

  type Opts = {
    processBound: boolean
    staleMs: number
    timeoutMs: number
    baseDelayMs: number
    maxDelayMs: number
  }

  type Owned = {
    acquired: true
    startHeartbeat: (intervalMs?: number) => void
    release: () => Promise<void>
  }

  export interface Lease {
    release: () => Promise<void>
    [Symbol.asyncDispose]: () => Promise<void>
  }

  function code(err: unknown) {
    if (typeof err !== "object" || err === null || !("code" in err)) return
    const value = err.code
    if (typeof value !== "string") return
    return value
  }

  function sleep(ms: number, signal?: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason ?? new Error("Aborted"))
        return
      }

      let timer: NodeJS.Timeout | undefined

      const done = () => {
        signal?.removeEventListener("abort", abort)
        resolve()
      }

      const abort = () => {
        if (timer) {
          clearTimeout(timer)
        }
        signal?.removeEventListener("abort", abort)
        reject(signal?.reason ?? new Error("Aborted"))
      }

      signal?.addEventListener("abort", abort, { once: true })
      timer = setTimeout(done, ms)
    })
  }

  function jitter(ms: number) {
    const j = Math.floor(ms * 0.3)
    const d = Math.floor(Math.random() * (2 * j + 1)) - j
    return Math.max(0, ms + d)
  }

  function mono() {
    return performance.now()
  }

  function wall() {
    return performance.timeOrigin + mono()
  }

  async function stats(file: string) {
    try {
      return await stat(file)
    } catch (err) {
      const errCode = code(err)
      if (errCode === "ENOENT" || errCode === "ENOTDIR") return
      throw err
    }
  }

  const ownerJson = Schema.fromJsonString(
    Schema.Struct({
      pid: Schema.Int.check(Schema.isGreaterThan(0)),
      hostname: Schema.String,
      identity: Schema.optional(Schema.String),
      createdAt: Schema.optional(Schema.String),
    }),
  )

  async function stale(lockDir: string, heartbeatPath: string, metaPath: string, opts: Opts) {
    if (opts.processBound) {
      const text = await readFile(metaPath, "utf8").catch(() => undefined)
      const owner = text === undefined ? undefined : Option.getOrUndefined(Schema.decodeUnknownOption(ownerJson)(text))
      if (owner) {
        if (owner.hostname === os.hostname()) {
          try {
            process.kill(owner.pid, 0)
          } catch (error) {
            if (code(error) === "ESRCH") return true
            // EPERM still proves the PID exists, but it may now belong to another user's process.
            if (code(error) !== "EPERM") return false
          }
          const identity = owner.identity === undefined ? undefined : await processIdentity(owner.pid)
          if (identity !== undefined && identity !== owner.identity) {
            // Older macOS metadata used the owner's local timezone. A process born before the lock
            // was created is still its owner even when that legacy timestamp differs from UTC.
            if (
              process.platform === "darwin" &&
              owner.createdAt !== undefined &&
              Date.parse(identity + " UTC") <= Date.parse(owner.createdAt)
            )
              return false
            return true
          }
          // Old metadata still distinguishes our own reused PID (notably PID 1 after a container restart).
          if (owner.identity === undefined && owner.pid === process.pid && owner.createdAt !== undefined)
            return Date.parse(owner.createdAt) < Math.floor(performance.timeOrigin)
          // A paused or synchronously busy local owner must never lose its database lease to heartbeat expiry.
          if (owner.identity !== undefined) return false
          // A stale heartbeat can also mean a live owner is paused in SQLite. With old metadata, only
          // trust it for recovery once the current process is proven to have started after the lock.
          if (owner.createdAt === undefined) return false
          const start = await processStartedAt(owner.pid)
          if (start === undefined || !(start > Date.parse(owner.createdAt))) return false
        }
      }
    }
    // Stale detection allows automatic recovery after crashed owners.
    const now = wall()
    const heartbeat = await stats(heartbeatPath)
    if (heartbeat) {
      return now - heartbeat.mtimeMs > opts.staleMs
    }

    const meta = await stats(metaPath)
    if (meta) {
      return now - meta.mtimeMs > opts.staleMs
    }

    const dir = await stats(lockDir)
    if (!dir) {
      return false
    }

    return now - dir.mtimeMs > opts.staleMs
  }

  async function tryAcquireLockDir(lockDir: string, opts: Opts): Promise<Owned | { acquired: false }> {
    const token = randomUUID?.() ?? randomBytes(16).toString("hex")
    const metaPath = path.join(lockDir, "meta.json")
    const heartbeatPath = path.join(lockDir, "heartbeat")

    try {
      await mkdir(lockDir, { mode: 0o700 })
    } catch (err) {
      if (code(err) !== "EEXIST") {
        throw err
      }

      if (!(await stale(lockDir, heartbeatPath, metaPath, opts))) {
        return { acquired: false }
      }

      const breakerPath = lockDir + ".breaker"
      try {
        await mkdir(breakerPath, { mode: 0o700 })
      } catch (claimErr) {
        const errCode = code(claimErr)
        if (errCode === "EEXIST") {
          const breaker = await stats(breakerPath)
          if (breaker && wall() - breaker.mtimeMs > opts.staleMs) {
            await rm(breakerPath, { recursive: true, force: true }).catch(() => undefined)
          }
          return { acquired: false }
        }

        if (errCode === "ENOENT" || errCode === "ENOTDIR") {
          return { acquired: false }
        }

        throw claimErr
      }

      try {
        // Breaker ownership ensures only one contender performs stale cleanup.
        if (!(await stale(lockDir, heartbeatPath, metaPath, opts))) {
          return { acquired: false }
        }

        await rm(lockDir, { recursive: true, force: true })

        try {
          await mkdir(lockDir, { mode: 0o700 })
        } catch (retryErr) {
          const errCode = code(retryErr)
          if (errCode === "EEXIST" || errCode === "ENOTEMPTY") {
            return { acquired: false }
          }
          throw retryErr
        }
      } finally {
        await rm(breakerPath, { recursive: true, force: true }).catch(() => undefined)
      }
    }

    const identity = opts.processBound ? ownIdentity() : undefined
    const meta = {
      token,
      pid: process.pid,
      hostname: os.hostname(),
      identity: process.platform === "win32" ? undefined : await identity,
      createdAt: new Date().toISOString(),
    }

    await writeFile(heartbeatPath, "", { flag: "wx" }).catch(async () => {
      await rm(lockDir, { recursive: true, force: true })
      throw new Error("Lock acquired but heartbeat already existed (possible compromise).")
    })

    await writeFile(metaPath, JSON.stringify(meta, null, 2), { flag: "wx" }).catch(async () => {
      await rm(lockDir, { recursive: true, force: true })
      throw new Error("Lock acquired but meta.json already existed (possible compromise).")
    })

    // PowerShell may take seconds on a cold Windows host. PID ownership and a fresh heartbeat already
    // protect the lease, so enrich its identity off the startup path. Release joins this write before unlinking.
    const identifying =
      process.platform === "win32" && identity
        ? identity
            .then(async (value) => {
              if (value === undefined) return
              const file = await open(metaPath, "r+")
              try {
                const bytes = Buffer.from(JSON.stringify({ ...meta, identity: value }, null, 2))
                await file.write(bytes, 0, bytes.length, 0)
                await file.truncate(bytes.length)
              } finally {
                await file.close()
              }
            })
            .catch(() => undefined)
        : undefined

    let timer: NodeJS.Timeout | undefined

    const startHeartbeat = (intervalMs = Math.max(100, Math.floor(opts.staleMs / 3))) => {
      if (timer) return
      // Heartbeat prevents long critical sections from being evicted as stale.
      timer = setInterval(() => {
        const t = new Date()
        void utimes(heartbeatPath, t, t).catch(() => undefined)
      }, intervalMs)
      timer.unref?.()
    }

    const release = async () => {
      await identifying
      if (timer) {
        clearInterval(timer)
        timer = undefined
      }

      const current = await readFile(metaPath, "utf8")
        .then((raw) => {
          const parsed = JSON.parse(raw)
          if (!parsed || typeof parsed !== "object") return {}
          return {
            token: "token" in parsed && typeof parsed.token === "string" ? parsed.token : undefined,
          }
        })
        .catch((err) => {
          const errCode = code(err)
          if (errCode === "ENOENT" || errCode === "ENOTDIR") {
            throw new Error("Refusing to release: lock is compromised (metadata missing).")
          }
          if (err instanceof SyntaxError) {
            throw new Error("Refusing to release: lock is compromised (metadata invalid).")
          }
          throw err
        })
      // Token check prevents deleting a lock that was re-acquired by another process.
      if (current.token !== token) {
        throw new Error("Refusing to release: lock token mismatch (not the owner).")
      }

      await rm(lockDir, { recursive: true, force: true })
    }

    return {
      acquired: true,
      startHeartbeat,
      release,
    }
  }

  async function acquireLockDir(
    lockDir: string,
    input: { key: string; onWait?: Wait; signal?: AbortSignal },
    opts: Opts,
  ) {
    const stop = mono() + opts.timeoutMs
    let attempt = 0
    let waited = 0
    let delay = opts.baseDelayMs

    while (true) {
      input.signal?.throwIfAborted()

      const res = await tryAcquireLockDir(lockDir, opts)
      if (res.acquired) {
        return res
      }

      if (mono() > stop) {
        throw new TimeoutError(input.key)
      }

      attempt += 1
      const ms = jitter(delay)
      await input.onWait?.({
        key: input.key,
        attempt,
        delay: ms,
        waited,
      })
      await sleep(ms, input.signal)
      waited += ms
      delay = Math.min(opts.maxDelayMs, Math.floor(delay * 1.7))
    }
  }

  export async function acquire(key: string, input: Options = {}): Promise<Lease> {
    input.signal?.throwIfAborted()
    const cfg: Opts = {
      processBound: input.processBound ?? false,
      staleMs: input.staleMs ?? defaultOpts.staleMs,
      timeoutMs: input.timeoutMs ?? defaultOpts.timeoutMs,
      baseDelayMs: input.baseDelayMs ?? defaultOpts.baseDelayMs,
      maxDelayMs: input.maxDelayMs ?? defaultOpts.maxDelayMs,
    }
    const dir = input.dir ?? root()

    await mkdir(dir, { recursive: true })
    const lockfile = path.join(dir, Hash.fast(key) + ".lock")
    const lock = await acquireLockDir(
      lockfile,
      {
        key,
        onWait: input.onWait,
        signal: input.signal,
      },
      cfg,
    )
    // Heartbeats recover foreign-host or unidentified owners; identified live local process leases do not expire.
    lock.startHeartbeat()

    const release = () => lock.release()
    return {
      release,
      [Symbol.asyncDispose]() {
        return release()
      },
    }
  }

  export async function withLock<T>(key: string, fn: () => Promise<T>, input: Options = {}) {
    await using _ = await acquire(key, input)
    input.signal?.throwIfAborted()
    return await fn()
  }

  export function effect(key: string, input: Omit<Options, "signal"> = {}) {
    return Effect.acquireRelease(
      Effect.callback<Lease>((resume, signal) => {
        const acquiring = acquire(key, { ...input, signal })
        void acquiring.then(
          (lease) => resume(Effect.succeed(lease)),
          (error) => resume(Effect.die(error)),
        )
        // Cancellation may arrive after the lock directory has been created but before acquisition is returned.
        return Effect.promise(() =>
          acquiring.then(
            (lease) => lease.release(),
            () => undefined,
          ),
        )
      }),
      (lease) => Effect.promise(() => lease.release()),
      { interruptible: true },
    )
  }
}
