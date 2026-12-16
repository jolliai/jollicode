import { readFile, rm } from "node:fs/promises"
import type { DiscoverOptions, Endpoint, Info, EnsureOptions, RestartOptions, StopOptions } from "../service.js"
import { ServiceReconnectEnv, ServiceReplacementEnv, ServiceVersionError } from "../service.js"
import { contenderPool, spawnServiceContender } from "../service-contender.js"
import { defaultEnsureTiming, ensureTiming, type EnsureTiming } from "../service-timing.js"
import { ServiceStopIntent } from "../service-stop-intent.js"
import { matchesVersion } from "../service-version.js"
import { PtyHandoff } from "../pty-handoff.js"
import {
  type PinnedOwner,
  ServiceDefaults,
  decide,
  fallback,
  headers,
  matchesRegistration,
  probeResult,
  recovery,
  same,
  verifyPinnedOwner,
} from "../service-probe.js"

export * from "../service.js"
export { fallback, headers }

// Find, start, and stop the local background service.
//
// The registration file is the complete discovery contract. This module is
// intentionally implemented with Node APIs so Promise clients do not need
// Effect or @effect/platform-node at runtime.

/** Discover a healthy, compatible local service without starting one. */
export async function discover(options: DiscoverOptions = {}) {
  const found = (await registered(options.file)).service
  if (found?.state !== "ready") return undefined
  if (!found.compatible) return undefined
  if (!matchesVersion(found.version, options)) return undefined
  return found.endpoint
}

/** Ensure a healthy, compatible local service is running. */
export async function ensure(
  options: EnsureOptions & {
    /** Let a replacement-capable command claim the registration before retiring the old server. */
    readonly coordinatedReplacement?: boolean
  } = {},
): Promise<Endpoint> {
  const file = options.file ?? fallback()
  if (!options.reconnect) await ServiceStopIntent.clear(file)
  const timing = ensureTiming(options)
  const deadline = Date.now() + timing.promiseTimeout
  const pool = contenderPool(timing)
  let timeouts: { readonly info: Info; readonly count: number } | undefined
  let replacing: Info | undefined
  let announced = false

  const announce = (reason: "missing" | "version-mismatch", previousVersion?: string) => {
    if (announced) return
    announced = true
    options.onStart?.(reason, previousVersion)
  }
  const spawnContender = async (source?: Info) => {
    const [command, ...args] = options.command ?? [ServiceDefaults.executable, "serve", "--service"]
    if (command === undefined) throw new Error("Missing service command")
    const env = await PtyHandoff.environment(file, options.env)
    if (options.reconnect) await ServiceStopIntent.check(file)
    try {
      return spawnServiceContender(command, args, {
        ...env,
        [ServiceReconnectEnv]: options.reconnect ? "1" : undefined,
        [ServiceReplacementEnv]:
          source &&
          JSON.stringify({
            id: source.id,
            version: source.version,
            pid: source.pid,
            url: source.url,
          }),
      })
    } catch (cause) {
      throw new Error("Failed to start server", { cause })
    }
  }

  try {
    while (true) {
      if (Date.now() >= deadline)
        throw pool.failure() ?? new Error("Timed out waiting for the background service to start")
      const registration = await registered(options.file, timing.requestTimeout)
      if (options.reconnect) await ServiceStopIntent.check(file)
      if (!registration.timedOut || registration.info === undefined) timeouts = undefined
      if (registration.timedOut && registration.info !== undefined) {
        timeouts = {
          info: registration.info,
          count: timeouts !== undefined && same(timeouts.info, registration.info) ? timeouts.count + 1 : 1,
        }
        if (timeouts.count >= 3) {
          const decision = await recovery(registration.info, options)
          timeouts = undefined
          if (decision === "exited") {
            await stopRegistered(registration.info, { ...options, file, pty: "clear" }, timing, decision)
            pool.evict(registration.info.pid)
            continue
          }
          // An identity lookup can outlive the registration it checked, even when the lookup failed.
          const current = await read(file)
          if (current && !matchesRegistration(registration.info, current)) continue
          if (decision instanceof Error) throw decision
          if (!current) continue
          console.warn("Background service is unresponsive; recovery cannot preserve persistent terminals")
          await PtyHandoff.clear(file)
          await terminate(registration.info, options, timing, decision)
          pool.evict(registration.info.pid)
          if (decision === "verified") continue
          pool.recruitNow()
        }
      }

      if (registration.service === undefined) {
        const failed = pool.reap()
        if (failed !== undefined) throw failed
        if (
          !(registration.timedOut && registration.info?.gatewayPinned) &&
          pool.shouldRecruit(registration.info !== undefined)
        ) {
          announce("missing")
          pool.add(await spawnContender())
        }
      }
      if (registration.service !== undefined) {
        pool.serviceAnswered()
        const service = registration.service
        const decision = decide(service, options)
        if (decision._tag === "fail") throw decision.error
        if (decision._tag === "reuse") {
          await PtyHandoff.complete(options.file ?? fallback(), service.info)
          return service.endpoint
        }
        if (decision._tag === "replace") {
          announce("version-mismatch", service.version)
          if (service.state !== "ready")
            console.warn("Background service is not ready; replacement cannot preserve persistent terminals")
          if (options.coordinatedReplacement) {
            const failed = pool.reap()
            if (failed !== undefined) throw failed
            if (replacing === undefined || !same(replacing, service.info)) {
              await prepareTerminals(file, service.info, decision.pty)
              pool.add(await spawnContender(service.info))
              replacing = service.info
            }
          }
          if (!options.coordinatedReplacement) {
            await stopRegistered(service.info, { ...options, file, pty: decision.pty }, timing).catch(
              (error: unknown) => {
                if (error instanceof ServiceVersionError) throw error
              },
            )
            pool.evict(service.info.pid)
          }
        }
      }
      await delay(timing.pollInterval)
    }
  } finally {
    pool.releaseAll()
  }
}

/** Stop the registered local service. */
export async function stop(options: StopOptions = {}) {
  const file = options.file ?? fallback()
  const info = await read(options.file)
  if (info?.managed && options.keepManaged) return
  await stopRegistered(info, { ...options, file }, ensureTiming(options))
}

async function stopRegistered(
  info: Info | undefined,
  options: StopOptions & { readonly file: string },
  timing: EnsureTiming,
  owner?: PinnedOwner,
) {
  if (info && options.allowReplacement?.(info.version) === false) throw new ServiceVersionError()
  // A deliberate stop applies to the channel even if the selected process has already exited.
  if (options.preventAutomaticRestart) await ServiceStopIntent.mark(options.file)
  const current = await read(options.file)
  if (!matchesRegistration(info, current)) return
  if (owner === "exited") await PtyHandoff.discard(options.file)
  else await prepareTerminals(options.file, info, options.pty)
  if (info !== undefined) await terminate(info, options, timing, owner)
}

async function prepareTerminals(file: string, info?: Info, pty?: StopOptions["pty"]) {
  // Terminal handoff is best-effort; it must never keep the old service running.
  await (
    pty === "handoff" && info !== undefined
      ? PtyHandoff.prepare(file, info, defaultEnsureTiming.requestTimeout)
      : PtyHandoff.clear(file)
  ).catch((cause: unknown) => console.warn("Failed to prepare persistent terminals for replacement", cause))
}

/** Restart only an owner this client can replace; otherwise reuse or reject it through ensure. */
export async function restart(options: RestartOptions = {}) {
  const info = await read(options.file)
  const decision = info && (await recovery(info, options))
  if (decision instanceof Error) {
    const current = await read(options.file)
    if (info && current && !matchesRegistration(info, current)) return ensure(options)
    if (!(decision instanceof ServiceVersionError)) throw decision
    const endpoint = await ensure(options)
    const owner = await read(options.file)
    if (info && owner && same(info, owner) && endpoint.url === info.url) options.onReuse?.(info.version)
    return endpoint
  }
  const pty = decision === "exited" ? "clear" : (options.pty ?? "clear")
  await stopRegistered(
    info,
    { ...options, file: options.file ?? fallback(), pty },
    ensureTiming(options),
    decision,
  ).catch((error: unknown) => {
    if (!(error instanceof ServiceVersionError)) throw error
  })
  return ensure(options)
}

async function read(file?: string) {
  const text = await readFile(file ?? fallback(), "utf8").catch(() => undefined)
  if (text === undefined) return undefined
  try {
    return JSON.parse(text) as Info
  } catch {
    return undefined
  }
}

async function registered(file?: string, timeout?: number) {
  const info = await read(file)
  if (info === undefined) return { info: undefined, service: undefined, timedOut: false }
  return { info, ...(await probeResult(info, timeout)) }
}

function signal(pid: number, name: NodeJS.Signals) {
  try {
    process.kill(pid, name)
  } catch {}
}

function stopped(pid: number) {
  try {
    process.kill(pid, 0)
    return false
  } catch {
    return true
  }
}

async function waitUntilStopped(pid: number, timing: EnsureTiming) {
  for (let attempt = 0; attempt <= timing.stopPollAttempts; attempt++) {
    if (stopped(pid)) return true
    if (attempt < timing.stopPollAttempts) await delay(timing.stopPollInterval)
  }
  return false
}

async function terminate(info: Info, options: { readonly file?: string }, timing: EnsureTiming, owner?: PinnedOwner) {
  const current = await read(options.file)
  if (!matchesRegistration(info, current)) return
  const checked =
    owner === "verified" ? await verifyPinnedOwner(info).catch((cause: unknown) => ({ cause })) : owner !== "exited"
  // The OS lookup can outlive the registration. Only a confirmed successor supersedes a refusal.
  if (owner === "verified") {
    const after = await read(options.file)
    if (after && !matchesRegistration(info, after)) return
    if (typeof checked !== "boolean") throw checked.cause
    if (!after) return
  }
  if (checked) {
    signal(info.pid, "SIGTERM")
    // The registration can disappear or change hands before this process exits. Only the PID we
    // signalled can tell us whether it has stopped, so escalate based on that process.
    if (!(await waitUntilStopped(info.pid, timing)) && (owner !== "verified" || (await verifyPinnedOwner(info)))) {
      signal(info.pid, "SIGKILL")
      if (!(await waitUntilStopped(info.pid, timing))) throw new Error(`Server process ${info.pid} is still running`)
    }
  }
  const latest = await read(options.file)
  if (!matchesRegistration(info, latest)) return
  await rm(options.file ?? fallback(), { force: true })
}

function delay(milliseconds: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, milliseconds))
}

/** Promise-based local service lifecycle operations. */
export const Service = { discover, ensure, restart, stop, headers }
