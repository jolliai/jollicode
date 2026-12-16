import { Effect, FileSystem, Option, Result, Schedule, Schema } from "effect"
import type { DiscoverOptions, Endpoint, EnsureOptions, RestartOptions, StopOptions } from "../service.js"
import { ServiceManagedError, ServiceReconnectEnv, ServiceVersionError } from "../service.js"
import { contenderPool, spawnServiceContender } from "../service-contender.js"
import { defaultEnsureTiming, ensureTiming, type EnsureTiming } from "../service-timing.js"
import { ServiceStopIntent } from "../service-stop-intent.js"
import { matchesVersion } from "../service-version.js"
import { PtyHandoff } from "../pty-handoff.js"
import {
  type LocalService,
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
export { headers }
export { ServiceStopIntent }
/** Contents of the local service registration file. */
export type Info = typeof Info.Type
type OwnerCheck = {
  readonly verifyOwner?: (file: string, info: Info) => Effect.Effect<boolean, Error, FileSystem.FileSystem>
  readonly cleanupOwner?: (file: string, info: Info) => Effect.Effect<void, Error, FileSystem.FileSystem>
}
type ReadyCheck = (endpoint: Endpoint) => Effect.Effect<void, Error, FileSystem.FileSystem>
type ReadyChecks = {
  readonly verifyReady?: ReadyCheck
  readonly verifyReadyReplacement?: ReadyCheck
}

// Find, start, and stop the local opencode background service.
//
// The service daemon advertises itself through a registration file in the
// user's state directory: url, pid, version, and the private password, with
// 0600 permissions. That file is the complete discovery contract — reading it
// is all a client needs to connect. The daemon's own configuration (port,
// persisted password) is CLI-owned and never read here.

// Read-only lookup: registration file plus health check and version gate.
// Never spawns; escalation to ensure() is the caller's policy.
const discoverReady = Effect.fnUntraced(function* (options: DiscoverOptions) {
  const found = (yield* registered(options.file)).service
  if (found?.state !== "ready") return undefined
  if (!found.compatible) return undefined
  if (!matchesVersion(found.version, options)) return undefined
  return found
})

/** Discover a healthy, compatible local service without starting one. */
export const discover = Effect.fn("service.discover")(function* (options: DiscoverOptions = {}) {
  return (yield* discoverReady(options))?.endpoint
})

// A policy response belongs to the owner we probed, even if a successor reuses its address.
const verifyReady = Effect.fnUntraced(function* (
  file: string | undefined,
  service: Pick<LocalService, "endpoint" | "info">,
  check: ReadyCheck,
) {
  yield* check(service.endpoint)
  const current = yield* read(file)
  const owner = service.info
  if (
    !current ||
    !matchesRegistration(owner, current) ||
    current.password !== owner.password ||
    current.interactionSocket !== owner.interactionSocket ||
    current.interactionWindows?.port !== owner.interactionWindows?.port ||
    current.interactionWindows?.sealedKey !== owner.interactionWindows?.sealedKey
  )
    return yield* Effect.fail(new Error("Background service registration changed. Retry the command."))
})

const discoverVerified = Effect.fn("service.discoverVerified")(function* (options: DiscoverOptions, check: ReadyCheck) {
  const service = yield* discoverReady(options)
  if (!service) return
  yield* verifyReady(options.file, service, check)
  return service
})

/** Recognize a registered owner, optionally at an expected URL, including while it starts or fails. */
export const incumbent = Effect.fn("service.incumbent")(function* (
  options: DiscoverOptions & { readonly url?: string; readonly expected?: Info },
) {
  const info = yield* read(options.file)
  if (info === undefined) return undefined
  if (options.expected && (!same(options.expected, info) || options.expected.password !== info.password))
    return undefined
  const found = (yield* Effect.promise(() => probeResult({ ...info, url: options.url ?? info.url }))).service
  if (!found?.compatible) return undefined
  if (!matchesVersion(found.version, options)) return undefined
  return { endpoint: found.endpoint, state: found.state, version: found.version }
})

// Idempotent ensure-running: reuses a healthy compatible server, replaces a
// version-mismatched one, and otherwise spawns small contenders until a server
// becomes discoverable. A contender is never killed merely for slow startup.
/** Ensure a healthy, compatible local service is running. */
export const ensure = Effect.fn("service.ensure")(function* (options: EnsureOptions & OwnerCheck & ReadyChecks = {}) {
  const file = options.file ?? fallback()
  if (!options.reconnect) yield* Effect.tryPromise(() => ServiceStopIntent.clear(file))
  const checkStopIntent = Effect.tryPromise({
    try: () => ServiceStopIntent.check(file),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  })
  const timing = ensureTiming(options)
  const pool = contenderPool(timing)
  let timeouts: { readonly info: Info; readonly count: number } | undefined
  let announced = false
  const announce = (reason: "missing" | "version-mismatch", previousVersion?: string) =>
    Effect.sync(() => {
      if (announced) return
      announced = true
      options.onStart?.(reason, previousVersion)
    })
  const spawnContender = Effect.gen(function* () {
    const [command, ...args] = options.command ?? [ServiceDefaults.executable, "serve", "--service"]
    if (command === undefined) return yield* Effect.fail(new Error("Missing service command"))
    const env = yield* Effect.tryPromise(() => PtyHandoff.environment(file, options.env))
    if (options.reconnect) yield* checkStopIntent
    return yield* Effect.try({
      try: () => {
        return spawnServiceContender(command, args, {
          ...env,
          [ServiceReconnectEnv]: options.reconnect ? "1" : undefined,
        })
      },
      catch: (cause) => new Error("Failed to start server", { cause }),
    })
  })
  const found = yield* Effect.gen(function* () {
    const registration = yield* registered(options.file, timing.requestTimeout)
    if (options.reconnect) yield* checkStopIntent
    const info = registration.info
    const service = registration.service
    if (registration.timedOut && info !== undefined) {
      timeouts = {
        info,
        count: timeouts !== undefined && same(timeouts.info, info) ? timeouts.count + 1 : 1,
      }
      if (timeouts.count >= 3) {
        const decision = yield* Effect.promise(() => recovery(info, options))
        timeouts = undefined
        if (decision === "exited") {
          yield* stopRegistered(info, { ...options, file, pty: "clear" }, timing, decision)
          pool.evict(info.pid)
          return Option.none()
        }
        // An identity lookup can outlive the registration it checked, even when the lookup failed.
        const current = yield* read(file)
        if (current && !matchesRegistration(info, current)) return Option.none()
        if (decision instanceof Error) return yield* Effect.fail(decision)
        if (!current) return Option.none()
        yield* Effect.logWarning("Background service is unresponsive; recovery cannot preserve persistent terminals")
        yield* Effect.tryPromise(() => PtyHandoff.clear(file))
        yield* terminate(info, options, timing, decision)
        pool.evict(info.pid)
        if (decision === "verified") return Option.none()
        pool.recruitNow()
      }
    } else timeouts = undefined
    if (service !== undefined) {
      pool.serviceAnswered()
      const decision = decide(service, options)
      if (decision._tag === "fail") return yield* Effect.fail(decision.error)
      if (decision._tag === "reuse") {
        if (options.verifyReady) yield* verifyReady(file, service, options.verifyReady)
        yield* Effect.tryPromise(() => PtyHandoff.complete(file, service.info))
        return Option.some(service)
      }
      if (decision._tag === "replace") {
        if (service.state === "ready" && options.verifyReadyReplacement)
          yield* options.verifyReadyReplacement(service.endpoint)
        yield* announce("version-mismatch", service.version)
        if (service.state !== "ready")
          yield* Effect.logWarning("Background service is not ready; replacement cannot preserve persistent terminals")
        yield* stopRegistered(service.info, { ...options, file, pty: decision.pty }, timing).pipe(
          Effect.catch((error) => (error instanceof ServiceVersionError ? Effect.fail(error) : Effect.void)),
        )
        pool.evict(service.info.pid)
      }
      return Option.none()
    }

    const failed = pool.reap()
    if (failed !== undefined) return yield* Effect.fail(failed)
    if (!(registration.timedOut && info?.gatewayPinned) && pool.shouldRecruit(info !== undefined)) {
      yield* announce("missing")
      pool.add(yield* spawnContender)
    }
    return Option.none()
  }).pipe(
    Effect.repeat({
      until: Option.isSome,
      // Probes run sequentially, so a slow probe stretches each iteration; bound the loop by wall clock
      // like the Promise variant rather than by attempt count.
      schedule: Schedule.spaced(timing.pollInterval).pipe(Schedule.upTo({ duration: timing.promiseTimeout })),
    }),
    Effect.ensuring(Effect.sync(() => pool.releaseAll())),
  )
  if (Option.isNone(found))
    return yield* Effect.fail(pool.failure() ?? new Error("Timed out waiting for the background service to start"))
  return found.value.endpoint
})

/** Stop the registered local service. */
export const stop = Effect.fn("service.stop")(function* (options: StopOptions & OwnerCheck = {}) {
  const file = options.file ?? fallback()
  const info = yield* read(options.file)
  if (info?.managed && options.keepManaged) return
  yield* stopRegistered(info, { ...options, file }, ensureTiming(options))
})

/**
 * Disabling the service is a deliberate stop, but not one to make across the managed launcher boundary: a live owner on
 * the other side keeps running. A crashed one's registration is cleaned up as any stop would.
 */
const stopOwn = Effect.fn("service.stopOwn")(function* (
  options: StopOptions & OwnerCheck & { readonly managed?: boolean } = {},
) {
  const file = options.file ?? fallback()
  const info = yield* read(file)
  if (info && (yield* liveAcrossBoundary(file, info, options)))
    return yield* Effect.fail(new ServiceManagedError(info.managed === true))
  yield* stopRegistered(info, { ...options, file }, ensureTiming(options))
})

// Configuration changes that implicitly restart a service must check the same owner they stop.
// Keep this separate from deliberate service stop, which may cross the launcher boundary.
const stopForReplacement = Effect.fn("service.stopForReplacement")(function* (
  options: EnsureOptions & OwnerCheck & ReadyChecks,
) {
  const file = options.file ?? fallback()
  const info = yield* read(file)
  const decision = info && (yield* Effect.promise(() => recovery(info, options)))
  // The launcher boundary protects a live owner only; a crashed one's stale registration must not block every change.
  const crashed =
    decision instanceof ServiceManagedError && info !== undefined && !(yield* liveAcrossBoundary(file, info, options))
  if (decision instanceof Error && !crashed) return yield* Effect.fail(decision)
  const owner = decision instanceof Error ? undefined : decision
  yield* verifyReplacement(file, info, owner, options)
  // A successor started before the new configuration was saved. It cannot pick up the new route.
  const result = yield* stopRegistered(info, { ...options, file }, ensureTiming(options), owner)
  if (result === "changed")
    return yield* Effect.fail(new Error("Background service registration changed. Retry the command."))
})

/** Whether `info` is a live owner on the other side of the managed launcher boundary from this client. */
const liveAcrossBoundary = Effect.fnUntraced(function* (
  file: string,
  info: Info,
  options: OwnerCheck & { readonly managed?: boolean },
) {
  if ((info.managed === true) === (options.managed === true)) return false
  return !options.verifyOwner || (yield* options.verifyOwner(file, info))
})

/**
 * Before a managed launcher replaces an owner: a ready one's policy is checked, since the registration's marks can
 * disagree with it, and only a positive starting or failed response, or an owner that has exited, permits replacing it
 * without one.
 */
const verifyReplacement = Effect.fnUntraced(function* (
  file: string,
  info: Info | undefined,
  owner: PinnedOwner | undefined,
  options: OwnerCheck & ReadyChecks,
) {
  if (!info || !options.verifyReadyReplacement || owner === "exited") return
  const { service } = yield* Effect.promise(() => probeResult(info))
  if (service?.state === "ready") return yield* options.verifyReadyReplacement(service.endpoint)
  if (!service && (!options.verifyOwner || (yield* options.verifyOwner(file, info))))
    return yield* Effect.fail(
      new Error(
        "Could not verify the managed service before replacement. Finish or stop its sessions, stop the service explicitly, then start again from the managed launcher.",
      ),
    )
})

const stopRegistered = Effect.fnUntraced(function* (
  info: Info | undefined,
  options: StopOptions & OwnerCheck & { readonly file: string },
  timing: EnsureTiming,
  owner?: PinnedOwner,
) {
  const file = options.file
  if (info && options.allowReplacement?.(info.version) === false) return yield* Effect.fail(new ServiceVersionError())
  // A deliberate stop applies to the channel even if the selected process has already exited.
  if (options.preventAutomaticRestart) yield* Effect.tryPromise(() => ServiceStopIntent.mark(file))
  const current = yield* read(file)
  if (!matchesRegistration(info, current)) return "changed" as const
  if (owner === "exited") yield* Effect.tryPromise(() => PtyHandoff.discard(file))
  else {
    // Terminal handoff is best-effort; it must never keep the old service running.
    yield* Effect.tryPromise(() =>
      options.pty === "handoff" && info !== undefined
        ? PtyHandoff.prepare(file, info, defaultEnsureTiming.requestTimeout)
        : PtyHandoff.clear(file),
    ).pipe(Effect.catch((cause) => Effect.logWarning("Failed to prepare persistent terminals for replacement", cause)))
  }
  if (info !== undefined) yield* terminate(info, options, timing, owner)
})

/** Restart only an owner this client can replace; otherwise reuse or reject it through ensure. */
export const restart = Effect.fn("service.restart")(function* (
  options: RestartOptions & OwnerCheck & ReadyChecks = {},
) {
  const info = yield* read(options.file)
  const recovered = info && (yield* Effect.promise(() => recovery(info, options)))
  // As for a configuration change, a crashed owner across the launcher boundary does not block its replacement.
  const crashed =
    recovered instanceof ServiceManagedError &&
    info !== undefined &&
    !(yield* liveAcrossBoundary(options.file ?? fallback(), info, options))
  const decision = crashed ? undefined : recovered
  if (decision instanceof Error) {
    const current = yield* read(options.file)
    if (info && current && !matchesRegistration(info, current)) return yield* ensure(options)
    if (!(decision instanceof ServiceVersionError)) return yield* Effect.fail(decision)
    const endpoint = yield* ensure(options)
    const owner = yield* read(options.file)
    if (info && owner && same(info, owner) && endpoint.url === info.url) options.onReuse?.(info.version)
    return endpoint
  }
  yield* verifyReplacement(options.file ?? fallback(), info, decision, options)
  const pty = decision === "exited" ? "clear" : (options.pty ?? "clear")
  yield* stopRegistered(
    info,
    { ...options, file: options.file ?? fallback(), pty },
    ensureTiming(options),
    decision,
  ).pipe(
    Effect.catchIf(
      (error) => error instanceof ServiceVersionError,
      () => Effect.void,
    ),
  )
  return yield* ensure(options)
})

/** Schema for the local service registration file. */
export const Info = Schema.Struct({
  id: Schema.optional(Schema.String),
  version: Schema.optional(Schema.String),
  url: Schema.String,
  pid: Schema.Int.check(Schema.isGreaterThan(0)),
  processIdentity: Schema.optional(Schema.String),
  // Private local registration. Recorded after resolving the server's effective DB at startup.
  databasePath: Schema.optional(Schema.String),
  legacyOwner: Schema.optional(Schema.Literal(true)),
  pending: Schema.optional(Schema.Boolean),
  interactionSocket: Schema.optional(Schema.String),
  interactionWindows: Schema.optional(
    Schema.Struct({
      port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
      sealedKey: Schema.String,
    }),
  ),
  password: Schema.optional(Schema.String),
  // JOLLI: started by a managed launcher. Used for lifecycle decisions; a managed client verifies a ready server's policy.
  managed: Schema.optional(Schema.Literal(true)),
  gatewayPinned: Schema.optional(Schema.Literal(true)),
})

const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Info))
// A missing or corrupt file means no valid info; callers treat both
// the same (the registering server self-evicts, clients rediscover).
const read = Effect.fnUntraced(function* (file?: string) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(file ?? fallback()).pipe(Effect.option)
  if (Option.isNone(text)) return undefined
  return yield* decode(text.value).pipe(Effect.option, Effect.map(Option.getOrUndefined))
})

const registered = Effect.fnUntraced(function* (file?: string, timeout?: number) {
  const info = yield* read(file)
  if (info === undefined) return { info: undefined, service: undefined, timedOut: false }
  return { info, ...(yield* Effect.promise(() => probeResult(info, timeout))) }
})

// 50ms cadence bounded at ~5s, shared by stop escalation and each ensure
// discovery window.
const poll = (timing: EnsureTiming) =>
  Schedule.max([Schedule.spaced(timing.stopPollInterval), Schedule.recurs(timing.stopPollAttempts)])

const signal = (pid: number, name: NodeJS.Signals) =>
  Effect.try({ try: () => process.kill(pid, name), catch: (cause) => cause }).pipe(Effect.ignore)

const stopped = Effect.fnUntraced(function* (pid: number) {
  const running = yield* Effect.try({ try: () => process.kill(pid, 0), catch: () => false }).pipe(
    Effect.orElseSucceed(() => false),
  )
  if (!running) return true
  return yield* Effect.fail(new Error(`Server process ${pid} is still running`))
})

const terminate = Effect.fnUntraced(function* (
  info: Info,
  options: { readonly file?: string } & OwnerCheck,
  timing: EnsureTiming,
  owner?: PinnedOwner,
) {
  const current = yield* read(options.file)
  if (!matchesRegistration(info, current)) return
  const file = options.file ?? fallback()
  if (owner !== "exited") {
    const verify =
      options.verifyOwner?.(file, info) ??
      (owner === "verified" ? Effect.tryPromise(() => verifyPinnedOwner(info)) : undefined)
    if (owner === "verified" && verify) {
      const checked = yield* Effect.result(verify)
      // The OS lookup can outlive the registration. Only a confirmed successor supersedes a refusal.
      const after = yield* read(file)
      if (after && !matchesRegistration(info, after)) return
      if (Result.isFailure(checked)) return yield* Effect.fail(checked.failure)
      if (!after) return
      if (checked.success) yield* signalAndWait(info.pid, timing, verify)
    } else yield* retire(info.pid, timing, verify)
  }
  if (options.cleanupOwner) return yield* options.cleanupOwner(file, info)
  const latest = yield* read(options.file)
  if (!matchesRegistration(info, latest)) return
  const fs = yield* FileSystem.FileSystem
  if (owner !== undefined) return yield* fs.remove(file, { force: true })
  yield* fs.remove(file).pipe(Effect.ignore)
})

/** Retire a previously verified owner after its replacement has claimed the registration. */
const retire = Effect.fnUntraced(function* (
  pid: number,
  timing = defaultEnsureTiming,
  verify?: Effect.Effect<boolean, Error, FileSystem.FileSystem>,
) {
  if (verify && !(yield* verify)) return
  yield* signalAndWait(pid, timing, verify)
})

const signalAndWait = Effect.fnUntraced(function* (
  pid: number,
  timing: EnsureTiming,
  verify?: Effect.Effect<boolean, Error, FileSystem.FileSystem>,
) {
  yield* signal(pid, "SIGTERM")
  const done = yield* stopped(pid).pipe(Effect.retry(poll(timing)), Effect.option)
  // The registration can disappear or change hands before this process exits. Only the PID we
  // signalled can tell us whether it has stopped, so escalate based on that process.
  if (Option.isNone(done)) {
    if (verify && !(yield* verify)) return
    yield* signal(pid, "SIGKILL")
    yield* stopped(pid).pipe(Effect.retry(poll(timing)))
  }
})

/** Effect-based local service lifecycle operations. */
export const Service = {
  discover,
  discoverVerified,
  verifyReady,
  incumbent,
  ensure,
  restart,
  stop,
  stopOwn,
  stopForReplacement,
  retire,
  headers,
  Info,
}
