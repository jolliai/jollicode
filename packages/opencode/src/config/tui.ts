export * as TuiConfig from "./tui"

import path from "path"
import { isDeepEqual, mergeDeep, pick, unique } from "remeda"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Cause, Context, Effect, Fiber, Layer } from "effect"
import { ConfigParse } from "@/config/parse"
import * as ConfigPaths from "@/config/paths"
import { migrateTuiConfig } from "./tui-migrate"
import { resolveHostAttentionSoundPaths } from "./tui-host-attention"
import { Flag } from "@opencode-ai/core/flag/flag"
import { isRecord } from "@opencode-ai/tui/util/record"
import { Global } from "@opencode-ai/core/global"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { CurrentWorkingDirectory } from "./tui-cwd"
import { ConfigPlugin } from "@/config/plugin"
import { isPathPluginSpec } from "@/plugin/shared"
import { TuiKeybind } from "@opencode-ai/tui/config/keybind"
import { InstallationLocal, InstallationVersion } from "@opencode-ai/core/installation/version"
import { makeRuntime } from "@opencode-ai/core/effect/runtime"
import { Filesystem } from "@/util/filesystem"
import { ConfigVariable } from "@/config/variable"
import { Npm } from "@opencode-ai/core/npm"
import { ProjectV2 } from "@opencode-ai/core/project"
import type { ProjectTrust } from "@opencode-ai/core/project/trust"
import { ProjectTrustContent } from "@opencode-ai/core/project/trust-content"
import { ProjectTrustItems } from "@opencode-ai/core/project/trust-items"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { InstanceTrust } from "@/project/instance-trust"
import { FormatError, FormatUnknownError } from "@/cli/error"
import { TuiConfig } from "@opencode-ai/tui/config"

export const Info = TuiConfig.Info
export type Info = TuiConfig.Info

type LoadOptions = {
  readonly expandVariables: boolean
  /** Keeps only the settings that a project may have without trust. */
  readonly restricted: boolean
}

type Acc = {
  result: Info
  plugin_origins: ConfigPlugin.Origin[]
}

export type Resolved = TuiConfig.Resolved

export type HostMetadata = {
  plugin_origins?: ConfigPlugin.Origin[]
}

export interface Interface {
  readonly get: () => Effect.Effect<Resolved>
  /** Checks the project first, so that a plugin it changed meanwhile is not in the list. */
  readonly pluginOrigins: () => Effect.Effect<ConfigPlugin.Origin[]>
  /** What the trust in the project belongs to. */
  readonly project: () => Effect.Effect<string | undefined>
  readonly waitForDependencies: () => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/TuiConfig") {}

function pluginScope(file: string, ctx: { directory: string }): ConfigPlugin.Scope {
  if (Filesystem.contains(ctx.directory, file)) return "local"
  // if (ctx.worktree !== "/" && Filesystem.contains(ctx.worktree, file)) return "local"
  return "global"
}

function normalize(raw: Record<string, unknown>) {
  const data = { ...raw }
  if (!("tui" in data)) return data
  if (!isRecord(data.tui)) {
    delete data.tui
    return data
  }

  const tui = data.tui
  delete data.tui
  return {
    ...tui,
    ...data,
  }
}

function dropUnknownKeybinds(input: Record<string, unknown>) {
  if (!isRecord(input.keybinds)) return input

  const invalid = TuiKeybind.unknownKeys(input.keybinds)
  if (!invalid.length) return input

  return {
    ...input,
    keybinds: Object.fromEntries(Object.entries(input.keybinds).filter(([key]) => !invalid.includes(key))),
  }
}

const loadState = Effect.fn("TuiConfig.loadState")(function* (ctx: { directory: string }, trust: ProjectTrust.Guard) {
  const afs = yield* FSUtil.Service
  const managedCli = Flag.JOLLICODE_MANAGED_CLI
  const gitMarkers = managedCli
    ? yield* afs.up({ targets: [".git"], start: ctx.directory }).pipe(Effect.orElseSucceed(() => []))
    : []
  const managedRoot = managedCli
    ? yield* afs.resolve(gitMarkers[0] ? path.dirname(gitMarkers[0]) : ctx.directory)
    : undefined
  const resolvePlugins = (config: Info, configFilepath: string): Effect.Effect<Info> =>
    Effect.gen(function* () {
      const plugins = config.plugin
      if (!plugins) return config
      return {
        ...config,
        plugin: yield* Effect.forEach(plugins, (plugin) =>
          Effect.promise(() => ConfigPlugin.resolvePluginSpec(plugin as ConfigPlugin.Origin["spec"], configFilepath)),
        ),
      }
    })

  const load = (text: string, configFilepath: string, options: LoadOptions): Effect.Effect<Info> =>
    Effect.gen(function* () {
      const expanded = options.expandVariables
        ? yield* Effect.promise(() =>
            ConfigVariable.substitute({ text, type: "path", path: configFilepath, missing: "empty" }),
          )
        : text
      const data = ConfigParse.jsonc(expanded, configFilepath)
      if (!isRecord(data)) return {} as Info
      // Flatten a nested "tui" key so users who wrote `{ "tui": { ... } }` inside tui.json
      // (mirroring the old jollicode.json shape) still get their settings applied.
      const normalized = dropUnknownKeybinds(normalize(data))
      const parsed = ConfigParse.schema(
        Info,
        options.restricted ? pick(normalized, ProjectTrustItems.TUI_FIELDS) : normalized,
        configFilepath,
      )
      const validated = parsed.attention?.sounds
        ? {
            ...parsed,
            attention: {
              ...parsed.attention,
              sounds: resolveHostAttentionSoundPaths(path.dirname(configFilepath), parsed.attention.sounds),
            },
          }
        : parsed
      return yield* resolvePlugins(validated, configFilepath)
    }).pipe(
      // catchCause (not tapErrorCause + orElseSucceed) because JSONC parsing and validation
      // can sync-throw — those become defects, which orElseSucceed wouldn't catch.
      Effect.catchCause((cause) =>
        Effect.logWarning("skipping invalid tui config", {
          path: configFilepath,
          reason: FormatError(Cause.squash(cause)) ?? FormatUnknownError(Cause.squash(cause)),
        }).pipe(Effect.as({} as Info)),
      ),
    )

  const loadFile = (filepath: string, options: LoadOptions): Effect.Effect<Info> =>
    Effect.gen(function* () {
      // Silent-swallow non-NotFound read errors (perms, EISDIR, IO) → log + skip.
      // Matches how parse/schema/plugin failures in load() are handled — every
      // broken-config path degrades gracefully rather than crashing TUI startup.
      const text = yield* afs.readFileStringSafe(filepath).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("failed to read tui config", {
            path: filepath,
            reason: FormatError(Cause.squash(cause)) ?? FormatUnknownError(Cause.squash(cause)),
          }).pipe(Effect.as(undefined)),
        ),
      )
      if (!text) return {} as Info
      yield* Effect.logInfo("loading tui config", { path: filepath })
      return yield* load(text, filepath, options)
    })

  // Every config dir we may read from: global config dir, any `.jollicode`
  // folders between cwd and home, and OPENCODE_CONFIG_DIR.
  const configDirs = yield* ConfigPaths.directories(ctx.directory, managedRoot)
  const userDirs = configDirs.all.filter((dir) => !configDirs.project.includes(dir))
  // Legacy migration writes settings and backups. Trust setup does the same for a project that the user trusts.
  yield* Effect.promise(() => migrateTuiConfig(userDirs))

  const projectFiles = Flag.OPENCODE_DISABLE_PROJECT_CONFIG
    ? []
    : yield* ConfigPaths.files("tui", ctx.directory, managedRoot)

  const assemble = Effect.fnUntraced(function* (restricted: boolean) {
    let appliedOrder = 0
    const acc: Acc = {
      result: {},
      plugin_origins: [],
    }

    const mergeFile = (acc: Acc, file: string, project = false) =>
      Effect.gen(function* () {
        const source = project && managedRoot ? yield* ConfigPaths.resolveProjectPath(afs, managedRoot, file) : file
        if (!source) return
        const confined = project && restricted
        const data = yield* loadFile(source, {
          expandVariables: !confined && !(project && managedRoot),
          restricted: confined,
        })
        if (Object.keys(data).length) {
          appliedOrder += 1
          yield* Effect.logInfo("applying tui config", { path: file, order: appliedOrder })
        }
        acc.result = mergeDeep(acc.result, data)
        if (!data.plugin?.length) return

        const scope = pluginScope(file, ctx)
        const plugins = ConfigPlugin.deduplicatePluginOrigins([
          ...acc.plugin_origins,
          ...data.plugin.map((spec) => ({ spec: spec as ConfigPlugin.Origin["spec"], scope, source: file })),
        ])
        acc.result = {
          ...acc.result,
          plugin: plugins.map((item) => item.spec),
        }
        acc.plugin_origins = plugins
      })

    // 1. Global tui config (lowest precedence).
    for (const file of ConfigPaths.fileInDirectory(Global.Path.config, "tui")) {
      yield* mergeFile(acc, file)
    }

    // 2. Explicit OPENCODE_TUI_CONFIG override, if set.
    if (Flag.OPENCODE_TUI_CONFIG) {
      const configFile = Flag.OPENCODE_TUI_CONFIG
      yield* mergeFile(acc, configFile)
      yield* Effect.logDebug("loaded custom tui config", { path: configFile })
    }

    // 3. Project tui files, applied root-first so the closest file wins.
    for (const file of projectFiles) {
      yield* mergeFile(acc, file, true)
    }

    // 4. `.jollicode` directories (and OPENCODE_CONFIG_DIR) discovered while
    // walking up the tree.
    const dirs = unique(configDirs.all).filter((dir) => dir.endsWith(".jollicode") || dir === Flag.OPENCODE_CONFIG_DIR)

    for (const dir of dirs) {
      if (!dir.endsWith(".jollicode") && dir !== Flag.OPENCODE_CONFIG_DIR) continue
      for (const file of ConfigPaths.fileInDirectory(dir, "tui")) {
        yield* mergeFile(acc, file, configDirs.project.includes(dir))
      }
    }

    const result = TuiConfig.resolve(
      {
        ...acc.result,
      },
      {
        terminalSuspend: process.platform !== "win32",
      },
    )

    return { config: result, pluginOrigins: acc.plugin_origins }
  })

  const result = yield* trust.load((state) =>
    Effect.gen(function* () {
      const loaded = yield* assemble(state === "restricted")
      return { loaded, restricted: managedCli || state === "restricted" ? loaded : yield* assemble(true) }
    }),
  )

  return {
    ...result,
    // Trust setup installs for the project's own directories.
    dirs:
      !managedCli && result.loaded.config.plugin?.length
        ? userDirs.filter((dir) => dir.endsWith(".jollicode") || dir === Flag.OPENCODE_CONFIG_DIR)
        : [],
  }
})

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const directory = yield* CurrentWorkingDirectory
    const npm = yield* Npm.Service
    // The terminal UI runs without an instance.
    const { directory: worktree } = yield* (yield* ProjectV2.Service).resolve(AbsolutePath.make(directory))
    const trust = yield* (yield* InstanceTrust.Service).open({ directory, worktree })
    const data = yield* loadState({ directory }, trust)
    const current = () => (trust.state() === "restricted" ? data.restricted : data.loaded)
    const deps = yield* Effect.forEach(
      data.dirs,
      (dir) =>
        npm
          .install(dir, {
            add: [
              {
                name: "@opencode-ai/plugin",
                version: InstallationLocal ? undefined : InstallationVersion,
              },
            ],
          })
          .pipe(Effect.forkScoped),
      {
        concurrency: "unbounded",
      },
    )

    const get = Effect.fn("TuiConfig.get")(() => Effect.sync(() => current().config))
    const pluginOrigins = Effect.fn("TuiConfig.pluginOrigins")(() =>
      trust.check.pipe(
        Effect.map((state) => {
          const { content, root } = trust.report()
          if (state !== "trusted" || !content) return current().pluginOrigins
          return data.loaded.pluginOrigins.map((origin) => {
            if (data.restricted.pluginOrigins.some((item) => isDeepEqual(item.spec, origin.spec))) return origin
            if (!isPathPluginSpec(ConfigPlugin.pluginSpecifier(origin.spec))) return { ...origin, project: root }
            return {
              ...origin,
              project: root,
              entrypoint: (file: string) => ProjectTrustContent.entrypoint(content, file),
            }
          })
        }),
      ),
    )

    const project = Effect.fn("TuiConfig.project")(() => Effect.sync(() => trust.report().root))

    const waitForDependencies = Effect.fn("TuiConfig.waitForDependencies")(() =>
      Effect.forEach(deps, Fiber.join, { concurrency: "unbounded" }).pipe(Effect.ignore(), Effect.asVoid),
    )
    return Service.of({ get, pluginOrigins, project, waitForDependencies })
  }).pipe(Effect.withSpan("TuiConfig.layer")),
)

export const node = LayerNode.make({
  service: Service,
  layer,
  deps: [Npm.node, FSUtil.node, ProjectV2.node, InstanceTrust.node],
})

const { runPromise } = makeRuntime(Service, AppNodeBuilder.build(node))

export async function waitForDependencies() {
  await runPromise((svc) => svc.waitForDependencies())
}

export async function get() {
  return runPromise((svc) => svc.get())
}

export async function project() {
  return runPromise((svc) => svc.project())
}

export async function pluginOrigins() {
  return runPromise((svc) => svc.pluginOrigins())
}
