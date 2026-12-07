export * as ProtectedDirectory from "./directory.js"

import { constants, type BigIntStats } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import type { Scope } from "effect"
import { WrongKind, type FileType } from "../environment/files.js"
import type { ProtectedPaths } from "./paths.js"
import { ProtectedTarget } from "./target.js"

/** Other hosts retain their existing path checks until a relative-handle backend is implemented and tested. */
export const supported = process.platform === "linux"

type Directory = {
  readonly handle: fs.FileHandle
  readonly physical: string
  readonly info: BigIntStats
}

export type Entry = {
  readonly parent: Directory
  readonly name: string
  readonly physical: string
  readonly absolute: string
  readonly snapshot?: { readonly info: BigIntStats | undefined }
}

const attempt = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))) }).pipe(
    // libuv only sees a pathname here. Keep the borrowed directory descriptor alive until its syscall settles.
    Effect.uninterruptible,
  )

const missing = (error: Error) => "code" in error && error.code === "ENOENT"

export const fileType = (entry: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }): FileType => {
  if (entry.isFile()) return "file"
  if (entry.isDirectory()) return "directory"
  if (entry.isSymbolicLink()) return "symlink"
  return "other"
}

/** Each operation supplies exactly one component, never an attacker-controlled relative path. */
export const relative = (directory: Directory, name?: string) => {
  if (!supported) throw new Error("Directory-relative isolation is unavailable on this platform.")
  if (name !== undefined && (!name || name === "." || name === ".." || /[/\0]/.test(name)))
    throw new Error("Invalid directory entry name.")
  return `/proc/self/fd/${directory.handle.fd}${name === undefined ? "" : `/${name}`}`
}

const verify = Effect.fn("ProtectedDirectory.verify")(function* (
  paths: ProtectedPaths.Interface,
  directory: Directory,
) {
  const physical = yield* paths.handlePath(directory.handle.fd)
  const info = yield* attempt(() => directory.handle.stat({ bigint: true }))
  if (
    physical !== directory.physical ||
    !info.isDirectory() ||
    info.dev !== directory.info.dev ||
    info.ino !== directory.info.ino
  )
    return yield* new ProtectedTarget.Inaccessible({
      message: `Isolation blocks a changed directory: ${directory.physical}`,
    })
})

const bind = Effect.fn("ProtectedDirectory.bind")(function* (
  paths: ProtectedPaths.Interface,
  physical: string,
  input: string,
  before: BigIntStats,
  source = physical,
) {
  if (!before.isDirectory())
    return yield* Effect.fail(Object.assign(new Error(`Not a directory: ${input}`), { code: "ENOTDIR" }))
  const handle = yield* Effect.acquireRelease(
    attempt(() => fs.open(source, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)),
    (handle) => Effect.promise(() => handle.close()).pipe(Effect.ignore),
  )
  const directory = { handle, physical, info: before }
  yield* verify(paths, directory)
  return directory
})

const expected = Effect.fn("ProtectedDirectory.expected")(function* (absolute: string, physical: string) {
  const pinned = (yield* ProtectedTarget.Expected)?.get(absolute)
  if (pinned !== undefined && !(yield* ProtectedTarget.sameDestination(pinned, physical)))
    return yield* new ProtectedTarget.Inaccessible({
      message: `Isolation blocks a changed file destination: ${absolute}`,
    })
})

export const check = Effect.fn("ProtectedDirectory.check")(function* (
  paths: ProtectedPaths.Interface,
  entry: Entry,
  access: ProtectedPaths.Access,
) {
  yield* verify(paths, entry.parent)
  yield* paths.assert(entry.physical, access)
  yield* expected(entry.absolute, yield* paths.canonical(entry.physical))
  yield* verify(paths, entry.parent)
})

/** Capture the existing ancestor before policy checks can yield; later traversal uses only its held descriptor. */
export const target = Effect.fn("ProtectedDirectory.target")(function* (
  paths: ProtectedPaths.Interface,
  absolute: string,
  access: ProtectedPaths.Access,
  follow = false,
  parents = false,
) {
  const physical = follow
    ? yield* paths.canonical(absolute)
    : path.join(yield* paths.canonical(path.dirname(absolute)), path.basename(absolute))
  const link =
    follow && parents
      ? yield* attempt(() => fs.lstat(absolute)).pipe(Effect.catchIf(missing, () => Effect.undefined))
      : undefined
  yield* ancestorOf(path.dirname(absolute))
  const ancestor = yield* ancestorOf(path.dirname(physical))
  const original = yield* paths.canonical(absolute)
  const info = yield* attempt(() => fs.lstat(physical, { bigint: true })).pipe(
    Effect.catchIf(missing, () => Effect.undefined),
  )
  yield* expected(absolute, original)
  yield* paths.assert(absolute, access)
  if (!(yield* ProtectedTarget.sameDestination(original, yield* paths.canonical(absolute))))
    return yield* new ProtectedTarget.Inaccessible({
      message: `Isolation blocks a changed file destination: ${absolute}`,
    })
  const first = yield* bind(paths, ancestor.physical, absolute, ancestor.info)
  const directory = yield* Effect.reduce(
    path.relative(ancestor.physical, path.dirname(physical)).split(path.sep).filter(Boolean),
    () => first,
    (directory, name) => descend(paths, directory, name, absolute, parents && !link?.isSymbolicLink()),
  )
  const entry = { parent: directory, name: path.basename(physical), physical, absolute, snapshot: { info } }
  yield* check(paths, entry, access)
  return entry
})

const ancestorOf = Effect.fnUntraced(function* (
  physical: string,
): Effect.fn.Return<{ physical: string; info: BigIntStats }, Error> {
  const info = yield* attempt(() => fs.stat(physical, { bigint: true })).pipe(
    Effect.catchIf(missing, (error) =>
      attempt(() => fs.lstat(physical)).pipe(
        Effect.catchIf(missing, () => Effect.undefined),
        Effect.flatMap((entry) => (entry?.isSymbolicLink() ? Effect.fail(error) : Effect.undefined)),
      ),
    ),
  )
  if (info) return { physical, info }
  if (physical === path.dirname(physical))
    return yield* Effect.fail(new Error(`Cannot bind a filesystem root: ${physical}`))
  return yield* ancestorOf(path.dirname(physical))
})

const descend = Effect.fn("ProtectedDirectory.descend")(function* (
  paths: ProtectedPaths.Interface,
  directory: Directory,
  name: string,
  absolute: string,
  create: boolean,
) {
  yield* verify(paths, directory)
  const physical = path.join(directory.physical, name)
  const source = relative(directory, name)
  const info = yield* attempt(() => fs.lstat(source, { bigint: true })).pipe(
    Effect.catchIf(
      (error) => create && missing(error),
      () => Effect.undefined,
    ),
  )
  if (info?.isSymbolicLink()) return yield* Effect.fail(new Error(`Isolation blocks a replaced parent: ${physical}`))
  if (!info) {
    yield* paths.assert(physical, "write")
    yield* verify(paths, directory)
    yield* attempt(() => fs.mkdir(source)).pipe(
      Effect.catchIf(
        (error) => "code" in error && error.code === "EEXIST",
        () => Effect.void,
      ),
    )
  }
  return yield* bind(
    paths,
    physical,
    absolute,
    info ?? (yield* attempt(() => fs.lstat(source, { bigint: true }))),
    source,
  )
})

const open = Effect.fn("ProtectedDirectory.open")(function* (paths: ProtectedPaths.Interface, absolute: string) {
  const physical = yield* paths.canonical(absolute)
  const info = yield* attempt(() => fs.stat(physical, { bigint: true }))
  yield* expected(absolute, physical)
  yield* paths.assert(absolute, "read")
  if (!info.isDirectory()) return yield* new WrongKind({ path: absolute, actual: fileType(info) })
  return yield* bind(paths, physical, absolute, info)
})

export const list = (paths: ProtectedPaths.Interface, absolute: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const directory = yield* open(paths, absolute)
      const entries = yield* attempt(() => fs.readdir(relative(directory), { withFileTypes: true }))
      yield* verify(paths, directory)
      const visible = yield* Effect.filter(entries, (entry) =>
        Effect.forEach(
          [...new Set([path.join(absolute, entry.name), path.join(directory.physical, entry.name)])],
          (file) => paths.classify(file),
        ).pipe(
          Effect.map((kinds) => kinds.every((kind) => kind !== "secret")),
          Effect.orElseSucceed(() => false),
        ),
      )
      yield* verify(paths, directory)
      return visible
    }),
  )

export const stat = (paths: ProtectedPaths.Interface, absolute: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      if (path.dirname(absolute) === absolute) return (yield* open(paths, absolute)).info
      const entry = yield* target(paths, absolute, "read")
      const info = yield* attempt(() => fs.lstat(relative(entry.parent, entry.name), { bigint: true }))
      if (info.isFile()) yield* paths.identity(absolute, info, "read")
      yield* verify(paths, entry.parent)
      return info
    }),
  )

export const realpath = (paths: ProtectedPaths.Interface, absolute: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      if (path.dirname(absolute) === absolute) return (yield* open(paths, absolute)).physical
      const entry = yield* target(paths, absolute, "read", true)
      const info = yield* attempt(() => fs.lstat(relative(entry.parent, entry.name), { bigint: true }))
      if (info.isSymbolicLink())
        return yield* new ProtectedTarget.Inaccessible({ message: `Isolation blocks a replaced file: ${absolute}` })
      if (info.isFile()) yield* paths.identity(absolute, info, "read")
      yield* verify(paths, entry.parent)
      return entry.physical
    }),
  )

export const mkdir = (paths: ProtectedPaths.Interface, absolute: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      // mkdir follows an existing directory link, but must not create the missing target of a dangling link.
      yield* ancestorOf(absolute)
      const entry = yield* target(paths, absolute, "write", true, true)
      yield* descend(paths, entry.parent, entry.name, absolute, true)
    }),
  )

export const remove = (paths: ProtectedPaths.Interface, absolute: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const entry = yield* target(paths, absolute, "write")
      if (!entry.snapshot?.info) return
      yield* erase(paths, entry)
    }).pipe(Effect.catchIf(missing, () => Effect.void)),
  )

const erase = Effect.fnUntraced(function* (
  paths: ProtectedPaths.Interface,
  entry: Entry,
): Effect.fn.Return<void, Error, Scope.Scope> {
  yield* verify(paths, entry.parent)
  const source = relative(entry.parent, entry.name)
  const info = yield* attempt(() => fs.lstat(source, { bigint: true }))
  if (entry.snapshot?.info && (entry.snapshot.info.dev !== info.dev || entry.snapshot.info.ino !== info.ino))
    return yield* Effect.fail(new Error(`Isolation blocks a replaced directory entry: ${entry.absolute}`))
  if (!info.isDirectory()) {
    yield* attempt(() => fs.unlink(source))
    return
  }
  yield* paths.assert(entry.physical, "write")
  const directory = yield* bind(paths, entry.physical, entry.absolute, info, source)
  const children = yield* attempt(() => fs.readdir(relative(directory)))
  yield* Effect.forEach(
    children,
    (name) =>
      Effect.scoped(
        erase(paths, {
          parent: directory,
          name,
          physical: path.join(directory.physical, name),
          absolute: path.join(entry.absolute, name),
        }),
      ),
    { discard: true },
  )
  yield* verify(paths, directory)
  yield* verify(paths, entry.parent)
  const current = yield* attempt(() => fs.lstat(source, { bigint: true }))
  if (current.dev !== info.dev || current.ino !== info.ino)
    return yield* Effect.fail(new Error(`Isolation blocks a replaced directory entry: ${entry.absolute}`))
  yield* attempt(() => fs.rmdir(source))
})

export const move = (paths: ProtectedPaths.Interface, from: string, to: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const source = yield* target(paths, from, "write")
      const original = yield* attempt(() => fs.lstat(relative(source.parent, source.name), { bigint: true }))
      if (
        source.snapshot?.info &&
        (original.dev !== source.snapshot.info.dev || original.ino !== source.snapshot.info.ino)
      )
        return yield* Effect.fail(new Error(`Isolation blocks a replaced directory entry: ${from}`))
      const requested = yield* target(paths, to, "write")
      const info = yield* attempt(() => fs.lstat(relative(requested.parent, requested.name), { bigint: true })).pipe(
        Effect.catchIf(missing, () => Effect.undefined),
      )
      if (requested.snapshot?.info?.isDirectory() || info?.isDirectory()) {
        if (
          !requested.snapshot?.info ||
          !info ||
          requested.snapshot.info.dev !== info.dev ||
          requested.snapshot.info.ino !== info.ino
        )
          return yield* Effect.fail(new Error(`Isolation blocks a replaced destination directory: ${to}`))
      }
      const destination = info?.isDirectory()
        ? {
            parent: yield* bind(paths, requested.physical, to, info, relative(requested.parent, requested.name)),
            name: path.basename(from),
            physical: path.join(requested.physical, path.basename(from)),
            absolute: path.join(to, path.basename(from)),
          }
        : requested
      yield* check(paths, source, "write")
      yield* check(paths, destination, "write")
      yield* attempt(() =>
        fs.rename(relative(source.parent, source.name), relative(destination.parent, destination.name)),
      )
    }),
  )
