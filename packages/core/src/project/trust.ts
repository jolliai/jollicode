export * as ProjectTrust from "./trust"

import path from "path"
import { and, eq } from "drizzle-orm"
import { Cause, Context, Deferred, Effect, Layer, Option, Schedule, Schema, type Scope } from "effect"
import { Database } from "../database/database"
import { makeGlobalNode } from "../effect/app-node"
import { Flag } from "../flag/flag"
import { Global } from "../global"
import { AbsolutePath } from "../schema"
import { EffectFlock } from "../util/effect-flock"
import { Confinement } from "./confinement"
import { ProjectTrustTable } from "./sql"
import { ProjectTrustContent } from "./trust-content"
import { ProjectTrustItems } from "./trust-items"
import { ProjectTrustRoot } from "./trust-root"

/**
 * `plain`: the project brings nothing that needs trust. `restricted`: it does, and the user has not trusted this exact
 * content. `trusted`: they have.
 */
export type State = "plain" | "restricted" | "trusted"
export type Decision = "trusted" | "declined"
export type Target = ProjectTrustRoot.Target

export interface Problem {
  readonly reason: "too_large" | "unreadable" | "database"
  readonly path?: string
}

export interface Report {
  readonly state: State
  /** The user looked at this content and chose not to trust it, so there is no reason to ask again. */
  readonly declined: boolean
  /** The user decided about other content of this repository before, and not yet about this one. */
  readonly changed?: boolean
  readonly root?: AbsolutePath
  readonly items: readonly ProjectTrustItems.Item[]
  /** Missing when the content could not be read. Such a project cannot be trusted. */
  readonly fingerprint?: string
  readonly content?: ProjectTrustContent.Content
  readonly problem?: Problem
}

export type Loss = "revoked" | "changed"

/** The trust of one open project. After `load` it only ever tightens: more trust needs the project to be opened again. */
export interface Guard {
  readonly report: () => Report
  readonly state: () => State
  /**
   * Compares a trusted project with what was opened. Any difference, or trust that is gone, makes it restricted. It reads
   * the files every time: the agent may just have changed the one that is about to run, and an earlier result or a file
   * watcher could miss that.
   */
  readonly check: Effect.Effect<State>
  /** Only looks for the saved decision, which is quick enough to do before every permission decision. */
  readonly recorded: Effect.Effect<State>
  /** Whether the project was trusted when it was opened and is not any more. */
  readonly tightened: () => boolean
  /** Waits until a trusted project is restricted: its trust was `revoked`, or its content `changed`. */
  readonly lost: Effect.Effect<Loss>
  /** Waits until a project that is restricted only because the database failed when it was opened proves to be trusted. */
  readonly recovered: Effect.Effect<void>
  /** Reads project files for the current state, again if they changed meanwhile. Call it before anything uses `state`. */
  readonly load: <A, E, R>(read: (state: State) => Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
}

/** How often an open project looks whether another process removed its trust. One read by primary key each time. */
const RECORDED = "2 seconds"

/** Long enough for an editor or Git to finish replacing files. */
const SETTLED = "200 millis"

/** The project is not what the user was shown, so their answer does not apply to it. */
export class ChangedError extends Schema.TaggedErrorClass<ChangedError>()("ProjectTrust.ChangedError", {}) {}

export class StoreError extends Schema.TaggedErrorClass<StoreError>()("ProjectTrust.StoreError", {
  cause: Schema.Defect(),
}) {}

export interface Interface {
  /** Never fails: whatever cannot be checked is restricted. */
  readonly inspect: (target: Target) => Effect.Effect<Report>
  readonly decide: (
    input: Target & { readonly fingerprint: string; readonly decision: Decision },
  ) => Effect.Effect<Report, ChangedError | StoreError>
  /** Like `inspect`, but first waits for another process that may be about to record its own change to the project. */
  readonly settle: (target: Target) => Effect.Effect<Report>
  /**
   * Changes a project without losing its trust. `write` makes the change and returns what the entries should be now;
   * trust moves to the new content only if that is exactly what is there. Returning undefined leaves trust behind.
   */
  readonly update: <E, R>(
    target: Target,
    write: (before: Report) => Effect.Effect<ProjectTrustContent.Entries | undefined, E, R>,
  ) => Effect.Effect<Report, E | EffectFlock.LockError, R>
  /** While the scope is open, Git commands in a restricted project run without the programs its config names. */
  readonly open: (target: Target) => Effect.Effect<Guard, never, Scope.Scope>
  /**
   * Forgets every decision about the repository, for all of its worktrees. Returns how many there were. With `decline`,
   * the user is not asked again about the content that is there now.
   */
  readonly revoke: (target: Target, options?: { readonly decline?: boolean }) => Effect.Effect<number, StoreError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/ProjectTrust") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const global = yield* Global.Service
    const flock = yield* EffectFlock.Service
    /** What is open in this process, so that removing trust here does not wait for each one's next check. */
    const opened = new Set<{ readonly root: () => AbsolutePath | undefined; readonly recorded: Guard["recorded"] }>()

    const read = Effect.fnUntraced(function* (target: Target) {
      const [root, content] = yield* Effect.all(
        [
          Effect.tryPromise(() => ProjectTrustRoot.resolve(target)),
          Effect.tryPromise({ try: () => ProjectTrustContent.read(target, global), catch: (error) => error }),
        ],
        { concurrency: "unbounded" },
      )
      return { root, content, items: ProjectTrustItems.list(content, target) }
    })

    const recorded = (root: AbsolutePath, fingerprint: string) =>
      db
        .select({ decision: ProjectTrustTable.decision })
        .from(ProjectTrustTable)
        .where(and(eq(ProjectTrustTable.root, root), eq(ProjectTrustTable.fingerprint, fingerprint)))
        .get()

    const decided = (root: AbsolutePath) =>
      db
        .select({ decision: ProjectTrustTable.decision })
        .from(ProjectTrustTable)
        .where(eq(ProjectTrustTable.root, root))
        .limit(1)
        .get()

    const look = Effect.fnUntraced(function* (target: Target) {
      return yield* Effect.gen(function* () {
        const { root, content, items } = yield* read(target)
        const base = { root, items, content, fingerprint: content.fingerprint, declined: false }
        if (!items.length) return { ...base, state: "plain" } satisfies Report
        return yield* Effect.gen(function* (): Effect.fn.Return<Report, unknown> {
          const row = yield* recorded(root, content.fingerprint)
          return {
            ...base,
            state: row?.decision === "trusted" ? "trusted" : "restricted",
            declined: row?.decision === "declined",
            changed: !row && !!(yield* decided(root)),
          } satisfies Report
        }).pipe(
          stored,
          Effect.catch((error) =>
            Effect.logWarning("cannot read project trust", { error }).pipe(
              Effect.as<Report>({ ...base, state: "restricted", problem: { reason: "database" } }),
            ),
          ),
        )
      }).pipe(
        Effect.catchDefect((error) => Effect.fail(error)),
        Effect.catch((error) =>
          Effect.logWarning("cannot check project content", { directory: target.directory, error }).pipe(
            Effect.as<Report>({
              state: "restricted",
              declined: false,
              items: [],
              problem:
                error instanceof ProjectTrustContent.ContentError
                  ? { reason: error.reason, path: error.path }
                  : { reason: "unreadable" },
            }),
          ),
        ),
      )
    })

    const inspect = Effect.fn("ProjectTrust.inspect")(function* (target: Target) {
      const report = yield* look(target)
      if (report.problem?.reason !== "unreadable" && report.problem?.reason !== "database") return report
      // A file can disappear between listing a directory and reading it, and another process can keep the database busy.
      return yield* Effect.sleep(SETTLED).pipe(Effect.andThen(look(target)))
    })

    const decide = Effect.fn("ProjectTrust.decide")(function* (
      input: Target & { readonly fingerprint: string; readonly decision: Decision },
    ) {
      const { root, content, items } = yield* read(input).pipe(Effect.mapError(() => new ChangedError()))
      if (content.fingerprint !== input.fingerprint) return yield* new ChangedError()
      yield* db
        .insert(ProjectTrustTable)
        .values({ root, fingerprint: content.fingerprint, decision: input.decision })
        .onConflictDoUpdate({
          target: [ProjectTrustTable.root, ProjectTrustTable.fingerprint],
          set: { decision: input.decision },
        })
        .run()
        .pipe(stored)
      return {
        root,
        items,
        content,
        fingerprint: content.fingerprint,
        declined: input.decision === "declined",
        state: !items.length ? "plain" : input.decision === "trusted" ? "trusted" : "restricted",
      } satisfies Report
    })

    const settle = Effect.fn("ProjectTrust.settle")(function* (target: Target) {
      const report = yield* inspect(target)
      if (report.state !== "restricted" || report.declined || !report.root) return report
      return yield* inspect(target).pipe(
        flock.withLock(lock(report.root)),
        Effect.catch((error) =>
          Effect.logWarning("cannot wait for changes to a project", { directory: target.directory, error }).pipe(
            Effect.as(report),
          ),
        ),
      )
    })

    /** False when the trust that the change started from is gone. */
    const renew = (root: AbsolutePath, before: Report, fingerprint: string) =>
      db
        .transaction(
          (tx) =>
            Effect.gen(function* () {
              if (before.state === "trusted") {
                const row = yield* tx
                  .select({ decision: ProjectTrustTable.decision })
                  .from(ProjectTrustTable)
                  .where(
                    and(eq(ProjectTrustTable.root, root), eq(ProjectTrustTable.fingerprint, before.fingerprint ?? "")),
                  )
                  .get()
                if (row?.decision !== "trusted") return false
              }
              yield* tx
                .insert(ProjectTrustTable)
                .values({ root, fingerprint, decision: "trusted" })
                .onConflictDoUpdate({
                  target: [ProjectTrustTable.root, ProjectTrustTable.fingerprint],
                  set: { decision: "trusted" },
                })
                .run()
              return true
            }),
          // It reads before it writes, which fails if another process writes in between.
          { behavior: "immediate" },
        )
        .pipe(stored)

    const update: Interface["update"] = Effect.fn("ProjectTrust.update")(function* (target, write) {
      const root = yield* Effect.tryPromise(() => ProjectTrustRoot.resolve(target)).pipe(Effect.option)
      if (Option.isNone(root)) {
        yield* write(yield* inspect(target))
        return yield* inspect(target)
      }
      return yield* Effect.gen(function* () {
        const before = yield* inspect(target)
        const expected = yield* write(before)
        const after = yield* inspect(target)
        if (before.state === "restricted" || after.state !== "restricted") return after
        if (!expected || !after.content || !ProjectTrustContent.same(expected, after.content.entries)) return after
        const renewed = yield* renew(root.value, before, after.content.fingerprint).pipe(
          Effect.catch((error) => Effect.logWarning("cannot save project trust", { error }).pipe(Effect.as(false))),
        )
        if (!renewed) return after
        return { ...after, state: "trusted" as const, declined: false, problem: undefined }
      }).pipe(flock.withLock(lock(root.value)))
    })

    const open = Effect.fn("ProjectTrust.open")(function* (target: Target) {
      // Managed mode has its own rules and never asks for trust.
      const managed: Report = { state: "plain", declined: false, items: [] }
      if (Flag.JOLLICODE_MANAGED_CLI) {
        return {
          report: () => managed,
          state: () => managed.state,
          check: Effect.succeed(managed.state),
          recorded: Effect.succeed(managed.state),
          tightened: () => false,
          lost: Effect.never,
          recovered: Effect.never,
          load: (read) => read(managed.state),
        } satisfies Guard
      }

      const project = target.worktree === path.parse(target.worktree).root ? target.directory : target.worktree
      let report = managed
      let release: (() => void) | undefined
      yield* Effect.addFinalizer(() => Effect.sync(() => release?.()))
      const lost = Deferred.makeUnsafe<Loss>()
      const use = (next: Report, loss: Loss = "changed") => {
        const loses = report.state === "trusted" && next.state === "restricted"
        const previous = release
        release = Confinement.open(project, next.state === "restricted")
        previous?.()
        report = next
        // Last, because whoever waits for it reads the state at once.
        if (loses) Deferred.doneUnsafe(lost, Effect.succeed(loss))
      }
      use(yield* settle(target))

      const recovered = Deferred.makeUnsafe<void>()
      if (report.problem?.reason === "database" && report.root && report.fingerprint) {
        yield* recorded(report.root, report.fingerprint).pipe(
          stored,
          Effect.retry(Schedule.spaced("1 second")),
          Effect.andThen((row) => (row?.decision === "trusted" ? Deferred.succeed(recovered, undefined) : Effect.void)),
          Effect.forkScoped,
        )
      }

      /**
       * Whether the user's decision on the content that is open still exists. A database that cannot be read does not say
       * that it is gone, and stopping every reply for a busy one would help nobody.
       */
      const remembered = Effect.gen(function* () {
        if (!report.root || !report.fingerprint) return false
        return yield* recorded(report.root, report.fingerprint).pipe(
          Effect.map((row) => row?.decision === "trusted"),
          stored,
          Effect.catch((error) => Effect.logWarning("cannot read project trust", { error }).pipe(Effect.as(true))),
        )
      })
      const unchanged = (now: Report) =>
        now.fingerprint === report.fingerprint && (now.state === report.state || now.problem?.reason === "database")
      const stillRecorded = Effect.gen(function* () {
        if (report.state !== "trusted" || (yield* remembered)) return report.state
        use({ ...report, state: "restricted" }, "revoked")
        return report.state
      })
      const entry = { root: () => report.root, recorded: stillRecorded }
      // Without this, a command that already runs would go on until something else happens in the project.
      yield* stillRecorded.pipe(
        Effect.delay(RECORDED),
        Effect.repeat({ while: (state) => state === "trusted" }),
        Effect.forkScoped,
      )
      opened.add(entry)
      yield* Effect.addFinalizer(() => Effect.sync(() => opened.delete(entry)))

      return {
        recorded: stillRecorded,
        tightened: () => Deferred.isDoneUnsafe(lost),
        lost: Deferred.await(lost),
        recovered: Deferred.await(recovered),
        report: () => report,
        state: () => report.state,
        check: Effect.gen(function* () {
          if (report.state !== "trusted") return report.state
          if (unchanged(yield* look(target))) return report.state
          // Files are often replaced in several steps, so only a difference that stays counts.
          yield* Effect.sleep(SETTLED)
          const now = yield* look(target)
          if (unchanged(now)) return report.state
          use({ ...now, state: "restricted" }, (yield* remembered) ? "changed" : "revoked")
          return report.state
        }),
        load: (read) =>
          Effect.gen(function* () {
            for (let attempt = 0; attempt < 3 && report.state !== "restricted"; attempt++) {
              const result = yield* read(report.state)
              const now = yield* inspect(target)
              if (unchanged(now)) return result
              use(now)
            }
            use({ ...report, state: "restricted" })
            return yield* read(report.state)
          }),
      } satisfies Guard
    })

    const revoke = Effect.fn("ProjectTrust.revoke")(function* (
      target: Target,
      options?: { readonly decline?: boolean },
    ) {
      const root = yield* Effect.tryPromise({
        try: () => ProjectTrustRoot.resolve(target),
        catch: (cause) => new StoreError({ cause }),
      })
      const fingerprint = options?.decline ? (yield* inspect(target)).fingerprint : undefined
      const removed = yield* db
        .transaction((tx) =>
          Effect.gen(function* () {
            const rows = yield* tx
              .delete(ProjectTrustTable)
              .where(eq(ProjectTrustTable.root, root))
              .returning({ fingerprint: ProjectTrustTable.fingerprint })
              .all()
            if (fingerprint)
              yield* tx.insert(ProjectTrustTable).values({ root, fingerprint, decision: "declined" }).run()
            return rows
          }),
        )
        .pipe(stored)
      yield* Effect.forEach(
        [...opened].filter((item) => item.root() === root),
        (item) => item.recorded,
        { discard: true },
      )
      return removed.length
    })

    return Service.of({ inspect, settle, decide, update, open, revoke })
  }),
)

function lock(root: AbsolutePath) {
  return `project-trust:${root}`
}

/** SQLite reports some failures, such as a missing table, as defects. */
function stored<A, E, R>(effect: Effect.Effect<A, E, R>) {
  return effect.pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.fail(new StoreError({ cause: Cause.squash(cause) })),
    ),
  )
}

export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node, Global.node, EffectFlock.node] })
