export * as Isolation from "./isolation.js"

import { Brand } from "@opencode/util/brand"
import { BrandEnv } from "@opencode/util/brand-env"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { eq, inArray } from "drizzle-orm"
import { Context, Effect, Layer, Option, Schema } from "effect"
import { ChildProcess } from "effect/process"
import { parse, type ParseError } from "jsonc-parser"
import os from "node:os"
import path from "node:path"
import { App } from "./app.js"
import { CredentialTable } from "./credential/sql.js"
import { Database } from "./database/database.js"
import { FlagResolve } from "./flag/resolve.js"
import { KVTable } from "./kv/sql.js"
import { JolliCredentialIdentity } from "./plugin/jolli/credential-identity.js"
import { JolliCredentialTable } from "./plugin/jolli/sql.js"

export const restartMessage =
  "Jolli isolation was not enabled at startup. Restart Jolli Code before signing in or using course sessions."

export interface Interface {
  readonly active: () => boolean
  readonly reason: () => readonly string[]
  readonly requireOnRestart: Effect.Effect<void>
}

export interface Options {
  readonly directory?: string
  readonly file?: string
  readonly content?: string
  readonly contentSource?: string
  readonly cwd?: string
  readonly system?: boolean | string
  /** JOLLI: a release build always offers Jolli sign-in, so isolation starts with it, as in local/dev builds. */
  readonly release?: boolean
  /** JOLLI: started by a managed launcher (`JOLLICODE_MANAGED_CLI`); frozen for the life of the service. */
  readonly managed?: boolean
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Isolation") {}

const StartupConfig = Schema.Struct({
  experimental: Schema.optional(
    Schema.Struct({
      all_flags: Schema.optional(Schema.Unknown),
      same_user_isolation: Schema.optional(Schema.Unknown),
      jolli_login: Schema.optional(Schema.Unknown),
      jolli_session: Schema.optional(Schema.Unknown),
    }),
  ),
})
const decode = Schema.decodeUnknownOption(StartupConfig)
const keys = new Set(["same_user_isolation", "jolli_login", "jolli_session"])
const restartKey = "isolation:required:v1"

export const requireOnRestart = (db: Database.Interface["db"]) =>
  db
    .insert(KVTable)
    .values({ key: restartKey, value: true })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.asVoid, Effect.orDie)

// This node must not depend on Location-scoped Config or Flag: both use this frozen decision.
export function layer(options: Options = {}) {
  return Layer.effect(
    Service,
    Effect.gen(function* () {
      const app = yield* App.Service
      const global = yield* Global.Service
      const fs = yield* FSUtil.Service
      const database = yield* Database.Service
      const reasons: string[] = []

      const overrides = yield* FlagResolve.Overrides
      if (
        [process.env[`${Brand.envPrefix}FLAGS`], process.env.OPENCODE_FLAGS, overrides].some((value) => {
          const flags = value?.split(",").map((key) => key.trim()) ?? []
          return flags.some((key) => keys.has(key)) || (flags.includes("all") && !flags.includes("-jolli_login"))
        })
      )
        reasons.push("environment")
      if (app.channel === "local" || app.channel === "dev") reasons.push("development-build")
      if (options.release) reasons.push("release-build")
      if (options.managed) reasons.push("managed-launcher")
      if (BrandEnv.get("JOLLI_TOKEN")?.trim()) reasons.push("environment-credential")

      const read = Effect.fnUntraced(function* (file: string, managed = false) {
        const text = yield* fs.readFileString(file).pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              if (error.reason._tag === "NotFound") return undefined
              reasons.push("startup-configuration-unavailable")
              return undefined
            }),
          ),
        )
        if (text === undefined) return
        const flags = configuration(text)
        if (loginEnabled(flags) || (managed && flags?.same_user_isolation === true))
          reasons.push(managed ? "managed-configuration" : "startup-configuration")
      })
      const readDirectory = (directory: string, managed = false, names: readonly string[] = Global.configNames) =>
        Effect.forEach(names, (name) => read(path.join(directory, name), managed), { discard: true })
      const scanDirectory = (directory: string) =>
        fs.readDirectory(directory).pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              if (error.reason._tag !== "NotFound") reasons.push("startup-configuration-unavailable")
              return []
            }),
          ),
        )
      const system =
        options.system === false
          ? undefined
          : typeof options.system === "string"
            ? options.system
            : process.platform === "darwin"
              ? path.join("/Library/Application Support", Brand.bin)
              : process.platform === "win32"
                ? path.join(process.env.ProgramData ?? "C:\\ProgramData", Brand.bin)
                : path.join("/etc", Brand.bin)
      if (system) yield* readDirectory(system, true)
      const directory = options.directory ?? global.config
      yield* readDirectory(directory, false, Global.globalConfigNames)
      const overlays = yield* scanDirectory(path.join(directory, "project"))
      yield* Effect.forEach(overlays, (name) => readDirectory(path.join(directory, "project", name)), { discard: true })

      const cwd = path.resolve(options.cwd ?? process.cwd())
      yield* Effect.forEach(
        ancestors(cwd),
        (directory) =>
          Effect.all([readDirectory(directory), readDirectory(path.join(directory, `.${Brand.bin}`))], {
            discard: true,
          }),
        { discard: true },
      )
      if (options.file) yield* read(path.resolve(cwd, options.file))
      if (options.content) {
        const flags = configuration(options.content)
        if (loginEnabled(flags) || flags?.same_user_isolation === true) reasons.push("startup-configuration")
      }

      if (process.platform === "darwin" && options.system !== false) {
        const processes = yield* AppProcess.Service
        yield* Effect.forEach(
          [
            path.join("/Library/Managed Preferences", os.userInfo().username, `ai.${Brand.short}.managed.plist`),
            path.join("/Library/Managed Preferences", `ai.${Brand.short}.managed.plist`),
          ],
          (file) =>
            Effect.gen(function* () {
              const exists = yield* fs.exists(file).pipe(
                Effect.catch((cause) => {
                  reasons.push("managed-configuration-unavailable")
                  return Effect.logWarning("unable to inspect managed configuration", { file, cause }).pipe(
                    Effect.as(false),
                  )
                }),
              )
              if (!exists) return
              const result = yield* processes
                .run(
                  ChildProcess.make("/usr/bin/plutil", ["-convert", "json", "-o", "-", file], {
                    env: BrandEnv.childEnv(),
                    stdin: "ignore",
                  }),
                )
                .pipe(Effect.option)
              if (Option.isNone(result) || result.value.exitCode !== 0) {
                reasons.push("managed-configuration-unavailable")
                return
              }
              const flags = configuration(result.value.stdout.toString())
              if (flags?.same_user_isolation === true || loginEnabled(flags)) reasons.push("managed-configuration")
            }),
          { discard: true },
        )
      }

      const history = yield* Effect.all([
        database.db
          .select({ id: CredentialTable.id })
          .from(CredentialTable)
          .where(eq(CredentialTable.integration_id, JolliCredentialIdentity.integrationID))
          .limit(1)
          .get(),
        database.db.select({ id: JolliCredentialTable.id }).from(JolliCredentialTable).limit(1).get(),
        database.db
          .select({ key: KVTable.key })
          .from(KVTable)
          .where(inArray(KVTable.key, ["jolli.credential.takeover.v1", "jolli.credential.mirror.v1"]))
          .limit(1)
          .get(),
      ]).pipe(Effect.orDie)
      if (history.some((row) => row !== undefined)) reasons.push("account-history")
      const requested = yield* database.db
        .select({ key: KVTable.key })
        .from(KVTable)
        .where(eq(KVTable.key, restartKey))
        .get()
      if (requested) reasons.push("restart-requested")
      const backups = yield* scanDirectory(path.join(global.data, "backups"))
      if (backups.some((name) => name.startsWith("jolli-"))) reasons.push("account-backup")
      return make(
        reasons,
        // A later Location may enable Jolli outside the service's startup cwd. Remember the demand before
        // asking for restart, so a managed/Desktop restart can enable isolation without rediscovering that cwd.
        requireOnRestart(database.db),
      )
    }).pipe(Effect.orDie),
  )
}

function make(reasons: readonly string[], requireOnRestart = Effect.void): Interface {
  const frozen = Object.freeze([...new Set(reasons)])
  return {
    active: () => frozen.length > 0,
    reason: () => frozen,
    requireOnRestart: frozen.length > 0 ? Effect.void : requireOnRestart,
  }
}

function configuration(text: string) {
  const errors: ParseError[] = []
  const value: unknown = parse(text, errors, { allowTrailingComma: true })
  // Substitution has not run yet. A relevant setting we cannot parse must not let plugins load first.
  if (errors.length)
    return {
      all_flags: /\ball_flags\b/.test(text),
      same_user_isolation: /\bsame_user_isolation\b/.test(text),
      jolli_login: /\bjolli_login\b/.test(text) ? true : undefined,
      jolli_session: /\bjolli_session\b/.test(text) ? true : undefined,
    }
  return Option.getOrUndefined(decode(value))?.experimental
}

function loginEnabled(flags: ReturnType<typeof configuration>) {
  return (
    flags?.jolli_login === true ||
    flags?.jolli_session === true ||
    (flags?.all_flags === true && flags?.jolli_login !== false)
  )
}

function ancestors(directory: string): string[] {
  const parent = path.dirname(directory)
  return parent === directory ? [directory] : [directory, ...ancestors(parent)]
}

/** JOLLI: the service was started by a managed launcher. The value is frozen with the rest of the startup decision. */
export const managed = (isolation: Interface) => isolation.reason().includes("managed-launcher")

/** JOLLI: the product lock (Jolli providers and sign-in only) applies to release builds and managed services. */
export const locked = (isolation: Interface) =>
  isolation.reason().some((reason) => reason === "release-build" || reason === "managed-launcher")

export const testLayer = (active: boolean | readonly string[] = false) =>
  Layer.succeed(Service, make(typeof active === "boolean" ? (active ? ["test"] : []) : active))

export const configured = (options?: Options) =>
  makeGlobalNode({
    service: Service,
    layer: layer(options),
    deps: [App.node, Global.node, Database.node, FSUtil.node, AppProcess.node],
  })

export const node = configured()
