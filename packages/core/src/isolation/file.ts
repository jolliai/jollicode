export * as ProtectedFile from "./file.js"

import { randomUUID } from "node:crypto"
import { constants, type BigIntStats } from "node:fs"
import fs from "node:fs/promises"
import { Effect, PlatformError } from "effect"
import type { FSUtil } from "@opencode/util/fs-util"
import type { ProtectedPaths } from "./paths.js"
import { Expected, Inaccessible, sameDestination } from "./target.js"
import { ProtectedDirectory } from "./directory.js"
import { WrongKind } from "../environment/files.js"
export { Expected, sameDestination } from "./target.js"

type Opened = {
  readonly handle: fs.FileHandle
  readonly info: BigIntStats
  readonly physical: string
  readonly created: boolean
  verified?: BigIntStats
}

const attempt = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))) })

const STAGED = /^\.jollicode-write-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
// A staged write lasts one writeFile; an older staged name is left by a process that died before unlinking it.
const STALE_MS = 10 * 60 * 1000
const swept = new Map<string, number>()
// link(2) fails with these where the filesystem has no hard links (vfat, exFAT, vboxsf, some FUSE mounts).
const unlinkable = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"])

/** Best effort: remove staged names a crashed process left in this directory, at most once per interval. */
const sweep = Effect.fnUntraced(
  function* (parent: ProtectedDirectory.Entry["parent"]) {
    // A removed directory's inode can be reused before this cache expires.
    const key = `${parent.info.dev}:${parent.info.ino}:${parent.info.birthtimeNs}`
    const now = Date.now()
    if (now - (swept.get(key) ?? -Infinity) < STALE_MS) return
    // Forgetting a directory only lets it be swept again sooner.
    if (swept.size >= 1024) swept.clear()
    swept.set(key, now)
    const names = yield* attempt(() => fs.readdir(ProtectedDirectory.relative(parent)))
    yield* Effect.forEach(
      names.filter((name) => STAGED.test(name)),
      (name) => {
        const file = ProtectedDirectory.relative(parent, name)
        return attempt(() => fs.lstat(file)).pipe(
          Effect.flatMap((info) =>
            info.isFile() && now - info.mtimeMs > STALE_MS ? attempt(() => fs.unlink(file)) : Effect.void,
          ),
          Effect.ignore,
        )
      },
      { discard: true },
    )
  },
  // Like ProtectedDirectory's calls, these name the directory only by its descriptor: it must stay open until each
  // pending syscall settles, or a reused descriptor number could point the unlink into another directory.
  (effect) => Effect.ignore(effect).pipe(Effect.uninterruptible),
)

/** Verify the opened object, rather than reopening a pathname that passed an earlier check. */
export const verify = Effect.fn("ProtectedFile.verify")(function* (
  paths: ProtectedPaths.Interface,
  absolute: string,
  opened: Opened,
  access: ProtectedPaths.Access,
) {
  if (!paths.active()) return
  const physical = yield* paths.handlePath(opened.handle.fd)
  if (!(yield* sameDestination(opened.physical, physical)))
    return yield* new Inaccessible({ message: `Isolation blocks a changed file destination: ${absolute}` })
  const current = yield* attempt(() => fs.stat(physical, { bigint: true }))
  const info = yield* attempt(() => opened.handle.stat({ bigint: true }))
  if (!info.isFile() || info.nlink === 0n || current.dev !== info.dev || current.ino !== info.ino)
    return yield* new Inaccessible({ message: `Isolation cannot verify the opened file: ${absolute}` })
  // One unchanged open object needs one alias scan, not a fresh scan for every 64 KiB of a large file.
  if (
    opened.verified?.dev === info.dev &&
    opened.verified.ino === info.ino &&
    opened.verified.nlink === info.nlink &&
    opened.verified.ctimeNs === info.ctimeNs
  )
    return
  yield* paths.assert(physical, access, info)
  opened.verified = info
})

/** Writes deliberately omit O_TRUNC: no bytes change before the handle has been verified. */
export const open = Effect.fn("ProtectedFile.open")(function* (
  paths: ProtectedPaths.Interface,
  absolute: string,
  access: ProtectedPaths.Access,
  options: { append?: boolean; parents?: boolean; contents?: Uint8Array } = {},
) {
  const entry =
    paths.active() && ProtectedDirectory.supported
      ? yield* ProtectedDirectory.target(paths, absolute, access, true, options.parents)
      : undefined
  if (!entry) yield* paths.assert(absolute, access)
  const physical = entry?.physical ?? (paths.active() ? yield* paths.canonical(absolute) : absolute)
  const source = entry ? ProtectedDirectory.relative(entry.parent, entry.name || undefined) : physical
  const expected = (yield* Expected)?.get(absolute)
  if (paths.active() && expected !== undefined && !(yield* sameDestination(expected, physical)))
    return yield* new Inaccessible({ message: `Isolation blocks a changed file destination: ${absolute}` })
  const before = yield* attempt(() => fs.stat(source, { bigint: true })).pipe(
    Effect.catchIf(
      (error) => access === "write" && "code" in error && error.code === "ENOENT",
      () => Effect.undefined,
    ),
  )
  // Do not open devices or wait for a FIFO. A regular file can still be replaced between stat and open.
  if (paths.active() && before && !before.isFile())
    return yield* new WrongKind({ path: absolute, actual: ProtectedDirectory.fileType(before) })
  const flags =
    (access === "read" ? constants.O_RDONLY : constants.O_WRONLY) |
    (access === "write" && !before ? constants.O_CREAT | constants.O_EXCL : 0) |
    (options.append ? constants.O_APPEND : 0) |
    (paths.active() ? (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0) : 0)
  const staged =
    entry && !before && options.contents !== undefined
      ? {
          entry,
          file: ProtectedDirectory.relative(entry.parent, `.jollicode-write-${randomUUID()}`),
          bytes: options.contents,
        }
      : undefined
  if (staged) yield* sweep(staged.entry.parent)
  const handle = yield* Effect.acquireRelease(
    attempt(() => fs.open(staged?.file ?? source, flags)),
    (handle) =>
      attempt(() => handle.close()).pipe(
        Effect.ignore,
        Effect.ensuring(staged ? attempt(() => fs.unlink(staged.file)).pipe(Effect.ignore) : Effect.void),
      ),
  )
  const info = yield* attempt(() => handle.stat({ bigint: true }))
  if (paths.active() && before && (before.dev !== info.dev || before.ino !== info.ino))
    return yield* new Inaccessible({ message: `Isolation blocks a replaced file: ${absolute}` })
  const opened: Opened = { handle, info, physical: expected ?? physical, created: staged !== undefined }
  if (staged) {
    // Publish a complete file without replacing an entry created by another caller.
    yield* attempt(() => handle.writeFile(staged.bytes)).pipe(Effect.uninterruptible)
    yield* ProtectedDirectory.check(paths, staged.entry, "write")
    const linked = yield* attempt(() => fs.link(staged.file, source)).pipe(
      Effect.as(true),
      Effect.catchIf(
        (error) => "code" in error && unlinkable.has(String(error.code)),
        () => Effect.succeed(false),
      ),
      Effect.uninterruptible,
    )
    if (linked) return opened
    // Without hard links, create the entry exclusively as before staging existed; the caller writes the bytes.
    const direct = yield* Effect.acquireRelease(
      attempt(() => fs.open(source, flags)),
      (handle) => attempt(() => handle.close()).pipe(Effect.ignore),
    )
    const fallback: Opened = {
      handle: direct,
      info: yield* attempt(() => direct.stat({ bigint: true })),
      physical: expected ?? physical,
      created: false,
    }
    yield* verify(paths, absolute, fallback, access)
    return fallback
  }
  yield* verify(paths, absolute, opened, access)
  return opened
})

/** Config and instruction readers use the same verified handle as the host file driver. */
export const read = (
  paths: ProtectedPaths.Interface,
  filesystem: FSUtil.Interface,
  absolute: string,
): Effect.Effect<Uint8Array, PlatformError.PlatformError> => {
  if (!paths.active()) return filesystem.readFile(absolute)
  return Effect.scoped(
    Effect.gen(function* () {
      const opened = yield* open(paths, absolute, "read")
      return yield* attempt(() => opened.handle.readFile())
    }),
  ).pipe(
    Effect.mapError((cause) =>
      PlatformError.systemError({
        _tag:
          "code" in cause && (cause.code === "ENOENT" || cause.code === "ENOTDIR")
            ? "NotFound"
            : "code" in cause && (cause.code === "EACCES" || cause.code === "EPERM")
              ? "PermissionDenied"
              : "Unknown",
        module: "FileSystem",
        method: "readFileString",
        pathOrDescriptor: absolute,
        description: cause.message,
        cause,
      }),
    ),
  )
}

export const readString = (paths: ProtectedPaths.Interface, filesystem: FSUtil.Interface, absolute: string) =>
  paths.active()
    ? read(paths, filesystem, absolute).pipe(Effect.map((bytes) => Buffer.from(bytes).toString("utf8")))
    : filesystem.readFileString(absolute)

export const readStringSafe = (
  paths: ProtectedPaths.Interface,
  filesystem: FSUtil.Interface,
  absolute: string,
): Effect.Effect<string | undefined, FSUtil.Error> => {
  if (!paths.active()) return filesystem.readFileStringSafe(absolute)
  return readString(paths, filesystem, absolute).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound" || error.reason._tag === "PermissionDenied",
      () => Effect.undefined,
    ),
  )
}
