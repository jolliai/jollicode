import { Brand } from "@opencode/util/brand"
import { LocalInteraction } from "@opencode/util/local-interaction"
import { noTimeoutFetch } from "@opencode/util/no-timeout-fetch"
import { NodeFileSystem } from "@effect/platform-node"
import type { Jolli } from "@opencode/schema/jolli"
import { Service, type Endpoint, type EnsureOptions, type RestartOptions } from "@opencode/client/effect/service"
import { ClientError, isUnauthorizedError, OpenCode, type OpenCodeClient } from "@opencode/client/promise"
import { OPENCODE_VERSION } from "../version"
import { Effect, type FileSystem, Option, Redacted, Schedule } from "effect"
import { Server, Standalone } from "../commands/commands"
import { Env } from "../env"
import { ManagedLauncher } from "./managed-launcher"
import { ServiceConfig } from "./service-config"
import { start } from "./standalone"
import { errorMessage } from "../util/error"

export type Args = {
  readonly server?: string
  readonly standalone?: boolean
  readonly mismatch?: "replace" | "ignore" | "error"
  /** Start the background service when none is running. When false, use a standalone server instead. */
  readonly autostart?: boolean
  readonly onStart?: EnsureOptions["onStart"]
  readonly interactive?: boolean
}

export type Resolved = {
  readonly endpoint: Endpoint
  readonly service?: ReturnType<typeof managedService>
  /** An explicit managed target can be re-verified but has no local service lifecycle. */
  readonly remoteStream?: ReturnType<typeof streamConnection>
  /** Send the caller's filtered environment to an independently running local service. */
  readonly forwardSessionEnvironment: boolean
  /** A private server started for this command alone. */
  readonly standalone?: boolean
  readonly interactivePrompt?: OpenCodeClient["session"]["prompt"]
  readonly interactiveCommand?: OpenCodeClient["session"]["command"]
  readonly interactivePermissionReply?: OpenCodeClient["permission"]["reply"]
  readonly interactiveTrust?: OpenCodeClient["experimental"]["projectTrust"]["decide"]
  readonly interactiveFormReply?: OpenCodeClient["session"]["form"]["reply"]
  readonly interactiveCourseTask?: (
    input: Omit<Parameters<OpenCodeClient["rpc"]["call"]>[0], "rpcID" | "method"> & { method: Jolli.CourseTaskMethod },
  ) => ReturnType<OpenCodeClient["rpc"]["call"]>
}

/**
 * Resolves the target service. A managed launcher then confirms the service's frozen policy before the caller creates
 * a project Location, loads extensions or sends any course request.
 */
export const resolve = Effect.fn("cli.server-connection.resolve")(function* (args: Args = {}) {
  const managed = ManagedLauncher.requested()
  const serverFlag = yield* Effect.serviceOption(Server).pipe(Effect.map(Option.flatten))
  const standaloneFlag = yield* Effect.serviceOption(Standalone)
  const server = args.server ?? Option.getOrUndefined(serverFlag)
  const standalone = args.standalone ?? Option.getOrElse(standaloneFlag, () => false)
  if (server !== undefined && standalone)
    return yield* Effect.fail(new Error("--server and --standalone cannot be combined"))
  if (server !== undefined) {
    const password = yield* Env.password()
    const endpoint = {
      url: server,
      auth: password
        ? { type: "basic" as const, username: Brand.authUsername, password: Redacted.value(password) }
        : undefined,
    } satisfies Endpoint
    const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
    const health = yield* Effect.tryPromise({
      try: () => client.server.info({ signal: AbortSignal.timeout(5_000) }),
      catch: (cause) => connectError(endpoint, cause),
    })
    if (managed) yield* ManagedLauncher.check(endpoint)
    if (health.version !== OPENCODE_VERSION)
      process.stderr.write(
        `Warning: Server at ${endpoint.url} has version ${health.version}; this client is ${OPENCODE_VERSION}. Continuing anyway.\n`,
      )
    return {
      endpoint,
      service: undefined,
      remoteStream: managed ? streamConnection(endpoint) : undefined,
      forwardSessionEnvironment: false,
      interactivePrompt: undefined,
      interactiveCommand: undefined,
      interactivePermissionReply: undefined,
      interactiveTrust: undefined,
      interactiveFormReply: undefined,
      interactiveCourseTask: undefined,
    } satisfies Resolved
  }
  if (standalone || (yield* ServiceConfig.read()).disabled === true) {
    return yield* startStandalone(managed, args.interactive)
  }

  const mismatch = args.mismatch ?? "ignore"
  const checkVersion = mismatch !== "ignore"
  if (args.autostart === false) {
    const local = yield* ServiceConfig.discoverOneOff(checkVersion)
    if (!local) return yield* startStandalone(managed, args.interactive)
    const service = local.current
      ? managedService(local.endpoint, yield* ServiceConfig.options({ checkVersion, file: local.options.file }))
      : undefined
    return {
      endpoint: local.endpoint,
      service,
      forwardSessionEnvironment: true,
      ...managedInteraction(local.endpoint, local.options, managed, args.interactive),
    } satisfies Resolved
  }
  const options = yield* ServiceConfig.options({ checkVersion })
  const endpoint = yield* resolveManaged({ ...options, onStart: args.onStart }, mismatch)
  return {
    endpoint,
    service: managedService(endpoint, options),
    forwardSessionEnvironment: true,
    ...managedInteraction(endpoint, options, managed, args.interactive),
  } satisfies Resolved
})

function managedInteraction(endpoint: Endpoint, options: EnsureOptions, managed: boolean, interactive?: boolean) {
  const send = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.origin !== new URL(endpoint.url).origin || init?.method !== "POST" || typeof init.body !== "string")
      throw new Error("Unexpected request on the local interactive transport")
    // The private channel can change owners independently of the event stream.
    const run = <A>(effect: Effect.Effect<A, Error, FileSystem.FileSystem>) =>
      Effect.runPromise(effect.pipe(Effect.provide(NodeFileSystem.layer)), { signal: init.signal ?? undefined })
    const verified = managed
      ? await run(
          Service.discoverVerified(options, (candidate) =>
            new URL(candidate.url).origin === url.origin
              ? ManagedLauncher.check(candidate)
              : Effect.fail(new Error("Local interactive service unavailable")),
          ),
        )
      : undefined
    const current = managed ? verified?.endpoint : await run(Service.discover(options))
    const authorization = current && Service.headers(current)?.authorization
    if (!current || !authorization || new URL(current.url).origin !== url.origin)
      throw new Error("Local interactive service unavailable")
    return LocalInteraction.response(
      await LocalInteraction.sendOrFallback({
        endpoint: current,
        // Opening the private channel can outlive its owner. Bind the HTTP retry to the same registration.
        beforeFallback: verified
          ? () => run(Service.verifyReady(options.file, verified, ManagedLauncher.check))
          : undefined,
        origin: url.origin,
        target: url.pathname + url.search,
        body: init.body,
        authorization,
        ...(init.signal ? { signal: init.signal } : {}),
      }),
    )
  }
  const client =
    interactive && LocalInteraction.available(endpoint)
      ? OpenCode.make({
          baseUrl: endpoint.url,
          fetch: Object.assign(send, { preconnect: fetch.preconnect }),
        })
      : undefined
  return {
    interactivePrompt: client?.session.prompt,
    interactiveCommand: client?.session.command,
    interactivePermissionReply: client?.permission.reply,
    interactiveTrust: client?.experimental.projectTrust.decide,
    interactiveFormReply: client?.session.form.reply,
    interactiveCourseTask: client
      ? (input: Parameters<NonNullable<Resolved["interactiveCourseTask"]>>[0]) =>
          client.rpc.call({ ...input, rpcID: "jolli.course-task" })
      : undefined,
  }
}

const startStandalone = Effect.fnUntraced(function* (managed: boolean, interactive?: boolean) {
  yield* ServiceConfig.assertStandaloneDatabase()
  const {
    interactivePrompt,
    interactiveCommand,
    interactivePermissionReply,
    interactiveTrust,
    interactiveFormReply,
    interactiveCourseTask,
    ...endpoint
  } = yield* start({
    interactive,
  })
  if (managed) yield* ManagedLauncher.check(endpoint)
  return {
    endpoint,
    interactivePrompt,
    interactiveCommand,
    interactivePermissionReply,
    interactiveTrust,
    interactiveFormReply,
    interactiveCourseTask,
    standalone: true,
    service: undefined,
    forwardSessionEnvironment: false,
  } satisfies Resolved
})

/** Bind both terminal clients to the same verified stream. Only a local owner can be restarted. */
export function stream(server: Resolved, run: ReturnType<typeof Effect.runPromiseWith<FileSystem.FileSystem>>) {
  const service = server.service
  const connection = service ?? server.remoteStream
  if (!connection) return
  return {
    fetch: connection.fetch,
    onStreamChange: connection.onStreamChange,
    reconnect: (signal: AbortSignal) => run(connection.reconnectStream(), { signal }),
    restart: service ? (input?: Pick<RestartOptions, "onReuse">) => run(service.restart(input)) : undefined,
  }
}

function settledOrAborted(settled: Promise<void>, signal: AbortSignal | undefined) {
  if (!signal) return settled
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<void>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener("abort", abort, { once: true })
    settled.then(() => {
      signal.removeEventListener("abort", abort)
      resolve()
    })
  })
}

function sameEndpoint(a: Endpoint, b: Endpoint) {
  return a.url === b.url && Service.headers(a)?.authorization === Service.headers(b)?.authorization
}

function managedService(initial: Endpoint, options: EnsureOptions) {
  return {
    ...streamConnection(initial, options),
    restart: (input: Pick<RestartOptions, "onReuse"> = {}) =>
      Service.restart({ ...options, ...input, pty: "handoff" }).pipe(Effect.asVoid),
  }
}

function streamConnection(initial: Endpoint, options?: EnsureOptions) {
  const managed = options === undefined || options.managed
  // A disconnected TUI still holds an SDK for operations like Mini's /new. Suspend its
  // requests until policy verification succeeds, even when the address hasn't changed.
  let current: Endpoint | undefined = initial
  let detached = false
  // Settles when the running reconnection does, after `current` names its verified owner.
  let reconnecting: Promise<void> | undefined
  const send = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    // A request made while a reconnection verifies the service waits for it rather than failing: a stalled event
    // stream reconnects to a healthy service. It fails only once that reconnection has failed.
    if (reconnecting) await settledOrAborted(reconnecting, init?.signal ?? undefined)
    const owner = current
    if (!owner || new URL(input instanceof Request ? input.url : input).origin !== new URL(owner.url).origin)
      throw new Error("Waiting for a verified managed service")
    // Before Mini subscribes and after /new closes its stream, no disconnect callback
    // can detect an owner change. Verify each request until a stream is ready.
    if (detached) {
      const check = options
        ? Service.discoverVerified(options, ManagedLauncher.check).pipe(
            Effect.flatMap((found) =>
              found && sameEndpoint(found.endpoint, owner)
                ? Effect.void
                : Effect.fail(new Error("Local service changed while the event stream was closed")),
            ),
          )
        : ManagedLauncher.check(owner)
      await Effect.runPromise(check.pipe(Effect.provide(NodeFileSystem.layer)), { signal: init?.signal ?? undefined })
      // A reconnection that verified the same address and credentials meanwhile swaps in an equal endpoint.
      if (!current || !sameEndpoint(current, owner)) throw new Error("Waiting for a verified managed service")
    }
    return noTimeoutFetch(input, init)
  }
  const reconnect = Effect.fnUntraced(function* () {
    current = undefined
    const settled = Promise.withResolvers<void>()
    reconnecting = settled.promise
    const verified: Effect.Effect<Endpoint, Error, FileSystem.FileSystem> = options
      ? Service.ensure({ ...options, reconnect: true })
      : ManagedLauncher.check(initial).pipe(Effect.as(initial))
    return yield* verified.pipe(
      Effect.tap((endpoint) =>
        Effect.sync(() => {
          current = endpoint
        }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          if (reconnecting === settled.promise) reconnecting = undefined
          settled.resolve()
        }),
      ),
    )
  })
  return {
    fetch: managed ? Object.assign(send, { preconnect: fetch.preconnect }) : undefined,
    onStreamChange: managed
      ? (active: boolean) => {
          detached = !active
        }
      : undefined,
    reconnect,
    // Both TUI event loops fall back to their previous API on a rejected resolution.
    // A managed stream must wait for a verified owner or cancellation instead.
    reconnectStream: () =>
      managed
        ? reconnect().pipe(
            Effect.tapError((error) => Effect.logDebug("Managed service resolution failed", error)),
            Effect.retry({ schedule: Schedule.spaced("1 second") }),
          )
        : reconnect(),
  }
}

export const shutdownPersistentPty = Effect.fn("cli.server-connection.shutdown-persistent-pty")(function* (
  options: EnsureOptions,
) {
  const endpoint = yield* Service.discover({ ...options, version: undefined })
  if (!endpoint) return
  const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
  yield* Effect.tryPromise(() => client.experimental.persistentPty.shutdown())
})

const resolveManaged = Effect.fnUntraced(function* (options: EnsureOptions, mismatch: NonNullable<Args["mismatch"]>) {
  if (mismatch === "replace") return yield* Service.ensure(options)
  if (mismatch === "ignore") return yield* Service.ensure({ ...options, version: undefined })

  const compatible = yield* options.managed
    ? Service.discoverVerified(options, ManagedLauncher.check).pipe(Effect.map((service) => service?.endpoint))
    : Service.discover(options)
  if (compatible !== undefined) return compatible
  const existing = yield* Service.discover({ ...options, version: undefined })
  if (existing !== undefined)
    return yield* Effect.fail(new Error("Background server version does not match this client"))
  return yield* Service.ensure(options)
})

function connectError(endpoint: Endpoint, cause: unknown) {
  if (isUnauthorizedError(cause)) {
    return new Error(
      endpoint.auth === undefined
        ? `Server at ${endpoint.url} requires a password; set ${Brand.envPrefix}PASSWORD`
        : `Server at ${endpoint.url} rejected the password`,
      { cause },
    )
  }
  if (cause instanceof ClientError && cause.reason === "Transport")
    return new Error(`Could not reach server at ${endpoint.url}: ${errorMessage(cause.cause ?? cause)}`, { cause })
  return new Error(
    `Server at ${endpoint.url} did not provide a compatible V2 health response: ${errorMessage(cause)}`,
    { cause },
  )
}

export * as ServerConnection from "./server-connection"
