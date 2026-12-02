export * as JolliLegacyCredential from "./legacy-credential.js"

import { eq } from "drizzle-orm"
import { Context, Effect, Layer } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Database } from "../../database/database.js"
import { JolliCredentialStateTable, JolliCredentialTable } from "./sql.js"

const STATE_ID = 1
type Row = typeof JolliCredentialTable.$inferSelect

export class Service extends Context.Service<
  Service,
  {
    readonly active: () => Effect.Effect<Row | undefined>
  }
>()("@opencode/JolliLegacyCredential") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const database = yield* Database.Service
    const active = Effect.fn("JolliLegacyCredential.active")(function* () {
      const result = yield* database.db
        .select({ credential: JolliCredentialTable })
        .from(JolliCredentialStateTable)
        .innerJoin(JolliCredentialTable, eq(JolliCredentialStateTable.active_credential_id, JolliCredentialTable.id))
        .where(eq(JolliCredentialStateTable.id, STATE_ID))
        .get()
        .pipe(Effect.orDie)
      return result?.credential
    })
    return { active }
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node] })
