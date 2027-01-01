#!/usr/bin/env bun

import { Database } from "bun:sqlite"
import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/effect/service"
import { NodeFileSystem } from "@effect/platform-node"
import { Brand } from "@opencode/util/brand"
import { BrandEnv } from "@opencode/util/brand-env"
import { Hash } from "@opencode/util/hash"
import { Effect, Schema } from "effect"
import assert from "node:assert/strict"
import { lookup } from "node:dns/promises"
import { cp, mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { stripVTControlCharacters } from "node:util"
import { groupChatOwner } from "../../core/src/plugin/jolli/group-chat-cache"
import { initRepo } from "../../core/test/fixture/git"
import { createLegacyJolliDatabase } from "../../core/test/fixture/jolli-legacy"
import { isolatedEnv } from "../test/fixture/environment"
import { approveProject } from "./jolli-trust-terminal"

process.env.NO_PROXY = [process.env.NO_PROXY, "localhost", "127.0.0.1", "::1", "jolli-local.me", ".jolli-local.me"]
  .filter(Boolean)
  .join(",")
process.env.no_proxy = process.env.NO_PROXY

const target = `cli-${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`
const artifact = path.resolve(
  process.argv.find((arg) => arg.startsWith("--binary="))?.slice("--binary=".length) ??
    path.join(import.meta.dir, "../dist", target, "bin", `${Brand.bin}${process.platform === "win32" ? ".exe" : ""}`),
)
assert(await Bun.file(artifact).exists(), `Missing compiled CLI: ${artifact}`)
const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "jolli-migration-smoke-")))
const binary = path.join(root, "compiled", path.basename(artifact))
const processes: Bun.Subprocess[] = []
const secrets = new Set<string>(["migration-access", "migration-external-access", "migration-other-secret"])
const diagnostics: string[] = []
const completed: string[] = []
const requests: string[] = []
const networkErrors: string[] = []
const codes = new Set<string>()
// The school activity window v1 captured under, which the gateway still answers after the upgrade.
const legacySince = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString()
/** Every activity upload the gateway took, as sent. */
const activityPosts: string[] = []
const fixture = { server: undefined as ReturnType<typeof Bun.serve> | undefined }

try {
  await cp(path.dirname(artifact), path.dirname(binary), { recursive: true })
  assert.equal((await lookup("jolli-local.me")).address, "127.0.0.1")
  const certificate = path.join(root, "fixture-ca.pem")
  const key = path.join(root, "fixture-key.pem")
  const openssl = Bun.spawn(
    [
      "openssl",
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=jolli-local.me",
      "-addext",
      "subjectAltName=DNS:jolli-local.me",
      "-addext",
      "basicConstraints=critical,CA:TRUE",
      "-keyout",
      key,
      "-out",
      certificate,
    ],
    { stdout: "ignore", stderr: "pipe" },
  )
  const error = await new Response(openssl.stderr).text()
  assert.equal(await openssl.exited, 0, error)
  fixture.server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { key: Bun.file(key), cert: Bun.file(certificate) },
    async fetch(request) {
      const url = new URL(request.url)
      requests.push(url.pathname)
      if (url.pathname === "/login") {
        const redirect = new URL(url.searchParams.get("cli_callback") ?? "")
        const code = `migration-code-${codes.size}`
        codes.add(code)
        redirect.searchParams.set("state", url.searchParams.get("state") ?? "")
        redirect.searchParams.set("code", code)
        return new Response(null, { status: 302, headers: { location: redirect.href } })
      }
      if (url.pathname === "/api/auth/cli-exchange") {
        const body = Schema.decodeUnknownSync(Schema.Struct({ code: Schema.String }))(await request.json())
        assert(codes.delete(body.code))
        return Response.json({
          access_token: "migration-access",
          expires_in: 3600,
          sub: "student",
          email: "student@example.invalid",
          baseUrl: `${url.origin}/school`,
        })
      }
      if (
        [
          "/api/agent/models",
          "/api/courses",
          "/api/me/courses",
          "/api/jollicode/tool-events/settings",
          "/api/jollicode/tool-events",
        ].includes(url.pathname)
      ) {
        if (
          request.headers.get("authorization") !== "Bearer migration-access" ||
          request.headers.get("x-tenant-slug") !== "school"
        ) {
          networkErrors.push(`Invalid authenticated fixture request: ${url.pathname}`)
          return Response.json({ error: "Invalid scope" }, { status: 401 })
        }
      }
      if (url.pathname === "/api/jollicode/tool-events/settings")
        return Response.json({ enabled: true, since: legacySince })
      if (url.pathname === "/api/jollicode/tool-events" && request.method === "POST") {
        const body = await request.text()
        activityPosts.push(body)
        const events = Schema.decodeUnknownSync(
          Schema.fromJsonString(Schema.Struct({ events: Schema.Array(Schema.Unknown) })),
        )(body).events
        return Response.json({ accepted: events.length, duplicates: 0, rejected: {}, since: legacySince })
      }
      if (url.pathname === "/api/agent/models" || url.pathname === "/api/courses") return Response.json([])
      if (url.pathname === "/api/me/courses")
        return Response.json({ courses: [], home: { tenantSlug: "school", orgSlug: "home" } })
      return Response.json({ error: "Unexpected fixture request" }, { status: 404 })
    },
  })
  const origin = `https://jolli-local.me:${fixture.server.port}`
  const environment = (directory: string, enabled = true) => ({
    ...Object.fromEntries(Object.entries(isolatedEnv(directory)).filter(([name]) => !BrandEnv.isSensitive(name))),
    JOLLI_URL: origin,
    JOLLICODE_FLAGS: `${enabled ? "" : "-"}jolli_login,-home_memory,-sqlite_fts`,
    JOLLICODE_CONFIG_CONTENT: "{}",
    JOLLICODE_DISABLE_MODELS_FETCH: "true",
    NODE_EXTRA_CA_CERTS: certificate,
    SSL_CERT_FILE: certificate,
    NO_PROXY: "localhost,127.0.0.1,::1,jolli-local.me,.jolli-local.me",
    no_proxy: "localhost,127.0.0.1,::1,jolli-local.me,.jolli-local.me",
  })

  for (const placeholder of [false, true]) {
    const directory = path.join(root, placeholder ? "null-pointer" : "empty-mirror")
    await mkdir(directory)
    const running = await start(directory, environment(directory))
    if (placeholder) {
      using db = database(directory)
      db.query("INSERT INTO jolli_credential_state (id, active_credential_id) VALUES (1, NULL)").run()
    }
    const output = await authenticate(running, certificate)
    assert(!output.includes("Credential database backup:"))
    assert.equal(count(directory), 1)
    assert(generation(directory))
    await command(running, ["auth", "logout", "jolli"])
    await running.stop()
    record(
      `${placeholder ? "null-pointer" : "empty-mirror"}: compiled first login initializes without migration confirmation`,
    )
  }

  for (const checkpoint of ["credential", "admission"] as const) {
    const directory = path.join(root, checkpoint)
    await mkdir(directory)
    await createLegacyJolliDatabase(path.join(directory, "jollicode.db"), checkpoint)
    {
      using db = database(directory)
      db.query(
        "UPDATE jolli_credential SET access_token = ?, refresh_token = NULL, token_expiry = ?, base_url = ?",
      ).run("migration-access", Date.now() + 3_600_000, `${origin}/school`)
    }
    let running = await start(directory, environment(directory))
    {
      using db = database(directory)
      const before = db.query("SELECT * FROM jolli_credential").all()
      assert((await command(running, ["auth", "logout", "jolli"], 1)).includes("auth login jolli"))
      assert.deepEqual(db.query("SELECT * FROM jolli_credential").all(), before)
      assert.equal(generation(directory), undefined)
      assert.deepEqual(await readdir(path.join(directory, "backups")).catch(() => []), [])
    }
    record(`${checkpoint}: pre-takeover compiled logout preserves legacy data without minting a marker`)
    {
      // Committed before the first preflight and still only in the WAL, so the backup must read through it.
      using writer = database(directory)
      writer.exec("PRAGMA wal_autocheckpoint = 0")
      writer
        .query("INSERT INTO kv (key, value, time_created, time_updated) VALUES (?, ?, ?, ?)")
        .run("migration-smoke.wal", '"committed-wal"', 1, 1)
      const withoutConfirmation = await command(running, ["auth", "login", "jolli", "--method", "oauth"], 1)
      assert(withoutConfirmation.includes("--confirm-migration"))
      assert(withoutConfirmation.includes("Credential database backup:"))
      assert(!withoutConfirmation.includes("/login?"))
      assert.equal(count(directory), 0)
      const preflight = await running.client.experimental.credential.preflight({ integrationID: "jolli" })
      assert.equal(preflight.status, "confirmation-required")
      assert(preflight.challenge && preflight.backupPath)
      // Unchanged account data reuses the backup the refused login just announced instead of copying the database.
      assert(withoutConfirmation.includes(preflight.backupPath))
      using backup = new Database(preflight.backupPath, { readonly: true })
      assert.equal(
        backup.query<{ value: string }, []>("SELECT value FROM kv WHERE key = 'migration-smoke.wal'").get()?.value,
        '"committed-wal"',
      )
      assert.equal(
        backup.query<{ access_token: string }, []>("SELECT access_token FROM jolli_credential").get()?.access_token,
        "migration-access",
      )
      assert.equal(
        backup.query<{ count: number }, []>("SELECT count(*) AS count FROM part WHERE id = 'prt_jolli_legacy'").get()
          ?.count,
        1,
      )
      writer.query("UPDATE jolli_credential SET time_updated = time_updated + 1").run()
      await assert.rejects(() =>
        running.client.experimental.credential.preflight({
          integrationID: "jolli",
          confirmation: preflight.challenge,
        }),
      )
      assert.equal(count(directory), 0)
    }
    record(`${checkpoint}: noninteractive confirmation refusal, committed-WAL backup and changed-challenge rejection`)

    const preflight = await running.client.experimental.credential.preflight({ integrationID: "jolli" })
    assert(preflight.challenge && preflight.backupPath)
    assert((await authenticate(running, certificate, true)).includes("Credential database backup:"))
    assert.equal(count(directory), 1)
    {
      using db = database(directory)
      assert.equal(
        db
          .query<
            { cache: string },
            []
          >("SELECT json_extract(value, '$.metadata.cacheIdentity') AS cache FROM credential WHERE integration_id = 'jolli'")
          .get()?.cache,
        "cache-student",
      )
      assert.equal(
        db.query<{ value: string }, []>("SELECT access_token AS value FROM jolli_credential").get()?.value,
        "migration-access",
      )
      if (checkpoint === "admission")
        assert.equal(
          db.query<{ count: number }, []>("SELECT count(*) AS count FROM jolli_group_chat_cache").get()?.count,
          1,
        )
    }
    record(`${checkpoint}: compiled --confirm-migration login preserves identity, rollback mirror, history and cache`)
    const nativeBackup = path.join(directory, "native-snapshot.db")
    {
      using db = database(directory)
      db.query("VACUUM INTO ?").run(nativeBackup)
    }

    const heartbeat = path.join(directory, "state", Brand.bin, "locks", `${Hash.fast("jolli-refresh:student")}.lock`)
    await mkdir(heartbeat, { recursive: true })
    await Bun.write(path.join(heartbeat, "heartbeat"), "")
    await assert.rejects(() => running.client.experimental.credential.preflight({ integrationID: "jolli" }))
    await rm(heartbeat, { recursive: true })
    assert.equal(count(directory), 1)
    record(`${checkpoint}: recent legacy refresh heartbeat rejects preflight without replacing the account`)

    const before = generation(directory)
    await running.stop()
    {
      using db = database(directory)
      db.query("UPDATE jolli_credential SET access_token = ?, time_updated = time_updated + 1").run(
        "migration-external-access",
      )
    }
    running = await start(directory, environment(directory))
    assert.equal((await running.client.experimental.credential.preflight({ integrationID: "jolli" })).status, "ready")
    assert.equal(count(directory), 0)
    assert.notEqual(generation(directory), before)
    {
      using db = database(directory)
      assert.equal(
        db.query<{ value: string }, []>("SELECT access_token AS value FROM jolli_credential").get()?.value,
        "migration-external-access",
      )
    }
    assert.equal((await running.client.experimental.credential.preflight({ integrationID: "jolli" })).status, "ready")
    assert.equal(count(directory), 0)
    record(`${checkpoint}: stopped-service legacy mirror divergence invalidates without silently reimporting`)

    await running.stop()
    await rm(path.join(directory, "jollicode.db-wal"), { force: true })
    await rm(path.join(directory, "jollicode.db-shm"), { force: true })
    await cp(preflight.backupPath, path.join(directory, "jollicode.db"))
    running = await start(directory, environment(directory))
    assert.equal(count(directory), 0)
    const restored = await running.client.experimental.credential.preflight({ integrationID: "jolli" })
    assert.equal(restored.status, "confirmation-required")
    assert(restored.challenge)
    await running.client.experimental.credential.preflight({ integrationID: "jolli", confirmation: restored.challenge })
    assert.equal(count(directory), 1)
    record(`${checkpoint}: restoring the pre-takeover whole-database backup requires fresh confirmation`)

    await running.stop()
    {
      using db = database(directory)
      db.query("UPDATE kv SET value = ? WHERE key = 'jolli.credential.mirror.v1'").run('{"version":9,"hash":"invalid"}')
    }
    running = await start(directory, environment(directory))
    const protectedViews = JSON.stringify([
      await running.client.credential.list(),
      await running.client.provider.list({ location: { directory } }),
    ])
    assertNoSecrets(protectedViews)
    const repaired = await running.client.experimental.credential.preflight({ integrationID: "jolli" })
    assert.equal(repaired.status, "confirmation-required")
    assert(repaired.challenge && repaired.backupPath)
    assert.equal(count(directory), 1)
    {
      using db = database(directory)
      const before = db.query("SELECT * FROM credential").all()
      assert((await command(running, ["auth", "logout", "jolli"], 1)).includes("auth login jolli"))
      assert.deepEqual(db.query("SELECT * FROM credential").all(), before)
    }
    record(`${checkpoint}: corrupt-marker compiled logout preserves native data for confirmed repair`)
    {
      using backup = new Database(repaired.backupPath, { readonly: true })
      assert.equal(
        backup
          .query<{ count: number }, []>("SELECT count(*) AS count FROM credential WHERE integration_id = 'jolli'")
          .get()?.count,
        1,
      )
      assert.equal(
        backup.query<{ count: number }, []>("SELECT count(*) AS count FROM jolli_credential").get()?.count,
        1,
      )
    }
    assert.equal(
      (
        await running.client.experimental.credential.preflight({
          integrationID: "jolli",
          confirmation: repaired.challenge,
        })
      ).status,
      "ready",
    )
    assert.equal(count(directory), 0)
    record(`${checkpoint}: confirmed preflight backs up corrupt markers before clearing native credentials`)

    await running.stop()
    running = await start(directory, environment(directory, false))
    const policies = await running.client.experimental.credential.policies()
    assert(
      policies.some(
        (policy) =>
          policy.integrationID === "jolli" && !policy.create && !policy.export && !policy.import && policy.logout,
      ),
    )
    await assert.rejects(() =>
      running.client.credential.create({
        integrationID: "jolli",
        value: { type: "key", key: "migration-other-secret" },
      }),
    )
    const exported = await command(running, ["auth", "export"])
    assert.deepEqual(JSON.parse(exported), [])
    await command(running, ["auth", "export", "jolli"], 1)
    const mixed = path.join(directory, "mixed-import.json")
    await Bun.write(
      mixed,
      JSON.stringify([
        {
          id: "cre_migration_ordinary",
          integrationID: "migration-other",
          label: "Other",
          active: true,
          value: { type: "key", key: "migration-other-secret" },
        },
        {
          id: "cre_migration_managed",
          integrationID: "jolli",
          label: "Jolli",
          active: true,
          value: { type: "key", key: "migration-other-secret" },
        },
      ]),
    )
    await command(running, ["auth", "import", mixed], 1)
    assert.deepEqual(await running.client.credential.list(), [])
    await command(running, ["auth", "logout", "jolli"])
    await command(running, ["auth", "logout", "jolli"])
    assert.equal(count(directory), 0)
    await running.stop()
    record(
      `${checkpoint}: flag-off managed policy, create/export/import rejection, zero mixed-import writes and idempotent logout`,
    )
    await rm(path.join(directory, "jollicode.db-wal"), { force: true })
    await rm(path.join(directory, "jollicode.db-shm"), { force: true })
    await cp(nativeBackup, path.join(directory, "jollicode.db"))
    running = await start(directory, environment(directory, false))
    assert.equal((await running.client.experimental.credential.preflight({ integrationID: "jolli" })).status, "ready")
    assert.equal(count(directory), 1)
    assert.equal(generation(directory), before)
    await command(running, ["auth", "logout", "jolli"])
    assert.equal(count(directory), 0)
    await running.stop()
    record(`${checkpoint}: post-takeover whole-database restore retains the snapshot's completed identity`)
  }
  // The last v1 schemas, before and after the activity clock columns: the takeover keeps the school activity queue,
  // the acknowledged notice and the session the gateway knew, under the same account key v1 filed them under.
  for (const checkpoint of ["activity", "clock"] as const) {
    const directory = path.join(root, `v1-${checkpoint}`)
    const baseUrl = `${origin}/school`
    // v1 files the queue under its credential row's owner key; the takeover keeps that identity.
    const account = groupChatOwner({ base_url: baseUrl, subject: "student", cache_key: "cache-student" })
    const executionId = `legacy-${checkpoint}-execution`
    const sent = () => activityPosts.filter((body) => body.includes(executionId)).length
    await mkdir(directory)
    const legacy = await createLegacyJolliDatabase(path.join(directory, "jollicode.db"), checkpoint)
    const location = { directory: path.join(directory, "project") }
    const trustRoot = path.join(location.directory, ".git")
    const metadata = JSON.stringify({ jolli: { courseId: "school:math:1", assistantId: "school:math:1" } })
    const config = JSON.stringify({ commands: { check: { template: "ok" } } })
    // v1 hashed the sorted [path/type key, file digest] entries with this version header.
    const entry = JSON.stringify([JSON.stringify(["jollicode.json", "file"]), Hash.sha256(config)])
    const fingerprint = Hash.sha256(`jollicode-project-trust:1\n${entry}`)
    if (checkpoint === "clock") {
      // Give v1 and v2 the same trust root even if the host temp directory has its own Git marker.
      await initRepo(location.directory)
      await Bun.write(path.join(location.directory, "jollicode.json"), config)
      using db = database(directory)
      db.exec(`CREATE TABLE project_trust (
        root text NOT NULL, fingerprint text NOT NULL, decision text NOT NULL, time_created integer NOT NULL,
        CONSTRAINT project_trust_pk PRIMARY KEY (root, fingerprint)
      )`)
      db.run("INSERT INTO migration VALUES ('20261222060758_project_trust', 41)")
      db.run("INSERT INTO project_trust VALUES (?, ?, 'trusted', 42)", [trustRoot, fingerprint])
      db.run("UPDATE session SET metadata = ?, directory = ? WHERE id = 'ses_jolli_legacy'", [
        metadata,
        location.directory,
      ])
    }
    {
      using db = database(directory)
      const now = Date.now()
      const payload = JSON.stringify({
        sessionId: "ses_jolli_legacy",
        executionId,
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
        startedAt: new Date(now - 61_000).toISOString(),
        endedAt: new Date(now - 60_000).toISOString(),
        providerId: "jolli",
        modelId: "test-model",
        surface: "cli",
        clientVersion: "0.0.0-v1",
        since: legacySince,
      })
      db.query(
        "UPDATE jolli_credential SET access_token = ?, refresh_token = NULL, token_expiry = ?, base_url = ?",
      ).run("migration-access", now + 3_600_000, baseUrl)
      db.query(
        "INSERT INTO jolli_tool_activity_scope (account, scope, enabled, since, confirmed_at, notice_version) VALUES (?, 'school:math', 1, ?, ?, 1)",
      ).run(account, legacySince, now - 60_000)
      db.query("INSERT INTO jolli_tool_activity_session (session_id, known_at) VALUES ('ses_jolli_legacy', ?)").run(
        now - 60_000,
      )
      db.query(
        "INSERT INTO jolli_tool_activity_event (account, scope, org_tenant, org_slug, session_id, execution_id, since, ended_at, bytes, payload) VALUES (?, 'school:math', 'school', 'math', 'ses_jolli_legacy', ?, ?, ?, ?, ?)",
      ).run(account, executionId, legacySince, now - 60_000, Buffer.byteLength(payload), payload)
    }
    let running = await start(directory, environment(directory))
    assert((await authenticate(running, certificate, true)).includes("Credential database backup:"))
    {
      using db = database(directory)
      const columns = db
        .query<{ name: string }, []>("PRAGMA table_info(jolli_tool_activity_event)")
        .all()
        .map((column) => column.name)
      assert(
        columns.includes("clock_boot") && columns.includes("clock_base"),
        "the v1 activity table kept its old layout",
      )
      assert.equal(
        db.query<{ count: number }, []>("SELECT count(*) AS count FROM jolli_tool_activity_event").get()?.count,
        sent() === 0 ? 1 : 0,
        "the v1 activity queue lost its event",
      )
    }
    const notice = await running.client.experimental.jolli.toolActivity.notice.get({ courseId: "school:math:1" })
    assert.equal(notice.pending, false, "the notice the student acknowledged in v1 is asked again")
    await until(() => sent() > 0, `${checkpoint}: the v1 queued event sent after the upgrade`)
    await until(() => {
      using db = database(directory)
      return (
        db.query<{ count: number }, []>("SELECT count(*) AS count FROM jolli_tool_activity_event").get()?.count === 0
      )
    }, `${checkpoint}: the v1 queue emptied once the gateway confirmed it`)
    record(`${checkpoint}: v1 activity queue, acknowledged notice and known session survive the takeover and send once`)
    if (checkpoint === "clock") {
      const report = (await running.client.experimental.projectTrust.get({ location })).data
      assert.equal(report.active, "restricted")
      assert.match(report.fingerprint ?? "", /^v2:/)
      assert.match(await command(running, ["trust", location.directory, "--yes"], 1), /local interactive terminal/)
      assertNoSecrets(await approveProject(binary, location.directory, running.environment))
    }
    await running.stop()
    running = await start(directory, environment(directory))
    if (checkpoint === "clock") {
      const report = (await running.client.experimental.projectTrust.get({ location })).data
      assert.equal(report.active, "trusted")
      using db = database(directory)
      const rows = db.query("SELECT fingerprint, decision FROM project_trust WHERE root = ? ORDER BY time_created")
      assert.deepEqual(rows.all(trustRoot), [
        { fingerprint, decision: "trusted" },
        { fingerprint: report.fingerprint, decision: "trusted" },
      ])
      record("v1 trust remains on disk, requires fresh v2 approval and keeps both decisions after restart")
      assert.deepEqual(db.query("SELECT metadata FROM session_v2 WHERE id = 'ses_jolli_legacy'").get(), { metadata })
      // Legacy admission sequences are a different namespace. Preserve them without inventing native provenance.
      assert.deepEqual(db.query("SELECT * FROM student_admission").all(), legacy.admissions)
      assert.deepEqual(db.query("SELECT * FROM session_egress").all(), legacy.egress)
      assert.deepEqual(
        db
          .query(
            `SELECT id, admission_seq, json_extract(data, '$.text') AS text FROM session_message
          WHERE session_id = 'ses_jolli_legacy'`,
          )
          .all(),
        [{ id: "msg_jolli_legacy", admission_seq: null, text: "Student body preserved through upgrade" }],
      )
      record("course binding, message and legacy closure survive without granting the old input native approval")
    }
    await running.client.experimental.jolli.toolActivity.notice.get({ courseId: "school:math:1" })
    // A flush runs every ten seconds; past one, a restart has sent nothing again.
    await Bun.sleep(12_000)
    assert.equal(sent(), 1, "a restart sent the upgraded event again")
    await command(running, ["auth", "logout", "jolli"])
    await running.stop()
    record(`${checkpoint}: a restart after the upgrade neither imports nor sends the v1 event again`)
  }
  if (process.platform !== "win32") {
    const directory = path.join(root, "interactive-credential")
    await mkdir(directory)
    await createLegacyJolliDatabase(path.join(directory, "jollicode.db"), "credential")
    {
      using db = database(directory)
      db.query(
        "UPDATE jolli_credential SET access_token = ?, refresh_token = NULL, token_expiry = ?, base_url = ?",
      ).run("migration-access", Date.now() + 3_600_000, `${origin}/school`)
    }
    const running = await start(directory, environment(directory))
    await verifyInteractive(running, certificate)
    await command(running, ["auth", "logout", "jolli"])
    await running.stop()
  }
  assert.equal(requests.filter((value) => value === "/login").length, process.platform === "win32" ? 6 : 7)
  assert.equal(
    requests.filter((value) => value === "/api/auth/cli-exchange").length,
    process.platform === "win32" ? 6 : 7,
  )
  assert.deepEqual(networkErrors, [])
  diagnostics.forEach(assertNoSecrets)
  console.log(
    "Legacy changes above use real SQLite fixtures; actual old-client rollback and native Windows terminal acceptance remain separate.",
  )
} catch (cause) {
  throw new Error(
    `Migration smoke failed after ${completed.length} milestones: ${sanitize(diagnostics.join("\n")).slice(-8000)}`,
    {
      cause: cause instanceof Error ? new Error(sanitize(cause.message)) : undefined,
    },
  )
} finally {
  processes.filter((child) => child.exitCode === null).forEach((child) => child.kill())
  await Promise.all(processes.map((child) => child.exited))
  await fixture.server?.stop(true)
  if (!process.argv.includes("--keep"))
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  if (process.argv.includes("--keep")) console.log(`Private fixture retained: ${root}`)
}

function database(directory: string) {
  return new Database(path.join(directory, "jollicode.db"))
}

function count(directory: string) {
  using db = database(directory)
  return db
    .query<{ count: number }, []>("SELECT count(*) AS count FROM credential WHERE integration_id = 'jolli'")
    .get()?.count
}

function generation(directory: string) {
  using db = database(directory)
  return db
    .query<
      { generation: string },
      []
    >("SELECT json_extract(value, '$.generation') AS generation FROM kv WHERE key = 'jolli.credential.takeover.v1'")
    .get()?.generation
}

async function start(directory: string, environment: Record<string, string | undefined>) {
  const child = launch(directory, environment, ["serve", "--service", "--hostname", "127.0.0.1", "--port", "0"])
  const registration = await until(async () => {
    const files = await readdir(path.join(directory, "state", Brand.bin)).catch(() => [])
    const file = files.find(
      (name) => name === "service.json" || (name.startsWith("service-") && name.endsWith(".json")),
    )
    assert.equal(child.process.exitCode, null, "Compiled service exited before registration")
    return file && path.join(directory, "state", Brand.bin, file)
  }, "compiled service registration")
  const info = await Schema.decodeUnknownPromise(Service.Info)(await Bun.file(registration).json())
  assert(info.password)
  secrets.add(info.password)
  const client = OpenCode.make({
    baseUrl: info.url,
    headers: { authorization: `Basic ${btoa(`${Brand.authUsername}:${info.password}`)}` },
  })
  await until(
    () =>
      client.server
        .info({ signal: AbortSignal.timeout(1000) })
        .then(() => true)
        .catch(() => false),
    "compiled service health",
  )
  return {
    directory,
    environment,
    client,
    info,
    async stop() {
      await Effect.runPromise(Service.stop({ file: registration }).pipe(Effect.provide(NodeFileSystem.layer)))
      await until(() => child.process.exitCode !== null, "compiled service shutdown")
      await child.result
    },
  }
}

function launch(directory: string, environment: Record<string, string | undefined>, args: string[]) {
  const child = Bun.spawn([binary, ...args], {
    cwd: directory,
    env: environment,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    ...(args[0] === "serve" ? {} : { signal: AbortSignal.timeout(45_000) }),
  })
  processes.push(child)
  const state = { stdout: "", stderr: "" }
  const read = async (stream: ReadableStream<Uint8Array>, key: "stdout" | "stderr") => {
    const decoder = new TextDecoder()
    for await (const chunk of stream) state[key] += decoder.decode(chunk, { stream: true })
    state[key] += decoder.decode()
  }
  const result = Promise.all([read(child.stdout, "stdout"), read(child.stderr, "stderr"), child.exited]).then(
    ([, , code]) => {
      diagnostics.push(state.stdout, state.stderr)
      return { ...state, code }
    },
  )
  return { process: child, result, stdout: () => state.stdout }
}

async function command(running: Awaited<ReturnType<typeof start>>, args: string[], expected = 0) {
  // Trust discovers the service registered in the fixture's isolated state directory.
  const result = await launch(
    running.directory,
    args[0] === "trust" ? running.environment : { ...running.environment, JOLLICODE_PASSWORD: running.info.password },
    args[0] === "trust" ? args : [...args, "--server", running.info.url],
  ).result
  assert.equal(result.code, expected, sanitize(result.stderr))
  assertNoSecrets(result.stdout)
  assertNoSecrets(result.stderr)
  return expected === 0 ? result.stdout : result.stdout + result.stderr
}

async function authenticate(running: Awaited<ReturnType<typeof start>>, certificate: string, migration = false) {
  const login = launch(running.directory, { ...running.environment, JOLLICODE_PASSWORD: running.info.password }, [
    "auth",
    "login",
    "jolli",
    "--method",
    "oauth",
    ...(migration ? ["--confirm-migration"] : []),
    "--server",
    running.info.url,
  ])
  const authorization = await until(() => {
    const match = login
      .stdout()
      .replace(/\x1b\[[0-9;]*m/g, "")
      .match(/https:\/\/jolli-local\.me:\d+\/login\?[^\s│]+/)
    if (match) return match[0]
    assert.equal(login.process.exitCode, null, "Login exited before OAuth")
  }, "CLI authorization URL")
  const browser = await fetch(authorization, { redirect: "manual", tls: { ca: await Bun.file(certificate).text() } })
  const callback = browser.headers.get("location")
  assert(callback)
  assert((await fetch(callback)).ok)
  const result = await login.result
  assert.equal(result.code, 0, sanitize(result.stderr))
  return result.stdout
}

async function verifyInteractive(running: Awaited<ReturnType<typeof start>>, certificate: string) {
  const terminals: ReturnType<typeof terminal>[] = []
  try {
    const declined = terminal()
    terminals.push(declined)
    await until(
      () => declined.output().includes("Have you stopped all old CLI, Desktop and sidecar processes"),
      "migration confirmation prompt",
    )
    assert(declined.output().includes("Credential database backup:"))
    assert(declined.output().includes("automatic restart tasks"))
    const authorizations = requests.filter((value) => value === "/login").length
    declined.terminal.write("\r")
    assert.equal(await declined.process.exited, 1)
    assert(declined.output().includes("Login cancelled; no legacy credentials were imported"))
    assert(!declined.output().includes("/login?"))
    assert.equal(requests.filter((value) => value === "/login").length, authorizations)
    assert.equal(count(running.directory), 0)
    record("POSIX terminal: default migration confirmation declines before import or OAuth")

    const accepted = terminal()
    terminals.push(accepted)
    await until(
      () => accepted.output().includes("Have you stopped all old CLI, Desktop and sidecar processes"),
      "second migration confirmation prompt",
    )
    assert(accepted.output().includes("Credential database backup:"))
    accepted.terminal.write("\x1b[D\r")
    const authorization = await until(() => {
      const match = accepted.output().match(/https:\/\/jolli-local\.me:\d+\/login\?[^\s│]+/)
      if (match) return match[0]
      assert.equal(accepted.process.exitCode, null, "Confirmed terminal login exited before OAuth")
    }, "confirmed terminal authorization URL")
    const browser = await fetch(authorization, { redirect: "manual", tls: { ca: await Bun.file(certificate).text() } })
    const callback = browser.headers.get("location")
    assert(callback)
    assert((await fetch(callback)).ok)
    assert.equal(await accepted.process.exited, 0)
    assert(accepted.output().includes("Connected to Jolli"))
    assert.equal(count(running.directory), 1)
    record("POSIX terminal: explicit migration confirmation completes compiled loopback login")
  } finally {
    for (const child of terminals) {
      if (child.process.exitCode === null) child.process.kill()
      await child.process.exited
      child.terminal.close()
      diagnostics.push(child.output())
    }
  }

  function terminal() {
    const state = { output: "" }
    const decoder = new TextDecoder()
    const child = Bun.spawn([binary, "auth", "login", "jolli", "--method", "oauth", "--server", running.info.url], {
      cwd: running.directory,
      env: {
        ...running.environment,
        JOLLICODE_PASSWORD: running.info.password,
        BROWSER: "true",
        TERM: "xterm-256color",
      },
      signal: AbortSignal.timeout(45_000),
      terminal: {
        cols: 240,
        rows: 40,
        data: (_, bytes) => {
          state.output += decoder.decode(bytes, { stream: true })
        },
      },
    })
    processes.push(child)
    assert(child.terminal)
    return { process: child, terminal: child.terminal, output: () => stripVTControlCharacters(state.output) }
  }
}

async function until<A>(read: () => A | Promise<A>, label: string): Promise<NonNullable<A>> {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const value = await read()
    if (value) return value
    await Bun.sleep(25)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

function assertNoSecrets(value: string) {
  assert(!Array.from(secrets).some((secret) => value.includes(secret)), "Public output contains a fixture secret")
}

function sanitize(value: string) {
  return Array.from(secrets).reduce((text, secret) => text.replaceAll(secret, "[redacted]"), value)
}

function record(message: string) {
  completed.push(message)
  console.log(`PASS ${message}`)
}
