export * as ServiceProbe from "./service-probe.js"

import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import {
  ServiceGatewayPinError,
  ServiceManagedError,
  ServiceVersionError,
  type EnsureOptions,
  type Endpoint,
  type Info,
} from "./service.js"
import { defaultEnsureTiming } from "./service-timing.js"
import { matchesVersion } from "./service-version.js"

// Shared by the Effect and Promise clients. Keep this module free of Effect so the
// Promise client never loads the Effect runtime.

// Match the CLI brand and service authentication defaults without importing runtime packages.
export const ServiceDefaults = {
  executable: "jollicode",
  username: "opencode",
} as const

export type LocalService = {
  readonly info: Info
  readonly endpoint: Endpoint
  readonly version?: string
  readonly state: "ready" | "waiting" | "failed"
  readonly compatible: boolean
}

/**
 * What `ensure()` does with a registered service that answered: return it, keep polling while
 * it starts, replace it because its version does not meet the requirement, or fail.
 */
export function decide(service: LocalService, options: EnsureOptions) {
  if (service.info.pending && service.state === "waiting") return { _tag: "wait" } as const
  if (!matchesVersion(service.version, options)) {
    const refusal = replacementRefusal(service.info, service.version, options)
    if (refusal) return { _tag: "fail" as const, error: refusal }
    return { _tag: "replace", pty: service.state === "ready" ? "handoff" : "clear" } as const
  }
  if (!service.compatible)
    return fail(
      "Background service uses an incompatible health protocol. Update this client or explicitly restart the service.",
    )
  if (service.state === "ready") return { _tag: "reuse" } as const
  if (service.state === "failed") return fail("Background service failed to start")
  return { _tag: "wait" } as const
}

/** Why this client may not stop a registered owner it would otherwise replace or recover, if it may not. */
export function replacementRefusal(info: Info, version: string | undefined, options: EnsureOptions) {
  if (options.allowReplacement?.(version) === false) return new ServiceVersionError()
  if ((info.managed === true) !== (options.managed === true)) return new ServiceManagedError(info.managed === true)
  if (info.gatewayPinned === true && options.gatewayPinned !== true) return new ServiceGatewayPinError()
  return undefined
}

/** Only a stale pin may be discarded, never a managed or version refusal. */
export async function recovery(info: Info, options: EnsureOptions) {
  const refusal = replacementRefusal(info, info.version, options)
  // Even Desktop, which may replace a live pinned owner, must not signal a process that reused its PID.
  if (!info.gatewayPinned || (refusal && !(refusal instanceof ServiceGatewayPinError))) return refusal
  const owner = await pinnedOwner(info)
  return owner === "exited" ? owner : (refusal ?? owner)
}

export type PinnedOwner = "exited" | "verified"

// Recheck before each signal, including escalation after the grace period.
export async function verifyPinnedOwner(info: Info) {
  const owner = await pinnedOwner(info)
  if (owner instanceof Error) throw owner
  return owner === "verified"
}

// Only a missing PID or a different start identity proves exit. An inconclusive lookup never authorizes a signal.
async function pinnedOwner(info: Info): Promise<PinnedOwner | Error> {
  const unknown = () => new Error("Could not verify the pinned background service process. It was not stopped.")
  if (!Number.isSafeInteger(info.pid) || info.pid <= 0) return unknown()
  const state = pidState(info.pid)
  if (state === "exited") return state
  if (state !== "running" || !info.processIdentity) return unknown()
  const current = await processIdentity(info.pid)
  // The process can exit while the OS is looking up its start time.
  if (!current) return pidState(info.pid) === "exited" ? "exited" : unknown()
  return current === info.processIdentity ? "verified" : "exited"
}

function pidState(pid: number) {
  try {
    process.kill(pid, 0)
    return "running"
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ESRCH" ? "exited" : "unknown"
  }
}

// Match the CLI's @opencode/util/flock identities using only Node APIs in the standalone client.
export async function processIdentity(pid: number) {
  if (process.platform === "linux") {
    const data = await Promise.all([
      readFile("/proc/sys/kernel/random/boot_id", "utf8"),
      readFile(`/proc/${pid}/stat`, "utf8"),
    ]).catch(() => undefined)
    if (!data) return
    const ticks = data[1]
      .slice(data[1].lastIndexOf(")") + 1)
      .trim()
      .split(/\s+/)[19]
    return ticks && `${data[0].trim()}:${ticks}`
  }
  const windows = process.platform === "win32"
  const result = await promisify(execFile)(
    windows
      ? join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
      : "/bin/ps",
    windows
      ? [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`,
        ]
      : ["-p", String(pid), "-o", "lstart="],
    { timeout: 3_000, windowsHide: true, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } },
  ).catch(() => undefined)
  return result?.stdout.trim()
}

function fail(message: string) {
  return { _tag: "fail" as const, error: new Error(message) }
}

/**
 * The default registration file. An empty `XDG_STATE_HOME` means unset, matching the XDG
 * specification and `roots()` in `packages/util/src/global-roots.ts`, so the client and server
 * always resolve the same registration path.
 */
export function fallback() {
  return join(
    process.env["XDG_STATE_HOME"] || join(homedir(), ".local", "state"),
    ServiceDefaults.executable,
    "service.json",
  )
}

/** Whether two registrations describe the same service instance. */
export function same(left: Info, right: Info) {
  return (
    left.id === right.id &&
    left.version === right.version &&
    left.url === right.url &&
    left.pid === right.pid &&
    left.processIdentity === right.processIdentity
  )
}

/** A stop or cleanup decision also depends on the registration's replacement policy. */
export function matchesRegistration(info: Info | undefined, current: Info | undefined) {
  if (!info || !current) return info === current
  return same(info, current) && info.managed === current.managed && info.gatewayPinned === current.gatewayPinned
}

/** Ask a registered owner for its health and classify the answer. */
export async function probeResult(info: Info, timeout = defaultEnsureTiming.requestTimeout) {
  const endpoint = {
    url: info.url,
    ...(info.interactionSocket === undefined ? {} : { interactionSocket: info.interactionSocket }),
    ...(info.interactionWindows === undefined ? {} : { interactionWindows: info.interactionWindows }),
    auth:
      info.password === undefined
        ? undefined
        : { type: "basic", username: ServiceDefaults.username, password: info.password },
  } satisfies Endpoint
  const signal = AbortSignal.timeout(timeout)
  const result = await fetch(new URL("/api/info", info.url), { headers: headers(endpoint), signal })
    .then(async (response) => ({
      response,
      body: response.status === 404 ? undefined : ((await response.json()) as unknown),
    }))
    .catch(() => undefined)
  if (result === undefined) return { service: undefined, timedOut: signal.aborted }
  const response = result.response
  // A missing health endpoint identifies protocol incompatibility, not an older
  // version. Only an unmet version requirement lets ensure replace this owner.
  if (response.status === 404)
    return {
      service: {
        info,
        endpoint,
        version: info.version,
        state: "ready",
        compatible: false,
      } satisfies LocalService,
      timedOut: false,
    }
  const serverInfo = decodeInfo(result.body)
  if (!response.ok && response.status !== 500 && response.status !== 503) return { service: undefined, timedOut: false }
  if (serverInfo === undefined) return { service: undefined, timedOut: false }
  if (serverInfo.pid !== info.pid) return { service: undefined, timedOut: false }
  if (info.version !== undefined && serverInfo.version !== info.version) return { service: undefined, timedOut: false }
  return {
    service: {
      info,
      endpoint,
      version: serverInfo.version,
      state: response.ok ? "ready" : response.status === 500 ? "failed" : "waiting",
      compatible: true,
    } satisfies LocalService,
    timedOut: false,
  }
}

/** Create HTTP authentication headers for a service endpoint. */
export function headers(endpoint: Endpoint) {
  if (endpoint.auth === undefined) return undefined
  return {
    authorization: "Basic " + Buffer.from(endpoint.auth.username + ":" + endpoint.auth.password).toString("base64"),
  }
}

function decodeInfo(input: unknown) {
  if (typeof input !== "object" || input === null) return
  if (!("version" in input) || typeof input.version !== "string") return
  if (!("pid" in input) || typeof input.pid !== "number" || !Number.isInteger(input.pid) || input.pid < 0) return
  return { version: input.version, pid: input.pid }
}
