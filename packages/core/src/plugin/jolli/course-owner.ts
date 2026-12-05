export * as JolliCourseOwner from "./course-owner.js"

import { eq } from "drizzle-orm"
import { Context, Effect, Layer } from "effect"
import type { Session } from "@opencode/schema/session"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Hash } from "@opencode/util/hash"
import { Database } from "../../database/database.js"
import { KVTable } from "../../kv/sql.js"
import { SessionStore } from "../../session/store.js"
import type { AccountIdentity } from "./gateway-auth.js"
import { JolliCourseOwnerKey } from "./course-owner-key.js"

export { key } from "./course-owner-key.js"

export interface Interface {
  readonly allows: (sessionID: Session.ID, identity: AccountIdentity, reserve?: boolean) => Effect.Effect<boolean>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/JolliCourseOwner") {}

/**
 * The same student owns their course Sessions after signing out and back in, as `sameIdentity` decides for the stored
 * credential: `cacheIdentity` is new on every fresh sign-in. Without a subject nothing stable names the account, so
 * the sign-in's cache identity is all there is.
 */
export const fingerprint = (identity: AccountIdentity) =>
  Hash.sha256(
    JSON.stringify(
      identity.subject
        ? [identity.source, identity.deployment, identity.tenant, "subject", identity.subject]
        : [identity.source, identity.deployment, identity.tenant, identity.cacheIdentity],
    ),
  )

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const database = yield* Database.Service
    const sessions = yield* SessionStore.Service
    return Service.of({
      allows: Effect.fn("JolliCourseOwner.allows")(function* (sessionID, identity, reserve = false) {
        const seen = new Set<Session.ID>()
        let id = sessionID
        while (true) {
          if (seen.has(id)) return false
          seen.add(id)
          const session: Session.Info | undefined = yield* sessions.get(id)
          if (!session) return false
          const source = session.fork?.sessionID ?? session.parentID
          if (source === undefined) break
          id = source
        }
        const key = JolliCourseOwnerKey.key(id)
        const owner = fingerprint(identity)
        // Two processes racing the first request must agree on the account before any course data is sent.
        if (reserve && id === sessionID)
          yield* database.db
            .insert(KVTable)
            .values({ key, value: owner })
            .onConflictDoNothing()
            .run()
            .pipe(Effect.orDie)
        const stored = yield* database.db
          .select({ owner: KVTable.value })
          .from(KVTable)
          .where(eq(KVTable.key, key))
          .get()
          .pipe(Effect.orDie)
        return stored?.owner === owner
      }),
    })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node, SessionStore.node] })
