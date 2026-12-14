export * as Database from "./database.js"

import { EffectDrizzleSqlite } from "./drizzle.js"
import { sqliteLayer, sqliteLayerOpen, supportsForeignKeyToggle, supportsTuningPragmas } from "#sqlite"
import { Context, Effect, Exit, Layer, Option, Schema, Scope } from "effect"
import type { SqlClient } from "effect/sql"
import { Global } from "@opencode/util/global"
import { canonicalFilePath } from "@opencode/util/canonical-file-path"
import { Flock } from "@opencode/util/flock"
import { closeSync, existsSync, openSync } from "node:fs"
import { chmod, mkdir } from "node:fs/promises"
import { dirname, isAbsolute, join } from "path"
import { DatabaseMigration } from "./migration.js"
import { StorageFailure } from "./storage-failure.js"
import { makeGlobalNode } from "@opencode/util/effect/app-node"

const makeDatabase = EffectDrizzleSqlite.makeWithDefaults()
type DatabaseShape = Effect.Success<typeof makeDatabase>
const STARTUP_BUSY_TIMEOUT_MS = 100

export interface Interface {
  db: DatabaseShape
  readonly file?: { readonly requested: string; readonly canonical: string }
}

export const Options = Schema.Struct({
  path: Schema.optional(Schema.String),
})
export type Options = typeof Options.Type

export class Service extends Context.Service<Service, Interface>()("@opencode/storage/Database") {}

export class DatabaseOwnerError extends Error {
  constructor(file: string, cause: unknown) {
    super(`Database already belongs to another service: ${file}. Use that service or stop it first.`, { cause })
  }
}

/** A server owns the canonical database for its lifetime, independently of its channel, XDG state or port. */
export const acquireOwner = Effect.fn("Database.acquireOwner")(function* (options: Options = {}) {
  if (options.path === ":memory:") return options.path
  if (!options.path) return
  const global = yield* Effect.serviceOption(Global.Service)
  const requested = isAbsolute(options.path)
    ? options.path
    : join(Option.isSome(global) ? global.value.data : Global.Path.data, options.path)
  const file = yield* Effect.tryPromise(() => prepareDatabasePath(requested))
  yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        Flock.acquire(`database-server:${file}`, {
          dir: join(dirname(file), ".jollicode-server-locks"),
          processBound: true,
          timeoutMs: 0,
        }),
      catch: (cause) =>
        cause instanceof Flock.TimeoutError
          ? new DatabaseOwnerError(file, cause)
          : new Error(`Could not acquire database service ownership: ${file}`, { cause }),
    }),
    (lease) => Effect.promise(lease.release),
  )
  return file
})

async function prepareDatabasePath(requested: string) {
  const file = await canonicalFilePath(requested)
  await mkdir(dirname(file), { recursive: true })
  return file
}

// Only a database file the user opens imports their legacy auth.json; in-memory and injected databases belong to
// embedders and tests, which must not pick up the user's credentials.
const databaseLayer = (file?: Interface["file"]) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const db = yield* makeDatabase
      // An injected Durable Object client may run under a non-workerd module condition in tests.
      const durableObject = EffectDrizzleSqlite.managesTransactionsNatively(db.$client)

      if (supportsTuningPragmas && !durableObject) {
        // Bun's native busy wait blocks this event loop, including a local initializer that holds the lock.
        yield* db.run(`PRAGMA busy_timeout = ${STARTUP_BUSY_TIMEOUT_MS}`)
        yield* db.run("PRAGMA journal_mode = WAL").pipe(Effect.retry(StorageFailure.startupRetry))
        yield* db.run("PRAGMA synchronous = NORMAL")
        yield* db.run("PRAGMA cache_size = -64000")
      }
      // Durable Object SQLite always enforces foreign keys and rejects the pragma.
      if (supportsForeignKeyToggle && !durableObject) yield* db.run("PRAGMA foreign_keys = ON")
      yield* DatabaseMigration.apply(db, { legacyCredentials: file !== undefined })
      if (supportsTuningPragmas && !durableObject) yield* db.run("PRAGMA busy_timeout = 5000")

      return { db, file }
    }).pipe(Effect.annotateLogs(file ? { databasePath: file.canonical } : {}), Effect.orDie),
  )

export function layer(options: Options = { path: ":memory:" }, ownedPath?: string) {
  const filename = options.path ?? ":memory:"
  if (filename === ":memory:") return databaseLayer().pipe(Layer.provide(sqliteLayer({ filename })))
  return Layer.unwrap(
    Effect.gen(function* () {
      const requested = isAbsolute(filename) ? filename : join((yield* Global.Service).data, filename)
      // Keep the lease's target even if a symlink changes after the server binds its health listener.
      const file = ownedPath ?? (yield* Effect.promise(() => prepareDatabasePath(requested)))
      yield* Effect.promise(() => restrictToOwner(file))
      const connection = Layer.effectContext(
        Effect.scope.pipe(
          Effect.flatMap((scope) =>
            Effect.flatMap(Scope.fork(scope), (attempt) =>
              Layer.buildWithScope(
                sqliteLayerOpen({ filename: file, busyTimeout: STARTUP_BUSY_TIMEOUT_MS }),
                attempt,
              ).pipe(Effect.onError((cause) => Scope.close(attempt, Exit.failCause(cause)))),
            ).pipe(
              Effect.retry(StorageFailure.startupRetry),
              Effect.annotateLogs({ databasePath: file }),
              Effect.orDie,
            ),
          ),
        ),
      )
      return databaseLayer({ requested, canonical: file }).pipe(Layer.provide(connection))
    }),
  )
}

// SQLite creates new sidecars with the database's mode, but does not tighten existing sidecars.
// Windows relies on the user profile directory's inherited ACLs instead of POSIX modes.
async function restrictToOwner(filename: string) {
  if (process.platform === "win32") return
  // Opening and closing an existing database can release another connection's POSIX locks.
  // Open only a newly created file. A competing process may already have opened an existing one.
  if (!existsSync(filename)) {
    try {
      closeSync(openSync(filename, "ax", 0o600))
    } catch (cause) {
      if (!(cause instanceof Error && "code" in cause && cause.code === "EEXIST")) throw cause
    }
  }
  await chmod(filename, 0o600)
  await Promise.all(
    [`${filename}-wal`, `${filename}-shm`].map((file) =>
      chmod(file, 0o600).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error
      }),
    ),
  )
}

// The database service over an injected SqlClient, for runtimes that receive
// database storage instead of opening a filesystem path. Any client provided
// here still goes through the pragma guards and migrations; Global is required
// because migrations may read it (the v1 import). Each Durable Object builds
// this layer over its own storage.
export const layerFromClient: Layer.Layer<Service, never, SqlClient.SqlClient | Global.Service> = databaseLayer()

export function configured(options?: Options, ownedPath?: string) {
  return makeGlobalNode({ service: Service, layer: layer(options, ownedPath), deps: [Global.node] })
}

/** `configured`, but over an injected SqlClient layer instead of a filesystem path. */
export function configuredClient(client: Layer.Layer<SqlClient.SqlClient>) {
  return makeGlobalNode({
    service: Service,
    layer: layerFromClient.pipe(Layer.provide(client)),
    deps: [Global.node],
  })
}

export const node = configured({ path: ":memory:" })
