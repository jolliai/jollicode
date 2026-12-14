import { Brand } from "@opencode/util/brand"
import { BrandEnv } from "@opencode/util/brand-env"
import { canonicalFilePath } from "@opencode/util/canonical-file-path"
import { sharesDefaultDatabase } from "@opencode/util/channel"
import { sameDirectory } from "@opencode/util/path"
import { Effect, FileSystem, Option, Schema } from "effect"
import path from "node:path"
import { OPENCODE_CHANNEL } from "./version"

export function databasePath(data: string) {
  const selected = BrandEnv.get("DB")
  if (selected !== undefined) return selected === ":memory:" ? selected : path.resolve(data, selected)
  const shared = ["1", "true"].includes(BrandEnv.get("DISABLE_CHANNEL_DB") ?? "")
  return defaultDatabasePath(data, shared ? "prod" : OPENCODE_CHANNEL)
}

export function defaultDatabasePath(data: string, channel: string) {
  const suffix = sharesDefaultDatabase(channel) ? "" : `-${channel.replace(/[^a-zA-Z0-9._-]/g, "-")}`
  return path.resolve(data, `${Brand.bin}${suffix}.db`)
}

class InvalidDatabasePath extends Schema.TaggedError<InvalidDatabasePath>()("InvalidDatabasePath", {
  path: Schema.String,
  detail: Schema.String,
  override: Schema.optional(Schema.String),
}) {
  override get message() {
    const source = this.override ? `the path configured by ${this.override}` : "the database path"
    return `Cannot access the selected database at ${this.path}. Check ${source} and its symbolic links. ${this.detail}`
  }
}

function invalidDatabasePath(file: string, cause: unknown) {
  return new InvalidDatabasePath({
    path: file,
    detail: cause instanceof Error ? cause.message : String(cause),
    override: BrandEnv.getEntry("DB")?.key,
  })
}

export const sameDatabase = Effect.fnUntraced(function* (file: string, owner: string) {
  if (file === ":memory:" || owner === ":memory:") return false
  if (sameDirectory(file, owner)) return true
  const fs = yield* FileSystem.FileSystem
  const ownerFile = yield* fs.stat(owner).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound" || error.reason._tag === "BadResource",
      () => Effect.undefined,
    ),
  )
  const selectedFile = yield* fs.stat(file).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.undefined,
    ),
    Effect.catchIf(
      (error) => error.reason._tag === "BadResource",
      (error) => Effect.fail(invalidDatabasePath(file, error)),
    ),
  )
  if (selectedFile && ownerFile) {
    const selectedInode = Option.getOrUndefined(selectedFile.ino)
    const ownerInode = Option.getOrUndefined(ownerFile.ino)
    if (selectedInode && ownerInode) return selectedFile.dev === ownerFile.dev && selectedInode === ownerInode
  }

  // A starting service can advertise the file before opening it. Compare what SQLite would open on both paths.
  const ownerPath = yield* Effect.tryPromise({
    try: () =>
      canonicalFilePath(owner).catch((error: NodeJS.ErrnoException) => {
        // Missing directories can be created by SQLite setup. Only unusable registered paths are skipped here.
        if (error.code === "ELOOP" || error.code === "ENOTDIR") return undefined
        throw error
      }),
    catch: (cause) => new Error(`Cannot resolve the registered database at ${owner}`, { cause }),
  })
  if (ownerPath === undefined) return false
  const selectedPath = yield* Effect.tryPromise({
    try: () => canonicalFilePath(file),
    catch: (cause) => invalidDatabasePath(file, cause),
  })
  return sameDirectory(selectedPath, ownerPath)
})
