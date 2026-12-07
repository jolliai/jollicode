export * as WritableRoots from "./writable-roots.js"

import { Brand } from "@opencode/util/brand"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Hash } from "@opencode/util/hash"
import { and, eq, gte, lt, or } from "drizzle-orm"
import { Context, Effect, Layer, Schema } from "effect"
import path from "node:path"
import type { Session } from "@opencode/schema/session"
import { Database } from "./database/database.js"
import { Isolation } from "./isolation.js"
import { ProtectedPaths } from "./isolation/paths.js"
import { KVTable } from "./kv/sql.js"
import { Location } from "./location.js"
import { SessionTable } from "./session/sql.js"

export class Error extends Schema.TaggedError<Error>()("WritableRoots.Error", { message: Schema.String }) {}

export interface Interface {
  readonly roots: (sessionID?: Session.ID) => Effect.Effect<readonly string[], Error>
  readonly contains: (absolute: string, sessionID?: Session.ID) => Effect.Effect<boolean, Error>
  readonly pin: (sessionID: Session.ID) => Effect.Effect<void, Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/WritableRoots") {}

const Pin = Schema.Struct({ root: Schema.NullOr(Schema.String), projectID: Schema.String })
const Worktree = Schema.Struct({ root: Schema.String, directory: Schema.String })
const prefix = "isolation:writable-roots:v1:"
const locationKey = (directory: string) => `${prefix}location:${path.resolve(directory)}`
const managedKey = (directory: string) => `${prefix}managed:${directory}`
const treePrefix = (root: string) => `${prefix}tree:${Hash.sha256(root)}:`
const failure = (cause: unknown) => new Error({ message: `Unable to establish writable roots: ${String(cause)}` })

const infrastructure = Effect.gen(function* () {
  return {
    fs: yield* FSUtil.Service,
    paths: yield* ProtectedPaths.Service,
    global: yield* Global.Service,
    db: (yield* Database.Service).db,
  }
})

const read = Effect.fnUntraced(function* (services: Effect.Success<typeof infrastructure>, key: string) {
  return (yield* services.db.select({ value: KVTable.value }).from(KVTable).where(eq(KVTable.key, key)).get())?.value
})

// Pins are append-only: a reload, another request, or repository edits cannot widen an existing boundary.
const save = Effect.fnUntraced(function* (
  services: Effect.Success<typeof infrastructure>,
  key: string,
  value: typeof Pin.Type,
) {
  yield* services.db.insert(KVTable).values({ key, value }).onConflictDoNothing().run()
  return yield* Schema.decodeUnknownEffect(Pin)(yield* read(services, key))
})

const resolveDirectoryPin = Effect.fnUntraced(function* (
  services: Effect.Success<typeof infrastructure>,
  directory: string,
  projectID: string,
) {
  const opened = yield* services.paths.canonical(directory)
  const home = yield* services.paths.canonical(services.global.home)
  const application = yield* Effect.forEach(
    [services.global.data, services.global.config, services.global.state, services.global.cache, services.global.tmp],
    (directory) => services.paths.canonical(directory),
  )
  const forbidden = (root: string) => {
    if (application.some((directory) => FSUtil.contains(directory, root))) return true
    if (FSUtil.contains(root, home)) return true
    if (!FSUtil.contains(home, root)) return false
    const first = path.relative(home, root).split(path.sep)[0] ?? ""
    return first.startsWith(".") || first === "Library"
  }
  for (let current = opened; ; current = path.dirname(current)) {
    const managed = yield* read(services, managedKey(current))
    if (managed !== undefined) return yield* Schema.decodeUnknownEffect(Pin)(managed)
    const marker = path.join(current, ".git")
    const info = yield* services.fs.lstat(marker).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    )
    // A repository at the home directory or above it (such as a dotfiles checkout) is not a project boundary.
    if (info && FSUtil.contains(current, home)) break
    if (info) {
      const common =
        info.type === "Directory"
          ? yield* services.fs.readFileString(path.join(marker, "commondir")).pipe(
              Effect.catchIf(
                (error) => error.reason._tag === "NotFound",
                () => Effect.succeed(undefined),
              ),
            )
          : undefined
      const valid =
        info.type === "Directory" &&
        (!common || FSUtil.contains(marker, yield* services.paths.canonical(path.resolve(marker, common.trim()))))
      return {
        root: valid && !forbidden(current) && (yield* services.paths.classify(current)) === "ordinary" ? current : null,
        projectID,
      }
    }
    if (path.dirname(current) === current) break
  }
  return {
    root: !forbidden(opened) && (yield* services.paths.classify(opened)) === "ordinary" ? opened : null,
    projectID,
  }
})

const storedDirectoryPin = Effect.fnUntraced(function* (
  services: Effect.Success<typeof infrastructure>,
  directory: string,
) {
  const stored = yield* read(services, locationKey(directory))
  if (stored !== undefined) return yield* Schema.decodeUnknownEffect(Pin)(stored)
})

const directoryPin = Effect.fnUntraced(function* (
  services: Effect.Success<typeof infrastructure>,
  directory: string,
  projectID: string,
) {
  const stored = yield* storedDirectoryPin(services, directory)
  if (stored) return stored
  const pin = yield* resolveDirectoryPin(services, directory, projectID).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Location writable root unavailable; keeping project writes ungranted", {
        directory,
        error,
      }).pipe(Effect.as({ root: null, projectID })),
    ),
  )
  return yield* save(services, locationKey(directory), pin)
})

const worktreeSource = Effect.fnUntraced(function* (
  services: Effect.Success<typeof infrastructure>,
  sourceDirectory: string,
  projectID: string,
) {
  const source = yield* directoryPin(services, sourceDirectory, projectID)
  if (!source.root) return yield* new Error({ message: "The source directory has no writable project root." })
  return { root: source.root, projectID: source.projectID }
})

/** Checked before a strategy creates anything, so a source without a writable root leaves no worktree behind. */
export const requireWorktreeSource = Effect.fn("WritableRoots.requireWorktreeSource")(function* (
  sourceDirectory: string,
  projectID: string,
) {
  yield* worktreeSource(yield* infrastructure, sourceDirectory, projectID)
}, Effect.mapError(failure))

/** Called only after the application created a worktree; discovery never grants write access. */
export const registerWorktree = Effect.fn("WritableRoots.registerWorktree")(function* (
  sourceDirectory: string,
  directory: string,
  projectID: string,
) {
  const services = yield* infrastructure
  const source = yield* worktreeSource(services, sourceDirectory, projectID)
  const data = yield* services.paths.canonical(services.global.data)
  const worktrees = path.join(data, "worktree")
  const target = yield* services.paths.canonical(directory)
  if (target === worktrees || !FSUtil.contains(worktrees, target))
    return yield* new Error({ message: "Managed worktrees must stay inside the application worktree directory." })
  // The application just created this directory, so a record left by a worktree deleted outside it is stale.
  yield* forgetWorktree(yield* Database.Service, target)
  yield* save(services, managedKey(target), source)
  yield* services.db
    .insert(KVTable)
    .values({
      key: `${treePrefix(source.root)}${Hash.sha256(target)}`,
      value: { root: source.root, directory: target },
    })
    .onConflictDoNothing()
    .run()
}, Effect.mapError(failure))

export const forgetWorktree = Effect.fn("WritableRoots.forgetWorktree")(function* (
  database: Database.Interface,
  directory: string,
) {
  const stored = yield* database.db
    .select({ value: KVTable.value })
    .from(KVTable)
    .where(eq(KVTable.key, managedKey(directory)))
    .get()
  if (!stored) return
  const pinned = yield* Schema.decodeUnknownEffect(Pin)(stored.value)
  yield* database.db
    .delete(KVTable)
    .where(
      or(
        eq(KVTable.key, managedKey(directory)),
        pinned.root ? eq(KVTable.key, `${treePrefix(pinned.root)}${Hash.sha256(directory)}`) : undefined,
      ),
    )
    .run()
}, Effect.mapError(failure))

/** Global persistence also runs at Session admission, before a fork can lose its verified source link. */
export const persistence = Effect.gen(function* () {
  const services = yield* infrastructure
  const isolation = yield* Isolation.Service
  const get = Effect.fnUntraced(function* (
    sessionID: Session.ID,
    candidate?: typeof Pin.Type,
    seen = new Set<Session.ID>(),
  ): Effect.fn.Return<typeof Pin.Type, unknown> {
    if (seen.has(sessionID)) return yield* new Error({ message: "Session ancestry is cyclic." })
    seen.add(sessionID)
    const key = `${prefix}session:${sessionID}`
    const stored = yield* read(services, key)
    if (stored !== undefined) return yield* Schema.decodeUnknownEffect(Pin)(stored)
    const session = yield* services.db
      .select({
        directory: SessionTable.directory,
        projectID: SessionTable.project_id,
        parentID: SessionTable.parent_id,
        sourceID: SessionTable.source_session_id,
      })
      .from(SessionTable)
      .where(eq(SessionTable.id, sessionID))
      .get()
    if (!session) return yield* new Error({ message: "Cannot pin an unknown session." })
    const inherited = session.parentID ?? session.sourceID
    const pinned = inherited
      ? yield* get(inherited, undefined, seen)
      : candidate
        ? ((yield* storedDirectoryPin(services, session.directory)) ??
          (yield* save(services, locationKey(session.directory), candidate)))
        : { root: null, projectID: session.projectID }
    return yield* save(services, key, pinned)
  })
  return {
    get: (sessionID: Session.ID) => get(sessionID).pipe(Effect.mapError(failure)),
    pin: (sessionID: Session.ID) =>
      isolation.active() ? get(sessionID).pipe(Effect.asVoid, Effect.mapError(failure)) : Effect.void,
    prepare: Effect.fnUntraced(function* (sessionID: Session.ID, directory: string, projectID: string) {
      if (!isolation.active()) return
      // The cold path can touch a slow filesystem. Only the winning pin is written in the event transaction.
      return yield* Effect.gen(function* () {
        return (
          (yield* storedDirectoryPin(services, directory)) ??
          (yield* resolveDirectoryPin(services, directory, projectID))
        )
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Session writable root unavailable; keeping project writes ungranted", {
            sessionID,
            directory,
            error,
          }).pipe(Effect.as(undefined)),
        ),
      )
    }),
    created: (sessionID: Session.ID, candidate?: typeof Pin.Type) =>
      isolation.active() ? get(sessionID, candidate).pipe(Effect.asVoid, Effect.mapError(failure)) : Effect.void,
  }
})

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const isolation = yield* Isolation.Service
    const location = yield* Location.Service
    const services = yield* infrastructure
    const persisted = yield* persistence
    if (!isolation.active() || location.workspaceID)
      return Service.of({
        roots: () => Effect.succeed([]),
        contains: () => Effect.succeed(false),
        pin: () => Effect.void,
      })
    const opened = yield* directoryPin(services, location.directory, location.project.id).pipe(Effect.orDie)
    const home = yield* services.paths.canonical(services.global.home).pipe(Effect.orDie)
    const data = yield* services.paths.canonical(services.global.data).pipe(Effect.orDie)
    const config = yield* services.paths.canonical(services.global.config).pipe(Effect.orDie)
    const roots: Interface["roots"] = Effect.fn("WritableRoots.roots")(function* (sessionID?: Session.ID) {
      const pinned = sessionID ? yield* persisted.get(sessionID) : opened
      const registered = pinned.root
        ? yield* services.db
            .select({ value: KVTable.value })
            .from(KVTable)
            .where(and(gte(KVTable.key, treePrefix(pinned.root)), lt(KVTable.key, `${treePrefix(pinned.root)}\uffff`)))
            .all()
        : []
      const managed = yield* Effect.forEach(registered, (row) => Schema.decodeUnknownEffect(Worktree)(row.value))
      const builtins = [
        path.join(home, `.${Brand.bin}`, "plan"),
        path.join(data, "tool-output"),
        ...[path.join(data, "memory"), path.join(config, "project")].flatMap((base) => {
          const target = path.join(base, pinned.projectID)
          return target !== base && FSUtil.contains(base, target)
            ? [base.endsWith("project") ? path.join(target, "skills") : target]
            : []
        }),
      ]
      const candidates = [...(pinned.root ? [pinned.root] : []), ...managed.map((item) => item.directory), ...builtins]
      // Replacing a pinned directory with a symlink must not redirect the sandbox's writable bind mount.
      return [
        ...new Set(
          yield* Effect.filter(candidates, (directory) =>
            services.paths.canonical(directory).pipe(Effect.map((target) => target === directory)),
          ),
        ),
      ]
    }, Effect.mapError(failure))
    return Service.of({
      roots,
      pin: persisted.pin,
      contains: (absolute, sessionID) =>
        Effect.gen(function* () {
          const target = yield* services.paths.canonical(absolute)
          const reserved = [path.join(data, "worktree"), path.join(data, "memory"), path.join(config, "project")].find(
            (directory) => FSUtil.contains(directory, target),
          )
          return (yield* roots(sessionID)).some(
            (root) => FSUtil.contains(root, target) && (!reserved || FSUtil.contains(reserved, root)),
          )
        }).pipe(Effect.mapError(failure)),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Isolation.node, ProtectedPaths.node, Location.node, Global.node, FSUtil.node, Database.node],
})
