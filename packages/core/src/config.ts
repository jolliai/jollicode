export * as Config from "./config"

import { makeLocationNode } from "./effect/app-node"
import path from "path"
import { type ParseError, parse } from "jsonc-parser"
import { Context, Effect, Layer, Option, Schema } from "effect"
import { Permission } from "@opencode-ai/schema/permission"
import { Flag } from "./flag/flag"
import { FSUtil } from "./fs-util"
import { Global } from "./global"
import { Location } from "./location"
import { Policy } from "./policy"
import { ProjectTrustContent } from "./project/trust-content"
import type { ProjectTrust } from "./project/trust"
import { LocationTrust } from "./project/trust-location"
import { AbsolutePath } from "./schema"
import { Brand } from "./brand"
import { ConfigAgent } from "./config/agent"
import { ConfigAttachments } from "./config/attachments"
import { ConfigCompaction } from "./config/compaction"
import { ConfigCommand } from "./config/command"
import { ConfigExperimental } from "./config/experimental"
import { ConfigFormatter } from "./config/formatter"
import { ConfigLSP } from "./config/lsp"
import { ConfigMCP } from "./config/mcp"
import { ConfigPermissions } from "./config/permissions"
import { ConfigPlugin } from "./config/plugin"
import { ConfigProvider } from "./config/provider"
import { ConfigReference } from "./config/reference"
import { ConfigToolOutput } from "./config/tool-output"
import { ConfigWatcher } from "./config/watcher"
import { ConfigV1 } from "./v1/config/config"
import { ConfigMigrateV1 } from "./v1/config/migrate"

export class Info extends Schema.Class<Info>("Config.Info")({
  $schema: Schema.optional(Schema.String).annotate({
    description: "JSON schema reference for configuration validation",
  }),
  shell: Schema.String.pipe(Schema.optional).annotate({
    description: "Default shell to use for terminal and shell tool execution",
  }),
  model: Schema.String.pipe(Schema.optional).annotate({
    description: "Default model to use when no session or agent model is selected",
  }),
  default_agent: Schema.String.pipe(Schema.optional).annotate({
    description: "Default primary agent to use when no session agent is selected",
  }),
  autoupdate: Schema.Union([Schema.Boolean, Schema.Literal("notify")])
    .pipe(Schema.optional)
    .annotate({
      description: "Automatically update or notify when a new version is available",
    }),
  share: Schema.Literals(["manual", "auto", "disabled"]).pipe(Schema.optional).annotate({
    description: "Control whether sessions may be shared manually, automatically, or not at all",
  }),
  enterprise: Schema.Struct({
    url: Schema.String.pipe(Schema.optional),
  })
    .pipe(Schema.optional)
    .annotate({
      description: "Enterprise sharing service configuration",
    }),
  username: Schema.String.pipe(Schema.optional).annotate({
    description: "Username displayed in conversations and used for telemetry identity",
  }),
  permissions: Permission.Ruleset.pipe(Schema.optional).annotate({
    description: "Ordered tool permission rules applied to agent tool use",
  }),
  agents: Schema.Record(Schema.String, ConfigAgent.Info).pipe(Schema.optional).annotate({
    description: "Named built-in agent overrides and custom agent definitions",
  }),
  snapshots: Schema.Boolean.pipe(Schema.optional).annotate({
    description: "Enable snapshots used for undo and revert behavior",
  }),
  watcher: ConfigWatcher.Info.pipe(Schema.optional).annotate({
    description: "Filesystem watcher configuration",
  }),
  formatter: ConfigFormatter.Info.pipe(Schema.optional).annotate({
    description: "Enable built-in formatters or configure formatter overrides",
  }),
  lsp: ConfigLSP.Info.pipe(Schema.optional).annotate({
    description: "Enable built-in language servers or configure server overrides",
  }),
  attachments: ConfigAttachments.Info.pipe(Schema.optional).annotate({
    description: "Attachment processing configuration",
  }),
  tool_output: ConfigToolOutput.Info.pipe(Schema.optional).annotate({
    description: "Tool output truncation thresholds",
  }),
  mcp: ConfigMCP.Info.pipe(Schema.optional).annotate({
    description: "MCP server configuration",
  }),
  compaction: ConfigCompaction.Info.pipe(Schema.optional).annotate({
    description: "Conversation compaction behavior",
  }),
  skills: Schema.String.pipe(Schema.Array, Schema.optional).annotate({
    description: "Additional paths or URLs to discover skills from",
  }),
  commands: Schema.Record(Schema.String, ConfigCommand.Info).pipe(Schema.optional).annotate({
    description: "Named slash command definitions",
  }),
  instructions: Schema.String.pipe(Schema.Array, Schema.optional).annotate({
    description: "Additional paths or URLs supplying ambient instructions",
  }),
  references: ConfigReference.Info.pipe(Schema.optional).annotate({
    description: "Named local directories or Git repositories available as external context",
  }),
  plugins: ConfigPlugin.Plugins.pipe(Schema.optional).annotate({
    description: "Ordered external plugin packages to load",
  }),
  experimental: ConfigExperimental.Experimental.pipe(Schema.optional),
  providers: Schema.Record(Schema.String, ConfigProvider.Info).pipe(Schema.optional),
}) {}

/** Set on what a project brings along, with the state it was loaded for. Absent on the user's own settings. */
const Trust = Schema.Literals(["plain", "restricted", "trusted"]).pipe(Schema.optional)

export class Document extends Schema.Class<Document>("Config.Document")({
  type: Schema.Literal("document"),
  path: Schema.String.pipe(Schema.optional),
  info: Info,
  trust: Trust,
  /** Permission rules of a restricted project. They can only take permissions away. */
  restrictions: Permission.Ruleset.pipe(Schema.optional),
}) {}

export class Directory extends Schema.Class<Directory>("Config.Directory")({
  type: Schema.Literal("directory"),
  path: AbsolutePath,
  trust: Trust,
}) {}

export type Entry = Document | Directory

export function latest<K extends keyof Info>(entries: readonly Entry[], key: K): Info[K] | undefined {
  return entries
    .filter((entry): entry is Document => entry.type === "document")
    .findLast((entry) => entry.info[key] !== undefined)?.info[key]
}

export interface Interface {
  /**
   * Returns location config documents and supplemental directories from lowest to highest priority. They were read when
   * the location opened, and only whether they are still trusted is looked up each time. With `check` the project's files
   * are compared as well, which takes longer: needed before reading more of them or running any.
   */
  readonly entries: (options?: { readonly check?: boolean }) => Effect.Effect<Entry[]>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/Config") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const location = yield* Location.Service
    const policy = yield* Policy.Service
    const trust = yield* LocationTrust.Service
    const names = [`${Brand.bin}.json`, `${Brand.bin}.jsonc`]
    const decodeOptions = { errors: "all", onExcessProperty: "ignore", propertyOrder: "original" } as const
    const decodeInfo = Schema.decodeUnknownOption(Info, decodeOptions)
    const decodeV1Info = Schema.decodeUnknownOption(ConfigV1.Info, decodeOptions)

    const loadFile = Effect.fnUntraced(function* (filepath: string) {
      const text = yield* fs.readFileStringSafe(filepath)
      if (!text) return

      const errors: ParseError[] = []
      const input: unknown = parse(text, errors, { allowTrailingComma: true })
      if (errors.length) return

      const info = Option.getOrUndefined(
        ConfigMigrateV1.isV1(input)
          ? decodeV1Info(input).pipe(Option.map(ConfigMigrateV1.migrate), Option.flatMap(decodeInfo))
          : decodeInfo(input),
      )
      if (!info) return
      return new Document({ type: "document", path: filepath, info })
    })

    const loadDirectory = Effect.fnUntraced(function* (directory: AbsolutePath) {
      return [
        ...(yield* Effect.forEach(names, (file) => loadFile(path.join(directory, file))).pipe(
          Effect.map((configs) => configs.filter((config): config is Document => config !== undefined)),
        )),
        new Directory({ type: "directory", path: directory }),
      ]
    })

    const own = yield* Effect.promise(() => ProjectTrustContent.userDirectories(global))
    const isOwn = (directory: string) =>
      fs.realPath(directory).pipe(
        Effect.orElseSucceed(() => directory),
        Effect.map((real) => own.has(real)),
      )
    const user = yield* loadDirectory(AbsolutePath.make(global.config)).pipe(Effect.orDie)

    const loadProject = Effect.fnUntraced(function* () {
      const locationIsGlobal = path.resolve(location.directory) === path.resolve(global.config)
      // A managed CLI reads none from the project, whose `shell` a new terminal would run. The opencode config
      // drops such settings there too.
      const discovered =
        locationIsGlobal || Flag.OPENCODE_DISABLE_PROJECT_CONFIG || Flag.JOLLICODE_MANAGED_CLI
          ? []
          : yield* fs.up({
              targets: [".jollicode", ...names.toReversed()],
              start: location.directory,
              stop: location.project.directory,
            })
      // A config closer to the opened directory should win over one higher up.
      // Search starts nearby, so reverse the results before applying them.
      const found = yield* Effect.forEach(discovered.toReversed(), (item) => {
        const directory = path.basename(item) === ".jollicode"
        return Effect.all({
          directory: Effect.succeed(directory),
          own: isOwn(directory ? item : path.dirname(item)),
          entries: directory
            ? loadDirectory(AbsolutePath.make(item))
            : loadFile(item).pipe(Effect.map((config): Entry[] => (config ? [config] : []))),
        })
      })
      // Project files apply before `.jollicode` files.
      return [...found.filter((item) => !item.directory), ...found.filter((item) => item.directory)].flatMap((item) =>
        item.entries.map((entry) => ({ entry, own: item.own })),
      )
    })

    // Read configuration once when this location opens. Later calls reuse these
    // values until the location is reopened.
    const project = yield* trust.load(() => loadProject()).pipe(Effect.orDie)
    // Apply general settings first and more specific settings last:
    // global config, project files, then `.jollicode` files.
    const select = (state: ProjectTrust.State): Entry[] => [
      ...user,
      ...project.flatMap((item) => (item.own ? [item.entry] : mark(item.entry, state, global.home))),
    ]
    const complete = select(trust.state())
    const restricted = select("restricted")
    // Rules use the opposite order so a user-global rule can override a
    // repository rule. Statement order inside each file stays unchanged.
    yield* policy.load(
      complete
        .filter((config): config is Document => config.type === "document")
        .toReversed()
        .flatMap((config) => config.info.experimental?.policies ?? []),
    )

    return Service.of({
      entries: Effect.fn("Config.entries")(function* (options) {
        return (yield* options?.check ? trust.check : trust.recorded) === "restricted" ? restricted : complete
      }),
    })
  }),
)

/** What a project entry amounts to in a state. A restricted project keeps settings that cannot run or reach anything. */
function mark(entry: Entry, state: ProjectTrust.State, home: string): Entry[] {
  if (entry.type === "directory") return state === "restricted" ? [] : [new Directory({ ...entry, trust: state })]
  if (state !== "restricted") return [new Document({ ...entry, trust: state })]
  const info = entry.info
  return [
    new Document({
      type: "document",
      path: entry.path,
      trust: state,
      info: new Info({
        $schema: info.$schema,
        model: info.model,
        watcher: info.watcher,
        compaction: info.compaction,
      }),
      restrictions: info.permissions && ConfigPermissions.expand(info.permissions, home),
    }),
  ]
}

export const locationLayer = layer.pipe(Layer.provideMerge(Policy.locationLayer))

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [FSUtil.node, Global.node, Location.node, Policy.node, LocationTrust.node],
})
