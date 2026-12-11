export * as ServiceRegistration from "./service-registration"

import { Service, type Info } from "@opencode/client/effect/service"
import { Brand } from "@opencode/util/brand"
import { Flock } from "@opencode/util/flock"
import { randomBytes } from "node:crypto"
import path from "node:path"
import { Effect, FileSystem, Option, Schedule, Schema } from "effect"
import { HttpServer } from "effect/http"
import { NetAddress } from "effect/net"
import { OPENCODE_VERSION } from "../version"
import { replacementHealth } from "../service-replacement-health"

const infoJson = Schema.fromJsonString(Service.Info)
const encodeInfo = Schema.encodeEffect(infoJson)
const decodeInfo = Schema.decodeUnknownEffect(infoJson)

export const reserve = Effect.fnUntraced(function* (file: string, id: string, source: string) {
  const expected = yield* decodeInfo(source)
  const fs = yield* FileSystem.FileSystem
  const current = fs.readFileString(file).pipe(Effect.flatMap(decodeInfo), Effect.option)
  const password = randomBytes(32).toString("base64url")
  const authorization = "Basic " + Buffer.from(Brand.authUsername + ":" + password).toString("base64")
  // Older clients already wait for an authenticated 503 from /api/info, even on another port.
  const listener = yield* replacementHealth({ authorization, version: OPENCODE_VERSION })
  const pending = {
    id,
    pid: process.pid,
    version: OPENCODE_VERSION,
    url: listener.url,
    password,
    pending: true,
  } satisfies Info
  yield* Effect.addFinalizer(() =>
    current.pipe(
      Effect.flatMap((info) =>
        Option.isSome(info) && info.value.id === id && info.value.pending ? fs.remove(file) : Effect.void,
      ),
      Effect.ignore,
    ),
  )
  const claimed = yield* Effect.scoped(
    Effect.gen(function* () {
      yield* Effect.acquireRelease(
        Effect.tryPromise((signal) =>
          Flock.acquire(path.basename(file) + ".replacement", { dir: path.dirname(file), signal }),
        ),
        (lease) => Effect.promise(() => lease.release()),
      )
      const old = yield* current
      if (Option.isNone(old) || old.value.pending || !sameOwner(old.value, expected)) return false
      yield* write(file, pending)
      return true
    }),
  )
  if (!claimed) return undefined
  yield* Service.retire(expected.pid)
  return listener
})

export const register = Effect.fnUntraced(function* (options: {
  readonly address: NetAddress.SocketAddress
  readonly password: string
  readonly id: string
  readonly file: string
  readonly interactionSocket?: string
  readonly interactionWindows?: Info["interactionWindows"]
  readonly shutdown: Effect.Effect<void>
}) {
  const fs = yield* FileSystem.FileSystem
  const info = {
    id: options.id,
    version: OPENCODE_VERSION,
    url: HttpServer.formatAddress(options.address),
    pid: process.pid,
    password: options.password,
    ...(options.interactionSocket === undefined ? {} : { interactionSocket: options.interactionSocket }),
    ...(options.interactionWindows === undefined ? {} : { interactionWindows: options.interactionWindows }),
  }
  const current = fs.readFileString(options.file).pipe(Effect.flatMap(decodeInfo))
  const owns = (found: Info) =>
    sameOwner(found, info) &&
    found.password === info.password &&
    found.interactionSocket === info.interactionSocket &&
    found.interactionWindows?.port === info.interactionWindows?.port &&
    found.interactionWindows?.sealedKey === info.interactionWindows?.sealedKey
  yield* write(options.file, info)
  yield* current.pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("managed service registration check failed; shutting down", {
        cause,
        serviceID: options.id,
        servicePID: process.pid,
        registration: options.file,
      }).pipe(Effect.andThen(Effect.failCause(cause))),
    ),
    Effect.tap((found) =>
      owns(found)
        ? Effect.void
        : Effect.logWarning("managed service registration replaced; shutting down", {
            serviceID: options.id,
            servicePID: process.pid,
            registration: options.file,
            observedServiceID: found.id,
            observedServicePID: found.pid,
            observedVersion: found.version,
            observedURL: found.url,
          }),
    ),
    Effect.filterOrFail(owns),
    Effect.repeat(Schedule.spaced("5 seconds")),
    Effect.ignore,
    Effect.andThen(options.shutdown),
    Effect.forkScoped,
  )
  return current.pipe(
    Effect.flatMap((found) => (owns(found) ? fs.remove(options.file) : Effect.void)),
    Effect.ignore,
  )
})

function sameOwner(left: Info, right: Info) {
  return left.id === right.id && left.version === right.version && left.url === right.url && left.pid === right.pid
}

const write = Effect.fnUntraced(function* (file: string, info: Info) {
  const fs = yield* FileSystem.FileSystem
  const temp = file + "." + info.id + ".tmp"
  const encoded = yield* encodeInfo(info)
  yield* fs.makeDirectory(path.dirname(file), { recursive: true })
  yield* fs.writeFileString(temp, encoded, { mode: 0o600 }).pipe(
    // Windows rename can fail with EPERM while a contender or test polls the registration file.
    Effect.andThen(fs.rename(temp, file).pipe(Effect.retry({ times: 20, schedule: Schedule.spaced("10 millis") }))),
    Effect.ensuring(fs.remove(temp).pipe(Effect.ignore)),
  )
})
