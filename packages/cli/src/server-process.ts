export * as ServerProcess from "./server-process"

import { Brand } from "@opencode/util/brand"
import { BrandEnv } from "@opencode/util/brand-env"
import { allowsDeveloperOverrides, sharesDefaultDatabase } from "@opencode/util/channel"
import { ServiceVersion } from "@opencode/util/service-version"
import { NodeServices } from "@effect/platform-node"
import {
  Service,
  ServiceContenderEnv,
  ServiceReconnectEnv,
  ServiceReplacementEnv,
  ServiceStopIntent,
} from "@opencode/client/effect/service"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { GatewayPin } from "@opencode/util/gateway-pin"
import { WindowsInteraction } from "@opencode/util/windows-interaction"
import { JOLLICODE_GATEWAY_PIN, OPENCODE_ARTIFACT, OPENCODE_CHANNEL, OPENCODE_VERSION } from "./version"
import { AppProcess } from "@opencode/util/process"
import { randomBytes, randomUUID } from "node:crypto"
import { Effect, FileSystem, Option, Redacted, Schema } from "effect"
import { PersistentPty } from "@opencode/schema/persistent-pty"
import { HttpServer } from "effect/http"
import { NetAddress } from "effect/net"
import { Env } from "./env"
import { PortOwner } from "./services/port-owner"
import { ServiceConfig } from "./services/service-config"
import { ManagedLauncher } from "./services/managed-launcher"
import { RetainedImage } from "./services/retained-image"
import { ServiceRegistration } from "./services/service-registration"
import { RemoteTunnel } from "./services/remote-tunnel"
import { WebUi } from "./services/web-ui"
import { databasePath } from "./database-path"
import { interactiveEnv } from "./services/standalone"

export type Mode = "default" | "service" | "stdio"

export type Options = {
  readonly mode: Mode
  readonly trustFingerprint?: string
  readonly hostname?: string
  readonly port?: number
  readonly cors?: readonly string[]
  /** JOLLI: a Desktop build's gateway pin, passed only by Desktop when it starts the background service. */
  readonly gatewayURL?: string
}

// The process effect lives until server shutdown; tracing it would parent every request to one process-lifetime trace.
export const run = Effect.fnUntraced(function* (options: Options) {
  return yield* processEffect(options).pipe(
    Effect.provide(
      LayerNode.compile(LayerNode.group([Global.node, AppProcess.node]), {
        replacements: [
          Global.node.replace(
            Global.layerWith(BrandEnv.get("CONFIG_DIR") ? { config: BrandEnv.get("CONFIG_DIR") } : {}),
          ),
        ],
      }),
    ),
    Effect.provide(NodeServices.layer),
  )
})

const processEffect = Effect.fnUntraced(function* (options: Options) {
  // JOLLI: a managed launcher marks the service it starts. Read before the saved service environment is applied, and
  // frozen in the startup options: nothing after startup can turn it off.
  // The gateway pin arrives only as Desktop's startup argument. Drop any inherited variable so no later reader sees one.
  for (const key of ["JOLLICODE_GATEWAY_URL", "OPENCODE_GATEWAY_URL"]) delete process.env[key]
  const jolli = jolliOptions({
    mode: options.mode,
    managed: ManagedLauncher.requested(),
    gatewayURL: options.gatewayURL,
    builtPin: JOLLICODE_GATEWAY_PIN,
    release: !allowsDeveloperOverrides(OPENCODE_CHANNEL),
  })
  if (jolli instanceof Error) return yield* Effect.fail(jolli)
  // Only a managed service or a server outside service mode is left: an empty or invalid pin already failed.
  if (options.gatewayURL !== undefined && jolli.gatewayURL === undefined)
    yield* Effect.logWarning(
      jolli.managed
        ? "Ignoring the Jolli gateway pin in a managed service"
        : "Ignoring the Jolli gateway pin outside a Desktop background service",
    )
  // The initiator gets the capability over the private readiness pipe, independently of HTTP credentials.
  const interactive =
    options.mode === "stdio" &&
    process.env[interactiveEnv] === "1" &&
    !process.stdin.isTTY &&
    !process.stdout.isTTY &&
    (options.hostname === undefined || options.hostname === "127.0.0.1")
  delete process.env[interactiveEnv]
  const interactiveKey = interactive ? randomBytes(32).toString("base64url") : undefined
  const inherited = process.env.OPENCODE_PTY_HANDOFF
  delete process.env.OPENCODE_PTY_HANDOFF
  const replacement = process.env[ServiceReplacementEnv]
  delete process.env[ServiceReplacementEnv]
  const reconnect = process.env[ServiceReconnectEnv] === "1"
  delete process.env[ServiceReconnectEnv]
  const contender = process.env[ServiceContenderEnv] === "1"
  delete process.env[ServiceContenderEnv]
  const handoff =
    inherited === undefined
      ? undefined
      : yield* Schema.decodeUnknownEffect(Schema.fromJsonString(PersistentPty.Handoff))(inherited).pipe(
          Effect.catch(() =>
            Effect.logWarning("Ignoring invalid PTY restart handoff; persistent terminals will start fresh").pipe(
              Effect.as(undefined),
            ),
          ),
        )
  const global = yield* Global.Service
  if (options.trustFingerprint === "")
    yield* Effect.logWarning("--trust-fingerprint is empty, so it approves nothing. Check the variable that sets it.")
  const projectApproval = options.trustFingerprint
    ? { directory: process.cwd(), fingerprint: options.trustFingerprint }
    : undefined
  // A sandbox may deny $HOME; the service then keeps the cwd it was launched from.
  if (options.mode === "service")
    yield* Effect.try(() => process.chdir(global.home)).pipe(
      Effect.catch((cause) => Effect.logWarning("failed to change service directory to home", { cause })),
    )
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const foreground = options.mode === "default"
      const registrationFile = options.mode === "service" ? yield* ServiceConfig.registrationFile() : undefined
      if (registrationFile !== undefined)
        yield* Effect.tryPromise(() =>
          reconnect ? ServiceStopIntent.check(registrationFile) : ServiceStopIntent.clear(registrationFile),
        )
      const instanceID = randomUUID()
      const pending =
        registrationFile && replacement
          ? yield* ServiceRegistration.reserve(
              registrationFile,
              instanceID,
              replacement,
              jolli.gatewayURL !== undefined,
              jolli.managed === true,
            )
          : undefined
      if (registrationFile && replacement && !pending) return
      // JOLLI: a migrated prod owner may use its old hashed port; do not open its DB merely because the port differs.
      const registered =
        registrationFile === undefined || replacement !== undefined
          ? undefined
          : yield* Service.incumbent({ file: registrationFile })
      if (registered !== undefined) return yield* acknowledgeIncumbent(registered, contender)
      const socketDirectory =
        registrationFile !== undefined && process.platform !== "win32"
          ? yield* Effect.flatMap(FileSystem.FileSystem, (fs) =>
              fs
                .makeTempDirectoryScoped({ prefix: "opencode-ix-" })
                .pipe(Effect.option, Effect.map(Option.getOrUndefined)),
            )
          : undefined
      const socketPath = socketDirectory ? `${socketDirectory}/interactive.sock` : undefined
      const interactionSocket = socketPath && Buffer.byteLength(socketPath) < 104 ? socketPath : undefined
      const config = options.mode === "service" ? yield* ServiceConfig.read() : {}
      const hostname = options.hostname ?? config.hostname ?? "127.0.0.1"
      const port = options.port ?? config.port ?? (options.mode === "service" ? ServiceConfig.defaultPort() : undefined)
      const findIncumbent =
        registrationFile !== undefined && port !== undefined
          ? Service.incumbent({ file: registrationFile, url: serviceURL(hostname, port) })
          : undefined
      const listening = findIncumbent === undefined ? undefined : yield* findIncumbent
      if (listening !== undefined) return yield* acknowledgeIncumbent(listening, contender)
      const interactionWindows =
        registrationFile !== undefined && process.platform === "win32"
          ? yield* Effect.tryPromise(() => WindowsInteraction.create()).pipe(
              Effect.catch(() =>
                Effect.logWarning(
                  "Windows user protection unavailable (PowerShell could not load DPAPI, for example under Constrained Language Mode); local confirmation is disabled until the service restarts",
                ).pipe(Effect.as(undefined)),
              ),
            )
          : undefined
      // Desktop can launch the service directly without injecting its saved environment.
      Object.assign(process.env, ServiceConfig.processEnv(config.env))
      // Keep a package-manager or curl install replaceable while the service runs; Desktop updates its own copy.
      if (options.mode === "service" && process.platform === "win32" && RetainedImage.installed(global.home))
        yield* RetainedImage.retain(global.cache, "service")
      const { start, DatabaseOwnerError } = yield* Effect.promise(() => import("@opencode/server/process"))
      const environmentPassword = options.mode === "service" ? undefined : yield* Env.password()
      // Keep the lease credential out of the environment inherited by tools.
      if (options.mode === "stdio") {
        for (const key of BrandEnv.passwordKeys) delete process.env[key]
      }
      const configuredPassword = environmentPassword && Redacted.value(environmentPassword)
      const password =
        options.mode === "service"
          ? config.password || randomBytes(32).toString("base64url")
          : (configuredPassword ?? randomBytes(32).toString("base64url"))
      const transform = yield* WebUi.handler()
      const remote = { urls: [] as ReadonlyArray<string> }
      const configContent = BrandEnv.getEntry("CONFIG_CONTENT")
      const open = start(
        {
          app: {
            name: BrandEnv.get("CLIENT") ?? OPENCODE_ARTIFACT,
            version: OPENCODE_VERSION,
            channel: OPENCODE_CHANNEL,
          },
          // JOLLI: only the original local/dev channels permit overrides, including when building on a branch.
          experimental: { jolli },
          hostname,
          port,
          cors: options.cors ?? config.cors,
          password,
          interactivePrompt: interactiveKey === undefined ? undefined : Redacted.make(interactiveKey),
          interactionSocket,
          interactionWindowsKey: interactionWindows?.key,
          pty: { handoff },
          simulation: truthy(BrandEnv.get("SIMULATE")),
          database: {
            path: databasePath(global.data),
          },
          databaseOwner: options.mode !== "stdio",
          models: {
            url: BrandEnv.get("MODELS_URL"),
            file: BrandEnv.get("MODELS_PATH"),
            fetch: !truthy(BrandEnv.get("DISABLE_MODELS_FETCH")),
          },
          config: {
            directory: BrandEnv.get("CONFIG_DIR"),
            projectApproval,
            project: !truthy(BrandEnv.get(["CONFIG_PROJECT_DISABLE", "DISABLE_PROJECT_CONFIG"])),
            // Config reads .claude only for skills; CLAUDE.md is gated under instructions.
            claude: !(
              truthy(BrandEnv.get("DISABLE_CLAUDE_CODE")) || truthy(BrandEnv.get("DISABLE_CLAUDE_CODE_SKILLS"))
            ),
            file: BrandEnv.get("CONFIG"),
            content: configContent?.value,
            contentSource: configContent?.key,
          },
          instructions: {
            claude: !(
              truthy(BrandEnv.get("DISABLE_CLAUDE_CODE")) || truthy(BrandEnv.get("DISABLE_CLAUDE_CODE_PROMPT"))
            ),
          },
          windows: {
            gitbash: BrandEnv.get("GIT_BASH_PATH"),
          },
          fs: {
            filewatcher: !truthy(BrandEnv.get(["FILEWATCHER_DISABLE", "DISABLE_FILEWATCHER"])),
            fff:
              BrandEnv.get("DISABLE_FFF") === undefined
                ? process.platform !== "win32"
                : !truthy(BrandEnv.get("DISABLE_FFF")),
          },
        },
        registrationFile === undefined
          ? undefined
          : {
              onListen: (address, shutdown, interactionPort, ownedDatabase) =>
                Effect.gen(function* () {
                  if (!config.password) yield* ServiceConfig.password(password)
                  // An automatic contender can already be booting when Desktop publishes the stop intent.
                  if (reconnect) yield* Effect.tryPromise(() => ServiceStopIntent.check(registrationFile))
                  const unregister = yield* ServiceRegistration.register({
                    address,
                    password,
                    id: instanceID,
                    file: registrationFile,
                    databasePath: ownedDatabase,
                    interactionSocket,
                    interactionWindows:
                      interactionWindows && interactionPort
                        ? { port: interactionPort, sealedKey: interactionWindows.sealedKey }
                        : undefined,
                    managed: jolli.managed,
                    gatewayPinned: jolli.gatewayURL !== undefined,
                    shutdown,
                  })
                  if (pending) yield* pending.close
                  return unregister
                }),
            },
        transform,
        () => remote.urls,
      )
      const launch =
        registrationFile !== undefined && sharesDefaultDatabase(OPENCODE_CHANNEL)
          ? ServiceConfig.assertLegacyStopped().pipe(Effect.andThen(open))
          : open
      const server = yield* launch.pipe(
        Effect.catch((error) => {
          if (findIncumbent === undefined || (!addressInUse(error) && !(error instanceof DatabaseOwnerError)))
            return Effect.fail(error)
          return Effect.gen(function* () {
            // JOLLI: a concurrent starter can lose the DB lease just before its winner registers at another port.
            const incumbent =
              error instanceof DatabaseOwnerError && registrationFile !== undefined
                ? Service.incumbent({ file: registrationFile })
                : findIncumbent
            const deadline = Date.now() + 15_000
            while (Date.now() < deadline) {
              const found = yield* incumbent.pipe(Effect.timeoutOption(deadline - Date.now()))
              if (Option.isSome(found) && found.value !== undefined) {
                yield* acknowledgeIncumbent(found.value, contender)
                return
              }
              yield* Effect.sleep("100 millis")
              if (Date.now() >= deadline) break
              // Failed binds close their scope; a successful bind may take longer than this window to boot.
              const server = yield* launch.pipe(
                Effect.catchIf(
                  (cause) => addressInUse(cause) || cause instanceof DatabaseOwnerError,
                  () => Effect.void,
                ),
              )
              if (server !== undefined) return server
            }
            if (error instanceof DatabaseOwnerError) return yield* Effect.fail(error)
            const owner = port === undefined ? undefined : yield* PortOwner.describe(port, hostname)
            return yield* Effect.fail(
              new Error(
                `Managed service port ${port} on ${hostname} is already in use by ${owner ?? "another process"}. ` +
                  `Configure another port with "${Brand.bin} service set port <port>" and start the service again.`,
                { cause: error },
              ),
            )
          })
        }),
      )
      if (server === undefined) return
      if (registrationFile !== undefined && config.remote !== undefined && NetAddress.isInetAddress(server.address)) {
        const bound = NetAddress.formatIp(server.address.address)
        // A wildcard bind also listens on loopback, which is all the tunnel needs to reach.
        const target =
          bound === "0.0.0.0" || bound === "::"
            ? `127.0.0.1:${server.address.port}`
            : NetAddress.formatInet(server.address)
        yield* Effect.forkScoped(
          RemoteTunnel.run({
            route: config.remote.route,
            target,
            onURL: (url) => {
              remote.urls = url === undefined ? [] : [url]
            },
          }),
        )
      }
      const url = HttpServer.formatAddress(server.address)
      console.log(options.mode === "stdio" ? JSON.stringify({ url, interactiveKey }) : `server listening on ${url}`)
      if (foreground && !environmentPassword) console.log(`server password ${password}`)
      return yield* options.mode === "service"
        ? server.shutdown
        : options.mode === "stdio"
          ? waitForStdinClose()
          : Effect.never
    }).pipe(Effect.annotateLogs({ role: "server" })),
  )
})

function acknowledgeIncumbent(found: { state: string; version?: string }, contender: boolean) {
  // Probe maps an authenticated 503 (startup, shutdown or replacement) to waiting. Let ensure
  // keep polling instead of reporting a losing contender as a failed service launch.
  if (contender || found.state === "waiting" || found.state === "stopping")
    return Effect.logInfo("Yielding to the existing background service owner", {
      state: found.state,
      version: found.version,
    })
  if (found.state === "failed")
    return Effect.fail(new Error(`Existing background service is ${found.state}; run jollicode service restart.`))
  if (
    OPENCODE_CHANNEL !== "local" &&
    (found.version === undefined || !ServiceVersion.compatible(found.version, OPENCODE_VERSION))
  )
    return Effect.fail(
      new Error(
        `Existing background service version ${found.version ?? "unknown"} cannot serve this client ${OPENCODE_VERSION}. Update the client or stop the service explicitly.`,
      ),
    )
  return Effect.logInfo(`Background service already ${found.state}`, { version: found.version })
}

function serviceURL(hostname: string, port: number) {
  return `http://${hostname.includes(":") ? `[${hostname}]` : hostname}:${port}`
}

/**
 * JOLLI: the Jolli startup options a service freezes. A managed launcher's `JOLLICODE_MANAGED_CLI` marks the service
 * managed (read before the saved service environment applies, so nothing later turns it off). Only a background
 * service Desktop starts takes a gateway pin, from its own build; a managed service ignores it, and an invalid pin
 * stops startup instead of silently sending the student's credential elsewhere.
 */
export function jolliOptions(input: {
  readonly mode: Mode
  readonly managed: boolean
  readonly release: boolean
  readonly gatewayURL?: string
  /** The pin this executable was built with. */
  readonly builtPin?: string
}) {
  const pinned = input.managed || input.mode !== "service" ? undefined : input.gatewayURL
  const gatewayURL = GatewayPin.strict(pinned, "The Jolli gateway pin")
  if (gatewayURL instanceof Error) return gatewayURL
  // Anyone can start `serve --service`; only the pin compiled into this executable may point it elsewhere.
  if (gatewayURL !== undefined && gatewayURL !== GatewayPin.parse(input.builtPin))
    return new Error("This Jolli Code CLI was not built with that Jolli gateway pin")
  return {
    mode: "cli" as const,
    release: input.release,
    ...(input.managed ? { managed: true } : {}),
    ...(gatewayURL ? { gatewayURL } : {}),
  }
}

function truthy(value?: string) {
  return value === "1" || value?.toLowerCase() === "true"
}

function addressInUse(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  if ("code" in error && error.code === "EADDRINUSE") return true
  return "cause" in error && addressInUse(error.cause)
}

function waitForStdinClose() {
  return Effect.callback<void>((resume) => {
    const close = () => resume(Effect.void)
    process.stdin.once("end", close)
    process.stdin.once("close", close)
    process.stdin.resume()
    if (process.stdin.readableEnded || process.stdin.destroyed) close()
    return Effect.sync(() => {
      process.stdin.off("end", close)
      process.stdin.off("close", close)
      process.stdin.pause()
    })
  })
}
