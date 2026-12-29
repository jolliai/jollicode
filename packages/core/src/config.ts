export * as Config from "./config.js"

import { ConfigAgentFile } from "./config/agent-file.js"
import { PermissionPolicy } from "./permission/policy.js"
import { ProjectTrustContent } from "./project/trust-content.js"
import { Brand } from "@opencode/util/brand"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import path from "path"
import { isDeepStrictEqual } from "node:util"
import { applyEdits, findNodeAtLocation, modify, type ParseError, parse, parseTree } from "jsonc-parser"
import {
  Context,
  Effect,
  FiberHandle,
  FiberMap,
  Layer,
  Option,
  PubSub,
  Ref,
  Result,
  Schema,
  Semaphore,
  Stream,
} from "effect"
import { Directory, Document, Info, type Patch, type Entry, Event } from "@opencode/schema/config"
import { App } from "./app.js"
import { Credential } from "./credential.js"
import { FlagResolve } from "./flag/resolve.js"
import { Bus } from "./bus.js"
import { Watcher } from "./filesystem/watcher.js"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Location } from "./location.js"
import { ProjectTrust } from "./project/trust.js"
import { AbsolutePath } from "./schema.js"
import { ConfigVariable } from "./config/variable.js"
import { ConfigNormalize } from "./config/normalize.js"
import { ConfigDiscovery } from "./config/discovery.js"
import { ConfigWatch } from "./config/watch.js"
import { ConfigIntegration } from "./config/integration.js"
import { ConfigManaged } from "./config/managed.js"
import { ConfigHost } from "./config/host.js"
import { ConfigTrust } from "./config/trust.js"
import { ConfigManagedLauncher } from "./config/managed-launcher.js"
import { Isolation } from "./isolation.js"
import { ProtectedPaths } from "./isolation/paths.js"
import { ProtectedFile } from "./isolation/file.js"
import { HostPrograms } from "./host-programs.js"
import { JolliHost } from "./plugin/jolli/host.js"
import { JolliProviderConfig } from "./plugin/jolli/provider-config.js"
import { ManagedPolicy } from "./managed-policy.js"
import { Connection } from "@opencode/schema/connection"
import { WellKnown } from "./wellknown.js"
import { AppProcess } from "@opencode/util/process"
import { ChildProcess } from "effect/process"

const configContentSource = `${Brand.envPrefix}CONFIG_CONTENT`
const RETRY_FIRST = 5_000
const RETRY_STEADY = 5
const RETRY_MAX = 5 * 60_000

export function latest<K extends keyof Info>(entries: readonly Entry[], key: K): Info[K] | undefined {
  return entries.findLast((entry): entry is Document => entry.type === "document" && entry.info[key] !== undefined)
    ?.info[key]
}

export type IntegrationResult = ConfigIntegration.IntegrationResult

export interface Interface {
  /** Returns location config documents and discovery sources from lowest to highest priority. */
  readonly entries: () => Effect.Effect<Entry[]>
  readonly projectTrust?: Effect.Effect<ProjectTrust.Report>
  /** Compatibility roots consumed by internal compatibility plugins. */
  readonly compatibility?: () => Effect.Effect<{
    readonly claude: readonly AbsolutePath[]
    readonly agents: readonly AbsolutePath[]
  }>
  /**
   * Streams raw filesystem updates under config roots. Config owns root
   * topology and watch reconciliation; domain owners filter this feed for the
   * source files they parse and rebuild their own state.
   */
  readonly changes: () => Stream.Stream<Watcher.Update>
  /** Updates supported global config fields while preserving unrelated JSONC content. */
  readonly update?: (patch: Patch) => Effect.Effect<void, FSUtil.Error>
  /**
   * Replaces, or clears with `undefined`, the document an integration connection contributes. It loads right after
   * managed policies: its settings layer below remote, user, and project config, while its policies outrank theirs.
   * Changing it reloads config like any other source.
   */
  readonly integration?: (
    integrationID: ConfigIntegration.Document["integrationID"],
    document: ConfigIntegration.Document | undefined,
  ) => Effect.Effect<IntegrationResult>
}

export const Options = Schema.Struct({
  project: Schema.optional(Schema.Boolean),
  projectApproval: Schema.optional(Schema.Struct({ directory: Schema.String, fingerprint: Schema.String })),
  // false skips the system and global config dirs, ~/.claude, and ~/.agents;
  // wellknown, file, and content entries still load.
  global: Schema.optional(Schema.Boolean),
  system: Schema.optional(Schema.Union([Schema.Boolean, Schema.String])),
  // false skips ~/.claude and project .claude dirs.
  claude: Schema.optional(Schema.Boolean),
  file: Schema.optional(Schema.String),
  content: Schema.optional(Schema.String),
  contentSource: Schema.optional(Schema.String),
})
export type Options = typeof Options.Type

export class Service extends Context.Service<Service, Interface>()("@opencode/Config") {}

export interface TestInterface extends Interface {
  /** Replaces the entries returned by subsequent entries() calls. */
  readonly setEntries: (entries: Entry[]) => Effect.Effect<void>
  /** Emits one filesystem update to every changes() subscriber. */
  readonly emitChange: (update: Watcher.Update) => Effect.Effect<void>
}

export class Test extends Context.Service<Test, TestInterface>()("@opencode/Config/Test") {}

/** In-memory config for tests: static entries with replaceable state and a test-driven change feed. */
export const testLayer = (
  initial: Entry[] = [],
  compatibility: { readonly claude: readonly AbsolutePath[]; readonly agents: readonly AbsolutePath[] } = {
    claude: [],
    agents: [],
  },
) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const entries = yield* Ref.make(initial)
      const integrations = yield* Ref.make(new Map<string, ConfigIntegration.Document>())
      const updates = yield* PubSub.unbounded<Watcher.Update>()
      const service = Test.of({
        entries: () =>
          Effect.all([Ref.get(integrations), Ref.get(entries)]).pipe(
            Effect.map(([documents, entries]) => [...documents.values(), ...entries]),
          ),
        compatibility: () => Effect.succeed(compatibility),
        changes: () => Stream.fromPubSub(updates),
        setEntries: (next) => Ref.set(entries, next),
        emitChange: (update) => PubSub.publish(updates, update).pipe(Effect.asVoid),
        integration: (integrationID, document) =>
          Ref.update(integrations, (current) => {
            // Like config, keeps the document it holds when handed a deep-equal one.
            if (isDeepStrictEqual(current.get(integrationID), document)) return current
            const next = new Map(current)
            next.delete(integrationID)
            return document ? next.set(integrationID, document) : next
          }).pipe(
            Effect.andThen(Ref.get(integrations)),
            Effect.map((documents): IntegrationResult => {
              const document = documents.get(integrationID)
              return document ? { _tag: "Applied", document } : { _tag: "Cleared" }
            }),
          ),
      })
      return Context.empty().pipe(Context.add(Service, service), Context.add(Test, service))
    }),
  )

export const layer = (options?: Options) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      const location = yield* Location.Service
      const watcher = yield* Watcher.Service
      const bus = yield* Bus.Service
      const credentials = yield* Credential.Service
      const globalService = yield* Global.Service
      const wellknown = yield* WellKnown.Service
      const processes = yield* AppProcess.Service
      const app = yield* App.Service
      const host = yield* ConfigHost.Service
      const isolation = yield* Isolation.Service
      const paths = yield* ProtectedPaths.Service
      const programs = yield* HostPrograms.Service
      const overrides = yield* FlagResolve.Overrides
      const integrations = new Map<string, ConfigIntegration.Document>()
      // Integrations set their documents from outside this layer, so their reloads run with its services.
      const context = yield* Effect.context<
        FSUtil.Service | Global.Service | Location.Service | Isolation.Service | ProtectedPaths.Service
      >()
      // JOLLI: a managed service keeps project configuration inside this root; frozen with the startup state.
      const trust = yield* ProjectTrust.Service
      const managed = Isolation.managed(isolation)
      const managedRoot = managed ? yield* ConfigManagedLauncher.root(fs, location) : undefined
      let restricted = false
      const reloadLock = Semaphore.makeUnsafe(1)
      const updateLock = Semaphore.makeUnsafe(1)
      const reloads = yield* PubSub.sliding<void>(1)
      const requestReload = PubSub.publish(reloads, undefined).pipe(Effect.asVoid)
      // A database or read failure can clear without a watch event. Share one timer across reloads and
      // independent checks (e.g. a plugin's first activation after config loaded successfully).
      const retry = yield* FiberHandle.make<void, never>()
      let retrying = false
      let retries = 0
      // Most problems pass within seconds. Every reload scans again and fetches remote config, so wait longer each time
      // for one that stays.
      const retryLater = Effect.gen(function* () {
        retrying = true
        const attempt = Effect.suspend(() => {
          retries++
          return requestReload
        })
        const wait = Math.min(RETRY_FIRST * 2 ** Math.max(0, retries - RETRY_STEADY), RETRY_MAX)
        yield* FiberHandle.run(retry, Effect.delay(attempt, wait), { onlyIfMissing: true })
      })
      const check = Effect.gen(function* () {
        const report = yield* trust.inspect
        if (report.active === "restricted") return true
        if (!report.problem) {
          // The files can be read again. Bring back what failed meanwhile without waiting for the timer.
          if (retrying) yield* requestReload
          return false
        }
        yield* retryLater
        return true
      })
      const decodeOptions = { errors: "all", onExcessProperty: "ignore" } as const
      const decodeInfo = Schema.decodeUnknownOption(Info, decodeOptions)
      const parseInfo = Effect.fn("Config.parseInfo")(function* (text: string, source: string) {
        const errors: ParseError[] = []
        const input: unknown = parse(text, errors, { allowTrailingComma: true })
        if (errors.length) {
          yield* Effect.logWarning("configuration normalization diagnostic", {
            source,
            path: "$",
            kind: "invalid",
            action: "rejected malformed JSON or JSONC document",
          })
          return
        }
        const result = ConfigNormalize.normalize(input)
        // Every reload repeats routine notes. Rejected configs and dropped malformed or removed settings need a warning.
        yield* Effect.forEach(result.diagnostics, (diagnostic) => {
          const warn = result.type === "rejected" || diagnostic.kind === "invalid" || diagnostic.kind === "removed"
          const log = warn ? Effect.logWarning : Effect.logDebug
          return log("configuration normalization diagnostic", {
            source,
            path: diagnostic.path[0] === "$" ? "$" : `$.${diagnostic.path.join(".")}`,
            kind: diagnostic.kind,
            action: diagnostic.message,
          })
        })
        if (result.type === "rejected") return
        const info = Option.getOrUndefined(decodeInfo(result.encoded))
        if (info) return info
        yield* Effect.logWarning("configuration normalization diagnostic", {
          source,
          path: "$",
          kind: "invalid",
          action: "rejected canonical configuration after final validation",
        })
      })

      // Keep each ordered ruleset intact, including exceptions. Only the policy hook sees these agent rules.
      // Plugin selectors act on the user's plugins and built-in policy providers. Apply the whole list only after approval.
      const limited = (parsed: Info) =>
        new Info({
          formatter: parsed.formatter === false ? false : undefined,
          automations: parsed.automations === false ? false : undefined,
          snapshots: parsed.snapshots === false ? false : undefined,
          model: parsed.model,
          watcher: parsed.watcher,
          compaction: parsed.compaction,
          permissions: parsed.permissions && PermissionPolicy.expand(parsed.permissions, globalService.home),
          policies: parsed.policies,
          agents: ConfigAgentFile.limited(parsed.agents, globalService.home),
        })

      const loadFile = Effect.fnUntraced(function* (
        filepath: string,
        references: Set<string>,
        trusted = false,
        project = false,
      ) {
        const text = yield* paths.active()
          ? ProtectedFile.readString(paths, fs, filepath).pipe(
              Effect.catch((cause) =>
                cause.reason._tag === "NotFound"
                  ? Effect.undefined
                  : Effect.logWarning("skipping unreadable configuration file", { source: filepath, cause }).pipe(
                      Effect.as(undefined),
                    ),
              ),
            )
          : fs.readFileStringSafe(filepath)
        if (text === undefined) return
        references.add(filepath)
        // JOLLI: a managed service reads project files literally: no {env:} or {file:} substitution (v1 #99).
        const literal = (managed || restricted) && project
        const substituted = literal
          ? text
          : yield* ConfigVariable.substitute({
              type: "path",
              path: filepath,
              text,
              references,
              trusted,
            })
        const parsed = yield* parseInfo(substituted, filepath)
        if (!parsed) return
        if (restricted && project && !managed) {
          const document = new ConfigTrust.RestrictedDocument({
            type: "document",
            path: AbsolutePath.make(filepath),
            info: limited(parsed),
            disabledMcp: Object.entries(parsed.mcp?.servers ?? {}).flatMap(([name, server]) =>
              server.disabled ? [name] : [],
            ),
          })
          ConfigTrust.limited.add(document)
          return ConfigTrust.guard(document, check)
        }
        const info =
          managedRoot === undefined || trusted
            ? parsed
            : project
              ? ConfigManagedLauncher.project(parsed, managedRoot)
              : ConfigManagedLauncher.providers(parsed)
        const document = new Document({ type: "document", path: AbsolutePath.make(filepath), info })
        if (project && !managed) return ConfigTrust.guard(document, check)
        return trusted ? ConfigTrust.trust(document) : document
      })

      const loadWellknownEntry = Effect.fnUntraced(function* (entry: WellKnown.Entry, references: Set<string>) {
        const auth = entry.manifest.auth
        const credential = (yield* credentials.list(entry.integrationID)).at(-1)
        const variables = auth && credential?.value.type === "key" ? { [auth.env]: credential.value.key } : undefined
        // Logging out drops the saved remote config, so the source supplies nothing until a fresh fetch succeeds.
        if (!variables) return yield* wellknown.clearCached(entry.origin).pipe(Effect.as([]))
        // A failed refresh keeps the last resolved config so remote providers and allowlists do not disappear.
        const configs = yield* wellknown
          .resolve(entry, variables)
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("failed to load wellknown config", { source: entry.origin, error }).pipe(
                Effect.andThen(wellknown.cached(entry.origin)),
              ),
            ),
          )
        return yield* Effect.forEach(configs, (config) =>
          ConfigVariable.substitute({
            type: "virtual",
            source: entry.origin,
            dir: entry.origin,
            text: JSON.stringify(config),
            env: variables,
            trusted: true,
            references,
          }).pipe(
            Effect.flatMap((text) => parseInfo(text, entry.origin)),
            Effect.map((info) =>
              info
                ? ConfigTrust.trust(
                    new ConfigIntegration.WellKnownDocument({
                      type: "document",
                      info,
                      integrationID: entry.integrationID,
                    }),
                  )
                : undefined,
            ),
          ),
        ).pipe(Effect.map((documents) => documents.filter((document) => document !== undefined)))
      })

      const loadWellknown = Effect.fn("Config.loadWellknown")(function* (references: Set<string>) {
        // JOLLI: a locked build signs in to Jolli only; a saved well-known login supplies nothing and is never fetched.
        if (Isolation.locked(isolation)) return []
        const entries = yield* wellknown
          .entries()
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("failed to discover wellknown config", { error }).pipe(Effect.as([] as const)),
            ),
          )
        return yield* Effect.forEach(entries, (entry) =>
          loadWellknownEntry(entry, references).pipe(
            Effect.map((documents) => ({ integrationID: entry.integrationID, documents })),
          ),
        )
      })

      // `integration.use` decides whether an integration may supply anything. Only managed policies can withhold the
      // documents an integration delivers, so a project file can never strip the Console document carrying org policy.
      // A withheld document keeps its policies, so denying an integration never lifts the restrictions it carries.
      const supplies = Effect.fnUntraced(function* (
        lockdown: ReturnType<typeof ManagedPolicy.statements>,
        integrationID: string,
        connection?: Connection.Info,
      ) {
        const stored =
          connection?.type === "credential" ? yield* credentials.get(Credential.ID.make(connection.id)) : undefined
        const resource = ManagedPolicy.integrationResource(
          integrationID,
          stored ? ManagedPolicy.account(stored.value) : undefined,
        )
        return ManagedPolicy.decision(lockdown, "integration.use", resource) !== "deny"
      })

      const loadPreferences = Effect.fn("Config.loadPreferences")(function* (
        plist: AbsolutePath,
        references: Set<string>,
      ) {
        const plutil = programs.get("plutil")
        if (!plutil) {
          yield* Effect.logWarning("managed preferences unavailable: plutil is missing", { source: plist })
          return []
        }
        // Like an unreadable managed file, an unverifiable plist is skipped rather than failing every Location.
        const verified = yield* Effect.gen(function* () {
          yield* paths.assert(plist, "read")
          return paths.active() ? yield* ProtectedFile.read(paths, fs, plist) : undefined
        }).pipe(Effect.result)
        if (verified._tag === "Failure") {
          yield* Effect.logWarning("skipping unreadable managed preferences", {
            source: plist,
            cause: verified.failure,
          })
          return []
        }
        const input = verified.success
        const result = yield* processes
          .run(ChildProcess.make(plutil, ["-convert", "json", "-o", "-", input ? "-" : plist], { stdin: "ignore" }), {
            timeout: "10 seconds",
            stdin: input,
          })
          .pipe(Effect.flatMap(AppProcess.requireSuccess), Effect.option)
        if (Option.isNone(result)) {
          yield* Effect.logWarning("failed to convert managed preferences", { source: plist })
          return []
        }
        references.add(plist)
        const text = yield* ConfigVariable.substitute({
          type: "virtual",
          source: plist,
          dir: path.dirname(plist),
          text: ConfigDiscovery.stripPreferenceMetadata(result.value.stdout.toString()),
          trusted: true,
          references,
        })
        const info = yield* parseInfo(text, plist)
        return info ? [ConfigTrust.trust(new Document({ type: "document", path: plist, info }))] : []
      })

      const loadDirectory = Effect.fnUntraced(function* (
        directory: AbsolutePath,
        references: Set<string>,
        scope: NonNullable<Directory["scope"]>,
        names: readonly string[] = ConfigDiscovery.names,
        personal = false,
      ) {
        const entry = new Directory({ type: "directory", path: directory, scope })
        if (scope === "project" && !managed && !personal) ConfigTrust.guard(entry, check)
        return [
          ...(yield* Effect.forEach(names, (file) =>
            loadFile(
              path.join(directory, file),
              references,
              scope === "managed",
              scope === "project" && (!personal || managed),
            ),
          ).pipe(Effect.map((configs) => configs.filter((config): config is Document => config !== undefined)))),
          ...(scope === "project" && restricted && !personal && !managed
            ? (yield* ConfigAgentFile.load(entry, fs, paths)).flatMap((agent) => {
                const info = limited(agent.info)
                if (!Object.keys(info.agents ?? {}).length) return []
                const document = new Document({ type: "document", path: agent.path, info })
                ConfigTrust.limited.add(document)
                return [document]
              })
            : [scope === "managed" ? ConfigTrust.trust(entry) : entry]),
        ]
      })

      // JOLLI: under a managed service, project sources stop at the project root and cannot lead outside it.
      const inProject = (candidates: readonly AbsolutePath[]) =>
        managedRoot === undefined
          ? Effect.succeed([...candidates])
          : Effect.filter(candidates, (candidate) =>
              FSUtil.contains(managedRoot.path, candidate) || FSUtil.contains(managedRoot.real, candidate)
                ? ConfigManagedLauncher.escapes(fs, managedRoot, candidate).pipe(Effect.map((escaped) => !escaped))
                : Effect.succeed(false),
            )

      const loadProject = Effect.fnUntraced(function* (sources: ConfigDiscovery.Sources) {
        const references = new Set<string>()
        const direct = yield* Effect.forEach(yield* inProject(sources.direct), (filepath) =>
          loadFile(filepath, references, false, true),
        ).pipe(
          Effect.orDie,
          Effect.map((entries) => entries.filter((entry): entry is Document => entry !== undefined)),
        )

        const personal = yield* Effect.promise(() => ProjectTrustContent.userDirectories(globalService))
        const projectSupplementary = yield* Effect.forEach(
          yield* inProject(sources.project.filter((root) => root.present).map((root) => root.path)),
          (root) =>
            Effect.gen(function* () {
              const own = managedRoot === undefined && personal.has(yield* fs.resolve(root))
              return yield* loadDirectory(root, references, "project", ConfigDiscovery.names, own)
            }),
        ).pipe(
          Effect.orDie,
          Effect.map((entries) => entries.flat()),
        )
        return { entries: [...direct, ...projectSupplementary], references }
      })

      const load = Effect.fn("Config.load")(function* (
        sources: ConfigDiscovery.Sources,
        previous?: Effect.Success<ReturnType<typeof loadProject>>,
      ) {
        const report = yield* trust.load(sources, options)
        // Keep the last good project snapshot on a failed scan. Integrations still reload and execution checks trust.
        const cached = report.problem && report.active !== "restricted" ? previous : undefined
        // Later stages (including credential reads) may fail before this load can return.
        if (cached) yield* retryLater
        if (!cached) restricted = report.active === "restricted" || !!report.problem
        const project = cached ?? (yield* loadProject(sources))
        const references = new Set(project.references)
        const explicit = sources.explicit
          ? yield* loadFile(sources.explicit, references).pipe(
              Effect.map((config) => (config ? [config] : [])),
              Effect.orDie,
            )
          : []
        const inlineSource = options?.contentSource ?? configContentSource
        const content =
          options?.content !== undefined
            ? yield* ConfigVariable.substitute({
                type: "virtual",
                source: inlineSource,
                dir: location.directory,
                text: options.content,
                trusted: true,
                references,
              }).pipe(
                Effect.flatMap((text) => parseInfo(text, inlineSource)),
                Effect.map((info) => (info ? [ConfigTrust.trust(new Document({ type: "document", info }))] : [])),
                Effect.orDie,
              )
            : []

        // Managed settings load last so they override everything, and MDM
        // preferences outrank the system directory as in V1. Policies evaluate
        // in reverse load order, so managed policies split off and load first
        // to keep final file-based authority.
        const managed = [
          ...(sources.system?.present
            ? yield* loadDirectory(sources.system.path, references, "managed").pipe(Effect.orDie)
            : []),
          ...(sources.preferences ? yield* loadPreferences(sources.preferences, references).pipe(Effect.orDie) : []),
        ]
        // JOLLI: a managed service evaluates its built-in policy document before every other policy.
        const launcher = Isolation.managed(isolation)
          ? [
              ConfigTrust.trust(
                new ConfigManaged.Document({
                  type: "document",
                  info: new Info({ policies: JolliProviderConfig.managedPolicies() }),
                }),
              ),
            ]
          : []
        const managedPolicies = managed
          .flatMap((entry) =>
            entry.type === "document" && entry.info.policies
              ? [
                  ConfigTrust.trust(
                    new ConfigManaged.Document({
                      type: "document",
                      path: entry.path,
                      info: new Info({ policies: entry.info.policies }),
                    }),
                  ),
                ]
              : [],
          )
          .toReversed()
          .toSpliced(0, 0, ...launcher)
        const managedSettings = managed.map((entry) =>
          entry.type === "document"
            ? ConfigTrust.trust(
                new ConfigManaged.Document({ ...entry, info: new Info({ ...entry.info, policies: undefined }) }),
              )
            : entry,
        )
        // Integration documents load right after managed policies: every remote, user, and project layer overrides
        // their settings, and since policies evaluate earliest-loaded first, only managed policies outrank theirs.
        // Global entries sit below explicit and direct files; project directories rank above them.
        const globalSupplementary = sources.global
          ? yield* loadDirectory(sources.global, references, "global", ConfigDiscovery.globalNames).pipe(Effect.orDie)
          : []
        const lockdown = ManagedPolicy.statements(managedPolicies)
        const integrated = yield* Effect.forEach(integrations.values(), (document) =>
          supplies(lockdown, document.integrationID, document.connection).pipe(
            Effect.map((allowed) => {
              const result = ConfigIntegration.result(document, allowed)
              ConfigTrust.trust(result.document)
              return result
            }),
          ),
        )
        const wellknownDocuments = yield* Effect.forEach(yield* loadWellknown(references).pipe(Effect.orDie), (entry) =>
          supplies(lockdown, entry.integrationID).pipe(
            Effect.map((allowed) =>
              allowed
                ? entry.documents
                : entry.documents.map((document) =>
                    ConfigTrust.trust(
                      new ConfigIntegration.WellKnownDocument({
                        ...document,
                        info: new Info({ policies: document.info.policies }),
                      }),
                    ),
                  ),
            ),
          ),
        )
        const below = [
          ...managedPolicies,
          ...integrated.map((result) => result.document),
          ...wellknownDocuments.flat(),
          ...globalSupplementary,
          ...explicit,
          ...project.entries,
        ]
        // JOLLI: a managed service runs no formatter or language server, whatever any layer says (v1 #99).
        const launcherSettings = managedRoot
          ? [ConfigTrust.trust(new Document({ type: "document", info: new Info({ formatter: false, lsp: false }) }))]
          : []
        const above = [...content, ...managedSettings, ...launcherSettings]
        // Config can't read the Flag service, which reads Config, so it resolves project_overlay from everything but
        // the overlay itself.
        const overlay = FlagResolve.resolve({ entries: [...below, ...above], channel: app.channel, overrides })
          .project_overlay.enabled
          ? yield* ConfigDiscovery.overlay(options)
          : undefined
        const effective = overlay ? { ...sources, project: [...sources.project, overlay] } : sources
        const extra = overlay?.present
          ? yield* loadDirectory(overlay.path, references, "project", ConfigDiscovery.names, true).pipe(Effect.orDie)
          : []
        const flags = FlagResolve.resolve({ entries: [...below, ...extra, ...above], channel: app.channel, overrides })
        const documents = host
          .documents()
          .filter((entry) => !entry.flag || flags[entry.flag].enabled)
          .map((entry) => ConfigTrust.trust(entry.document))
        const defaults = host
          .defaults()
          .filter((entry) => !entry.flag || flags[entry.flag].enabled)
          .map((entry) => ConfigTrust.trust(entry.document))
        const configs = [
          ...managedPolicies,
          ...documents,
          ...below.slice(managedPolicies.length),
          ...extra,
          ...above,
          ...defaults,
        ]
        if (isolation.active())
          yield* Effect.forEach(configs, (entry) => {
            if (entry.type !== "document" || ConfigTrust.isTrusted(entry)) return Effect.void
            const settings = [
              ...(entry.info.shell ? ["shell"] : []),
              ...(entry.info.worktree?.directory ? ["worktree.directory"] : []),
            ]
            if (settings.length === 0) return Effect.void
            return Effect.logWarning("untrusted configuration settings ignored during isolation", {
              source: entry.path,
              settings,
            })
          })
        return {
          project,
          cached: !!cached,
          integrationResults: new Map(integrated.map((result) => [result.document.integrationID, result])),
          configs,
          sources: effective,
          isInput: yield* ConfigWatch.inputs(effective, references),
        }
      })

      const initial = yield* ConfigDiscovery.discover(options)
      let { configs, isInput, sources, integrationResults, project } = yield* load(initial)
      const updates = yield* PubSub.unbounded<Watcher.Update>()
      const watched = yield* FiberMap.make<string>()
      const reconcile = Effect.fn("Config.reconcileWatches")(function* (sources: ConfigDiscovery.Sources) {
        const plan = ConfigWatch.plan(sources)
        for (const key of Array.from(watched, ([key]) => key)) {
          if (!plan.has(key)) yield* FiberMap.remove(watched, key)
        }
        for (const [key, target] of plan) {
          let real = target.path
          const ready = Effect.gen(function* () {
            real = yield* fs.resolve(target.path)
            yield* requestReload
          })
          yield* watcher.subscribe(target, ready).pipe(
            Effect.flatMap(
              Stream.runForEach((update) =>
                Effect.gen(function* () {
                  yield* PubSub.publish(updates, update)
                  if (isInput(update.path)) return yield* requestReload
                  // Native watches can report the canonical path even after the root was deleted.
                  if (real === target.path || !FSUtil.contains(real, update.path)) return
                  if (isInput(path.join(target.path, path.relative(real, update.path)))) yield* requestReload
                }),
              ),
            ),
            FiberMap.run(watched, key, { onlyIfMissing: true, startImmediately: true }),
          )
        }
      })

      const reloadUnlocked = Effect.gen(function* () {
        const next = yield* load(yield* ConfigDiscovery.discover(options), project)
        const recovered = retrying && !next.cached
        isInput = next.isInput
        integrationResults = next.integrationResults
        yield* reconcile(next.sources)
        const compatibilityChanged =
          !isDeepStrictEqual(sources.claude, next.sources.claude) ||
          !isDeepStrictEqual(sources.agents, next.sources.agents)
        if (!recovered && isDeepStrictEqual(configs, next.configs) && !compatibilityChanged) {
          // Retain the published directory objects and their agent snapshots, but track the latest file references.
          project = { entries: project.entries, references: next.project.references }
          return
        }
        project = next.project
        sources = next.sources
        configs = next.configs
        yield* bus.publish(Event.Updated, {})
        if (recovered) {
          retrying = false
          retries = 0
          yield* FiberHandle.clear(retry)
        }
      }).pipe(
        Effect.onError(() => (retrying ? retryLater : Effect.void)),
        Effect.withSpan("Config.reload"),
      )

      const reload = () => reloadLock.withPermit(reloadUnlocked)

      // Subscribe eagerly so synchronous watch readiness isn't dropped.
      const pendingReloads = yield* PubSub.subscribe(reloads)
      yield* Stream.fromSubscription(pendingReloads).pipe(
        Stream.debounce("100 millis"),
        Stream.runForEach(() =>
          reload().pipe(Effect.catchCause((cause) => Effect.logError("failed to reload config", { cause }))),
        ),
        Effect.forkScoped({ startImmediately: true }),
      )
      yield* bus.subscribe(Credential.Event.Switched).pipe(
        Stream.filter(() => !Isolation.locked(isolation)),
        Stream.filterEffect((event) =>
          wellknown.entries().pipe(
            Effect.map((entries) => entries.some((entry) => entry.integrationID === event.data.integrationID)),
            Effect.orElseSucceed(() => false),
          ),
        ),
        Stream.runForEach(() =>
          reload().pipe(Effect.catchCause((cause) => Effect.logError("failed to reload wellknown config", { cause }))),
        ),
        Effect.forkScoped({ startImmediately: true }),
      )
      const wellknownPolling = yield* FiberHandle.make<void, never>()
      const wellknownLoop = Effect.gen(function* () {
        while (wellknown.snapshot().length > 0) {
          yield* Effect.sleep("10 minutes")
          if (!wellknown.snapshot().length) return
          yield* Effect.gen(function* () {
            const changed = yield* wellknown
              .refresh()
              .pipe(
                Effect.catch((error) =>
                  Effect.logWarning("failed to refresh wellknown manifests", { error }).pipe(Effect.as(false)),
                ),
              )
            if (!changed) yield* reload()
          }).pipe(Effect.catchCause((cause) => Effect.logWarning("failed to refresh wellknown config", { cause })))
        }
      })
      const syncWellknownPoll = Effect.suspend(() =>
        wellknown.snapshot().length > 0
          ? FiberHandle.run(wellknownPolling, wellknownLoop, { onlyIfMissing: true })
          : FiberHandle.clear(wellknownPolling),
      )
      yield* bus.subscribe(WellKnown.Event.Updated).pipe(
        Stream.runForEach(() =>
          reload().pipe(
            Effect.catchCause((cause) => Effect.logError("failed to reload wellknown sources", { cause })),
            Effect.andThen(syncWellknownPoll),
          ),
        ),
        Effect.forkScoped({ startImmediately: true }),
      )
      yield* syncWellknownPoll
      yield* reloadLock.withPermit(reconcile(sources))

      const update = Effect.fn("Config.update")(
        function* (patch: Patch) {
          const directory = initial.global ?? AbsolutePath.make(globalService.config)
          const candidates = ConfigDiscovery.globalNames.toReversed().map((name) => path.join(directory, name))
          const target = yield* Effect.findFirstFilter(candidates, (filepath) =>
            Effect.gen(function* () {
              yield* paths
                .assert(filepath, "read")
                .pipe(Effect.mapError((cause) => new FSUtil.FileSystemError({ method: "config.update", cause })))
              if (!(yield* fs.isFile(filepath))) return Result.failVoid
              const text = yield* ProtectedFile.readStringSafe(paths, fs, filepath)
              if (text === undefined) return Result.failVoid
              if (patch.shell === null) {
                // Clearing a setting edits the file that supplied it, which can be a lower-priority file.
                const root = parseTree(text)
                if (!root || !findNodeAtLocation(root, ["shell"])) return Result.failVoid
              }
              return Result.succeed({ filepath, text })
            }),
          )
          if (patch.shell === null && Option.isNone(target)) return
          const file = Option.getOrElse(target, () => ({
            filepath: path.join(directory, `${Brand.bin}.jsonc`),
            text: "{}\n",
          }))
          const updated = yield* Effect.try({
            try: () =>
              applyEdits(
                file.text,
                modify(file.text, ["shell"], patch.shell ?? undefined, {
                  formattingOptions: { tabSize: 2, insertSpaces: true },
                }),
              ),
            catch: (cause) => new FSUtil.FileSystemError({ method: "config.update", cause }),
          })
          yield* fs.writeWithDirs(file.filepath, updated.endsWith("\n") ? updated : `${updated}\n`)
          yield* requestReload
        },
        (effect) => updateLock.withPermit(effect),
      )

      // JOLLI: a managed service keeps the global compatibility roots and only the project's own.
      const compatibilityRoots = Effect.fnUntraced(function* (roots: readonly AbsolutePath[], name: string) {
        const own = roots.filter((root) => root === path.join(globalService.home, name))
        if (restricted && !managed) return yield* Effect.filter(own, fs.isDir)
        const kept = new Set([...own, ...(yield* inProject(roots.filter((root) => !own.includes(root))))])
        return yield* Effect.filter(
          roots.filter((root) => kept.has(root)),
          fs.isDir,
        )
      })

      return Service.of({
        projectTrust: trust.inspect,
        entries: Effect.fnUntraced(function* () {
          return configs
        }),
        compatibility: () =>
          Effect.all({
            claude: compatibilityRoots(sources.claude, ".claude"),
            agents: compatibilityRoots(sources.agents, ".agents"),
          }),
        changes: () => Stream.fromPubSub(updates),
        update,
        integration: Effect.fn("Config.integration")(
          function* (integrationID, document) {
            if (!isDeepStrictEqual(integrations.get(integrationID), document)) {
              const previous = integrations.get(integrationID)
              integrations.delete(integrationID)
              if (document) integrations.set(integrationID, document)
              const failed = yield* reloadUnlocked.pipe(
                Effect.provide(context),
                Effect.as(false),
                Effect.catchCause((cause) =>
                  Effect.logError("failed to reload integration config", { integrationID, cause }).pipe(
                    Effect.as(true),
                  ),
                ),
              )
              if (failed) {
                integrations.delete(integrationID)
                if (previous) integrations.set(integrationID, previous)
                // Fail closed with a stripped policies-only document so a failed reload never registers denied providers.
                return document ? ConfigIntegration.result(document, false) : { _tag: "Cleared" as const }
              }
            }
            return integrationResults.get(integrationID) ?? { _tag: "Cleared" as const }
          },
          (effect) => reloadLock.withPermit(effect),
        ),
      })
    }),
  )

export function configured(options?: Options) {
  return makeLocationNode({
    service: Service,
    layer: layer(options),
    deps: [
      Watcher.node,
      Bus.node,
      FSUtil.node,
      Global.node,
      Location.node,
      Credential.node,
      WellKnown.node,
      AppProcess.node,
      App.node,
      ConfigHost.node,
      Isolation.node,
      ProtectedPaths.node,
      HostPrograms.node,
      ProjectTrust.node,
      JolliHost.node,
    ],
  })
}

export const node = configured()
