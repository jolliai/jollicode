import { Global } from "@opencode/util/global"
import { Brand } from "@opencode/util/brand"
import { BrandEnv } from "@opencode/util/brand-env"
import { ServiceVersion } from "@opencode/util/service-version"
import { sharesDefaultDatabase } from "@opencode/util/channel"
import { Flock, processIdentity } from "@opencode/util/flock"
import { OPENCODE_CHANNEL, OPENCODE_VERSION } from "../version"
import { Hash } from "@opencode/util/hash"
import { Service } from "@opencode/client/effect/service"
import { Effect, FileSystem, Option, Result, Schedule, Schema } from "effect"
import { randomBytes } from "crypto"
import path from "path"
import { selfCommand } from "../util/process"
import { databasePath, defaultDatabasePath, sameDatabase } from "../database-path"
import { RemoteTunnel } from "./remote-tunnel"
import { ManagedLauncher } from "./managed-launcher"

// The CLI's service configuration file, plus the Service.EnsureOptions binding that
// points the client package's service operations at this CLI: which
// registration file (by channel), which version, and how to spawn jollicode.

export const Info = Schema.Struct({
  disabled: Schema.optional(Schema.Boolean),
  // Present when remote access is on. The route is generated, never user-set: the secret subdomain the service is
  // served on.
  remote: Schema.optional(Schema.Struct({ route: Schema.String })),
  // Set once the user has accepted exposing the service to the internet, or had remote access on before, so turning
  // remote access off and on again does not ask a second time.
  remoteAccepted: Schema.optional(Schema.Literal(true)),
  hostname: Schema.optional(Schema.String),
  port: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(65_535))),
  password: Schema.optional(Schema.String),
  cors: Schema.optional(Schema.Array(Schema.String)),
  env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
})
export type Info = typeof Info.Type

export class InvalidError extends Schema.TaggedError<InvalidError>()("ServiceConfig.InvalidError", {
  path: Schema.String,
  issue: Schema.String,
}) {
  override get message() {
    return `Invalid service config at ${this.path}: ${this.issue}`
  }
}

const DatabaseConflict = Schema.Struct({
  path: Schema.String,
  source: Schema.Literals(["reported", "channel-default", "unknown"]),
})
type DatabaseConflict = typeof DatabaseConflict.Type

export class UnverifiedOwnerError extends Schema.TaggedError<UnverifiedOwnerError>()(
  "ServiceConfig.UnverifiedOwnerError",
  {
    path: Schema.String,
    pid: Schema.Number,
    url: Schema.String,
    database: Schema.optional(DatabaseConflict),
  },
) {
  override get message() {
    const database = this.database ? describeDatabase(this.database) + " " : ""
    return (
      `Service PID ${this.pid} is still alive but its identity or health could not be verified at ${this.url}. ` +
      database +
      `Check PID ${this.pid} in the OS process manager. If it is the registered Jolli service, stop it and retry. ` +
      `If you confirm that the registered Jolli service has stopped and no service is using its database, ` +
      `move the stale registration ${this.path} aside and retry.`
    )
  }
}

class ActiveDatabaseOwner extends Schema.TaggedError<ActiveDatabaseOwner>()("ServiceConfig.ActiveDatabaseOwner", {
  database: DatabaseConflict,
  path: Schema.String,
  pid: Schema.Number,
  state: Schema.Literals(["ready", "waiting", "failed", "unresponsive"]),
}) {
  override get message() {
    const owner = `Service PID ${this.pid} (${this.path})`
    const database = describeDatabase(this.database)
    if (this.state === "unresponsive")
      return (
        `${owner} did not return a usable health response. ${database} Retry when the service responds. ` +
        "If the problem persists, run jollicode service stop for its channel before retrying."
      )
    if (this.state === "waiting")
      return `${owner} is starting or stopping. ${database} Retry when it is ready or has stopped.`
    return `${owner} is still running. ${database} Use that service or run jollicode service stop for its channel before retrying.`
  }
}

function describeDatabase(database: DatabaseConflict) {
  if (database.source === "reported") return `The service registered its database as ${database.path}.`
  if (database.source === "channel-default")
    return `${database.path} is the default database for the service's channel. Its actual database was not recorded.`
  return `The service did not record its database, so separation from ${database.path} could not be confirmed.`
}

const keys = ["disabled", "remote", "hostname", "port", "password", "cors", "env"] as const
type Key = (typeof keys)[number]

const decodeInfo = Schema.decodeUnknownResult(Schema.fromJsonString(Info))
// Earlier builds stored remote access as a boolean.
const decodeLegacy = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ ...Info.fields, remote: Schema.Boolean })),
)
const decodeRegistration = Schema.decodeUnknownEffect(Schema.fromJsonString(Service.Info))
const encodeRegistration = Schema.encodeEffect(Schema.fromJsonString(Service.Info))
type ServiceInfo = typeof Service.Info.Type
const legacyProdRegistration = "service-prod.json"

function sameRegistration(left: ServiceInfo, right: ServiceInfo) {
  return left.pid === right.pid && left.url === right.url && left.id === right.id
}

export function withRegistrationLock<A, E, R>(file: string, operation: Effect.Effect<A, E, R>) {
  // Adoption and stop both operate on the old prod file and its shared successor.
  const registration =
    path.basename(file) === legacyProdRegistration ? path.join(path.dirname(file), filename("prod")) : file
  return Effect.acquireUseRelease(
    Effect.tryPromise((signal) =>
      Flock.acquire(`service-registration:${registration}`, {
        dir: path.dirname(registration),
        processBound: true,
        signal,
      }),
    ),
    () => operation,
    (lease) => Effect.promise(lease.release),
  )
}

export const writeRegistration = Effect.fnUntraced(function* (file: string, text: string) {
  const fs = yield* FileSystem.FileSystem
  const temp = `${file}.${randomBytes(16).toString("hex")}.tmp`
  // A reader can briefly prevent replacement on Windows.
  yield* fs
    .writeFileString(temp, text, { flag: "wx", mode: 0o600 })
    .pipe(
      Effect.andThen(fs.rename(temp, file).pipe(Effect.retry({ times: 20, schedule: Schedule.spaced("10 millis") }))),
      Effect.ensuring(fs.remove(temp).pipe(Effect.ignore)),
    )
})

export function filename(channel = OPENCODE_CHANNEL) {
  if (sharesDefaultDatabase(channel)) return "service.json"
  return `service-${channel.replace(/[^a-zA-Z0-9._-]/g, "-")}.json`
}

export function defaultPort(channel = OPENCODE_CHANNEL, platform = process.platform) {
  const port = channelPort(channel)
  // Windows hands out 0xC000-0xFFFF for outgoing connections, Hyper-V and WinNAT reserve blocks of that range at boot,
  // and WSL mirrored networking reserves a 4096-port block that usually covers 44620-48715. A reserved port fails as in
  // use while nothing listens on it. Moving into the 0x7000 block, below 32768, avoids all of them and keeps the low
  // 12 bits: Jolli's 0xC0E0 becomes 0x70E0.
  if (platform === "win32" && port >= 0x8000) return 0x7000 | (port & 0xfff)
  return port
}

function channelPort(channel: string) {
  // OpenCode's shared and local services use 0xC0DE and 0xC0DF.
  if (sharesDefaultDatabase(channel)) return 0xc0e0
  if (channel === "local") return 0xc0e1
  // Offset the upstream hash result so the same preview channel can run alongside OpenCode.
  return 10_000 + ((Number.parseInt(Hash.fast(channel).slice(0, 8), 16) + 1) % 50_000)
}

export function legacyFilename(channel = OPENCODE_CHANNEL) {
  if (channel === "latest" || channel === "local") return
  return `service-${Hash.fast(channel)}.json`
}

export function versionBelongsToChannel(
  version: string | undefined,
  channel = OPENCODE_CHANNEL,
  installedVersion = OPENCODE_VERSION,
  channelScoped = true,
) {
  if (version === undefined) return false
  if (channelScoped && version === installedVersion) return true
  const prefix = `0.0.0-${channel}-`
  if (!version.startsWith(prefix)) return false
  return /^\d+(?:\.\d+)?$/.test(version.slice(prefix.length))
}

export const migrateRegistration = Effect.fnUntraced(function* (
  legacy: string,
  file: string,
  channel = OPENCODE_CHANNEL,
  installedVersion = OPENCODE_VERSION,
) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(legacy).pipe(Effect.option)
  if (Option.isNone(text)) return
  const registration = yield* decodeRegistration(text.value).pipe(Effect.option)
  if (Option.isNone(registration)) return
  // JOLLI: an equal version cannot prove that a shared registration belongs to a private channel's database.
  if (!registrationVersionBelongs(legacy, registration.value.version, channel, installedVersion)) return
  yield* fs.writeFileString(file, text.value, { flag: "wx", mode: 0o600 }).pipe(Effect.ignore)
})

function registrationVersionBelongs(
  file: string,
  version: string | undefined,
  channel = OPENCODE_CHANNEL,
  installedVersion = OPENCODE_VERSION,
) {
  return versionBelongsToChannel(
    version,
    channel,
    installedVersion,
    path.basename(file) !== "service.json" || sharesDefaultDatabase(channel),
  )
}

export const migrateConfig = Effect.fnUntraced(function* (legacy: string, file: string) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(legacy).pipe(Effect.option)
  if (Option.isNone(text)) return
  if (Result.isFailure(decodeInfo(text.value))) return
  yield* fs.writeFileString(file, text.value, { flag: "wx", mode: 0o600 }).pipe(Effect.ignore)
})

/** Adopt the live pre-9A prod owner without stopping its tasks or booting a second service on the shared DB. */
export const adoptSharedRegistration = Effect.fnUntraced(function* (legacy: string, file: string) {
  const fs = yield* FileSystem.FileSystem
  if (!(yield* fs.exists(legacy))) return
  const registration = (name: string) => fs.readFileString(name).pipe(Effect.flatMap(decodeRegistration), Effect.option)
  const snapshot = yield* registration(legacy)
  const installed = yield* registration(file)
  if (
    Option.isSome(snapshot) &&
    Option.isSome(installed) &&
    installed.value.legacyOwner &&
    installed.value.processIdentity &&
    (yield* encodeRegistration(installed.value)) ===
      (yield* encodeRegistration({
        ...snapshot.value,
        legacyOwner: true,
        processIdentity: installed.value.processIdentity,
      })) &&
    (yield* ownerStillRunning(installed.value))
  )
    return
  yield* withRegistrationLock(
    file,
    Effect.gen(function* () {
      const text = yield* fs.readFileString(legacy).pipe(Effect.option)
      if (Option.isNone(text)) return
      const old = yield* decodeRegistration(text.value).pipe(Effect.option)
      if (Option.isNone(old)) return
      const original = yield* fs.readFileString(file).pipe(Effect.option)
      const current = Option.isSome(original)
        ? yield* decodeRegistration(original.value).pipe(Effect.option)
        : Option.none<ServiceInfo>()
      const copy = Option.isSome(current) && sameRegistration(current.value, old.value) ? current.value : undefined
      if (!(yield* ownerStillRunning(copy ?? old.value))) {
        const latest = yield* fs.readFileString(legacy).pipe(Effect.option)
        if (Option.isSome(latest) && latest.value === text.value) {
          if (copy && Option.isSome(original)) {
            const shared = yield* fs.readFileString(file).pipe(Effect.option)
            if (Option.isSome(shared) && shared.value === original.value) yield* fs.remove(file, { force: true })
          }
          yield* fs.remove(legacy, { force: true })
        }
        return
      }
      const before = yield* Effect.promise(() => processIdentity(old.value.pid))
      if ((yield* Service.incumbent({ file: legacy, expected: old.value })) === undefined)
        return yield* Effect.fail(unverifiedOwner(legacy, old.value))
      const after = yield* Effect.promise(() => processIdentity(old.value.pid))
      if (before !== undefined && after !== before) return yield* Effect.fail(unverifiedOwner(legacy, old.value))
      if (Option.isSome(current) && !copy && (yield* ownerStillRunning(current.value)))
        return yield* Effect.fail(
          new Error(
            `Conflicting prod and shared service registrations. Shared PID ${current.value.pid} at ${current.value.url}; ` +
              `prod PID ${old.value.pid} at ${old.value.url}. Run jollicode service status or service stop to inspect or stop the shared owner; ` +
              `after stopping it, repeat service stop to stop the legacy prod owner if needed.`,
          ),
        )
      const adopted = yield* encodeRegistration({
        ...old.value,
        legacyOwner: true,
        processIdentity: old.value.password && before !== undefined ? before : undefined,
      })
      if (Option.isSome(original)) {
        if (original.value === adopted) return
        const latest = yield* fs.readFileString(file).pipe(Effect.option)
        if (Option.isNone(latest) || latest.value !== original.value) return
        return yield* writeRegistration(file, adopted)
      }
      yield* fs.writeFileString(file, adopted, { flag: "wx", mode: 0o600 }).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "AlreadyExists",
          () => Effect.void,
        ),
      )
    }),
  )
})

const readRegistration = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(file).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.undefined,
    ),
  )
  if (text === undefined) return undefined
  return yield* decodeRegistration(text).pipe(Effect.orElseSucceed(() => undefined))
})

/** Protect managed startup from pre-9A owners, which did not hold the database lease. */
export const assertLegacyStopped = Effect.fnUntraced(function* () {
  const global = yield* Global.Service
  const currentFile = path.join(global.state, filename("prod"))
  const legacyFile = path.join(global.state, legacyProdRegistration)
  const current = yield* readRegistration(currentFile)
  const legacy = yield* readRegistration(legacyFile)
  if (legacy) {
    const owner = current && sameRegistration(current, legacy) ? current : legacy
    if (yield* ownerStillRunning(owner)) return yield* Effect.fail(unverifiedOwner(legacyFile, owner))
    yield* cleanupRegistration(legacyFile, legacy)
  }
  if (!current || (current.pending && current.pid === process.pid)) return
  if (current.processIdentity && !current.legacyOwner) return
  if (yield* ownerStillRunning(current)) return yield* Effect.fail(unverifiedOwner(currentFile, current))
  yield* cleanupRegistration(currentFile, current)
})

/** Stdio may share a steady managed database, but cannot join a legacy or transitional owner. */
export const assertStandaloneDatabase = Effect.fnUntraced(function* () {
  const global = yield* Global.Service
  const database = databasePath(global.data)
  if (database === ":memory:") return
  const shared = filename("prod")
  const sharedOwner = yield* readRegistration(path.join(global.state, shared))
  const current = filename()
  const hashed = legacyFilename()
  const candidates = [
    { name: legacyProdRegistration, channel: "prod", legacy: true },
    { name: shared, channel: "prod", legacy: false },
    ...(current !== shared ? [{ name: current, channel: OPENCODE_CHANNEL, legacy: false }] : []),
    ...(hashed ? [{ name: hashed, channel: OPENCODE_CHANNEL, legacy: true }] : []),
  ]

  for (const candidate of candidates) {
    const file = path.join(global.state, candidate.name)
    const owner = candidate.name === shared ? sharedOwner : yield* readRegistration(file)
    if (!owner) continue
    const identity =
      candidate.name === legacyProdRegistration && sharedOwner && sameRegistration(sharedOwner, owner)
        ? sharedOwner
        : owner
    const liveness = yield* ownerLiveness(identity)
    if (liveness === "gone") continue
    const conflict = yield* databaseConflict(global, candidate.channel, identity)
    if (!conflict) continue
    if (owner.pending) return yield* Effect.fail(replacementInProgress())
    const found = URL.canParse("/api/info", owner.url) ? yield* Service.incumbent({ file, expected: owner }) : undefined
    const modern = !candidate.legacy && !owner.legacyOwner && Boolean(owner.processIdentity)
    if (!found && !(modern && liveness === "verified"))
      return yield* Effect.fail(unverifiedOwner(file, owner, conflict))
    if (found?.state === "ready" && modern) continue
    return yield* Effect.fail(
      new ActiveDatabaseOwner({
        database: conflict,
        path: file,
        pid: owner.pid,
        state: found?.state ?? "unresponsive",
      }),
    )
  }
})

const databaseConflict = Effect.fnUntraced(function* (global: Global.Interface, channel: string, owner: ServiceInfo) {
  const database = databasePath(global.data)
  if (database === ":memory:" || owner.databasePath === ":memory:") return
  const reported = registeredDatabasePath(owner)
  const expected = reported ?? defaultDatabasePath(global.data, channel)
  const matches = yield* sameDatabase(database, expected)
  // A saved config or a channel default cannot rule out an environment override in a running process.
  if (reported && !matches) return
  const source = reported ? "reported" : matches ? "channel-default" : "unknown"
  return { path: matches ? expected : database, source } as const
})

function registeredDatabasePath(owner: ServiceInfo) {
  return owner.databasePath && path.isAbsolute(owner.databasePath) ? owner.databasePath : undefined
}

function replacementInProgress() {
  return new Error("A background service replacement is in progress. Retry when it is ready.")
}

function unverifiedOwner(file: string, owner: ServiceInfo, conflict?: DatabaseConflict) {
  const reported = registeredDatabasePath(owner)
  return new UnverifiedOwnerError({
    path: file,
    pid: owner.pid,
    url: owner.url,
    database: conflict ?? (reported ? { path: reported, source: "reported" } : undefined),
  })
}

const ownerLiveness = Effect.fnUntraced(function* (owner: ServiceInfo) {
  if (!processAlive(owner.pid)) return "gone" as const
  if (owner.processIdentity === undefined) return "unverified" as const
  const identity = yield* Effect.promise(() => processIdentity(owner.pid))
  if (identity === undefined) return "unverified" as const
  return identity === owner.processIdentity ? ("verified" as const) : ("gone" as const)
})

const ownerStillRunning = (owner: ServiceInfo) => ownerLiveness(owner).pipe(Effect.map((state) => state !== "gone"))

/** Bind each stop attempt to one OS process, even after it drops its listener and registration. */
export function verifyServiceOwner(file: string, owner: ServiceInfo) {
  const verified = { identity: owner.processIdentity }
  return Effect.gen(function* () {
    if (!processAlive(owner.pid)) return false
    const identity = yield* Effect.promise(() => processIdentity(owner.pid))
    if (identity === undefined) {
      if (!processAlive(owner.pid)) return false
      return yield* Effect.fail(unverifiedOwner(file, owner))
    }
    if (verified.identity !== undefined) return verified.identity === identity
    if (!owner.password || (yield* Service.incumbent({ file, expected: owner })) === undefined)
      return yield* Effect.fail(unverifiedOwner(file, owner))
    const after = yield* Effect.promise(() => processIdentity(owner.pid))
    if (after === undefined && processAlive(owner.pid)) return yield* Effect.fail(unverifiedOwner(file, owner))
    if (after !== identity) return false
    verified.identity = identity
    return true
  })
}

const cleanupRegistration = Effect.fnUntraced(function* (file: string, owner: ServiceInfo) {
  const fs = yield* FileSystem.FileSystem
  const read = fs.readFileString(file).pipe(Effect.option)
  const original = yield* read
  if (Option.isNone(original)) return
  const current = yield* decodeRegistration(original.value).pipe(Effect.option)
  if (Option.isNone(current)) return
  const expected = yield* encodeRegistration(owner)
  if ((yield* encodeRegistration(current.value)) !== expected) return
  yield* withRegistrationLock(
    file,
    Effect.gen(function* () {
      const latest = yield* read
      if (Option.isSome(latest) && latest.value === original.value) yield* fs.remove(file, { force: true })
    }),
  )
})

export const ownerChecks = { verifyOwner: verifyServiceOwner, cleanupOwner: cleanupRegistration }

function processAlive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH")
  }
}

function configKey(key: string): Key {
  const found = keys.find((candidate) => candidate === key)
  if (found !== undefined) return found
  throw new Error(`Unknown service config key: ${key}`)
}

const paths = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const global = yield* Global.Service
  const name = filename()
  const legacy = legacyFilename()
  const file = path.join(global.state, name)
  return {
    fs,
    file,
    legacyConfigFiles: [
      ...(OPENCODE_CHANNEL === "prod" ? [path.join(global.config, "service-prod.json")] : []),
      ...(legacy ? [path.join(global.config, legacy)] : []),
    ],
    sharedLegacyRegistrationFile: name === "service.json" ? path.join(global.state, legacyProdRegistration) : undefined,
    legacyRegistrationFiles: [
      ...(legacy ? [path.join(global.state, legacy)] : []),
      ...(name !== "service.json" && OPENCODE_CHANNEL !== "local" ? [path.join(global.state, "service.json")] : []),
    ],
    configFile: path.join(global.config, name),
  }
})

export const discoverOneOff = Effect.fnUntraced(function* (checkVersion: boolean) {
  const { file, sharedLegacyRegistrationFile, legacyRegistrationFiles } = yield* paths
  const version = checkVersion ? ServiceVersion.requirements(OPENCODE_VERSION).version : undefined
  const onReplacement = () =>
    BrandEnv.get("DB") === ":memory:" ? Effect.undefined : Effect.fail(replacementInProgress())
  const candidates = [
    file,
    ...(sharedLegacyRegistrationFile ? [sharedLegacyRegistrationFile] : []),
    ...legacyRegistrationFiles,
  ]
  for (const candidate of candidates) {
    const owner = yield* readRegistration(candidate)
    if (!owner) continue
    const current = candidate === file
    if (!current && candidate !== sharedLegacyRegistrationFile && !registrationVersionBelongs(candidate, owner.version))
      continue
    const shared = candidate === sharedLegacyRegistrationFile ? yield* readRegistration(file) : undefined
    const identity = shared && sameRegistration(shared, owner) ? shared : owner
    if (!(yield* ownerStillRunning(identity))) continue
    if (current && owner.pending) return yield* onReplacement()
    if (!URL.canParse("/api/info", owner.url)) continue
    const options = { file: candidate, version }
    const found = yield* Service.incumbent({ file: candidate, expected: owner })
    if (!found) continue
    if (owner.pending) return yield* onReplacement()
    if (found.state !== "ready") {
      const global = yield* Global.Service
      const channel =
        candidate === sharedLegacyRegistrationFile || path.basename(candidate) === filename("prod")
          ? "prod"
          : OPENCODE_CHANNEL
      const conflict = yield* databaseConflict(global, channel, identity)
      if (!conflict) continue
      return yield* Effect.fail(
        new ActiveDatabaseOwner({ database: conflict, path: candidate, pid: owner.pid, state: found.state }),
      )
    }
    if (version && (found.version === undefined || !version(found.version))) continue
    if (ManagedLauncher.requested())
      yield* Service.verifyReady(candidate, { info: owner, endpoint: found.endpoint }, ManagedLauncher.check)
    // The managed client may reserve a replacement while the legacy health request is in flight.
    const latest = current ? undefined : yield* readRegistration(file)
    if (latest?.pending && (yield* ownerStillRunning(latest))) return yield* onReplacement()
    return { endpoint: found.endpoint, options, current }
  }
})

// Clients find the service at its registration under XDG_STATE_HOME. A saved value would move the
// registration away from them, and children of the service (tool shells, a relaunched Desktop) would
// look for it in the wrong place, so the service keeps the state directory it was launched with.
// JOLLI: whether a service is managed comes from its launcher's own environment alone, never from saved settings.
export function processEnv(env: Info["env"]) {
  if (env === undefined) return undefined
  return Object.fromEntries(Object.entries(env).filter(([key]) => !launchOnly(key)))
}

const launchOnlyKeys = new Set([
  "XDG_STATE_HOME",
  Brand.envPrefix + "MANAGED_CLI",
  BrandEnv.legacyPrefix + "MANAGED_CLI",
])

// Windows environment names ignore case, so a child reads `jollicode_managed_cli` as the mark too.
function launchOnly(key: string) {
  return launchOnlyKeys.has(process.platform === "win32" ? key.toUpperCase() : key)
}

export const registrationFile = Effect.fnUntraced(function* (input: { readonly migrate?: boolean } = {}) {
  const { file, legacyRegistrationFiles, sharedLegacyRegistrationFile } = yield* paths
  if (input.migrate === false) {
    const fs = yield* FileSystem.FileSystem
    const current = yield* fs.readFileString(file).pipe(Effect.flatMap(decodeRegistration), Effect.option)
    if (Option.isSome(current) && processAlive(current.value.pid)) return file
    const candidates = yield* Effect.forEach(
      [...(sharedLegacyRegistrationFile ? [sharedLegacyRegistrationFile] : []), ...legacyRegistrationFiles],
      (candidate) =>
        fs.readFileString(candidate).pipe(
          Effect.flatMap(decodeRegistration),
          Effect.map((info) => ({ file: candidate, info })),
          Effect.option,
        ),
    )
    const found = yield* Effect.findFirst(
      candidates.filter(Option.isSome).map((candidate) => candidate.value),
      (candidate) =>
        candidate.file === sharedLegacyRegistrationFile ||
        registrationVersionBelongs(candidate.file, candidate.info.version)
          ? ownerStillRunning(candidate.info)
          : Effect.succeed(false),
    )
    return Option.isSome(found) ? found.value.file : file
  }
  if (sharedLegacyRegistrationFile) yield* adoptSharedRegistration(sharedLegacyRegistrationFile, file)
  yield* Effect.forEach(legacyRegistrationFiles, (legacy) => migrateRegistration(legacy, file))
  return file
})

export const options = Effect.fnUntraced(function* (
  input: { readonly checkVersion?: boolean; readonly file?: string } = {},
) {
  const requirements = ServiceVersion.requirements(OPENCODE_VERSION)
  const managed = ManagedLauncher.requested()
  return {
    file: input.file ?? (yield* registrationFile()),
    version: input.checkVersion ? requirements.version : undefined,
    allowReplacement: requirements.allowReplacement,
    // JOLLI: a managed launcher and an ordinary client never replace each other's service.
    managed,
    // Verify both the owner we replace and the final service, including same-version reuse.
    verifyReady: managed ? ManagedLauncher.check : undefined,
    verifyReadyReplacement: managed ? ManagedLauncher.check : undefined,
    ...ownerChecks,
    env: processEnv((yield* read()).env),
    command: [...selfCommand(), "serve", "--service"],
  }
})

export const read = Effect.fn("cli.service-config.read")(function* () {
  const { fs, configFile, legacyConfigFiles } = yield* paths
  yield* Effect.forEach(legacyConfigFiles, (legacy) => migrateConfig(legacy, configFile))
  const text = yield* fs.readFileString(configFile).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.undefined,
    ),
  )
  if (text === undefined) return {} satisfies Info
  const info = decodeInfo(text, { errors: "all" })
  if (Result.isSuccess(info)) return info.success
  const legacy = decodeLegacy(text)
  if (Option.isNone(legacy)) {
    return yield* new InvalidError({ path: configFile, issue: info.failure.message })
  }
  // Repair the file in place so every reader sees the same route.
  const { remote: enabled, ...rest } = legacy.value
  const repaired: Info = enabled ? { ...rest, remote: { route: route() } } : rest
  yield* write(repaired)
  return repaired
})

// 64 random bits as 16 hex characters, a valid DNS label.
function route() {
  return randomBytes(8).toString("hex")
}

const write = Effect.fn("cli.service-config.write")(function* (value: Info) {
  const { fs, configFile } = yield* paths
  const temp = configFile + "." + process.pid + ".tmp"
  yield* fs.makeDirectory(path.dirname(configFile), { recursive: true })
  yield* fs.writeFileString(temp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 })
  yield* fs.rename(temp, configFile).pipe(Effect.retry({ times: 20, schedule: Schedule.spaced("10 millis") }))
})

export const password = Effect.fn("cli.service-config.password")(function* (value?: string) {
  const existing = yield* read()
  if (value === undefined && existing.password) return existing.password
  const next = value ?? randomBytes(32).toString("base64url")

  // Keep one private credential across server restarts so discovered clients
  // can reconnect without exposing a password flag or environment variable.
  yield* write({ ...existing, password: next })
  return next
})

export const acceptRemote = Effect.fn("cli.service-config.accept-remote")(function* () {
  yield* write({ ...(yield* read()), remoteAccepted: true })
})

// Disabling forgets the address, so enabling again issues a new unguessable one. Having had it on counts as
// accepting remote access.
const disableRemote = Effect.fnUntraced(function* () {
  const { remote, ...next } = yield* read()
  yield* write(remote === undefined ? next : { ...next, remoteAccepted: true })
})

// Turns remote access on and returns its route, created once and kept so the remote URL survives restarts.
export const remote = Effect.fn("cli.service-config.remote")(function* () {
  const existing = yield* read()
  if (existing.remote) return existing.remote.route
  const next = route()
  yield* write({ ...existing, remote: { route: next } })
  return next
})

export const get = Effect.fn("cli.service-config.get")(function* (key?: string, name?: string) {
  if (key === undefined) {
    const { password: _password, ...safe } = yield* read()
    // The route is as sensitive as the password: it is the unguessable half of the remote address.
    return JSON.stringify(safe.remote === undefined ? safe : { ...safe, remote: {} }, null, 2)
  }
  const selected = configKey(key)
  if (selected !== "env" && name !== undefined) throw new Error(`Usage: jollicode service get ${selected}`)
  switch (selected) {
    case "disabled": {
      return String((yield* read()).disabled ?? false)
    }
    case "remote": {
      return String((yield* read()).remote !== undefined)
    }
    case "hostname": {
      return (yield* read()).hostname ?? ""
    }
    case "port": {
      const port = (yield* read()).port
      return port === undefined ? "" : String(port)
    }
    case "password": {
      return yield* password()
    }
    case "cors": {
      return JSON.stringify((yield* read()).cors ?? [], null, 2)
    }
    case "env": {
      const env = (yield* read()).env ?? {}
      return name === undefined ? JSON.stringify(env, null, 2) : (env[name] ?? "")
    }
  }
})

export const set = Effect.fn("cli.service-config.set")(function* (key: string, value: string, nestedValue?: string) {
  const selected = configKey(key)
  if (selected !== "env" && nestedValue !== undefined)
    throw new Error(`Usage: jollicode service set ${selected} <value>`)
  switch (selected) {
    case "disabled": {
      if (value !== "true" && value !== "false") throw new Error("Disabled must be true or false")
      // A deliberate stop: no successor is started, so only the managed launcher boundary applies.
      if (value === "true") yield* Service.stopOwn(yield* options())
      yield* write({ ...(yield* read()), disabled: value === "true" })
      return
    }
    case "remote": {
      if (value !== "true" && value !== "false") throw new Error("Remote must be true or false")
      const stopOptions = yield* options()
      // A tunnel that cannot be created leaves remote access off instead of a service that keeps retrying.
      if (value === "true") {
        yield* RemoteTunnel.ensure()
        // pair --remote immediately ensures a new service after enabling the route.
        yield* Service.stopForReplacement(stopOptions)
        yield* remote()
        return
      }
      yield* Service.stopForReplacement(stopOptions)
      yield* disableRemote()
      return
    }
    case "hostname": {
      yield* Service.stopForReplacement(yield* options())
      yield* write({ ...(yield* read()), hostname: value })
      return
    }
    case "port": {
      const port = Number(value)
      if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("Port must be between 1 and 65535")
      yield* Service.stopForReplacement(yield* options())
      yield* write({ ...(yield* read()), port })
      return
    }
    case "password": {
      yield* Service.stopForReplacement(yield* options())
      yield* password(value)
      return
    }
    case "env": {
      if (nestedValue === undefined) throw new Error("Usage: jollicode service set env <key> <value>")
      // Refused before stopping anything: the service would never read it.
      if (launchOnly(value))
        throw new Error(`${value} comes from the process that starts the service and cannot be saved for it`)
      yield* Service.stopForReplacement(yield* options())
      const existing = yield* read()
      yield* write({ ...existing, env: { ...existing.env, [value]: nestedValue } })
      return
    }
    case "cors": {
      const cors = value.split(",").map((origin) => origin.trim())
      if (
        cors.some((origin) => {
          const url = URL.parse(origin)
          return !url || (url.protocol !== "http:" && url.protocol !== "https:") || url.origin !== origin
        })
      )
        throw new Error("CORS must be a comma-separated list of HTTP(S) origins without paths or trailing slashes")
      yield* Service.stopForReplacement(yield* options())
      yield* write({ ...(yield* read()), cors })
      return
    }
  }
})

export const unset = Effect.fn("cli.service-config.unset")(function* (key: string, name?: string) {
  const selected = configKey(key)
  if (selected !== "env" && name !== undefined) throw new Error(`Usage: jollicode service unset ${selected}`)
  switch (selected) {
    case "disabled": {
      const { disabled: _disabled, ...next } = yield* read()
      yield* write(next)
      return
    }
    case "remote": {
      yield* Service.stopForReplacement(yield* options())
      yield* disableRemote()
      return
    }
    case "hostname": {
      yield* Service.stopForReplacement(yield* options())
      const { hostname: _hostname, ...next } = yield* read()
      yield* write(next)
      return
    }
    case "port": {
      yield* Service.stopForReplacement(yield* options())
      const { port: _port, ...next } = yield* read()
      yield* write(next)
      return
    }
    case "password": {
      yield* Service.stopForReplacement(yield* options())
      const { password: _password, ...next } = yield* read()
      yield* write(next)
      return
    }
    case "env": {
      if (name === undefined) throw new Error("Usage: jollicode service unset env <key>")
      yield* Service.stopForReplacement(yield* options())
      const existing = yield* read()
      const { [name]: _removed, ...env } = existing.env ?? {}
      const { env: _existingEnv, ...rest } = existing
      yield* write(Object.keys(env).length === 0 ? rest : { ...rest, env })
      return
    }
    case "cors": {
      yield* Service.stopForReplacement(yield* options())
      const { cors: _cors, ...next } = yield* read()
      yield* write(next)
      return
    }
  }
})

export * as ServiceConfig from "./service-config"
