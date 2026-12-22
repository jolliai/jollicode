import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import type {
  Hooks,
  PluginInput,
  Plugin as PluginInstance,
  PluginModule,
  WorkspaceAdapter as PluginWorkspaceAdapter,
} from "@opencode-ai/plugin"
import { Config } from "@/config/config"
import { createOpencodeClient } from "@opencode-ai/sdk"
import { ServerAuth } from "@/server/auth"
import { CodexAuthPlugin } from "./openai/codex"
import { Session } from "@/session/session"
import { NamedError } from "@opencode-ai/core/util/error"
import { CopilotAuthPlugin } from "./github-copilot/copilot"
import { ModalPlugin } from "./modal/modal"
import { gitlabAuthPlugin as GitlabAuthPlugin } from "opencode-gitlab-auth"
import { PoeAuthPlugin } from "opencode-poe-auth"
import { CloudflareAIGatewayAuthPlugin, CloudflareWorkersAuthPlugin } from "./cloudflare"
import { AzureAuthPlugin } from "./azure"
import { DigitalOceanAuthPlugin } from "./digitalocean"
import { XaiAuthPlugin } from "./xai"
import { CerebrasPlugin } from "./cerebras"
import { JolliAuthPlugin } from "./jolli"
import { JolliCourseChatPlugin } from "./jolli-course-chat"
import { JolliAssignmentPlugin } from "./jolli-assignment"
import { SnowflakeCortexAuthPlugin } from "./snowflake-cortex"
import { Effect, Layer, Context } from "effect"
import { JolliSession } from "@opencode-ai/core/jolli/session"
import { EffectBridge } from "@/effect/bridge"
import { Git } from "@/git"
import { MCP } from "@/mcp"
import { InstanceState } from "@/effect/instance-state"
import { errorMessage } from "@/util/error"
import { PluginLoader } from "./loader"
import { parsePluginSpecifier, readPluginId, readV1Plugin, resolvePluginId } from "./shared"
import { registerAdapter } from "@/control-plane/adapters"
import type { WorkspaceAdapter } from "@/control-plane/types"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EventV2Bridge } from "@/event-v2-bridge"
import { ProjectTrustContent } from "@opencode-ai/core/project/trust-content"
import { InstanceTrust } from "@/project/instance-trust"
import { isDeepEqual } from "remeda"
import { InstallationChannel } from "@opencode-ai/core/installation/version"

type State = {
  active: () => Hooks[]
}

const projectHooks = new WeakSet<Hooks>()

/** Whether a plugin of the project returned these hooks, rather than one of the user's own. */
export function fromProject(hooks: Hooks) {
  return projectHooks.has(hooks)
}

// Hook names that follow the (input, output) => Promise<void> trigger pattern
type TriggerName = {
  [K in keyof Hooks]-?: NonNullable<Hooks[K]> extends (input: any, output: any) => Promise<void> ? K : never
}[keyof Hooks]

export interface Interface {
  readonly trigger: <
    Name extends TriggerName,
    Input = Parameters<Required<Hooks>[Name]>[0],
    Output = Parameters<Required<Hooks>[Name]>[1],
  >(
    name: Name,
    input: Input,
    output: Output,
  ) => Effect.Effect<Output>
  readonly list: () => Effect.Effect<Hooks[]>
  readonly init: () => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Plugin") {}

export function experimentalWebSocketsEnabled(input: { enabled: boolean; channel?: string }) {
  return input.enabled || ["local", "dev", "beta"].includes(input.channel ?? InstallationChannel)
}

// Built-in plugins that are directly imported (not installed from npm)
function internalPlugins(flags: RuntimeFlags.Info, bridge: EffectBridge.Shape): PluginInstance[] {
  return [
    // The only provider a Jolli Code install is allowed to connect; `enabled_providers` prunes the
    // rest, and this is what gives the survivor a way to sign in.
    //
    // ⚠ IT TAKES THE BRIDGE BECAUSE ITS CREDENTIAL IS NOT IN `auth.json`. Signing in writes the
    // shared database and every model request resolves a fresh token from it, both of which are
    // Effects — and the plugin API is Promise-shaped. `CodexAuthPlugin` below is wrapped the same
    // way for its own reasons.
    (input) => JolliAuthPlugin(input, { bridge }),
    // Hides the session-owned ids from model-facing course tool schemas, then injects them from
    // `session.metadata.jolli` immediately before the corresponding Jolliedu MCP call.
    (input) => JolliCourseChatPlugin(input, { bridge }),
    // Hands an assignment task in, and turns its assignment in, from the session the task started —
    // each only once the student approves what the gateway says it would keep.
    (input) => JolliAssignmentPlugin(input, { bridge }),
    // Temporary rollout: pre-release builds use WebSockets by default; releases require explicit opt-in.
    (input) =>
      CodexAuthPlugin(input, {
        experimentalWebSockets: experimentalWebSocketsEnabled({ enabled: flags.experimentalWebSockets }),
      }),
    CopilotAuthPlugin,
    ModalPlugin,
    GitlabAuthPlugin,
    PoeAuthPlugin,
    CloudflareWorkersAuthPlugin,
    CloudflareAIGatewayAuthPlugin,
    AzureAuthPlugin,
    DigitalOceanAuthPlugin,
    SnowflakeCortexAuthPlugin,
    XaiAuthPlugin,
    CerebrasPlugin,
  ]
}

function isServerPlugin(value: unknown): value is PluginInstance {
  return typeof value === "function"
}

function getServerPlugin(value: unknown) {
  if (isServerPlugin(value)) return value
  if (!value || typeof value !== "object" || !("server" in value)) return
  if (!isServerPlugin(value.server)) return
  return value.server
}

function getLegacyPlugins(mod: Record<string, unknown>) {
  const seen = new Set<unknown>()
  const result: PluginInstance[] = []

  for (const entry of Object.values(mod)) {
    if (seen.has(entry)) continue
    seen.add(entry)
    const plugin = getServerPlugin(entry)
    if (!plugin) throw new TypeError("Plugin export is not a function")
    result.push(plugin)
  }

  return result
}

async function applyPlugin(load: PluginLoader.Loaded, input: PluginInput, hooks: Hooks[]) {
  const plugin = readV1Plugin(load.mod, load.spec, "server", "detect")
  if (plugin) {
    await resolvePluginId(load.source, load.spec, load.target, readPluginId(plugin.id, load.spec), load.pkg)
    hooks.push(await (plugin as PluginModule).server(input, load.options))
    return
  }

  for (const server of getLegacyPlugins(load.mod)) {
    hooks.push(await server(input, load.options))
  }
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const events = yield* EventV2Bridge.Service
    const config = yield* Config.Service
    const flags = yield* RuntimeFlags.Service
    const trust = yield* InstanceTrust.Service

    const state = yield* InstanceState.make<State>(
      Effect.fn("Plugin.state")(function* (ctx) {
        const hooks: Hooks[] = []
        const bridge = yield* EffectBridge.make()

        function publishPluginError(message: string) {
          bridge.fork(events.publish(Session.Event.Error, { error: new NamedError.Unknown({ message }).toObject() }))
        }

        const { Server } = yield* Effect.promise(() => import("../server/server"))

        const serverUrl = Server.url
        const client = createOpencodeClient({
          baseUrl: serverUrl?.toString() ?? "http://localhost:4096",
          directory: ctx.directory,
          headers: ServerAuth.headers(),
          ...(serverUrl ? {} : { fetch: async (...args) => Server.Default().app.fetch(...args) }),
        })
        const input: PluginInput = {
          client,
          project: ctx.project,
          worktree: ctx.worktree,
          directory: ctx.directory,
          experimental_workspace: {
            register(type: string, adapter: PluginWorkspaceAdapter) {
              registerAdapter(ctx.project.id, type, adapter as WorkspaceAdapter)
            },
          },
          get serverUrl(): URL {
            return Server.url ?? new URL("http://localhost:4096")
          },
          // @ts-expect-error
          $: typeof Bun === "undefined" ? undefined : Bun.$,
        }

        for (const plugin of flags.disableDefaultPlugins ? [] : internalPlugins(flags, bridge)) {
          const init = yield* Effect.tryPromise({
            try: () => plugin(input),
            catch: errorMessage,
          }).pipe(
            Effect.tapError((error) => Effect.logError("failed to load internal plugin", { name: plugin.name, error })),
            Effect.option,
          )
          if (init._tag === "Some") hooks.push(init.value)
        }

        if (!flags.pure && (yield* config.get()).plugin_origins?.length) yield* config.waitForDependencies()
        // Waiting takes time, so the check comes last. After it `get` leaves out what is no longer trusted.
        const guard = yield* trust.get()
        yield* guard.check
        const cfg = yield* config.get()
        const own = (yield* config.getRestricted()).plugin_origins ?? []
        const content = guard.report().content
        const items = (flags.pure ? [] : (cfg.plugin_origins ?? [])).map((origin) =>
          own.some((item) => isDeepEqual(item.spec, origin.spec))
            ? origin
            : {
                ...origin,
                entrypoint: async (file: string) => content && ProjectTrustContent.entrypoint(content, file),
              },
        )

        const loaded = yield* Effect.promise(() =>
          PluginLoader.loadExternal({
            items,
            kind: "server",
            finish: async (load, origin) => ({
              load,
              project: origin.entrypoint !== undefined,
            }),
            report: {
              start(candidate) {},
              missing(candidate, _retry, message) {},
              error(candidate, _retry, stage, error, resolved) {
                const spec = candidate.plan.spec
                const cause = error instanceof Error ? (error.cause ?? error) : error
                const message = stage === "load" ? errorMessage(error) : errorMessage(cause)

                if (stage === "install") {
                  const parsed = parsePluginSpecifier(spec)
                  publishPluginError(`Failed to install plugin ${parsed.pkg}@${parsed.version}: ${message}`)
                  return
                }

                if (stage === "compatibility") {
                  publishPluginError(`Plugin ${spec} skipped: ${message}`)
                  return
                }

                if (stage === "entry") {
                  publishPluginError(`Failed to load plugin ${spec}: ${message}`)
                  return
                }

                publishPluginError(`Failed to load plugin ${spec}: ${message}`)
              },
            },
          }),
        )
        for (const { load, project } of loaded) {
          const before = hooks.length
          // Keep plugin execution sequential so hook registration and execution
          // order remains deterministic across plugin runs.
          yield* Effect.tryPromise({
            try: () => applyPlugin(load, input, hooks),
            catch: (err) => {
              const message = errorMessage(err)
              return message
            },
          }).pipe(
            Effect.tapError((error) => Effect.logError("failed to load plugin", { path: load.spec, error })),
            Effect.catch(() => {
              // TODO: make proper events for this
              // events.publish(Session.Event.Error, {
              //   error: new NamedError.Unknown({
              //     message: `Failed to load plugin ${load.spec}: ${message}`,
              //   }).toObject(),
              // })
              return Effect.void
            }),
          )
          if (project) hooks.slice(before).forEach((hook) => projectHooks.add(hook))
        }
        /** A project's plugins stay loaded until the instance reloads, but are not called once trust is gone. */
        const active = () => (guard.state() === "restricted" ? hooks.filter((hook) => !projectHooks.has(hook)) : hooks)

        // Notify plugins of current config
        // The settings of the restricted project too, so that the user's plugins still count when trust is lost. The ones
        // in use come last, because a plugin may keep what it was given.
        const settings = guard.state() === "trusted" ? [yield* config.getRestricted(), cfg] : [cfg]
        for (const info of settings) {
          for (const hook of hooks) {
            if (info !== cfg && projectHooks.has(hook)) continue
            yield* Effect.tryPromise({
              try: () => Promise.resolve((hook as any).config?.(info)),
              catch: errorMessage,
            }).pipe(
              Effect.tapError((error) => Effect.logError("plugin config hook failed", { error })),
              Effect.ignore,
            )
          }
        }

        const unsubscribe = yield* events.listen((event) => {
          if (event.location?.directory !== ctx.directory) return Effect.void
          return Effect.sync(() => {
            for (const hook of active()) {
              void hook["event"]?.({ event: { id: event.id, type: event.type, properties: event.data } as any })
            }
          })
        })
        yield* Effect.addFinalizer(() => unsubscribe)

        yield* Effect.addFinalizer(() =>
          Effect.forEach(
            hooks,
            (hook) =>
              Effect.tryPromise({
                try: () => Promise.resolve(hook.dispose?.()),
                catch: errorMessage,
              }).pipe(
                Effect.tapError((error) => Effect.logError("plugin dispose hook failed", { error })),
                Effect.ignore,
              ),
            { discard: true },
          ),
        )

        return { active }
      }),
    )

    const trigger = Effect.fn("Plugin.trigger")(function* <
      Name extends TriggerName,
      Input = Parameters<Required<Hooks>[Name]>[0],
      Output = Parameters<Required<Hooks>[Name]>[1],
    >(name: Name, input: Input, output: Output) {
      if (!name) return output
      const s = yield* InstanceState.get(state)
      for (const hook of s.active()) {
        const fn = hook[name] as any
        if (!fn) continue
        yield* Effect.promise(async () => fn(input, output))
      }
      return output
    })

    const list = Effect.fn("Plugin.list")(function* () {
      const s = yield* InstanceState.get(state)
      return s.active()
    })

    const init = Effect.fn("Plugin.init")(function* () {
      yield* InstanceState.get(state)
    })

    return Service.of({ trigger, list, init })
  }),
)

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  /**
   * ⚠ `JolliSession` AND `Session` ARE HERE BECAUSE THE BRIDGE CAPTURES THIS LAYER'S RUNTIME. The
   * Jolli plugin resolves its credential through `bridge.promise(...)`, and the course chat plugin
   * reads the session's course binding the same way. A bridge can only rely on the services this
   * layer declares — without them every model request, or every course tool call, dies on a
   * missing service.
   *
   * The bridge is made while the plugin state initializes, and that initialization also sees the
   * context of whichever fiber first asked for it. Today that fiber carries the whole app, which
   * is why a missing entry here can go unnoticed; a narrower caller, a test harness or a new
   * runtime would fail. The plugin layer test in `jolli-course-chat.test.ts` initializes from a
   * caller without `Session` to hold this line.
   *
   * `Git` is here for the same reason: the assignment plugin reads the project a task's hand-in
   * reports through it, and so is `MCP`: the course chat plugin asks the course server for the
   * member tool's definition through it.
   */
  deps: [
    EventV2Bridge.node,
    Config.node,
    RuntimeFlags.node,
    JolliSession.node,
    Session.node,
    Git.node,
    MCP.node,
    InstanceTrust.node,
  ],
})

export * as Plugin from "."
