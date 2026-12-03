import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { sql } from "drizzle-orm"
import { Database } from "@opencode/core/database/database"
import { ManagedCredential } from "@opencode/core/managed-credential"
import { JolliCredentialIdentity } from "@opencode/core/plugin/jolli/credential-identity"
import { JolliCredentialPolicy } from "@opencode/core/plugin/jolli/credential-policy"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([ManagedCredential.node, Database.node, Global.node]), [
    Database.node.replace(
      Layer.unwrap(
        tmpdirScoped().pipe(
          Effect.map((directory) =>
            Database.layer({ path: `${directory.path}/shared.db` }).pipe(
              Layer.provide(
                Global.layerWith({
                  data: directory.path,
                  cache: `${directory.path}/cache`,
                  state: `${directory.path}/state`,
                }),
              ),
            ),
          ),
          Effect.orDie,
        ),
      ),
    ),
  ]),
)

it.live(
  "valid checks share a database with a writer and distinguish initial observation from a later identity change",
  () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const global = yield* Global.Service
      const managed = yield* ManagedCredential.Service
      const policy = JolliCredentialPolicy.make(database, global)
      const id = JolliCredentialIdentity.integrationID
      yield* policy.preflight()
      const ticket = yield* database.db.transaction((tx) => policy.begin(tx, "seed"))
      yield* database.db.transaction((tx) =>
        policy.oauth(tx, {
          ticket,
          value: JolliCredentialIdentity.fromExchange(
            { token: "fixture", subject: "student", baseUrl: "https://school.jolli.ai" },
            "https://auth.jolli.ai",
            0,
          ),
        }),
      )
      // The seed was written behind the host after it observed the empty store, so its first check is a change.
      // Absorb it before listening: only a repeated check of the same identity must stay quiet.
      expect(yield* managed.check(id)).toBe(true)
      const changed: string[] = []
      yield* managed.onChange((id) =>
        Effect.sync(() => {
          changed.push(id)
        }),
      )
      yield* database.db.run(sql`PRAGMA busy_timeout = 0`).pipe(Effect.orDie)
      const file = yield* database.db.get<{ file: string }>(sql`PRAGMA database_list`).pipe(Effect.orDie)
      if (!file?.file) return yield* Effect.die("Expected disk database")
      const sqlite = yield* Effect.promise(() => import("bun:sqlite"))
      using writer = new sqlite.Database(file.file)
      writer.exec("BEGIN IMMEDIATE")
      expect(yield* managed.check(id)).toBe(true)
      expect(changed).toEqual([])
      writer.exec(
        'UPDATE kv SET value = \'{"version":1,"generation":"external-generation"}\' WHERE key = \'jolli.credential.takeover.v1\'',
      )
      writer.exec("COMMIT")
      expect(yield* managed.check(id)).toBe(true)
      expect(changed).toEqual([id])
    }),
)
