import { Brand } from "@opencode/util/brand"
import { LocalInteraction } from "@opencode/util/local-interaction"
import { NodeServices } from "@effect/platform-node"
import type { Jolli } from "@opencode/schema/jolli"
import { Service, type Endpoint, type EnsureOptions, type RestartOptions } from "@opencode/client/effect/service"
import { ClientError, isUnauthorizedError, OpenCode, type OpenCodeClient } from "@opencode/client/promise"
import { OPENCODE_VERSION } from "../version"
import { Effect, Option, Redacted } from "effect"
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
  /** Send the caller's filtered environment to an independently running local service. */
  readonly forwardSessionEnvironment: boolean
  /** A private server started for this command alone. */
  readonly standalone?: boolean
  readonly interactivePrompt?: OpenCodeClient["session"]["prompt"]
  readonly interactiveCommand?: OpenCodeClient["session"]["command"]
  readonly interactivePermissionReply?: OpenCodeClient["permission"]["reply"]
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
  const resolved = yield* target(args)
  if (ManagedLauncher.requested()) yield* ManagedLauncher.check(resolved.endpoint)
  return resolved
})

const target = Effect.fnUntraced(function* (args: Args) {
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
    if (health.version !== OPENCODE_VERSION)
      process.stderr.write(
        `Warning: Server at ${endpoint.url} has version ${health.version}; this client is ${OPENCODE_VERSION}. Continuing anyway.\n`,
      )
    return {
      endpoint,
      service: undefined,
      forwardSessionEnvironment: false,
      interactivePrompt: undefined,
      interactiveCommand: undefined,
      interactivePermissionReply: undefined,
      interactiveFormReply: undefined,
      interactiveCourseTask: undefined,
    } satisfies Resolved
  }
  if (standalone || (yield* ServiceConfig.read()).disabled === true) {
    return yield* startStandalone(args.interactive)
  }

  const mismatch = args.mismatch ?? "ignore"
  const checkVersion = mismatch !== "ignore"
  if (args.autostart === false) {
    const local = yield* ServiceConfig.discoverOneOff(checkVersion)
    if (!local) return yield* startStandalone(args.interactive)
    const service = local.current
      ? managedService(yield* ServiceConfig.options({ checkVersion, file: local.options.file }))
      : undefined
    return {
      endpoint: local.endpoint,
      service,
      forwardSessionEnvironment: true,
      ...managedInteraction(local.endpoint, local.options, args.interactive),
    } satisfies Resolved
  }
  const options = yield* ServiceConfig.options({ checkVersion })
  const endpoint = yield* resolveManaged({ ...options, onStart: args.onStart }, mismatch)
  return {
    endpoint,
    service: managedService(options),
    forwardSessionEnvironment: true,
    ...managedInteraction(endpoint, options, args.interactive),
  } satisfies Resolved
})

function managedInteraction(endpoint: Endpoint, options: EnsureOptions, interactive?: boolean) {
  const send = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.origin !== new URL(endpoint.url).origin || init?.method !== "POST" || typeof init.body !== "string")
      throw new Error("Unexpected request on the local interactive transport")
    // JOLLI: reconnection and the private transport keep the same compatibility requirement as initial discovery.
    const current = await Effect.runPromise(Service.discover(options).pipe(Effect.provide(NodeServices.layer)))
    const authorization = current && Service.headers(current)?.authorization
    if (!current || !authorization || new URL(current.url).origin !== url.origin)
      throw new Error("Local interactive service unavailable")
    return LocalInteraction.response(
      await LocalInteraction.sendOrFallback({
        endpoint: current,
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
    interactiveFormReply: client?.session.form.reply,
    interactiveCourseTask: client
      ? (input: Parameters<NonNullable<Resolved["interactiveCourseTask"]>>[0]) =>
          client.rpc.call({ ...input, rpcID: "jolli.course-task" })
      : undefined,
  }
}

const startStandalone = Effect.fnUntraced(function* (interactive?: boolean) {
  yield* ServiceConfig.assertStandaloneDatabase()
  const {
    interactivePrompt,
    interactiveCommand,
    interactivePermissionReply,
    interactiveFormReply,
    interactiveCourseTask,
    ...endpoint
  } = yield* start({
    interactive,
  })
  return {
    endpoint,
    interactivePrompt,
    interactiveCommand,
    interactivePermissionReply,
    interactiveFormReply,
    interactiveCourseTask,
    standalone: true,
    service: undefined,
    forwardSessionEnvironment: false,
  } satisfies Resolved
})

function managedService(options: EnsureOptions) {
  // A replacement or reconnected service is checked again: it may not be the service that passed before.
  const verify = (endpoint: Endpoint) =>
    ManagedLauncher.requested() ? ManagedLauncher.check(endpoint).pipe(Effect.as(endpoint)) : Effect.succeed(endpoint)
  return {
    reconnect: () => Service.ensure({ ...options, reconnect: true }).pipe(Effect.flatMap(verify)),
    restart: (input: Pick<RestartOptions, "onReuse"> = {}) =>
      Service.restart({ ...options, ...input, pty: "handoff" }).pipe(Effect.flatMap(verify), Effect.asVoid),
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
  if (mismatch === "replace") {
    // JOLLI: a managed launcher may replace an outdated managed service, never a running unmanaged one. A ready one is
    // named here; `ensure` refuses any other unmanaged registration, starting or not.
    const existing = ManagedLauncher.requested()
      ? yield* Service.discover({ ...options, version: undefined })
      : undefined
    if (existing) yield* ManagedLauncher.check(existing)
    return yield* Service.ensure(options)
  }
  if (mismatch === "ignore") return yield* Service.ensure({ ...options, version: undefined })

  const compatible = yield* Service.discover(options)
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
