import { Global } from "@opencode/util/global"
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
import { RemoteTunnel } from "./remote-tunnel"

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

export class UnverifiedOwnerError extends Schema.TaggedError<UnverifiedOwnerError>()(
  "ServiceConfig.UnverifiedOwnerError",
  { path: Schema.String, pid: Schema.Number, url: Schema.String },
) {
  override get message() {
    return (
      `Service PID ${this.pid} is still alive but its identity or health could not be verified at ${this.url}. ` +
      `Check PID ${this.pid} in the OS process manager. If it is Jolli's background service, stop it there and retry. ` +
      `If no Jolli service is using this database, move the stale registration ${this.path} aside and retry.`
    )
  }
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

function sameRegistration(left: ServiceInfo, right: ServiceInfo) {
  return left.pid === right.pid && left.url === right.url && left.id === right.id
}

export function withRegistrationLock<A, E, R>(file: string, operation: Effect.Effect<A, E, R>) {
  return Effect.acquireUseRelease(
    Effect.tryPromise((signal) =>
      Flock.acquire(`service-registration:${file}`, {
        dir: path.dirname(file),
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

/** Before opening the shared DB, account for old owners even if their original file has been removed. */
export const assertLegacyStopped = Effect.fnUntraced(function* (options: { readonly rejectPending?: boolean } = {}) {
  const { fs, file, sharedLegacyRegistrationFile } = yield* paths
  if (sharedLegacyRegistrationFile === undefined) return
  const registration = (name: string) => fs.readFileString(name).pipe(Effect.flatMap(decodeRegistration), Effect.option)
  const current = yield* registration(file)
  const legacy = yield* registration(sharedLegacyRegistrationFile)
  if (Option.isSome(legacy)) {
    const owner = Option.isSome(current) && sameRegistration(current.value, legacy.value) ? current.value : legacy.value
    if (yield* ownerStillRunning(owner)) return yield* Effect.fail(unverifiedOwner(sharedLegacyRegistrationFile, owner))
  }
  if (
    options.rejectPending &&
    Option.isSome(current) &&
    current.value.pending &&
    (yield* ownerStillRunning(current.value))
  )
    return yield* Effect.fail(new Error("A background service replacement is in progress. Retry when it is ready."))
  if (
    Option.isSome(current) &&
    !(current.value.pending && current.value.pid === process.pid) &&
    (current.value.legacyOwner || !current.value.processIdentity)
  ) {
    // Pre-9A ordinary shared registrations also referenced an unleased database.
    // Keep an identityless claim while its PID is live, even if the service cannot answer a health probe.
    if (yield* ownerStillRunning(current.value)) return yield* Effect.fail(unverifiedOwner(file, current.value))
    yield* cleanupRegistration(file, current.value)
  }
})

function unverifiedOwner(file: string, owner: ServiceInfo) {
  return new UnverifiedOwnerError({ path: file, pid: owner.pid, url: owner.url })
}

const ownerStillRunning = Effect.fnUntraced(function* (owner: ServiceInfo) {
  if (!processAlive(owner.pid)) return false
  if (owner.processIdentity === undefined) return true
  const identity = yield* Effect.promise(() => processIdentity(owner.pid))
  return identity === undefined || identity === owner.processIdentity
})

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
    sharedLegacyRegistrationFile: name === "service.json" ? path.join(global.state, "service-prod.json") : undefined,
    legacyRegistrationFiles: [
      ...(legacy ? [path.join(global.state, legacy)] : []),
      ...(name !== "service.json" && OPENCODE_CHANNEL !== "local" ? [path.join(global.state, "service.json")] : []),
    ],
    configFile: path.join(global.config, name),
  }
})

// Clients find the service at its registration under XDG_STATE_HOME. A saved value would move the
// registration away from them, and children of the service (tool shells, a relaunched Desktop) would
// look for it in the wrong place, so the service keeps the state directory it was launched with.
export function processEnv(env: Info["env"]) {
  if (env === undefined) return undefined
  const { XDG_STATE_HOME: _state, ...rest } = env
  return rest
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

export const options = Effect.fnUntraced(function* (input: { readonly checkVersion?: boolean } = {}) {
  const requirements = ServiceVersion.requirements(OPENCODE_VERSION)
  return {
    file: yield* registrationFile(),
    version: input.checkVersion ? requirements.version : undefined,
    allowReplacement: requirements.allowReplacement,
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
      if (value === "true") yield* Service.stop(yield* options())
      yield* write({ ...(yield* read()), disabled: value === "true" })
      return
    }
    case "remote": {
      if (value !== "true" && value !== "false") throw new Error("Remote must be true or false")
      const stopOptions = yield* options()
      // A tunnel that cannot be created leaves remote access off instead of a service that keeps retrying.
      if (value === "true") yield* RemoteTunnel.ensure()
      yield* Service.stop(stopOptions)
      if (value === "true") {
        yield* remote()
        return
      }
      yield* disableRemote()
      return
    }
    case "hostname": {
      yield* Service.stop(yield* options())
      yield* write({ ...(yield* read()), hostname: value })
      return
    }
    case "port": {
      const port = Number(value)
      if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("Port must be between 1 and 65535")
      yield* Service.stop(yield* options())
      yield* write({ ...(yield* read()), port })
      return
    }
    case "password": {
      yield* Service.stop(yield* options())
      yield* password(value)
      return
    }
    case "env": {
      if (nestedValue === undefined) throw new Error("Usage: jollicode service set env <key> <value>")
      yield* Service.stop(yield* options())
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
      yield* Service.stop(yield* options())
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
      yield* Service.stop(yield* options())
      yield* disableRemote()
      return
    }
    case "hostname": {
      yield* Service.stop(yield* options())
      const { hostname: _hostname, ...next } = yield* read()
      yield* write(next)
      return
    }
    case "port": {
      yield* Service.stop(yield* options())
      const { port: _port, ...next } = yield* read()
      yield* write(next)
      return
    }
    case "password": {
      yield* Service.stop(yield* options())
      const { password: _password, ...next } = yield* read()
      yield* write(next)
      return
    }
    case "env": {
      if (name === undefined) throw new Error("Usage: jollicode service unset env <key>")
      yield* Service.stop(yield* options())
      const existing = yield* read()
      const { [name]: _removed, ...env } = existing.env ?? {}
      const { env: _existingEnv, ...rest } = existing
      yield* write(Object.keys(env).length === 0 ? rest : { ...rest, env })
      return
    }
    case "cors": {
      yield* Service.stop(yield* options())
      const { cors: _cors, ...next } = yield* read()
      yield* write(next)
      return
    }
  }
})

export * as ServiceConfig from "./service-config"
