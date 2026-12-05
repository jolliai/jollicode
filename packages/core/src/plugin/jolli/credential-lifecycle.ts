export * as JolliCredentialLifecycle from "./credential-lifecycle.js"

import { Credential } from "@opencode/schema/credential"
import { Effect, Option, Schema } from "effect"
import type { Bus } from "../../bus.js"
import type { AccountIdentity, ManagedGatewayAuth } from "./gateway-auth.js"

const decodeChange = Schema.decodeUnknownOption(Schema.Struct({ integrationID: Schema.String }))

/** Reauthorization replaces the credential even when the account generation stays the same. */
export function key(identity: AccountIdentity | undefined) {
  if (!identity) return undefined
  return JSON.stringify([
    identity.source,
    identity.connection.type === "credential" ? identity.connection.id : undefined,
    identity.generation,
  ])
}

export function sameAccount(previous: AccountIdentity | undefined, current: AccountIdentity | undefined) {
  return (
    previous !== undefined &&
    current !== undefined &&
    previous.source === current.source &&
    previous.deployment === current.deployment &&
    previous.tenant === current.tenant &&
    previous.cacheIdentity === current.cacheIdentity
  )
}

export function matches(previous: AccountIdentity | undefined, current: AccountIdentity | undefined) {
  return key(previous) === key(current) && sameAccount(previous, current)
}

export const watch = Effect.fn("JolliCredentialLifecycle.watch")(function* (
  auth: Pick<ManagedGatewayAuth, "current">,
  bus: Pick<Bus.Interface, "listen">,
  callback: (change: {
    readonly previous: AccountIdentity | undefined
    readonly current: AccountIdentity | undefined
    readonly sameAccount: boolean
  }) => Effect.Effect<void>,
) {
  const state = { identity: yield* auth.current().pipe(Effect.orElseSucceed(() => undefined)) }
  // Closing old scopes is part of publishing the credential replacement, before its caller continues.
  yield* Effect.acquireRelease(
    bus.listen((event) => {
      if (
        (event.type !== Credential.Event.Updated.type && event.type !== Credential.Event.Switched.type) ||
        Option.getOrUndefined(decodeChange(event.data))?.integrationID !== "jolli"
      )
        return Effect.void
      return Effect.gen(function* () {
        const current = yield* auth.current().pipe(Effect.orElseSucceed(() => undefined))
        if (key(current) === key(state.identity)) return
        const previous = state.identity
        state.identity = current
        yield* callback({ previous, current, sameAccount: sameAccount(previous, current) })
      })
    }),
    (unsubscribe) => unsubscribe,
  )
})
