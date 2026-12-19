import { Database } from "bun:sqlite"
import migrations from "./jolli-legacy-migrations.json" with { type: "json" }

/** The last v1 migration of each checkpoint a legacy database can be built at. */
const checkpoints = {
  credential: "20260922032558_jolli_credential",
  admission: "20261130091403_local_admission",
  /** The school activity tables, before their clock columns. */
  activity: "20261207171623_jolli_tool_activity",
  /** The last v1 schema (`dev@aab9152ccc`). */
  clock: "20261212033507_jolli_tool_activity_clock",
} as const

/** Use the v1 schema and journal as of the specified checkpoint. */
export async function createLegacyJolliDatabase(filename: string, checkpoint: keyof typeof checkpoints = "admission") {
  using db = new Database(filename)
  db.exec("PRAGMA journal_mode = WAL")
  db.exec("PRAGMA foreign_keys = ON")
  const schema = await Bun.file(new URL("./jolli-legacy-schema.sql", import.meta.url)).text()
  const extensions =
    checkpoint === "credential"
      ? undefined
      : await Bun.file(new URL("./jolli-legacy-extensions.sql", import.meta.url)).text()
  const activity =
    checkpoint === "activity" || checkpoint === "clock"
      ? await Bun.file(new URL("./jolli-legacy-activity.sql", import.meta.url)).text()
      : undefined
  const applied = migrations.slice(0, migrations.indexOf(checkpoints[checkpoint]) + 1)
  db.transaction(() => {
    db.exec(schema)
    if (extensions) db.exec(extensions)
    if (activity) db.exec(activity)
    if (checkpoint === "clock")
      db.exec(
        "ALTER TABLE `jolli_tool_activity_event` ADD `clock_boot` text; ALTER TABLE `jolli_tool_activity_event` ADD `clock_base` integer;",
      )
    db.exec("CREATE TABLE migration (id TEXT PRIMARY KEY, time_completed INTEGER NOT NULL)")
    const record = db.query("INSERT INTO migration (id, time_completed) VALUES (?, ?)")
    applied.forEach((id, index) => record.run(id, index + 1))
    db.query("INSERT INTO project (id, worktree, time_created, time_updated, sandboxes) VALUES (?, ?, ?, ?, ?)").run(
      "global",
      "/legacy-jolli",
      1,
      2,
      "[]",
    )
    db.query(
      "INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("ses_jolli_legacy", "global", "legacy", "/legacy-jolli", "Legacy history", "0.0.1", 10, 20)
    db.query("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)").run(
      "msg_jolli_legacy",
      "ses_jolli_legacy",
      10,
      20,
      JSON.stringify({
        role: "user",
        time: { created: 10 },
        agent: "build",
        model: { providerID: "jolli", modelID: "test-model" },
        ...(extensions ? { origin: { type: "student", id: "msg_jolli_origin" } } : {}),
      }),
    )
    db.query(
      "INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(
      "prt_jolli_legacy",
      "msg_jolli_legacy",
      "ses_jolli_legacy",
      10,
      20,
      JSON.stringify({ type: "text", text: "Student body preserved through upgrade" }),
    )
    db.query(
      "INSERT INTO jolli_credential (id, subject, email, base_url, access_token, refresh_token, token_expiry, cache_key, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      "student",
      "student",
      "student@example.invalid",
      "https://tenant.jolli.ai",
      "placeholder-access",
      "placeholder-refresh",
      1000,
      "cache-student",
      1,
      2,
    )
    db.query("INSERT INTO jolli_credential_state (id, active_credential_id) VALUES (?, ?)").run(1, "student")
    if (extensions) {
      db.exec("UPDATE message SET pending_command_event = 'evt_pending_command', student_admission = 17")
      db.query("INSERT INTO student_admission (seq, message_id, origin_id) VALUES (?, ?, ?)").run(
        17,
        "msg_jolli_legacy",
        "msg_jolli_origin",
      )
      db.query("INSERT INTO session_egress (session_id, first, seen, closed) VALUES (?, ?, ?, ?)").run(
        "ses_jolli_legacy",
        17,
        17,
        17,
      )
      db.query(
        "INSERT INTO jolli_group_chat_cache (account_id, chat_id, course_id, payload, validated_at, accessed_at, confirmed, truncated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run("cache-student", "tenant:org:chat", "tenant:org:7", '{"title":"Offline snapshot"}', 10, 11, 1, 0)
    }
  })()

  return {
    message: db.query("SELECT * FROM message").all(),
    parts: db.query("SELECT * FROM part").all(),
    admissions: extensions ? db.query("SELECT * FROM student_admission").all() : [],
    egress: extensions ? db.query("SELECT * FROM session_egress").all() : [],
    credentials: db.query("SELECT * FROM jolli_credential").all(),
    active: db.query("SELECT * FROM jolli_credential_state").all(),
    cache: extensions ? db.query("SELECT * FROM jolli_group_chat_cache").all() : [],
    messageColumns: db.query("PRAGMA table_info(message)").all(),
    messageIndexes: db.query("PRAGMA index_list(message)").all(),
    messageForeignKeys: db.query("PRAGMA foreign_key_list(message)").all(),
    admissionForeignKeys: extensions ? db.query("PRAGMA foreign_key_list(student_admission)").all() : [],
    sequence: extensions ? db.query("SELECT seq FROM sqlite_sequence WHERE name = 'student_admission'").all() : [],
    migrations: applied,
  }
}

export function prepareLegacyJolliStorage(filename: string, setup: string) {
  using db = new Database(filename)
  db.transaction(() => {
    db.exec(setup)
    db.query(
      "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run("msg_legacy_projection", "ses_jolli_legacy", "user", 1, 10, 20, '{"type":"user"}')
  })()
  return inspectLegacyJolliStorage(filename)
}

export function inspectLegacyJolliStorage(filename: string) {
  using db = new Database(filename)
  return {
    schema: db.query("SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name").all(),
    cache: db.query("SELECT * FROM jolli_group_chat_cache").all(),
    history: db.query("SELECT * FROM session_message ORDER BY id").all(),
    message: db.query("SELECT * FROM message").all(),
    parts: db.query("SELECT * FROM part").all(),
    credentials: db.query("SELECT * FROM jolli_credential").all(),
    active: db.query("SELECT * FROM jolli_credential_state").all(),
    migrations: db.query("SELECT * FROM migration ORDER BY id").all(),
  }
}
