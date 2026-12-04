export * as JolliAuth from "./auth.js"

import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { Hash } from "@opencode/util/hash"
import { Global } from "@opencode/util/global"
import type { OrgScope } from "@opencode/jolli/org-scoped-id"
import { Clock, Context, Effect, Layer } from "effect"
import { HttpClient } from "effect/http"
import { Bus } from "../../bus.js"
import { Credential } from "../../credential.js"
import { Database } from "../../database/database.js"
import { ManagedCredential } from "../../managed-credential.js"
import { JolliCredentialIdentity } from "./credential-identity.js"
import { JolliCredentialMirror } from "./credential-mirror.js"
import { JolliCredentialPolicy } from "./credential-policy.js"
import { JolliCredentialMigration } from "./credential-migration.js"
import { developerCredential } from "./environment.js"
import { gatewayRequest, scopedRequest } from "./api.js"
import type { AccountIdentity, ManagedGatewayAuth } from "./gateway-auth.js"
import { JolliOAuth } from "./oauth.js"

export class SignedOutError extends Error {
  constructor() {
    super("Sign in to Jolli again")
    this.name = "JolliSignedOut"
  }
}
export class MissingTenantError extends Error {
  constructor() {
    super("This Jolli account has no usable tenant")
    this.name = "JolliMissingTenant"
  }
}
export class UnavailableError extends Error {
  constructor() {
    super("Jolli authentication is temporarily unavailable")
    this.name = "JolliUnavailable"
  }
}

export interface Interface extends ManagedGatewayAuth {
  readonly current: () => Effect.Effect<AccountIdentity | undefined>
  readonly refresh: (value: Credential.OAuth) => Effect.Effect<Credential.OAuth, unknown>
}
export class Service extends Context.Service<Service, Interface>()("@opencode/JolliAuth") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const credentials = yield* Credential.Service
    const managed = yield* ManagedCredential.Service
    const database = yield* Database.Service
    const bus = yield* Bus.Service
    const global = yield* Global.Service
    const http = yield* HttpClient.HttpClient
    const stored = Effect.fn("JolliAuth.stored")(function* () {
      const developer = developerCredential(process.env)
      if (developer) {
        const identity: AccountIdentity = {
          source: "environment",
          generation: Hash.sha256(`${developer.token}|${developer.baseUrl ?? ""}`),
          deployment: "environment",
          tenant: developer.baseUrl,
          cacheIdentity: Hash.sha256(`development:${developer.token}|${developer.baseUrl ?? ""}`),
          connection: { type: "env", name: "JOLLICODE_JOLLI_TOKEN" },
        }
        return {
          identity,
          value: {
            type: "oauth" as const,
            methodID: JolliCredentialIdentity.methodID,
            access: developer.token,
            refresh: "",
            expires: 0,
          },
          id: undefined,
        }
      }
      const snapshot = yield* database.db
        .transaction(JolliCredentialMirror.readSnapshot, { behavior: "deferred" })
        .pipe(Effect.orDie)
      if (!snapshot.readable || !snapshot.generation || snapshot.credential?.value.type !== "oauth") return undefined
      const metadata = JolliCredentialIdentity.metadata(snapshot.credential.value)
      if (!metadata) return undefined
      const identity: AccountIdentity = {
        source: "stored",
        generation: snapshot.generation,
        deployment: metadata.deployment,
        tenant: metadata.tenant,
        cacheIdentity: metadata.cacheIdentity,
        ...(metadata.subject ? { subject: metadata.subject } : {}),
        connection: {
          type: "credential",
          id: snapshot.credential.id,
          label: snapshot.credential.label,
          method: "oauth",
        },
      }
      return { identity, value: snapshot.credential.value, id: snapshot.credential.id }
    })
    // The gateway refused this token and the refresh that should replace it could not reach Jolli. It is never sent
    // again: until a refresh succeeds, a retry asks for a new token first and fails as unavailable without sending.
    let refusedAccess: string | undefined
    const matches = (left: AccountIdentity, right: AccountIdentity) =>
      left.source === right.source &&
      left.generation === right.generation &&
      left.deployment === right.deployment &&
      left.tenant === right.tenant &&
      left.cacheIdentity === right.cacheIdentity
    const verified = Effect.fn("JolliAuth.verified")(function* (identity: AccountIdentity) {
      if (identity.source === "stored") {
        yield* JolliCredentialMigration.assertInactive(database, global)
        yield* managed.check(JolliCredentialIdentity.integrationID)
      }
      const latest = yield* stored()
      if (!latest || !matches(identity, latest.identity)) return yield* Effect.fail(new SignedOutError())
      return latest
    })
    const assertCurrent = (identity: AccountIdentity) => verified(identity).pipe(Effect.asVoid)
    const invalidate = Effect.fn("JolliAuth.invalidate")(function* (
      current: NonNullable<Effect.Success<ReturnType<typeof stored>>>,
    ) {
      if (!current.id) return
      const changed = yield* database.db
        .transaction((tx) =>
          JolliCredentialPolicy.invalidate(tx, {
            generation: current.identity.generation,
            credentialID: current.id!,
            access: current.value.access,
            refresh: current.value.refresh,
          }),
        )
        .pipe(Effect.orDie)
      if (!changed) return
      yield* managed.changed(JolliCredentialIdentity.integrationID)
      yield* bus.publish(
        Credential.Event.Updated,
        { integrationID: JolliCredentialIdentity.integrationID, credentialID: current.id },
        { global: true },
      )
    })
    /**
     * `refused` means the server just rejected this token, so a temporary refresh failure cannot fall back to it
     * however far its local expiry is: the request fails as unavailable and stays retryable.
     */
    const exchange = Effect.fn("JolliAuth.refresh")(function* (value: Credential.OAuth, refused: boolean) {
      if (!value.refresh || developerCredential(process.env)) return value
      const current = yield* stored()
      if (!current || current.value.access !== value.access || current.value.refresh !== value.refresh)
        return yield* Effect.fail(new SignedOutError())
      yield* assertCurrent(current.identity)
      const metadata = JolliCredentialIdentity.metadata(value)
      if (!metadata) return yield* Effect.fail(new SignedOutError())
      const exchanged = yield* JolliOAuth.refresh(metadata.deployment, value.refresh).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.catch((error) =>
          Effect.gen(function* () {
            if (error instanceof JolliOAuth.RefreshError && error.kind === "signed-out") {
              yield* invalidate(current)
              return yield* Effect.fail(new SignedOutError())
            }
            yield* assertCurrent(current.identity)
            if (!refused && (value.expires === 0 || value.expires > (yield* Clock.currentTimeMillis))) return undefined
            return yield* Effect.fail(new UnavailableError())
          }),
        ),
      )
      if (!exchanged) return value
      const next = JolliCredentialIdentity.fromExchange(
        {
          ...exchanged,
          refreshToken: exchanged.refreshToken ?? value.refresh,
          baseUrl: exchanged.baseUrl ?? metadata.tenant,
          // A refresh continues this sign-in: it keeps the subject it started with, even one the gateway reports only
          // now, so the course ownership fingerprint and the keys derived from it never change mid-sign-in.
          subject: metadata.subject,
          email: exchanged.email ?? metadata.email,
        },
        metadata.deployment,
        yield* Clock.currentTimeMillis,
      )
      return {
        ...next,
        metadata: { ...next.metadata, cacheIdentity: metadata.cacheIdentity, legacyID: metadata.legacyID },
      }
    })
    const refresh = (value: Credential.OAuth) => exchange(value, false)
    const renew = Effect.fn("JolliAuth.renew")(function* (
      current: NonNullable<Effect.Success<ReturnType<typeof stored>>>,
      force = false,
    ) {
      if (!current.id || !current.value.refresh) return current.value
      return yield* credentials
        .refresh(current.id, {
          stale: (value, now) =>
            force ? value.access === current.value.access : !!value.refresh && Credential.expiring(value, now),
          refresh: (value) => exchange(value, force),
        })
        .pipe(
          Effect.catch((error) =>
            Effect.gen(function* () {
              if (error instanceof JolliOAuth.RefreshError && error.kind === "signed-out") {
                yield* invalidate(current)
                return yield* Effect.fail(new SignedOutError())
              }
              yield* assertCurrent(current.identity)
              if (!force && (current.value.expires === 0 || current.value.expires > (yield* Clock.currentTimeMillis)))
                return current.value
              return yield* Effect.fail(new UnavailableError())
            }),
          ),
        )
    })
    const request = Effect.fn("JolliAuth.request")(function* (scope?: OrgScope) {
      if (!developerCredential(process.env)) yield* managed.check(JolliCredentialIdentity.integrationID)
      const current = yield* stored()
      if (!current) return undefined
      const now = yield* Clock.currentTimeMillis
      if (!current.value.refresh && current.value.expires !== 0 && current.value.expires <= now) {
        yield* assertCurrent(current.identity)
        yield* invalidate(current)
        return yield* Effect.fail(new SignedOutError())
      }
      const value =
        current.value.access === refusedAccess
          ? yield* renew(current, true)
          : current.value.refresh && Credential.expiring(current.value, now)
            ? yield* renew(current)
            : current.value
      if (!value) return undefined
      // The last check before the caller sends: the returned token belongs to the identity verified here.
      const latest = yield* verified(current.identity)
      const gateway =
        latest.identity.tenant &&
        gatewayRequest(latest.identity.tenant, {
          token: latest.value.access,
          identity: latest.identity.cacheIdentity,
        })
      if (!gateway) return yield* Effect.fail(new MissingTenantError())
      return { identity: latest.identity, request: scopedRequest(gateway, scope) }
    })
    const localRequest = Effect.fn("JolliAuth.localRequest")(function* (scope?: OrgScope) {
      const current = yield* stored()
      if (!current) return undefined
      const gateway =
        current.identity.tenant &&
        gatewayRequest(current.identity.tenant, {
          token: current.value.access,
          identity: current.identity.cacheIdentity,
        })
      if (!gateway) return yield* Effect.fail(new MissingTenantError())
      return { identity: current.identity, request: scopedRequest(gateway, scope) }
    })
    const refused = Effect.fn("JolliAuth.refused")(function* (input: {
      readonly identity: AccountIdentity
      readonly token: string
    }) {
      yield* assertCurrent(input.identity)
      if (input.identity.source === "environment") return yield* Effect.fail(new SignedOutError())
      const current = yield* stored()
      if (!current || !matches(current.identity, input.identity)) return yield* Effect.fail(new SignedOutError())
      if (current.value.access !== input.token) return current.value.access
      if (!current.value.refresh) {
        yield* invalidate(current)
        return yield* Effect.fail(new SignedOutError())
      }
      const value = yield* renew(current, true).pipe(
        Effect.tapError((error) =>
          Effect.sync(() => {
            if (error instanceof UnavailableError) refusedAccess = input.token
          }),
        ),
      )
      yield* assertCurrent(input.identity)
      return value?.access
    })
    return {
      current: () => stored().pipe(Effect.map((current) => current?.identity)),
      localRequest,
      request,
      assertCurrent,
      refused,
      refresh,
    }
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [Credential.node, ManagedCredential.node, Database.node, Bus.node, Global.node, httpClient],
})
