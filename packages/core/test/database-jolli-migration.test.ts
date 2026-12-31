import { expect, test } from "bun:test"
import path from "node:path"
import { Effect, Layer, Logger } from "effect"
import { Database } from "@opencode/core/database/database"
import { V1Migration } from "@opencode/core/database/v1-migration"
import { Project } from "@opencode/core/project"
import { FSUtil } from "@opencode/util/fs-util"
import { JolliGroupChatCache } from "@opencode/core/plugin/jolli/group-chat-cache"
import { JolliLegacyCredential } from "@opencode/core/plugin/jolli/legacy-credential"
import { JolliCredentialIdentity } from "@opencode/core/plugin/jolli/credential-identity"
import { groupChatOwner } from "@opencode/core/plugin/jolli/group-chat-cache"
import { JolliToolActivityQueue } from "@opencode/core/plugin/jolli/tool-activity-queue"
import { Database as Sqlite } from "bun:sqlite"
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

test("adopts the v1 project trust table and preserves its decisions across restarts", async () => {
  await using dir = await tmpdir()
  const filename = path.join(dir.path, "jollicode.db")
  await createLegacyJolliDatabase(filename)
  const db = new Sqlite(filename)
  db.run(`CREATE TABLE project_trust (
    root text NOT NULL, fingerprint text NOT NULL, decision text NOT NULL, time_created integer NOT NULL,
    PRIMARY KEY (root, fingerprint)
  )`)
  db.run("INSERT INTO project_trust VALUES (?, ?, ?, ?)", [dir.path, "v1-fingerprint", "trusted", 42])
  db.close()
  const inspect = () =>
    readDatabase(
      filename,
      Effect.gen(function* () {
        const database = yield* Database.Service
        return yield* database.db.all("SELECT * FROM project_trust")
      }),
    )
  const expected = [{ root: dir.path, fingerprint: "v1-fingerprint", decision: "trusted", time_created: 42 }]
  expect(await inspect()).toEqual(expected)
  expect(await inspect()).toEqual(expected)
})

// Rebuilding a table drops its triggers without a warning, so a later migration that does so has to create them again.
const trackedTriggers =
  "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'jolli_session_tracked_%' ORDER BY name"
const trackedTriggerNames = [
  "jolli_session_tracked_child_delete",
  "jolli_session_tracked_message_delete",
  "jolli_session_tracked_part_delete",
]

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
          tracked: yield* database.db.all("SELECT * FROM jolli_session_tracked"),
          triggers: yield* database.db.all<{ name: string }>(trackedTriggers),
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
    // The outlet checks cannot know what an earlier version removed from an imported session.
    expect(observed.tracked).toEqual([])
    expect(observed.triggers.map((trigger) => trigger.name)).toEqual(trackedTriggerNames)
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
        { name: "jolli_session_prompt" },
        { name: "jolli_session_reverted" },
        { name: "jolli_session_tracked" },
        { name: "jolli_tool_activity_event" },
        { name: "jolli_tool_activity_scope" },
        { name: "jolli_tool_activity_session" },
      ])
      const triggers = yield* database.db.all<{ name: string }>(trackedTriggers)
      expect(triggers.map((trigger) => trigger.name)).toEqual(trackedTriggerNames)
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

// The school activity queue as v1 created it (`20261207171623_jolli_tool_activity`), and the clock columns it added
// later (`20261212033507_jolli_tool_activity_clock`).
const v1ToolActivity = `
  CREATE TABLE \`jolli_tool_activity_event\` (
    \`id\` integer PRIMARY KEY AUTOINCREMENT,
    \`account\` text NOT NULL,
    \`scope\` text NOT NULL,
    \`org_tenant\` text,
    \`org_slug\` text,
    \`session_id\` text NOT NULL,
    \`execution_id\` text NOT NULL UNIQUE,
    \`since\` text NOT NULL,
    \`ended_at\` integer NOT NULL,
    \`bytes\` integer NOT NULL,
    \`payload\` text NOT NULL,
    \`claimed_until\` integer DEFAULT 0 NOT NULL
  );
  CREATE TABLE \`jolli_tool_activity_scope\` (
    \`account\` text NOT NULL,
    \`scope\` text NOT NULL,
    \`enabled\` integer DEFAULT false NOT NULL,
    \`since\` text,
    \`confirmed_at\` integer,
    \`notice_version\` integer,
    \`dropped\` integer DEFAULT 0 NOT NULL,
    \`dropped_claimed\` integer DEFAULT 0 NOT NULL,
    \`dropped_claimed_until\` integer DEFAULT 0 NOT NULL,
    CONSTRAINT \`jolli_tool_activity_scope_pk\` PRIMARY KEY(\`account\`, \`scope\`)
  );
  CREATE TABLE \`jolli_tool_activity_session\` (
    \`session_id\` text PRIMARY KEY,
    \`known_at\` integer NOT NULL
  );
  CREATE INDEX \`jolli_tool_activity_event_account_scope_idx\` ON \`jolli_tool_activity_event\` (\`account\`,\`scope\`,\`id\`);
`
const v1Clock = `
  ALTER TABLE \`jolli_tool_activity_event\` ADD \`clock_boot\` text;
  ALTER TABLE \`jolli_tool_activity_event\` ADD \`clock_base\` integer;
`
const SINCE = "2026-12-01T00:00:00.000Z"

/** A v1 student's activity state: the notice acknowledged in their org, one event waiting for a known session. */
function seedToolActivity(filename: string, clock: boolean) {
  using db = new Sqlite(filename)
  const row = db.query("SELECT base_url, subject, cache_key FROM jolli_credential").get() as {
    base_url: string | null
    subject: string | null
    cache_key: string
  }
  // v1's own account key: the credential row as v1 stored it.
  const account = groupChatOwner(row)
  const event = {
    sessionId: "ses_jolli_legacy",
    executionId: "exec-v1",
    parentExecutionId: null,
    requestId: null,
    toolIndex: null,
    tool: "read",
    kind: "builtin",
    ref: null,
    mcpServer: null,
    initiator: "agent",
    status: "completed",
    executed: true,
    permission: "none",
    deniedBy: null,
    guard: "not_outlet",
    guardRefusal: null,
    startedAt: "2026-12-07T11:59:59.000Z",
    endedAt: "2026-12-07T12:00:00.000Z",
    providerId: null,
    modelId: null,
    surface: "desktop",
    clientVersion: "1.0.0",
    since: SINCE,
  }
  db.transaction(() => {
    db.exec(v1ToolActivity)
    const record = db.query("INSERT INTO migration (id, time_completed) VALUES (?, ?)")
    record.run("20261207171623_jolli_tool_activity", 100)
    if (clock) {
      db.exec(v1Clock)
      record.run("20261212033507_jolli_tool_activity_clock", 101)
    }
    db.query(
      "INSERT INTO jolli_tool_activity_scope (account, scope, enabled, since, confirmed_at, notice_version, dropped) VALUES (?, ?, 1, ?, ?, 1, 2)",
    ).run(account, "tenant:org", SINCE, Date.parse("2026-12-07T00:00:00Z"))
    const payload = JSON.stringify(event)
    db.query(
      `INSERT INTO jolli_tool_activity_event (account, scope, org_tenant, org_slug, session_id, execution_id, since, ended_at, bytes, payload${clock ? ", clock_boot, clock_base" : ""}) VALUES (?, 'tenant:org', 'tenant', 'org', 'ses_jolli_legacy', 'exec-v1', ?, ?, ?, ?${clock ? ", 'boot-v1', 1765000000000" : ""})`,
    ).run(account, SINCE, Date.parse(event.endedAt), payload.length, payload)
    db.query("INSERT INTO jolli_tool_activity_session (session_id, known_at) VALUES ('ses_jolli_legacy', ?)").run(
      Date.parse("2026-12-07T00:00:00Z"),
    )
  })()
  return { account, row }
}

for (const clock of [false, true])
  test(`takes over a v1 activity queue ${clock ? "after" : "before"} its clock migration, keeping the acknowledged notice and the pending event`, async () => {
    await using dir = await tmpdir()
    const filename = path.join(dir.path, `activity-${clock}.db`)
    await createLegacyJolliDatabase(filename)
    const seeded = seedToolActivity(filename, clock)
    // The credential v2 imports from that row keys the queue the same way: tenant, subject, cache key.
    const imported = JolliCredentialIdentity.metadata(
      JolliCredentialIdentity.fromLegacy(
        {
          id: "student",
          subject: seeded.row.subject,
          email: null,
          base_url: seeded.row.base_url,
          access_token: "placeholder-access",
          refresh_token: null,
          token_expiry: null,
          cache_key: seeded.row.cache_key,
          time_created: 1,
          time_updated: 2,
        },
        "https://auth.jolli.ai",
        0,
      ),
    )!
    expect(imported.deployment).toBe("https://auth.jolli.ai")
    expect(JolliToolActivityQueue.accountKey(imported)).toBe(seeded.account)

    const observe = () =>
      readAfterLegacyImport(
        filename,
        Effect.gen(function* () {
          const database = yield* Database.Service
          const queue = JolliToolActivityQueue.make(database)
          const account = JolliToolActivityQueue.accountKey(imported)
          return {
            scope: yield* queue.scope(account, "tenant:org"),
            columns: (yield* database.db.all<{ name: string }>("PRAGMA table_info(jolli_tool_activity_event)")).map(
              (column) => column.name,
            ),
            migrations: (yield* database.db.all<{ id: string }>(
              "SELECT id FROM migration WHERE id LIKE '%tool_activity%' ORDER BY id",
            )).map((row) => row.id),
            taken: yield* queue.take({
              account,
              scope: "tenant:org",
              since: SINCE,
              now: Date.parse("2026-12-07T12:00:01Z"),
            }),
          }
        }),
      )
    const first = await observe()
    expect(first.scope).toMatchObject({ enabled: true, since: SINCE, notice_version: 1, dropped: 2 })
    expect(first.columns).toEqual(expect.arrayContaining(["clock_boot", "clock_base"]))
    expect(first.migrations).toEqual([
      "20261207171623_jolli_tool_activity",
      ...(clock ? ["20261212033507_jolli_tool_activity_clock"] : []),
      "20261216020003_jolli_tool_activity",
    ])
    expect(first.taken.map((row) => [row.event.executionId, row.event.surface, row.clock])).toEqual([
      ["exec-v1", "desktop", clock ? { boot: "boot-v1", base: 1_765_000_000_000 } : { boot: null, base: null }],
    ])
    // A second start does not run the takeover again or lose the row its first start claimed.
    const second = await observe()
    expect(second.scope).toEqual(first.scope)
    expect(second.taken).toEqual([])
  })

test("an early v2 database that predates the activity tables gets them on its next start", async () => {
  await using dir = await tmpdir()
  const filename = path.join(dir.path, "early-v2.db")
  await readDatabase(filename, Database.Service)
  {
    using db = new Sqlite(filename)
    db.exec(`
      DROP TABLE jolli_tool_activity_event;
      DROP TABLE jolli_tool_activity_scope;
      DROP TABLE jolli_tool_activity_session;
      DELETE FROM migration WHERE id = '20261216020003_jolli_tool_activity';
    `)
  }
  const tables = await readDatabase(
    filename,
    Effect.gen(function* () {
      const database = yield* Database.Service
      return yield* database.db.all<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE name LIKE 'jolli_tool_activity%' ORDER BY name",
      )
    }),
  )
  expect(tables.map((table) => table.name)).toEqual([
    "jolli_tool_activity_event",
    "jolli_tool_activity_event_account_scope_idx",
    "jolli_tool_activity_scope",
    "jolli_tool_activity_session",
  ])
})

test.each([
  { setup: "ALTER TABLE jolli_tool_activity_event ADD COLUMN unexpected text", table: "jolli_tool_activity_event" },
  {
    setup: "ALTER TABLE jolli_tool_activity_scope DROP COLUMN dropped_claimed_until",
    table: "jolli_tool_activity_scope",
  },
])("rejects a v1 activity table no v1 version wrote ($table) instead of replacing it", async ({ setup, table }) => {
  await using dir = await tmpdir()
  const filename = path.join(dir.path, "odd-activity.db")
  await createLegacyJolliDatabase(filename)
  seedToolActivity(filename, true)
  {
    using db = new Sqlite(filename)
    db.exec(setup)
  }
  await expect(readDatabase(filename, Database.Service)).rejects.toThrow(`Cannot adopt ${table}`)
  using db = new Sqlite(filename)
  expect(db.query("SELECT execution_id FROM jolli_tool_activity_event").all()).toEqual([{ execution_id: "exec-v1" }])
})
