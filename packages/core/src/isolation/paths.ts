export * as ProtectedPaths from "./paths.js"

import { BrandEnv } from "@opencode/util/brand-env"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { HandlePaths } from "@opencode/util/handle-path"
import { AppProcess } from "@opencode/util/process"
import { ChildProcess } from "effect/process"
import { HostPrograms } from "../host-programs.js"
import { parseGitConfig } from "../util/git-config.js"
import { Context, Effect, Layer, Option, type PlatformError, Semaphore } from "effect"
import type { BigIntStats } from "node:fs"
import { lstat, stat } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Database } from "../database/database.js"
import { Isolation } from "../isolation.js"
import { ProtectedTarget } from "./target.js"

export type Kind = "secret" | "readonly" | "ordinary"
export type Access = "read" | "write"
export type Identity = {
  readonly dev: bigint
  readonly ino: bigint
  readonly nlink: bigint
  readonly birthtimeNs: bigint
}

export interface Interface {
  readonly active: () => boolean
  readonly canonical: (absolute: string, access?: Access) => Effect.Effect<string, Error>
  readonly classify: (absolute: string, access?: Access) => Effect.Effect<Kind, Error>
  readonly assert: (absolute: string, access: Access, opened?: Identity) => Effect.Effect<void, Error>
  readonly assertProgram: (program: "git" | "hg") => Effect.Effect<void, Error>
  readonly handlePath: (fd: number) => Effect.Effect<string, Error>
  readonly identity: (absolute: string, info: Identity, access: Access) => Effect.Effect<void, Error>
  readonly excludes: (root: string) => Effect.Effect<readonly string[], Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/ProtectedPaths") {}

/** Explicit policy for raw filesystem tests; production host environments acquire Service. */
export const unprotected: Interface = {
  active: () => false,
  canonical: (absolute) => Effect.succeed(path.resolve(absolute)),
  classify: () => Effect.succeed("ordinary"),
  assert: () => Effect.void,
  assertProgram: () => Effect.void,
  handlePath: () => Effect.fail(new Error("An unprotected filesystem does not verify file handles.")),
  identity: () => Effect.void,
  excludes: () => Effect.succeed([]),
}

export const testLayer = Layer.succeed(Service, unprotected)

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const isolation = yield* Isolation.Service
    const canonical = Effect.fn("ProtectedPaths.canonical")(function* (
      value: string,
      access?: Access,
    ): Effect.fn.Return<string, Error> {
      const absolute = path.isAbsolute(value) ? value : path.resolve(value)
      const root = path.parse(absolute).root
      const parts = absolute.slice(root.length).split(process.platform === "win32" ? /[\\/]/ : /\//)
      // Node's callback realpath normalizes '..' before following links. Resolve each prefix before walking upward.
      if (parts.includes(".."))
        return yield* Effect.reduce(
          parts,
          () => root,
          (current, part) =>
            part === ".."
              ? Effect.succeed(path.dirname(current))
              : !part || part === "."
                ? Effect.succeed(current)
                : canonical(path.join(current, part), access),
        )
      // A regular file in the middle of a read path is a miss. Walk its prefix just as for ENOENT
      // so any links still participate in approval. A patch can also replace that file with a
      // directory before writing a child. Keep isolated writes strict.
      const missing = (error: PlatformError.PlatformError) => {
        const cause = error.reason.cause
        return (
          error.reason._tag === "NotFound" ||
          ((access === "read" || (access === "write" && !isolation.active())) &&
            cause instanceof Error &&
            "code" in cause &&
            cause.code === "ENOTDIR")
        )
      }
      return yield* fs.realPath(absolute).pipe(
        Effect.catch((error) => {
          if (!missing(error)) return Effect.fail(error)
          return Effect.gen(function* () {
            // A dangling final symlink still points somewhere. Follow it before testing write policy.
            const target = yield* fs.readLink(absolute).pipe(
              Effect.catch((error) => {
                if (missing(error)) return Effect.undefined
                const cause = error.reason.cause
                // An ordinary entry can reappear between realpath and readlink.
                if (
                  error.reason._tag === "BadResource" ||
                  (cause instanceof Error && "code" in cause && cause.code === "EINVAL")
                )
                  return fs.realPath(absolute).pipe(Effect.catchIf(missing, () => Effect.undefined))
                return Effect.fail(error)
              }),
            )
            if (target !== undefined)
              return yield* canonical(
                path.isAbsolute(target) ? target : `${path.dirname(absolute)}${path.sep}${target}`,
                access,
              )
            const parent = path.dirname(absolute)
            if (parent === absolute) return absolute
            return path.join(yield* canonical(parent, access), path.basename(absolute))
          })
        }),
      )
    })
    if (!isolation.active())
      return Service.of({
        active: isolation.active,
        canonical,
        classify: () => Effect.succeed("ordinary"),
        assert: () => Effect.void,
        assertProgram: unprotected.assertProgram,
        handlePath: unprotected.handlePath,
        identity: unprotected.identity,
        excludes: () => Effect.succeed([]),
      })
    // A root that cannot be resolved keeps its written path: anything beneath it fails canonicalization too,
    // so classify denies those paths instead of the whole service failing to start.
    const requiredAliases = Effect.fnUntraced(function* (values: readonly string[]) {
      return [
        ...new Set(
          (yield* Effect.forEach(values, (value) =>
            canonical(value).pipe(
              Effect.map((resolved) => [path.resolve(value), resolved]),
              Effect.catch((cause) =>
                Effect.logWarning("Isolation cannot resolve an application path", { path: value, cause }).pipe(
                  Effect.as([path.resolve(value)]),
                ),
              ),
            ),
          )).flat(),
        ),
      ]
    })
    const data = yield* requiredAliases([global.data, path.join(path.dirname(global.data), "opencode")])
    const database = yield* Database.Service
    const databaseFiles = yield* requiredAliases(
      database.file
        ? [...new Set([database.file.requested, database.file.canonical])].flatMap((file) =>
            ["", "-wal", "-shm", "-journal"].map((suffix) => file + suffix),
          )
        : [],
    )
    const config = yield* requiredAliases([global.config])
    const state = yield* requiredAliases([global.state])
    const cache = yield* requiredAliases([global.cache])
    const applicationTmp = yield* requiredAliases([global.tmp])
    const log = yield* requiredAliases([global.log])
    const assets = yield* requiredAliases([global.bin, global.repos])
    const temporary = yield* requiredAliases([global.tmp, os.tmpdir()])
    const desktop = yield* requiredAliases([
      path.join(global.home, ".config"),
      path.join(global.home, "Library", "Application Support"),
      ...(process.env.APPDATA ? [process.env.APPDATA] : []),
      ...(process.env.LOCALAPPDATA ? [process.env.LOCALAPPDATA] : []),
    ])
    const profiles = yield* requiredAliases(
      [process.env.JOLLICODE_DESKTOP_USER_DATA, process.env.OPENCODE_DESKTOP_USER_DATA].filter(
        (value): value is string => !!value,
      ),
    )
    const pty = BrandEnv.get("PTY_SOCKET_DIR")
    const sockets = pty ? yield* requiredAliases([pty]) : []
    const installation = yield* requiredAliases([path.dirname(process.execPath)])
    const gitFiles = [
      path.join(global.home, ".gitconfig"),
      path.join(process.env.XDG_CONFIG_HOME ?? path.join(global.home, ".config"), "git"),
      "/etc/gitconfig",
      ...(process.env.GIT_CONFIG_GLOBAL ? [process.env.GIT_CONFIG_GLOBAL] : []),
      ...(process.env.GIT_CONFIG_SYSTEM ? [process.env.GIT_CONFIG_SYSTEM] : []),
    ]
    const programs = yield* HostPrograms.Service
    const executables = programs.aliases
    const processes = yield* AppProcess.Service
    const executable = programs.get("git")
    const environment = BrandEnv.childEnv()
    const files = [
      path.join(global.home, ".gitconfig"),
      path.join(process.env.XDG_CONFIG_HOME ?? path.join(global.home, ".config"), "git", "config"),
      ...(/^(?:1|true|yes|on)$/i.test(environment.GIT_CONFIG_NOSYSTEM ?? "")
        ? []
        : [environment.GIT_CONFIG_SYSTEM ?? "/etc/gitconfig"]),
      ...(process.env.GIT_CONFIG_GLOBAL ? [process.env.GIT_CONFIG_GLOBAL] : []),
    ]
    const gitEnvironment = Object.fromEntries(
      Object.entries(environment).filter(
        ([key]) => !/^GIT_(?:DIR|WORK_TREE|COMMON_DIR|CONFIG(?:_(?:COUNT|KEY_\d+|VALUE_\d+|PARAMETERS))?)$/.test(key),
      ),
    )
    const gitIncludes = new Set<string>()
    const hgIncludes = new Set<string>()
    const visitedGit = new Set<string>()
    const visitedHg = new Set<string>()
    const unavailable = new Map<"git" | "hg", Error>()
    const configurationFailed = (program: "git" | "hg", cause: Error) => {
      if (unavailable.has(program)) return Effect.void
      unavailable.set(program, cause)
      return Effect.logWarning("host program disabled because its configuration could not be protected", {
        program,
        cause,
      })
    }
    const configAliases = (program: "git" | "hg", files: readonly string[]) =>
      Effect.forEach(new Set(files), (file) =>
        canonical(file).pipe(
          Effect.map((resolved) => [path.resolve(file), resolved]),
          Effect.catch((cause) => configurationFailed(program, cause).pipe(Effect.as([path.resolve(file)]))),
        ),
      ).pipe(Effect.map((values) => [...new Set(values.flat())]))
    const read = (file: string) =>
      fs.readFileString(file).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeed(undefined),
        ),
      )
    const visitGit = Effect.fnUntraced(function* (file: string): Effect.fn.Return<void, Error> {
      gitIncludes.add(file)
      const key = `${yield* canonical(file)}\0${yield* canonical(path.dirname(file))}`
      if (visitedGit.has(key)) return
      visitedGit.add(key)
      if ((yield* read(file)) === undefined) return
      if (!executable)
        return yield* Effect.fail(new Error("Git is required to inspect global configuration includes safely."))
      const inspect = (args: readonly string[]) =>
        processes
          .run(
            ChildProcess.make(
              executable,
              ["--no-pager", "config", "--file", file, "--no-includes", "--null", "--show-origin", ...args],
              { cwd: global.tmp, env: gitEnvironment, stdin: "ignore" },
            ),
            { maxOutputBytes: 4 * 1024 * 1024 },
          )
          .pipe(
            Effect.flatMap(AppProcess.requireSuccess),
            Effect.flatMap((result) =>
              result.stdoutTruncated
                ? Effect.fail(new Error(`Git configuration is too large to inspect safely: ${file}`))
                : Effect.try({
                    try: () => parseGitConfig(result.stdout.toString(), false),
                    catch: (cause) => new Error(`Unable to inspect Git configuration: ${file}`, { cause }),
                  }),
            ),
          )
      const entries = yield* inspect(["--list"])
      if (!entries.some((entry) => /^(?:include|includeif\..+)\.path$/i.test(entry.key))) return
      // --list does not expand path values. Git's path parser handles ~user and %(prefix) for every declared condition.
      for (const entry of yield* inspect(["--type=path", "--get-regexp", "^(include|includeif\\..*)\\.path$"])) {
        const target = path.isAbsolute(entry.value) ? entry.value : `${path.dirname(file)}${path.sep}${entry.value}`
        yield* visitGit(target)
      }
    })
    yield* Effect.gen(function* () {
      if (executable) {
        // Ask this Git build for its real system/global origins (Apple, Homebrew and Git for Windows differ).
        // A fresh directory and ceiling prevent a repository at HOME or above the app roots from contributing.
        const directory = yield* fs.makeTempDirectoryScoped({ directory: global.tmp, prefix: "git-config-" })
        const result = yield* processes
          .run(
            ChildProcess.make(
              executable,
              ["--no-pager", "config", "--null", "--list", "--show-origin", "--show-scope", "--includes"],
              {
                cwd: directory,
                env: { ...gitEnvironment, GIT_CEILING_DIRECTORIES: global.tmp },
                stdin: "ignore",
              },
            ),
            { maxOutputBytes: 4 * 1024 * 1024 },
          )
          .pipe(
            Effect.flatMap(AppProcess.requireSuccess),
            // `--show-scope` arrived in Git 2.26; older Git prints only its usage, so name the requirement.
            Effect.catch((cause) =>
              processes
                .run(
                  ChildProcess.make(executable, ["--version"], {
                    cwd: directory,
                    env: gitEnvironment,
                    stdin: "ignore",
                  }),
                )
                .pipe(
                  Effect.flatMap((version) => {
                    const text = version.stdout.toString().trim()
                    const match = /(\d+)\.(\d+)/.exec(text)
                    if (match && (Number(match[1]) < 2 || (Number(match[1]) === 2 && Number(match[2]) < 26)))
                      return Effect.fail(new Error(`Git 2.26 or later is required, found ${text}`))
                    return Effect.fail(cause)
                  }),
                ),
            ),
          )
        if (result.stdoutTruncated)
          return yield* Effect.fail(new Error("Git configuration origins are too large to inspect safely."))
        const entries = yield* Effect.try({
          try: () => parseGitConfig(result.stdout.toString()),
          catch: (cause) => new Error("Unable to inspect Git configuration origins.", { cause }),
        })
        yield* Effect.forEach(
          new Set(
            entries
              .filter(
                (entry) => (entry.scope === "system" || entry.scope === "global") && entry.origin.startsWith("file:"),
              )
              .map((entry) => path.resolve(directory, entry.origin.slice(5))),
          ),
          visitGit,
          { discard: true },
        )
      }
      // Enumerate dormant conditional includes too; they may become active in a later Location.
      yield* Effect.forEach(files, visitGit, { discard: true })
    }).pipe(Effect.catch((cause) => configurationFailed("git", cause)))

    const expandHg = (value: string) => {
      const expanded = value.replace(
        /\$(?:\{([^}]+)\}|([a-zA-Z_][a-zA-Z_0-9]*))|%([^%]+)%/g,
        (token, braced: string | undefined, plain: string | undefined, windows: string | undefined) => {
          if (windows !== undefined && process.platform !== "win32") return token
          const name = braced ?? plain ?? windows ?? ""
          const resolved =
            process.platform === "win32"
              ? Object.entries(environment).find(([key]) => key.toUpperCase() === name.toUpperCase())?.[1]
              : environment[name]
          if (resolved === undefined) throw new Error(`Unable to expand Mercurial configuration path variable: ${name}`)
          return resolved
        },
      )
      if (expanded === "~") return global.home
      if (expanded.startsWith("~/") || expanded.startsWith("~\\"))
        return `${global.home}${path.sep}${expanded.slice(2)}`
      if (expanded.startsWith("~"))
        throw new Error(`Unable to resolve another user's Mercurial configuration path: ${value}`)
      return expanded
    }
    const visitHg = Effect.fnUntraced(function* (file: string): Effect.fn.Return<void, Error> {
      hgIncludes.add(file)
      const key = `${yield* canonical(file)}\0${yield* canonical(path.dirname(file))}`
      if (visitedHg.has(key)) return
      visitedHg.add(key)
      const text = yield* read(file)
      if (text === undefined) return
      for (const line of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
        const match = /^%include[ \t]+(.*?)\s*$/.exec(line)
        if (!match) continue
        const value = yield* Effect.try({
          try: () => expandHg(match[1]),
          catch: (cause) => new Error(`Unable to inspect Mercurial include: ${file}`, { cause }),
        })
        yield* visitHg(path.isAbsolute(value) ? value : `${path.dirname(file)}${path.sep}${value}`)
      }
    })
    const hgDirectory = path.join(process.env.XDG_CONFIG_HOME ?? path.join(global.home, ".config"), "hg")
    const hg = [
      path.join(global.home, ".hgrc"),
      path.join(global.home, "Mercurial.ini"),
      path.join(global.home, "mercurial.ini"),
      hgDirectory,
      ...(process.platform === "win32" && process.env.USERPROFILE
        ? [path.join(process.env.USERPROFILE, ".hgrc"), path.join(process.env.USERPROFILE, "Mercurial.ini")]
        : []),
    ]
    yield* Effect.gen(function* () {
      yield* Effect.forEach([...hg.filter((file) => file !== hgDirectory), path.join(hgDirectory, "hgrc")], visitHg, {
        discard: true,
      })
      for (const entry of (environment.HGRCPATH ?? "").split(path.delimiter).filter(Boolean)) {
        const target = yield* Effect.try({
          try: () => expandHg(entry),
          catch: (cause) => new Error(`Unable to inspect HGRCPATH entry: ${entry}`, { cause }),
        })
        if (!path.isAbsolute(target))
          return yield* Effect.fail(
            new Error(`Relative HGRCPATH entry cannot be protected independently of the working directory: ${entry}`),
          )
        hg.push(target)
        const info = yield* fs.stat(target).pipe(
          Effect.catchIf(
            (error) => error.reason._tag === "NotFound",
            () => Effect.succeed(undefined),
          ),
        )
        if (info?.type !== "Directory") {
          yield* visitHg(target)
          continue
        }
        for (const file of yield* fs.readDirectoryEntries(target))
          if (/\.rc$/i.test(file.name)) yield* visitHg(path.join(target, file.name))
      }
    }).pipe(Effect.catch((cause) => configurationFailed("hg", cause)))
    const git = yield* configAliases("git", gitFiles)
    const includes = [
      ...(yield* configAliases("git", [...gitIncludes])),
      ...(yield* configAliases("hg", [...hg, ...hgIncludes])),
    ]
    const immutable = [...cache, ...applicationTmp, ...assets, ...executables, ...installation, ...git, ...includes]

    const lexical = (absolute: string): Kind => {
      const file = path.resolve(absolute)
      if (/^\/proc\/(?:self|thread-self|\d+)(?:\/|$)/.test(file)) return "secret"
      if (databaseFiles.some((database) => FSUtil.contains(database, file))) return "secret"
      if ([...state, ...sockets, ...log].some((root) => FSUtil.contains(root, file))) return "secret"
      for (const root of profiles) {
        if (!FSUtil.contains(root, file)) continue
        return path.relative(root, file).split(path.sep)[0] === "cli" ? "readonly" : "secret"
      }
      for (const root of temporary) {
        const parts = path.relative(root, file).split(path.sep)
        if (/^opencode-(?:ix-|pty-)/.test(parts[0])) return "secret"
        if (/^(?:jollicode|opencode)-desktop-dev-/.test(parts[0])) return parts[1] === "cli" ? "readonly" : "secret"
      }
      for (const root of desktop) {
        const parts = path.relative(root, file).split(path.sep)
        if (!parts[0].startsWith("ai.jolli.desktop")) continue
        return parts[1] === "cli" ? "readonly" : "secret"
      }
      const readonly = immutable.some((root) => FSUtil.contains(root, file))
      for (const root of data) {
        if (!FSUtil.contains(root, file)) continue
        const parts = path.relative(root, file).split(path.sep)
        if (
          ["backups", "log"].includes(parts[0]) ||
          (parts.length === 1 && (parts[0] === "auth.json" || /\.db(?:-(?:wal|shm|journal))?$/i.test(parts[0])))
        )
          return "secret"
        if (["worktree", "memory", "tool-output"].includes(parts[0])) return readonly ? "readonly" : "ordinary"
        return "readonly"
      }
      for (const root of config) {
        if (!FSUtil.contains(root, file)) continue
        const parts = path.relative(root, file).split(path.sep)
        if (parts.length === 1 && /^service.*\.json$/i.test(parts[0])) return "secret"
        if (parts[0] === "project" && parts.length >= 3 && parts[2] === "skills")
          return readonly ? "readonly" : "ordinary"
        return "readonly"
      }
      if (readonly) return "readonly"
      return "ordinary"
    }
    const classifyPath = Effect.fnUntraced(function* (absolute: string, access?: Access) {
      const written = lexical(absolute)
      if (written === "secret") return { physical: absolute, kind: written }
      const physical = yield* canonical(absolute, access)
      const resolved = lexical(physical)
      return { physical, kind: resolved === "secret" || written === "ordinary" ? resolved : written }
    })
    const classify = Effect.fn("ProtectedPaths.classify")(function* (absolute: string, access?: Access) {
      const target = yield* classifyPath(absolute, access)
      if (target.kind === "secret") return target.kind
      const info = yield* probe(target.physical)
      if (info?.isFile() && info.ino !== 0n && (yield* linkedSecret(info))) return "secret"
      return target.kind
    })
    const assert = Effect.fn("ProtectedPaths.assert")(function* (absolute: string, access: Access, opened?: Identity) {
      // An already verified handle supplies the identity directly, avoiding a second namespace walk by pathname.
      const kind = opened ? (yield* classifyPath(absolute, access)).kind : yield* classify(absolute, access)
      if (kind === "secret")
        return yield* new ProtectedTarget.Inaccessible({
          message: `Isolation blocks ${access} access to secret path: ${absolute}`,
        })
      if (access === "write" && kind === "readonly")
        return yield* Effect.fail(new Error(`Isolation blocks write access to readonly path: ${absolute}`))
      if (opened) yield* identity(absolute, opened, access)
      // Directory removal and moves must not carry protected descendants through an ordinary ancestor.
      if (access === "write") {
        const resolved = yield* canonical(absolute)
        const info = opened
          ? undefined
          : yield* fs.stat(resolved).pipe(
              Effect.catchIf(
                (error) => error.reason._tag === "NotFound",
                () => Effect.undefined,
              ),
            )
        if (info?.type === "File" && Option.isSome(info.nlink) && info.nlink.value > 1n)
          return yield* Effect.fail(new Error(`Isolation blocks writing a file with multiple hard links: ${absolute}`))
        if (
          [
            ...data,
            ...databaseFiles,
            ...state,
            ...config,
            ...cache,
            ...applicationTmp,
            ...temporary,
            ...assets,
            ...executables,
            ...log,
            ...installation,
            ...git,
            ...includes,
            ...desktop,
            ...profiles,
            ...sockets,
          ].some((root) => FSUtil.contains(resolved, root))
        )
          return yield* Effect.fail(new Error(`Isolation blocks changes to a protected path's ancestor: ${absolute}`))
      }
    })
    const handles = yield* Effect.acquireRelease(Effect.sync(HandlePaths.createHandlePath), (handles) =>
      Effect.promise(() => handles.close()).pipe(Effect.ignore),
    )
    const secretIdentities = new Set<string>()
    // Birth time separates a reused inode number from the freed secret it once held (0 where unsupported).
    const identityKey = (info: { dev: bigint; ino: bigint; birthtimeNs: bigint }) =>
      `${info.dev}:${info.ino}:${info.birthtimeNs}`
    const secretRoots = new Set([
      ...state,
      ...sockets,
      ...log,
      ...profiles,
      ...data,
      ...databaseFiles,
      ...config,
      ...desktop,
      ...temporary,
    ])
    type DirectoryEntry = { readonly info: BigIntStats; readonly children: readonly string[] }
    type Namespace = {
      readonly paths: Map<string, BigIntStats | undefined>
      readonly directories: Map<string, DirectoryEntry>
    }
    let namespace: Namespace | undefined
    const probe = (file: string, read = stat) =>
      Effect.tryPromise({
        try: () => read(file, { bigint: true }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      }).pipe(
        Effect.catchIf(
          (error) => "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR"),
          () => Effect.undefined,
        ),
      )
    const same = (left: BigIntStats | undefined, right: BigIntStats | undefined) =>
      left && right
        ? left.dev === right.dev &&
          left.ino === right.ino &&
          left.nlink === right.nlink &&
          left.mtimeNs === right.mtimeNs &&
          left.ctimeNs === right.ctimeNs
        : left === right
    // Concurrent candidates share one scan, but only a successful scan that started after their request: it
    // observes every namespace change they could. A scan already running when they asked is not enough.
    const refreshLock = Semaphore.makeUnsafe(1)
    let started = 0
    let validated = 0
    const refreshSecrets = Effect.fn("ProtectedPaths.refreshSecrets")(function* () {
      const requested = started
      yield* Effect.suspend(() => (validated > requested ? Effect.void : scan(++started))).pipe(
        Semaphore.withPermit(refreshLock),
      )
    })
    const scan = Effect.fnUntraced(function* (index: number) {
      const previous = namespace
      // A validated index answers every candidate inode, including unchanged hardlinked dependencies.
      // Check missing roots and symlink targets too: either can change without changing the candidate inode.
      if (
        previous &&
        (yield* Effect.forEach(
          previous.paths,
          ([file, expected]) => probe(file).pipe(Effect.map((current) => same(expected, current))),
          { concurrency: 16 },
        )).every(Boolean)
      ) {
        validated = index
        return
      }
      const visited = new Set<string>()
      const paths = new Map<string, BigIntStats | undefined>()
      const directories = new Map<string, DirectoryEntry>()
      const inspect = Effect.fnUntraced(function* (file: string): Effect.fn.Return<void, Error> {
        const info = yield* probe(file)
        paths.set(file, info)
        if (!info) return
        if (info.ino === 0n) return yield* Effect.fail(new Error(`Isolation cannot identify a protected file: ${file}`))
        if (info.isFile()) {
          secretIdentities.add(identityKey(info))
          return
        }
        const key = `${info.dev}:${info.ino}`
        if (!info.isDirectory() || visited.has(key)) return
        visited.add(key)
        const cached = previous?.directories.get(file)
        const children =
          cached && same(cached.info, info)
            ? cached.children
            : (yield* Effect.forEach(yield* fs.readDirectory(file), (name) =>
                Effect.gen(function* () {
                  const target = path.join(file, name)
                  if (lexical(target) !== "secret") return
                  const entry = yield* probe(target, lstat)
                  if (!entry) return
                  if (entry.isDirectory() || entry.isSymbolicLink()) return target
                  if (!entry.isFile()) return
                  if (entry.ino === 0n)
                    return yield* Effect.fail(new Error(`Isolation cannot identify a protected file: ${target}`))
                  secretIdentities.add(identityKey(entry))
                }),
              )).filter((child) => child !== undefined)
        directories.set(file, { info, children })
        yield* Effect.forEach(children, inspect, { discard: true })
      })
      // Ordinary roots inspect only their secret immediate children; never recurse into projects or worktrees.
      yield* Effect.forEach(secretRoots, inspect, { discard: true })
      namespace = { paths, directories }
      validated = index
    })
    // Moving a directory into a protected tree changes no candidate metadata, so a non-secret answer is never reused.
    const linkedSecret = Effect.fnUntraced(function* (info: Identity) {
      const key = identityKey(info)
      if (!secretIdentities.has(key) && info.nlink > 1n) yield* refreshSecrets()
      return secretIdentities.has(key)
    })
    // Keep identities across trusted rotation/unlink, so pre-existing aliases cannot outlive their secret source.
    yield* refreshSecrets().pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Protected file identities could not be fully collected at startup", { cause }),
      ),
    )
    const identity = Effect.fn("ProtectedPaths.identity")(function* (absolute: string, info: Identity, access: Access) {
      if (info.ino === 0n || info.nlink === 0n)
        return yield* Effect.fail(new Error(`Isolation cannot identify a linked file: ${absolute}`))
      // Updating a shared inode would modify every alias, including protected ones outside the opened path.
      if (access === "write" && info.nlink > 1n)
        return yield* Effect.fail(new Error(`Isolation blocks writing a file with multiple hard links: ${absolute}`))
      if (yield* linkedSecret(info))
        return yield* new ProtectedTarget.Inaccessible({
          message: `Isolation blocks access to a secret file's hard link: ${absolute}`,
        })
    })
    const patterns = [
      ...databaseFiles.map((file) => file.replace(/[?*\[\]{}]/g, "[$&]")),
      ...data.flatMap((root) =>
        ["*.db", "*.db-{wal,shm,journal}", "auth.json", "backups/**", "log/**"].map((name) => path.join(root, name)),
      ),
      ...state.map((root) => path.join(root, "**")),
      ...log.map((root) => path.join(root, "**")),
      ...sockets.map((root) => path.join(root, "**")),
      ...config.map((root) => path.join(root, "service*.json")),
      ...desktop.map((root) => path.join(root, "ai.jolli.desktop*", "**")),
      ...profiles.map((root) => path.join(root, "**")),
      ...temporary.flatMap((root) =>
        ["opencode-ix-*/**", "opencode-pty-*/**", "jollicode-desktop-dev-*/**", "opencode-desktop-dev-*/**"].map(
          (name) => path.join(root, name),
        ),
      ),
      "/proc/{self,thread-self,[0-9]*}/**",
    ]
    return Service.of({
      active: isolation.active,
      canonical,
      classify,
      assert,
      assertProgram: (program) => {
        const cause = unavailable.get(program)
        return cause
          ? Effect.fail(
              new Error(
                `Isolation cannot safely use ${program} configuration: ${cause.message}. Fix it and restart Jolli Code.`,
                { cause },
              ),
            )
          : Effect.void
      },
      handlePath: (fd) =>
        Effect.tryPromise({
          try: () => handles.path(fd),
          catch: (cause) => new Error("Isolation cannot determine the opened file's physical path.", { cause }),
        }),
      identity,
      excludes: Effect.fn("ProtectedPaths.excludes")(function* (root: string) {
        if (!isolation.active()) return []
        if ((yield* classify(root)) === "secret") return ["**"]
        return patterns
          .map((pattern) => path.relative(root, pattern))
          .filter(
            (relative) => relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative),
          )
          .map((relative) => relative.replaceAll("\\", "/"))
      }),
    })
  }).pipe(Effect.orDie),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [FSUtil.node, Global.node, Isolation.node, HostPrograms.node, AppProcess.node, Database.node],
})
