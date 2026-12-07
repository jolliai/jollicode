import fs from "node:fs/promises"
import path from "node:path"
import { Effect, PlatformError, Stream } from "effect"
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import type { Driver } from "./driver.js"
import type { ProtectedPaths } from "../isolation/paths.js"
import { ProtectedFile } from "../isolation/file.js"
import { ProtectedDirectory } from "../isolation/directory.js"
import { ProtectedTarget } from "../isolation/target.js"
import { Failed, NotFound, paginate, WrongKind, type FileInfo, type Files, type FileType } from "./files.js"

const STREAM_CHUNK_BYTES = 64 * 1024

/**
 * The host filesystem binding. Deliberately raw node:fs rather than effect's
 * FileSystem service or FSUtil: the contract needs lstat semantics (stat
 * reports "symlink"), and effect's node FileSystem stat always follows
 * symlinks. Content operations share their handle verification with indirect config readers.
 */
export const makeLocalDriver = (spawner: ChildProcessSpawner["Service"], paths: ProtectedPaths.Interface): Driver => {
  const boundDirectories = paths.active() && ProtectedDirectory.supported
  const guard = (value: string, access: ProtectedPaths.Access) =>
    Effect.gen(function* () {
      yield* paths.assert(value, access)
      if (!paths.active()) return
      const expected = (yield* ProtectedFile.Expected)?.get(value)
      if (expected !== undefined && !(yield* ProtectedFile.sameDestination(expected, yield* paths.canonical(value))))
        return yield* new ProtectedTarget.Inaccessible({
          message: `Isolation blocks a changed file destination: ${value}`,
        })
    }).pipe(Effect.mapError((cause) => new Failed({ path: value, cause })))
  const overrides: Files = {
    read: (value, range) =>
      Effect.gen(function* () {
        if (paths.active())
          return yield* Effect.scoped(
            Effect.gen(function* () {
              const opened = yield* ProtectedFile.open(paths, value, "read")
              const bytes = yield* Effect.tryPromise({
                try: () =>
                  range === undefined ? opened.handle.readFile() : readRange(opened.handle, range.offset, range.length),
                catch: (cause) => new Failed({ path: value, cause }),
              })
              return {
                info: { type: "file" as const, size: Number(opened.info.size), mtimeMs: Number(opened.info.mtimeMs) },
                bytes,
              }
            }),
          ).pipe(Effect.mapError((cause) => failure(value, cause, true, true)))
        yield* guard(value, "read")
        const info = yield* stat(value, true)
        if (info.type !== "file") return yield* new WrongKind({ path: value, actual: info.type })
        if (range === undefined) {
          const bytes = yield* attempt(value, () => fs.readFile(value), true)
          return { info, bytes }
        }
        if (range.length === 0) return { info, bytes: new Uint8Array(0) }
        const bytes = yield* attempt(
          value,
          async () => {
            const handle = await fs.open(value, "r")
            try {
              return await readRange(handle, range.offset, range.length)
            } finally {
              await handle.close()
            }
          },
          true,
        )
        return { info, bytes }
      }),
    stat: (value) =>
      boundDirectories
        ? ProtectedDirectory.stat(paths, value).pipe(
            Effect.map(
              (info): FileInfo => ({ type: fileType(info), size: Number(info.size), mtimeMs: Number(info.mtimeMs) }),
            ),
            Effect.mapError((cause) => failure(value, cause, true)),
          )
        : guard(value, "read").pipe(Effect.andThen(stat(value, false))),
    list: (value) =>
      boundDirectories
        ? ProtectedDirectory.list(paths, value).pipe(
            Effect.map((entries) => entries.map((entry) => ({ name: entry.name, type: fileType(entry) }))),
            Effect.mapError((cause) => failure(value, cause, true, true)),
          )
        : Effect.gen(function* () {
            yield* guard(value, "read")
            const info = yield* stat(value, true)
            if (info.type !== "directory") return yield* new WrongKind({ path: value, actual: info.type })
            const entries = yield* attempt(value, () => fs.readdir(value, { withFileTypes: true }), true)
            const visible = paths.active()
              ? yield* Effect.filter(entries, (entry) =>
                  paths.classify(path.join(value, entry.name)).pipe(
                    Effect.map((kind) => kind !== "secret"),
                    Effect.orElseSucceed(() => false),
                  ),
                )
              : entries
            return visible.map((entry) => ({ name: entry.name, type: fileType(entry) }))
          }),
    write: (value, bytes) =>
      paths.active()
        ? Effect.scoped(
            Effect.gen(function* () {
              if (!boundDirectories) {
                yield* guard(value, "write")
                yield* attempt(value, () => fs.mkdir(path.dirname(value), { recursive: true }))
              }
              const opened = yield* ProtectedFile.open(paths, value, "write", {
                parents: boundDirectories,
                contents: bytes,
              })
              if (opened.created) return
              yield* attempt(value, async () => {
                await opened.handle.truncate(0)
                await opened.handle.writeFile(bytes)
              })
            }),
          ).pipe(Effect.mapError((cause) => (cause instanceof Failed ? cause : new Failed({ path: value, cause }))))
        : guard(value, "write").pipe(
            Effect.andThen(
              attempt(value, async () => {
                await fs.mkdir(path.dirname(value), { recursive: true })
                await fs.writeFile(value, bytes)
              }),
            ),
          ),
    remove: (value) =>
      boundDirectories
        ? ProtectedDirectory.remove(paths, value).pipe(Effect.mapError((cause) => failure(value, cause)))
        : guard(value, "write").pipe(
            Effect.andThen(attempt(value, () => fs.rm(value, { recursive: true, force: true }))),
          ),
    move: (from, to) =>
      boundDirectories
        ? ProtectedDirectory.move(paths, from, to).pipe(Effect.mapError((cause) => failure(from, cause, true)))
        : Effect.gen(function* () {
            yield* guard(from, "write")
            yield* guard(to, "write")
            yield* stat(from, false)
            const destination = yield* stat(to, false).pipe(
              Effect.map((info) => (info.type === "directory" ? path.join(to, path.basename(from)) : to)),
              Effect.catchIf(
                (error) => error instanceof NotFound,
                () => Effect.succeed(to),
              ),
            )
            yield* guard(destination, "write")
            yield* attempt(from, () => fs.rename(from, destination))
          }),
    mkdir: (value) =>
      boundDirectories
        ? ProtectedDirectory.mkdir(paths, value).pipe(Effect.mapError((cause) => failure(value, cause)))
        : guard(value, "write").pipe(
            Effect.andThen(attempt(value, () => fs.mkdir(value, { recursive: true }).then(() => undefined))),
          ),
    append: (value, bytes) =>
      paths.active()
        ? Effect.scoped(
            Effect.gen(function* () {
              if (!boundDirectories) yield* guard(value, "write")
              const opened = yield* ProtectedFile.open(paths, value, "write", { append: true, contents: bytes })
              if (opened.created) return
              yield* attempt(value, () => opened.handle.writeFile(bytes))
            }),
          ).pipe(Effect.mapError((cause) => (cause instanceof Failed ? cause : new Failed({ path: value, cause }))))
        : guard(value, "write").pipe(Effect.andThen(attempt(value, () => fs.appendFile(value, bytes)))),
    realpath: (value) =>
      boundDirectories
        ? ProtectedDirectory.realpath(paths, value).pipe(Effect.mapError((cause) => failure(value, cause, true)))
        : guard(value, "read").pipe(Effect.andThen(attempt(value, () => fs.realpath(value), true))),
    stream: (value, options) =>
      options?.bytesToRead !== undefined && options.bytesToRead <= 0
        ? Stream.empty
        : paths.active()
          ? Stream.unwrap(
              ProtectedFile.open(paths, value, "read").pipe(
                Effect.mapError((cause) => failure(value, cause, true, true)),
                Effect.map((opened) =>
                  paginate(options, STREAM_CHUNK_BYTES, (offset, length) =>
                    ProtectedFile.verify(paths, value, opened, "read").pipe(
                      Effect.mapError((cause) => new Failed({ path: value, cause })),
                      Effect.andThen(attempt(value, () => readRange(opened.handle, offset, length), true)),
                    ),
                  ),
                ),
              ),
            )
          : Stream.unwrap(
              Effect.map(
                Effect.acquireRelease(
                  guard(value, "read").pipe(Effect.andThen(attempt(value, () => fs.open(value, "r"), true))),
                  (handle) => Effect.promise(() => handle.close()).pipe(Effect.ignore),
                ),
                (handle) =>
                  paginate(options, STREAM_CHUNK_BYTES, (offset, length) =>
                    attempt(value, () => readRange(handle, offset, length), true),
                  ),
              ),
            ),
  }

  return { spawner, overrides }
}

const readRange = async (handle: fs.FileHandle, offset: number, length: number) => {
  const buffer = new Uint8Array(length)
  const result = await handle.read(buffer, 0, length, offset)
  return buffer.subarray(0, result.bytesRead)
}

const stat = (value: string, follow: boolean) =>
  attempt(value, () => (follow ? fs.stat(value) : fs.lstat(value)), true).pipe(
    Effect.map((stats): FileInfo => ({ type: fileType(stats), size: stats.size, mtimeMs: stats.mtimeMs })),
  )

const fileType = (entry: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }): FileType => {
  if (entry.isFile()) return "file"
  if (entry.isDirectory()) return "directory"
  if (entry.isSymbolicLink()) return "symlink"
  return "other"
}

function attempt<A>(value: string, run: () => Promise<A>): Effect.Effect<A, Failed>
function attempt<A>(value: string, run: () => Promise<A>, missing: true): Effect.Effect<A, NotFound | Failed>
function attempt<A>(value: string, run: () => Promise<A>, missing = false) {
  return Effect.tryPromise({
    try: run,
    catch: (cause) =>
      missing && isMissing(cause) ? new NotFound({ path: value }) : new Failed({ path: value, cause }),
  })
}

const isMissing = (cause: unknown): boolean => {
  if (cause instanceof PlatformError.PlatformError)
    return cause.reason._tag === "NotFound" || isMissing(cause.reason.cause)
  return (
    cause !== null &&
    typeof cause === "object" &&
    "code" in cause &&
    (cause.code === "ENOENT" || cause.code === "ENOTDIR")
  )
}

function failure(value: string, cause: unknown): Failed
function failure(value: string, cause: unknown, missing: true): NotFound | Failed
function failure(value: string, cause: unknown, missing: true, kind: true): NotFound | WrongKind | Failed
function failure(value: string, cause: unknown, missing = false, kind = false) {
  if (cause instanceof Failed || (kind && cause instanceof WrongKind)) return cause
  if (missing && isMissing(cause)) return new NotFound({ path: value })
  return new Failed({ path: value, cause })
}

export * as EnvironmentLocal from "./local.js"
