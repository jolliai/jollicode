import { expect, test } from "bun:test"
import path from "node:path"
import { Effect, Layer, Logger } from "effect"
import { Database } from "@opencode/core/database/database"
import { V1Migration } from "@opencode/core/database/v1-migration"
import { Project } from "@opencode/core/project"
import { FSUtil } from "@opencode/util/fs-util"
import { JolliGroupChatCache } from "@opencode/core/plugin/jolli/group-chat-cache"
import { JolliLegacyCredential } from "@opencode/core/plugin/jolli/legacy-credential"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import {
  createLegacyJolliDatabase,
  inspectLegacyJolliStorage,
  prepareLegacyJolliStorage,
} from "./fixture/jolli-legacy.js"
import { tmpdir } from "./fixture/tmpdir.js"

const readDatabase = <A, E>(filename: string, query: Effect.Effect<A, E, Database.Service>) =>
  Effect.runPromise(
    query.pipe(
      Effect.provide(Database.layer({ path: filename })),
      Effect.provideService(Global.Service, Global.make({ data: path.dirname(filename) })),
      Effect.provide(Logger.layer([])),
      Effect.scoped,
    ),
  )

function readAfterLegacyImport<A, E>(filename: string, query: Effect.Effect<A, E, Database.Service>) {
  const global = Global.make({ data: path.dirname(filename) })
  const layer = LayerNode.compile(LayerNode.group([Database.node, Project.node, FSUtil.node]), {
    replacements: [
      Database.node.replace(
        Database.layer({ path: filename }).pipe(Layer.provide(Layer.succeed(Global.Service, global))),
      ),
    ],
  })
  return Effect.runPromise(
    Effect.gen(function* () {
      expect(yield* V1Migration.run()).toEqual({ status: "completed" })
      return yield* query
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(Global.Service, global),
      Effect.provide(Logger.layer([])),
      Effect.scoped,
    ),
  )
}

test("the real upgrade chain preserves Jolli admission, pending commands and legacy history on restart", async () => {
  await using dir = await tmpdir()
  const filename = path.join(dir.path, "jollicode.db")
  const legacy = await createLegacyJolliDatabase(filename)
  const inspect = () =>
    readAfterLegacyImport(
      filename,
      Effect.gen(function* () {
        const database = yield* Database.Service
        return {
          message: yield* database.db.all("SELECT * FROM message"),
          parts: yield* database.db.all("SELECT * FROM part"),
          admissions: yield* database.db.all("SELECT * FROM student_admission"),
          egress: yield* database.db.all("SELECT * FROM session_egress"),
          credentials: yield* database.db.all("SELECT * FROM jolli_credential"),
          active: yield* database.db.all("SELECT * FROM jolli_credential_state"),
          cache: yield* database.db.all("SELECT * FROM jolli_group_chat_cache"),
          messageColumns: yield* database.db.all("PRAGMA table_info(message)"),
          messageIndexes: yield* database.db.all("PRAGMA index_list(message)"),
          messageForeignKeys: yield* database.db.all("PRAGMA foreign_key_list(message)"),
          admissionForeignKeys: yield* database.db.all("PRAGMA foreign_key_list(student_admission)"),
          sequence: yield* database.db.all("SELECT seq FROM sqlite_sequence WHERE name = 'student_admission'"),
          foreignKeyErrors: yield* database.db.all("PRAGMA foreign_key_check"),
          migrations: yield* database.db.all<{ id: string }>("SELECT id FROM migration ORDER BY id"),
          currentTables: yield* database.db.all<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('session_v2', 'session_inbox') ORDER BY name",
          ),
          projected: yield* database.db.all(
            "SELECT id, session_id, json_extract(data, '$.text') AS text FROM session_message",
          ),
        }
      }),
    )

  for (const observed of [await inspect(), await inspect()]) {
    expect(observed.message).toEqual(legacy.message)
    expect(observed.parts).toEqual(legacy.parts)
    expect(observed.admissions).toEqual(legacy.admissions)
    expect(observed.egress).toEqual(legacy.egress)
    expect(observed.credentials).toEqual(legacy.credentials)
    expect(observed.active).toEqual(legacy.active)
    expect(observed.cache).toEqual(legacy.cache)
    expect(observed.messageColumns).toEqual(expect.arrayContaining(legacy.messageColumns))
    expect(observed.messageIndexes).toEqual(expect.arrayContaining(legacy.messageIndexes))
    expect(observed.messageForeignKeys).toEqual(legacy.messageForeignKeys)
    expect(observed.admissionForeignKeys).toEqual(legacy.admissionForeignKeys)
    expect(observed.sequence).toEqual(legacy.sequence)
    expect(observed.foreignKeyErrors).toEqual([])
    expect(observed.migrations.map((migration) => migration.id)).toEqual(expect.arrayContaining(legacy.migrations))
    expect(observed.currentTables.map((table) => table.name)).toEqual(["session_inbox", "session_v2"])
    expect(observed.projected).toEqual([
      {
        id: "msg_jolli_legacy",
        session_id: "ses_jolli_legacy",
        text: "Student body preserved through upgrade",
      },
    ])
  }
})

test("a fresh database initializes Jolli storage for the global read and cache services", async () => {
  await using dir = await tmpdir()
  await Effect.runPromise(
    Effect.gen(function* () {
      const database = yield* Database.Service
      const credential = yield* JolliLegacyCredential.Service
      const cache = yield* JolliGroupChatCache.Service
      expect(yield* credential.active()).toBeUndefined()
      expect(yield* Effect.promise(() => cache.list("empty-account"))).toEqual([])
      expect(
        yield* database.db.all<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'jolli_%' ORDER BY name",
        ),
      ).toEqual([
        { name: "jolli_credential" },
        { name: "jolli_credential_state" },
        { name: "jolli_group_chat_cache" },
        { name: "jolli_revert_ack" },
        { name: "jolli_revert_pending" },
        { name: "jolli_revert_staged" },
        { name: "jolli_session_egress" },
      ])
    }).pipe(
      Effect.provide(
        LayerNode.compile(LayerNode.group([Database.node, JolliLegacyCredential.node, JolliGroupChatCache.node]), {
          replacements: [
            Database.node.replace(
              Database.layer({ path: path.join(dir.path, "fresh.db") }).pipe(
                Layer.provide(Layer.succeed(Global.Service, Global.make({ data: dir.path }))),
              ),
            ),
          ],
        }),
      ),
      Effect.provideService(Global.Service, Global.make({ data: dir.path })),
      Effect.provide(Logger.layer([])),
      Effect.scoped,
    ),
  )
})

test("upgrades a Windows 0.0.1 credential-checkpoint database and projects history once", async () => {
  await using dir = await tmpdir()
  const filename = path.join(dir.path, "released.db")
  const legacy = await createLegacyJolliDatabase(filename, "credential")
  expect(legacy.migrations.at(-1)).toBe("20260922032558_jolli_credential")

  const inspect = () =>
    readAfterLegacyImport(
      filename,
      Effect.gen(function* () {
        const database = yield* Database.Service
        return {
          session: yield* database.db.all("SELECT id FROM session_v2"),
          projected: yield* database.db.all(
            "SELECT id, session_id, json_extract(data, '$.text') AS text FROM session_message",
          ),
          message: yield* database.db.all("SELECT * FROM message"),
          parts: yield* database.db.all("SELECT * FROM part"),
          credentials: yield* database.db.all("SELECT * FROM jolli_credential"),
          active: yield* database.db.all("SELECT * FROM jolli_credential_state"),
          cache: yield* database.db.all("SELECT * FROM jolli_group_chat_cache"),
          foreignKeyErrors: yield* database.db.all("PRAGMA foreign_key_check"),
        }
      }),
    )

  for (const observed of [await inspect(), await inspect()]) {
    expect(observed.session).toEqual([{ id: "ses_jolli_legacy" }])
    expect(observed.projected).toEqual([
      {
        id: "msg_jolli_legacy",
        session_id: "ses_jolli_legacy",
        text: "Student body preserved through upgrade",
      },
    ])
    expect(observed.message).toEqual(legacy.message)
    expect(observed.parts).toEqual(legacy.parts)
    expect(observed.credentials).toEqual(legacy.credentials)
    expect(observed.active).toEqual(legacy.active)
    expect(observed.cache).toEqual([])
    expect(observed.foreignKeyErrors).toEqual([])
  }
})

test("rebuilds the incompatible offline cache without removing credentials or legacy messages", async () => {
  await using dir = await tmpdir()
  const filename = path.join(dir.path, "incompatible-cache.db")
  const legacy = await createLegacyJolliDatabase(filename)
  prepareLegacyJolliStorage(
    filename,
    "CREATE UNIQUE INDEX unsupported_cache_key ON jolli_group_chat_cache (account_id, chat_id, course_id)",
  )

  const observe = (write: boolean) =>
    readDatabase(
      filename,
      Effect.gen(function* () {
        const database = yield* Database.Service
        const cache = yield* database.db.all("SELECT * FROM jolli_group_chat_cache")
        if (write) {
          // A repaired database should store new snapshots across a second startup.
          yield* database.db.run(
            "INSERT INTO jolli_group_chat_cache (account_id, chat_id, course_id, payload, validated_at, accessed_at, confirmed, truncated) VALUES ('student', 'chat', 'course', '{}', 10, 10, 1, 0)",
          )
        }
        return {
          cache,
          legacyIndex: yield* database.db.all("SELECT name FROM sqlite_master WHERE name = 'unsupported_cache_key'"),
          credentials: yield* database.db.all("SELECT * FROM jolli_credential"),
          active: yield* database.db.all("SELECT * FROM jolli_credential_state"),
          message: yield* database.db.all("SELECT * FROM message"),
          parts: yield* database.db.all("SELECT * FROM part"),
          foreignKeyErrors: yield* database.db.all("PRAGMA foreign_key_check"),
        }
      }),
    )

  const repaired = await observe(true)
  const reopened = await observe(false)
  expect(repaired).toEqual({
    cache: [],
    legacyIndex: [],
    credentials: legacy.credentials,
    active: legacy.active,
    message: legacy.message,
    parts: legacy.parts,
    foreignKeyErrors: [],
  })
  expect(reopened).toEqual({
    ...repaired,
    cache: [
      {
        account_id: "student",
        chat_id: "chat",
        course_id: "course",
        payload: "{}",
        validated_at: 10,
        accessed_at: 10,
        confirmed: 1,
        truncated: 0,
      },
    ],
  })
})

test.each([
  {
    table: "jolli_credential",
    setup: `
      ALTER TABLE jolli_credential DROP COLUMN subject;
      ALTER TABLE jolli_credential ADD COLUMN subject text DEFAULT 'unexpected';
      UPDATE jolli_credential SET subject = id;
    `,
    error: "Cannot adopt jolli_credential: incompatible column defaults",
  },
  {
    table: "jolli_credential_state",
    setup: "CREATE UNIQUE INDEX unsupported_active_credential ON jolli_credential_state (active_credential_id)",
    error: "Cannot adopt jolli_credential_state: incompatible unique indexes",
  },
  {
    table: "a referenced jolli_group_chat_cache",
    setup: `
      CREATE UNIQUE INDEX unsupported_cache_key ON jolli_group_chat_cache (account_id, chat_id, course_id);
      CREATE TABLE other_data (
        account_id text NOT NULL,
        chat_id text NOT NULL,
        FOREIGN KEY (account_id, chat_id) REFERENCES jolli_group_chat_cache (account_id, chat_id) ON DELETE CASCADE
      );
      INSERT INTO other_data (account_id, chat_id) VALUES ('cache-student', 'tenant:org:chat');
    `,
    error: "Cannot rebuild jolli_group_chat_cache: referenced by other_data",
  },
])("rejects incompatible $table before changing legacy history or the journal", async ({ setup, error }) => {
  await using dir = await tmpdir()
  const filename = path.join(dir.path, "unsupported.db")
  await createLegacyJolliDatabase(filename)
  const before = prepareLegacyJolliStorage(filename, setup)
  await expect(readDatabase(filename, Database.Service)).rejects.toThrow(error)
  expect(inspectLegacyJolliStorage(filename)).toEqual(before)
})
