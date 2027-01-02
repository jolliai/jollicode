export * as ProjectTrust from "./trust.js"

import type { ProjectTrustSchema } from "@opencode/schema/project-trust"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { and, desc, eq, inArray } from "drizzle-orm"
import { Context, Effect, Layer, Schema, Semaphore } from "effect"
import { LocationEvent } from "@opencode/schema/location-event"
import { Bus } from "../bus.js"
import type { Config } from "../config.js"
import { ConfigDiscovery } from "../config/discovery.js"
import { Database } from "../database/database.js"
import { Git } from "../git.js"
import { Isolation } from "../isolation.js"
import { Location } from "../location.js"
import { type AbsolutePath, RelativePath } from "../schema.js"
import { ProjectTrustTable } from "./sql.js"
import { ProjectTrustContent } from "./trust-content.js"
import { ProjectTrustGenerated } from "./trust-generated.js"
import { ProjectTrustItems } from "./trust-items.js"
import { ProjectTrustRoot } from "./trust-root.js"

export type State = ProjectTrustSchema.State
export type Report = ProjectTrustSchema.Report

export class Changed extends Schema.TaggedError<Changed>()("ProjectTrust.Changed", {}) {}
export class Unavailable extends Schema.TaggedError<Unavailable>()("ProjectTrust.Unavailable", {}) {}

export interface Interface {
  readonly root: Effect.Effect<AbsolutePath, Unavailable>
  readonly load: (sources: ConfigDiscovery.Sources, options?: Config.Options) => Effect.Effect<Report>
  readonly inspect: Effect.Effect<Report>
  readonly restricted: Effect.Effect<boolean>
  /** Whether this instance has to restart after a decision. One that never loaded project code keeps running. */
  readonly outdated: Effect.Effect<boolean>
  readonly decide: (
    fingerprint: string,
    decision: "trusted" | "declined",
  ) => Effect.Effect<AbsolutePath, Changed | Unavailable>
  readonly revoke: Effect.Effect<AbsolutePath, Unavailable>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/ProjectTrust") {}

// A pin grants only its startup directory, but revocation applies to the whole repository across Location reloads.
const revoked = new WeakMap<Config.Options, Set<AbsolutePath>>()

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const location = yield* Location.Service
    const global = yield* Global.Service
    const bus = yield* Bus.Service
    const database = yield* Database.Service
    const isolation = yield* Isolation.Service
    const fs = yield* FSUtil.Service
    const git = yield* Git.Service
    const repository = git.repo
      .discover(location.project.directory)
      .pipe(Effect.flatMap((found) => (found ? Effect.succeed(found) : Effect.fail(new Unavailable()))))
    const generated = ProjectTrustGenerated.find(location.project.directory, {
      ignored: (names) =>
        repository.pipe(
          Effect.flatMap((found) =>
            git.index.ignored({ repository: found, paths: names.map((name) => RelativePath.make(name)) }),
          ),
          Effect.runPromise,
        ),
      tracked: () => repository.pipe(Effect.flatMap(git.index.tracked), Effect.runPromise),
    })
    const target = { directory: location.directory, worktree: location.project.directory }
    // A provider's directory need not exist on this host. Never share a local approval for a namesake path.
    const available = !Isolation.managed(isolation) && location.workspaceID === undefined
    const root =
      location.workspaceID !== undefined
        ? Effect.fail(new Unavailable())
        : Effect.tryPromise({
            try: () => ProjectTrustRoot.resolve(target),
            catch: () => new Unavailable(),
          })
    let options: Config.Options | undefined
    let previous: string | undefined
    // `loaded` stays as it was: what an instance loaded keeps running in it after the instance loses its trust.
    let opened: { loaded: State; state: State; fingerprint?: string; root?: AbsolutePath } | undefined

    // A startup pin is local to the operator's directory and process. Never write it to the shared database.
    const pinned = (key: AbsolutePath) => {
      const approval = options?.projectApproval
      if (!options || !approval || revoked.get(options)?.has(key)) return
      return FSUtil.resolve(approval.directory) === FSUtil.resolve(location.directory)
        ? approval.fingerprint
        : undefined
    }

    // Use the same directory walk and options as Config, before its personal overlay is appended.
    const discover = Effect.suspend(() => ConfigDiscovery.discover(options)).pipe(
      Effect.provideService(Location.Service, location),
      Effect.provideService(Global.Service, global),
      Effect.provideService(FSUtil.Service, fs),
    )
    const read = Effect.fnUntraced(function* (sources?: ConfigDiscovery.Sources) {
      const files = sources ?? (yield* discover)
      const key = yield* root
      const content = yield* Effect.tryPromise({
        try: () => ProjectTrustContent.read(target, global, files, isolation.active(), generated),
        catch: (error) => error,
      })
      return { key, content, items: ProjectTrustItems.list(content, target) }
    })
    const check = Effect.fnUntraced(function* (sources?: ConfigDiscovery.Sources): Effect.fn.Return<Report> {
      if (!available) return { available, active: "restricted", state: "restricted", declined: false, items: [] }
      const next = yield* read(sources).pipe(
        Effect.flatMap((current) =>
          Effect.gen(function* () {
            const fingerprint = current.content.fingerprint
            const pin = pinned(current.key)
            if (!opened && current.items.length && pin !== undefined && pin !== fingerprint)
              yield* Effect.logWarning("The project does not match --trust-fingerprint and stays restricted", {
                directory: location.directory,
                fingerprint,
              })
            // Read both candidates together. A v2 decision always wins, including an explicit decline.
            const lookup = current.items.length && pin !== fingerprint
            const legacy = lookup && ProjectTrustContent.legacyFingerprint(current.content)
            const exact = eq(ProjectTrustTable.fingerprint, fingerprint)
            const decision = lookup
              ? yield* database.db
                  .select({ decision: ProjectTrustTable.decision })
                  .from(ProjectTrustTable)
                  .where(
                    and(
                      eq(ProjectTrustTable.root, current.key),
                      legacy ? inArray(ProjectTrustTable.fingerprint, [fingerprint, legacy]) : exact,
                    ),
                  )
                  .orderBy(desc(exact))
                  .limit(1)
                  .get()
                  .pipe(Effect.mapError(() => new Unavailable()))
              : undefined
            // A mismatched pin blocks saved approvals, but still honors a dismissal for these bytes.
            const approved = pin === undefined ? decision?.decision === "trusted" : pin === fingerprint
            const state: State = !current.items.length ? "plain" : approved ? "trusted" : "restricted"
            return {
              state,
              fingerprint,
              root: current.key,
              items: current.items,
              declined: decision?.decision === "declined",
            }
          }),
        ),
        Effect.catchCause((cause) => {
          const failure = cause.reasons.find((reason) => reason._tag === "Fail")
          const error = failure?.error
          const reason =
            error instanceof ProjectTrustContent.ContentError
              ? error.reason
              : error instanceof Unavailable
                ? "database"
                : "unreadable"
          return Effect.succeed({
            state: "restricted" as const,
            items: [],
            declined: false,
            problem: {
              reason,
              ...(error instanceof ProjectTrustContent.ContentError && { path: error.path }),
            } as const,
            fingerprint: undefined,
            root: undefined,
          })
        }),
      )
      // A running instance can lose trust. Granting it requires a fresh Location and freshly loaded plugins.
      if (!opened) opened = { loaded: next.state, state: next.state, fingerprint: next.fingerprint, root: next.root }
      // An unreadable snapshot blocks this operation without revoking a previously opened instance.
      if (
        !("problem" in next) &&
        (next.state === "restricted" ||
          ((next.state !== "plain" || opened.state !== "plain") &&
            (opened.root !== next.root || opened.fingerprint !== next.fingerprint)))
      )
        opened.state = "restricted"
      const status = JSON.stringify([
        opened.state,
        next.state,
        next.fingerprint,
        next.declined,
        "problem" in next && next.problem.reason,
      ])
      const changed = previous !== undefined && previous !== status
      previous = status
      if (changed) yield* bus.publish(LocationEvent.ProjectTrustUpdated, {}, { location })
      return {
        available,
        active: opened.state,
        state: next.state,
        declined: next.declined,
        items: next.items,
        ...(next.fingerprint && { fingerprint: next.fingerprint }),
        ...("problem" in next && { problem: next.problem }),
      }
    })
    // Parallel tool calls all check. One at a time, those after the first find the finished trace instead of repeating it.
    const lock = Semaphore.makeUnsafe(1)
    const report = (sources?: ConfigDiscovery.Sources) => lock.withPermit(check(sources))
    const inspect = report()
    const decide = Effect.fn("ProjectTrust.decide")(function* (fingerprint: string, decision: "trusted" | "declined") {
      if (!available) return yield* new Unavailable()
      const current = yield* read().pipe(Effect.mapError(() => new Changed()))
      if (current.content.fingerprint !== fingerprint) return yield* new Changed()
      yield* database.db
        .insert(ProjectTrustTable)
        .values({ root: current.key, fingerprint, decision })
        .onConflictDoUpdate({ target: [ProjectTrustTable.root, ProjectTrustTable.fingerprint], set: { decision } })
        .run()
        .pipe(Effect.mapError(() => new Unavailable()))
      return current.key
    })
    return Service.of({
      root,
      load: (sources, settings) =>
        Effect.suspend(() => {
          options = settings
          return report(sources)
        }),
      inspect,
      restricted: Effect.map(inspect, (info) => info.active === "restricted" || !!info.problem),
      outdated: Effect.map(inspect, (info) =>
        opened?.loaded === "trusted"
          ? // It runs project code, which has to stop unless that is certainly still approved.
            info.active === "restricted" || info.state !== "trusted"
          : // It runs none, so only stop it if it can load more now.
            info.active === "restricted" && info.state !== "restricted",
      ),
      decide,
      revoke: Effect.gen(function* () {
        if (!available) return yield* new Unavailable()
        const key = yield* root
        yield* database.db
          .delete(ProjectTrustTable)
          .where(eq(ProjectTrustTable.root, key))
          .run()
          .pipe(Effect.mapError(() => new Unavailable()))
        if (options?.projectApproval) {
          const roots = revoked.get(options) ?? new Set<AbsolutePath>()
          roots.add(key)
          revoked.set(options, roots)
        }
        if (opened) opened.state = "restricted"
        return key
      }),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Bus.node, Location.node, Global.node, Database.node, Git.node, Isolation.node, FSUtil.node],
})
