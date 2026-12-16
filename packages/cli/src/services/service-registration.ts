export * as ServiceRegistration from "./service-registration"

import { Service, ServiceGatewayPinError, ServiceManagedError, type Info } from "@opencode/client/effect/service"
import { Brand } from "@opencode/util/brand"
import { processIdentity } from "@opencode/util/flock"
import { randomBytes } from "node:crypto"
import path from "node:path"
import { Effect, FileSystem, Option, Schedule, Schema } from "effect"
import { HttpServer } from "effect/http"
import { NetAddress } from "effect/net"
import { OPENCODE_VERSION } from "../version"
import { replacementHealth } from "../service-replacement-health"
import { ServiceConfig } from "./service-config"

const infoJson = Schema.fromJsonString(Service.Info)
const encodeInfo = Schema.encodeEffect(infoJson)
const decodeInfo = Schema.decodeUnknownEffect(infoJson)

export const reserve = Effect.fnUntraced(function* (
  file: string,
  id: string,
  source: string,
  gatewayPinned: boolean,
  managed: boolean,
) {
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
    // A pending registration already carries the launcher boundary, so a client that times out on it cannot treat a
    // managed contender as replaceable.
    ...(managed ? { managed: true } : {}),
    ...(gatewayPinned ? { gatewayPinned: true } : {}),
    processIdentity: yield* Effect.promise(() => processIdentity(process.pid)),
  } satisfies Info
  yield* Effect.addFinalizer(() =>
    ServiceConfig.withRegistrationLock(
      file,
      current.pipe(
        Effect.flatMap((info) =>
          Option.isSome(info) && info.value.id === id && info.value.pending ? fs.remove(file) : Effect.void,
        ),
      ),
    ).pipe(Effect.ignore),
  )
  const claimed = yield* ServiceConfig.withRegistrationLock(
    file,
    Effect.gen(function* () {
      const old = yield* current
      if (Option.isNone(old) || old.value.pending || !sameOwner(old.value, expected)) return
      if ((old.value.managed === true) !== managed)
        return yield* Effect.fail(new ServiceManagedError(old.value.managed === true))
      if (old.value.gatewayPinned && !gatewayPinned) return yield* Effect.fail(new ServiceGatewayPinError())
      const verify = ServiceConfig.verifyServiceOwner(file, old.value)
      const live = yield* verify
      yield* write(file, pending)
      return { live, verify }
    }),
  )
  if (!claimed) return undefined
  if (claimed.live) yield* Service.retire(expected.pid, undefined, claimed.verify)
  return listener
})

export const register = Effect.fnUntraced(function* (options: {
  readonly address: NetAddress.SocketAddress
  readonly password: string
  readonly id: string
  readonly file: string
  readonly databasePath?: Info["databasePath"]
  readonly interactionSocket?: string
  readonly interactionWindows?: Info["interactionWindows"]
  readonly managed?: boolean
  readonly gatewayPinned?: boolean
  readonly shutdown: Effect.Effect<void>
}) {
  const fs = yield* FileSystem.FileSystem
  const info = {
    id: options.id,
    version: OPENCODE_VERSION,
    url: HttpServer.formatAddress(options.address),
    pid: process.pid,
    processIdentity: yield* Effect.promise(() => processIdentity(process.pid)),
    databasePath: options.databasePath,
    password: options.password,
    ...(options.interactionSocket === undefined ? {} : { interactionSocket: options.interactionSocket }),
    ...(options.interactionWindows === undefined ? {} : { interactionWindows: options.interactionWindows }),
    ...(options.managed ? { managed: true as const } : {}),
    ...(options.gatewayPinned ? { gatewayPinned: true as const } : {}),
  }
  const current = fs.readFileString(options.file).pipe(Effect.flatMap(decodeInfo))
  const owns = (found: Info) =>
    sameOwner(found, info) &&
    found.databasePath === info.databasePath &&
    found.password === info.password &&
    found.gatewayPinned === info.gatewayPinned &&
    (found.managed === true) === (info.managed === true) &&
    found.interactionSocket === info.interactionSocket &&
    found.interactionWindows?.port === info.interactionWindows?.port &&
    found.interactionWindows?.sealedKey === info.interactionWindows?.sealedKey
  yield* ServiceConfig.withRegistrationLock(options.file, write(options.file, info))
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
  return ServiceConfig.withRegistrationLock(
    options.file,
    current.pipe(Effect.flatMap((found) => (owns(found) ? fs.remove(options.file) : Effect.void))),
  ).pipe(Effect.ignore)
})

function sameOwner(left: Info, right: Info) {
  return left.id === right.id && left.version === right.version && left.url === right.url && left.pid === right.pid
}

const write = Effect.fnUntraced(function* (file: string, info: Info) {
  const fs = yield* FileSystem.FileSystem
  const encoded = yield* encodeInfo(info)
  yield* fs.makeDirectory(path.dirname(file), { recursive: true })
  yield* ServiceConfig.writeRegistration(file, encoded)
})
