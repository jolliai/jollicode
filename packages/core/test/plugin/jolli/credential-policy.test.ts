import { expect } from "bun:test"
import { existsSync } from "node:fs"
import path from "node:path"
import { chmod, link, mkdir, readdir, utimes, writeFile } from "node:fs/promises"
import { eq, sql } from "drizzle-orm"
import { Effect, type Scope } from "effect"
import { TestClock } from "effect/testing"
import { Credential } from "@opencode/schema/credential"
import { Integration } from "@opencode/schema/integration"
import { Global } from "@opencode/util/global"
import { Flock } from "@opencode/util/flock"
import { Database } from "@opencode/core/database/database"
import { CredentialPolicy } from "@opencode/core/credential-policy"
import { CredentialTable } from "@opencode/core/credential/sql"
import { KVTable } from "@opencode/core/kv/sql"
import { JolliCredentialIdentity } from "@opencode/core/plugin/jolli/credential-identity"
import { JolliCredentialMirror } from "@opencode/core/plugin/jolli/credential-mirror"
import { JolliCredentialMigration } from "@opencode/core/plugin/jolli/credential-migration"
import { JolliCredentialPolicy } from "@opencode/core/plugin/jolli/credential-policy"
import {
  JolliCredentialStateTable,
  JolliCredentialTable,
  JolliGroupChatCacheTable,
  JolliToolActivityEventTable,
  JolliToolActivityScopeTable,
} from "@opencode/core/plugin/jolli/sql"
import { JolliToolActivityQueue } from "@opencode/core/plugin/jolli/tool-activity-queue"
import { tmpdirScoped } from "../../fixture/tmpdir"
import { it } from "../../lib/effect"

type Fixture = { database: Database.Interface; policy: CredentialPolicy.Adapter; global: Global.Interface }

const withDatabase = <A, E>(body: (fixture: Fixture) => Effect.Effect<A, E, Scope.Scope>, disk = false) =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const global = Global.make({
      data: directory.path,
      cache: path.join(directory.path, "cache"),
      state: path.join(directory.path, "state"),
    })
    return yield* Effect.gen(function* () {
      const database = yield* Database.Service
      return yield* body({ database, global, policy: JolliCredentialPolicy.make(database, global) })
    }).pipe(
      Effect.provide(Database.layer({ path: disk ? path.join(directory.path, "source.db") : ":memory:" })),
      Effect.provideService(Global.Service, global),
    )
  })

const value = (subject = "student-a", tenant = "https://school.jolli.ai") =>
  JolliCredentialIdentity.fromExchange(
    {
      token: `access-${subject}`,
      refreshToken: `refresh-${subject}`,
      expiresIn: 3600,
      subject,
      email: `${subject}@example.invalid`,
      baseUrl: tenant,
    },
    "https://auth.jolli.ai",
    1_000,
  )

const login = (fixture: Fixture, next = value()) =>
  Effect.gen(function* () {
    yield* fixture.policy.preflight()
    const ticket = yield* fixture.database.db.transaction((tx) => fixture.policy.begin(tx, "attempt"))
    const record = yield* fixture.database.db.transaction((tx) => fixture.policy.oauth(tx, { ticket, value: next }))
    if (!record) return yield* Effect.die(new Error("Expected sign-in to commit"))
    return record
  })

const legacy = (fixture: Fixture) =>
  fixture.database.db.transaction((tx) =>
    Effect.gen(function* () {
      yield* tx
        .insert(JolliCredentialTable)
        .values({
          id: "old-student",
          subject: "old-student",
          email: "old@example.invalid",
          base_url: "https://school.jolli.ai",
          access_token: "old-access",
          refresh_token: "old-refresh",
          token_expiry: 5000,
          cache_key: "old-cache-key",
          time_created: 10,
          time_updated: 20,
        })
        .run()
      yield* tx.insert(JolliCredentialStateTable).values({ id: 1, active_credential_id: "old-student" }).run()
    }),
  )

const legacyRow = (id: string) => ({
  id,
  subject: id,
  email: `${id}@example.invalid`,
  base_url: "https://school.jolli.ai",
  access_token: `${id}-access`,
  refresh_token: `${id}-refresh`,
  token_expiry: 5000,
  cache_key: `${id}-cache-key`,
  time_created: 10,
  time_updated: 20,
})

const legacyIDs = (fixture: Fixture) =>
  fixture.database.db
    .select({ id: JolliCredentialTable.id })
    .from(JolliCredentialTable)
    .orderBy(JolliCredentialTable.id)
    .all()
    .pipe(Effect.map((rows) => rows.map((row) => row.id)))

/** An older client after rollback: it adds account `id` and selects it. */
const rollbackSelects = (fixture: Fixture, id: string) =>
  fixture.database.db.transaction((tx) =>
    Effect.gen(function* () {
      yield* tx.insert(JolliCredentialTable).values(legacyRow(id)).run()
      yield* tx.update(JolliCredentialStateTable).set({ active_credential_id: id }).run()
    }),
  )

it.live("logout on a pristine store does not mint takeover markers", () =>
  withDatabase((fixture) =>
    Effect.gen(function* () {
      yield* fixture.database.db.transaction(fixture.policy.logout)
      const state = yield* fixture.database.db.transaction(JolliCredentialMirror.read)
      expect(state.status).toBe("missing")
      expect(state.native).toEqual([])
      expect(state.rows).toEqual([])
      expect(yield* fixture.database.db.select().from(KVTable).all()).toEqual([])
    }),
  ),
)

for (const status of ["missing", "invalid"] as const) {
  it.live(`logout preserves unconfirmed ${status} account data and its migration requirement`, () =>
    withDatabase(
      (fixture) =>
        Effect.gen(function* () {
          yield* legacy(fixture)
          yield* fixture.database.db
            .insert(CredentialTable)
            .values({
              id: Credential.ID.make("unconfirmed-native"),
              integration_id: JolliCredentialIdentity.integrationID,
              label: "native",
              value: value(),
              active: true,
            })
            .run()
          yield* fixture.database.db
            .insert(JolliGroupChatCacheTable)
            .values({
              account_id: "old-cache-key",
              chat_id: "chat",
              course_id: "course",
              payload: "cached",
              validated_at: 1,
              accessed_at: 1,
              confirmed: true,
              truncated: false,
            })
            .run()
          if (status === "invalid")
            yield* fixture.database.db
              .insert(KVTable)
              .values({ key: JolliCredentialMirror.TAKEOVER_KEY, value: { version: 99 } })
              .run()
          const before = yield* fixture.database.db.transaction(JolliCredentialMirror.read)
          const error = yield* fixture.database.db.transaction(fixture.policy.logout).pipe(Effect.flip)
          expect(error).toBeInstanceOf(CredentialPolicy.MigrationRequiredError)
          expect(yield* fixture.database.db.transaction(JolliCredentialMirror.read)).toEqual(before)
          expect((yield* fixture.database.db.select().from(JolliGroupChatCacheTable).all())[0]?.payload).toBe("cached")
          expect((yield* fixture.policy.preflight()).status).toBe("confirmation-required")
        }),
      true,
    ),
  )
}

for (const state of ["duplicate", "malformed", "invalid-marker"] as const) {
  it.live(`native-only ${state} data requires a backup and confirmation before cleanup`, () =>
    withDatabase(
      (fixture) =>
        Effect.gen(function* () {
          for (const index of Array.from({ length: state === "duplicate" ? 2 : 1 }, (_, index) => index))
            yield* fixture.database.db
              .insert(CredentialTable)
              .values({
                id: Credential.ID.make(`native-${index}`),
                integration_id: JolliCredentialIdentity.integrationID,
                label: "native",
                value: state === "malformed" ? sql`${JSON.stringify({ type: "broken" })}` : value(),
                active: true,
              })
              .run()
          if (state === "invalid-marker")
            yield* fixture.database.db
              .insert(KVTable)
              .values({ key: JolliCredentialMirror.TAKEOVER_KEY, value: { version: 99 } })
              .run()
          const before = yield* fixture.database.db.transaction(JolliCredentialMirror.read)
          const preflight = yield* fixture.policy.preflight()
          expect(preflight.status).toBe("confirmation-required")
          expect(yield* fixture.database.db.transaction(JolliCredentialMirror.read)).toEqual(before)
          if (!preflight.backupPath || !preflight.challenge) return yield* Effect.die("Missing backup confirmation")
          const { Database } = yield* Effect.promise(() => import("bun:sqlite"))
          using backup = new Database(preflight.backupPath, { readonly: true })
          expect(backup.query("SELECT id FROM credential").all()).toHaveLength(before.native.length)
          yield* fixture.policy.preflight(preflight.challenge)
          expect((yield* fixture.database.db.transaction(JolliCredentialMirror.read)).native).toEqual([])
        }),
      true,
    ),
  )
}

for (const invalid of ["schema", "method", "metadata"] as const) {
  it.live(`a single ${invalid}-invalid native row cannot hide the selected legacy identity`, () =>
    withDatabase(
      (fixture) =>
        Effect.gen(function* () {
          yield* legacy(fixture)
          const raw =
            invalid === "schema"
              ? { type: "broken" }
              : invalid === "method"
                ? { ...value(), methodID: "other" }
                : { ...value(), metadata: undefined }
          yield* fixture.database.db
            .insert(CredentialTable)
            .values({
              id: Credential.ID.make("malformed"),
              integration_id: JolliCredentialIdentity.integrationID,
              label: "malformed",
              value: sql`${JSON.stringify(raw)}`,
              active: true,
            })
            .run()
          yield* fixture.database.db
            .insert(JolliGroupChatCacheTable)
            .values({
              account_id: "old-cache-key",
              chat_id: "chat",
              course_id: "course",
              payload: "cached",
              validated_at: 1,
              accessed_at: 1,
              confirmed: true,
              truncated: false,
            })
            .run()
          const preflight = yield* fixture.policy.preflight()
          expect(preflight.status).toBe("confirmation-required")
          yield* fixture.policy.preflight(preflight.challenge)
          const migrated = yield* fixture.database.db.transaction(JolliCredentialMirror.readSnapshot)
          expect(migrated.credential?.value).toMatchObject({ access: "old-access", refresh: "old-refresh" })
          expect(JolliCredentialIdentity.metadata(migrated.credential?.value)?.cacheIdentity).toBe("old-cache-key")
          expect(yield* fixture.database.db.select().from(JolliGroupChatCacheTable).all()).toHaveLength(1)
        }),
      true,
    ),
  )
}

it.live("reuses a backup across unrelated writes and checkpoints changed account data before confirmation", () =>
  withDatabase(
    (fixture) =>
      Effect.gen(function* () {
        yield* legacy(fixture)
        const initial = yield* fixture.policy.preflight()
        expect(initial.status).toBe("confirmation-required")
        const repeated = yield* Effect.all(
          Array.from({ length: 5 }, () => fixture.policy.preflight()),
          { concurrency: "unbounded" },
        )
        expect(new Set(repeated.map((item) => item.backupPath))).toEqual(new Set([initial.backupPath]))
        yield* fixture.database.db.run(sql`CREATE TABLE backup_history (value TEXT)`)
        yield* fixture.database.db.run(sql`INSERT INTO backup_history VALUES ('own')`)
        expect((yield* fixture.policy.preflight()).backupPath).toBe(initial.backupPath)
        const { Database } = yield* Effect.promise(() => import("bun:sqlite"))
        using external = new Database(path.join(fixture.global.data, "source.db"))
        external.exec("INSERT INTO backup_history VALUES ('external')")
        external.exec("UPDATE jolli_credential SET access_token = 'external-access'")
        const latest = yield* fixture.policy.preflight()
        expect(latest.backupPath).not.toBe(initial.backupPath)
        expect(yield* Effect.promise(() => readdir(path.join(fixture.global.data, "backups")))).toHaveLength(2)
        if (!latest.backupPath) return yield* Effect.die("Missing checkpoint")
        using backup = new Database(latest.backupPath, { readonly: true })
        expect(backup.query("SELECT value FROM backup_history ORDER BY rowid").all()).toEqual([
          { value: "own" },
          { value: "external" },
        ])
        expect(backup.query("SELECT access_token FROM jolli_credential").get()).toEqual({
          access_token: "external-access",
        })
      }),
    true,
  ),
)

it.effect("reuses an unconfirmed backup for two minutes, so a confirmed backup is at most seven minutes old", () =>
  withDatabase((fixture) =>
    Effect.gen(function* () {
      yield* legacy(fixture)
      const backupPath = (yield* fixture.policy.preflight()).backupPath
      if (!backupPath) return yield* Effect.die("Missing backup")
      yield* TestClock.adjust("1 minute")
      expect((yield* fixture.policy.preflight()).backupPath).toBe(backupPath)
      yield* TestClock.adjust("2 minutes")
      const latest = yield* fixture.policy.preflight()
      expect(latest.backupPath).toBeDefined()
      expect(latest.backupPath).not.toBe(backupPath)
      expect(latest.message).toContain("returns the database to the moment it was taken")
    }),
  ),
)

it.effect("a new backup removes unconfirmed backups old enough to have no live confirmation", () =>
  withDatabase((fixture) =>
    Effect.gen(function* () {
      yield* legacy(fixture)
      const old = (yield* fixture.policy.preflight()).backupPath
      if (!old) return yield* Effect.die("Missing backup")
      const directory = path.dirname(old)
      const recent = path.join(directory, "jolli-before-login-recent.db")
      const checkpoint = path.join(directory, "jolli-login-checkpoint-old.db")
      // A confirmed takeover's backup: the name the user was shown stays next to its checkpoint link.
      const shown = path.join(directory, "jolli-before-login-confirmed.db")
      const confirmed = path.join(directory, "jolli-login-checkpoint-confirmed.db")
      const stale = new Date(Date.now() - 20 * 60_000)
      yield* Effect.promise(async () => {
        await writeFile(recent, "")
        await writeFile(checkpoint, "")
        await writeFile(shown, "")
        await link(shown, confirmed)
        await utimes(old, stale, stale)
        await utimes(checkpoint, stale, stale)
        await utimes(shown, stale, stale)
      })
      yield* TestClock.adjust("3 minutes")
      const latest = (yield* fixture.policy.preflight()).backupPath
      if (!latest) return yield* Effect.die("Missing backup")
      expect((yield* Effect.promise(() => readdir(directory))).toSorted()).toEqual(
        [latest, recent, checkpoint, shown, confirmed].map((file) => path.basename(file)).toSorted(),
      )
    }),
  ),
)

it.effect("a confirmed backup keeps a checkpoint name that cleanup never removes", () =>
  withDatabase((fixture) =>
    Effect.gen(function* () {
      yield* legacy(fixture)
      const preflight = yield* fixture.policy.preflight()
      if (!preflight.backupPath || !preflight.challenge) return yield* Effect.die("Missing challenge")
      expect(yield* fixture.policy.preflight(preflight.challenge)).toEqual({ status: "ready" })
      const checkpoint = path.join(
        path.dirname(preflight.backupPath),
        path.basename(preflight.backupPath).replace("jolli-before-login-", "jolli-login-checkpoint-"),
      )
      expect(existsSync(checkpoint)).toBe(true)
      expect(existsSync(preflight.backupPath)).toBe(true)
    }),
  ),
)

it.live("a usable takeover starts sign-in without waiting for another connection's write lock", () =>
  withDatabase(
    (fixture) =>
      Effect.gen(function* () {
        yield* login(fixture)
        const { Database } = yield* Effect.promise(() => import("bun:sqlite"))
        using external = new Database(path.join(fixture.global.data, "source.db"))
        external.exec("BEGIN IMMEDIATE")
        yield* fixture.policy.initialize.pipe(Effect.timeout("2 seconds"))
        external.exec("ROLLBACK")
      }),
    true,
  ),
)

it.live("a new database initializes on login and empty sign-outs persist fresh generations", () =>
  withDatabase((fixture) =>
    Effect.gen(function* () {
      expect(yield* fixture.database.db.transaction(fixture.policy.readable)).toBe(false)
      expect(yield* fixture.policy.preflight()).toEqual({ status: "ready" })
      const initial = yield* fixture.database.db.transaction(JolliCredentialMirror.readSnapshot)
      expect(initial.readable).toBe(true)
      expect(initial.credential).toBeUndefined()
      yield* fixture.database.db.transaction(fixture.policy.logout)
      const signedOut = yield* fixture.database.db.transaction(JolliCredentialMirror.readSnapshot)
      yield* fixture.database.db.transaction(fixture.policy.logout)
      const again = yield* fixture.database.db.transaction(JolliCredentialMirror.readSnapshot)
      expect(initial.generation).not.toBe(signedOut.generation)
      expect(again.generation).not.toBe(signedOut.generation)
      expect(yield* fixture.database.db.transaction(fixture.policy.check)).toBe(true)
    }),
  ),
)

it.live("login start initializes only a new database and leaves old data for confirmed preflight", () =>
  withDatabase((fixture) =>
    Effect.gen(function* () {
      yield* fixture.policy.initialize
      expect(yield* fixture.database.db.transaction(fixture.policy.readable)).toBe(true)
      yield* fixture.database.db.transaction((tx) => fixture.policy.begin(tx, "fresh"))
    }),
  ).pipe(
    Effect.andThen(
      withDatabase((fixture) =>
        Effect.gen(function* () {
          yield* legacy(fixture)
          const before = yield* fixture.database.db.transaction(JolliCredentialMirror.read)
          yield* fixture.policy.initialize
          expect(yield* fixture.database.db.transaction(JolliCredentialMirror.read)).toEqual(before)
          expect(existsSync(path.join(fixture.global.data, "backups"))).toBe(false)
          const error = yield* fixture.database.db
            .transaction((tx) => fixture.policy.begin(tx, "legacy"))
            .pipe(Effect.flip)
          expect(error).toBeInstanceOf(CredentialPolicy.MigrationRequiredError)
        }),
      ),
    ),
  ),
)

it.live("old data requires confirmation, backs up committed WAL, and preserves the imported cache identity", () =>
  withDatabase(
    (fixture) =>
      Effect.gen(function* () {
        yield* fixture.database.db.run("PRAGMA wal_autocheckpoint = 0")
        yield* legacy(fixture)
        yield* fixture.database.db
          .insert(JolliGroupChatCacheTable)
          .values({
            account_id: "old-cache-key",
            chat_id: "chat",
            course_id: "course",
            payload: "{}",
            validated_at: 10,
            accessed_at: 10,
            confirmed: true,
            truncated: false,
          })
          .run()
        expect(yield* fixture.database.db.transaction(fixture.policy.check)).toBe(false)
        const preflight = yield* fixture.policy.preflight()
        expect(preflight.status).toBe("confirmation-required")
        expect(preflight.challenge).toBeDefined()
        expect(preflight.backupPath).toBeDefined()
        expect(yield* fixture.database.db.select().from(CredentialTable).all()).toEqual([])
        if (!preflight.backupPath || !preflight.challenge) return yield* Effect.die("Missing challenge")
        const { Database } = yield* Effect.promise(() => import("bun:sqlite"))
        const backupPath = preflight.backupPath
        const backup = yield* Effect.acquireRelease(
          Effect.sync(() => new Database(backupPath, { readonly: true })),
          (connection) => Effect.sync(() => connection.close()),
        )
        expect(backup.query("SELECT access_token FROM jolli_credential").get()).toEqual({ access_token: "old-access" })
        expect(yield* fixture.policy.preflight(preflight.challenge)).toEqual({ status: "ready" })
        const imported = yield* fixture.database.db.transaction(JolliCredentialMirror.readSnapshot)
        expect(imported.credential?.value.type).toBe("oauth")
        expect(JolliCredentialIdentity.metadata(imported.credential?.value)?.cacheIdentity).toBe("old-cache-key")
        expect(yield* fixture.database.db.select().from(JolliGroupChatCacheTable).all()).toHaveLength(1)
        expect(yield* fixture.policy.preflight()).toEqual({ status: "ready" })
      }),
    true,
  ),
)

it.live("a confirmation cannot import a legacy snapshot that changed after backup", () =>
  withDatabase((fixture) =>
    Effect.gen(function* () {
      yield* legacy(fixture)
      const preflight = yield* fixture.policy.preflight()
      yield* fixture.database.db.update(JolliCredentialTable).set({ access_token: "new-external-access" }).run()
      const result = yield* fixture.policy.preflight(preflight.challenge).pipe(Effect.result)
      expect(result._tag).toBe("Failure")
      expect(yield* fixture.database.db.select().from(CredentialTable).all()).toEqual([])
      expect((yield* fixture.database.db.select().from(JolliCredentialTable).get())?.access_token).toBe(
        "new-external-access",
      )
    }),
  ),
)

it.effect("a confirmation expires after five minutes without importing the old account", () =>
  withDatabase((fixture) =>
    Effect.gen(function* () {
      yield* legacy(fixture)
      const preflight = yield* fixture.policy.preflight()
      expect(preflight.status).toBe("confirmation-required")
      if (!preflight.challenge) return yield* Effect.die("Expected confirmation challenge")
      yield* TestClock.adjust("5 minutes")
      const failure = yield* fixture.policy.preflight(preflight.challenge).pipe(Effect.flip)
      expect(failure).toBeInstanceOf(Error)
      expect(String(failure)).toContain("expired")
      expect(yield* fixture.database.db.select().from(CredentialTable).all()).toEqual([])
      expect((yield* fixture.database.db.select().from(JolliCredentialTable).get())?.access_token).toBe("old-access")
      const retry = yield* fixture.policy.preflight()
      expect(retry.status).toBe("confirmation-required")
      expect(retry.challenge).not.toBe(preflight.challenge)
    }),
  ),
)

it.live("an empty legacy pointer never imports an orphan account", () =>
  withDatabase((fixture) =>
    Effect.gen(function* () {
      yield* legacy(fixture)
      yield* fixture.database.db.update(JolliCredentialStateTable).set({ active_credential_id: null }).run()
      const preflight = yield* fixture.policy.preflight()
      yield* fixture.policy.preflight(preflight.challenge)
      expect((yield* fixture.database.db.transaction(JolliCredentialMirror.readSnapshot)).credential).toBeUndefined()
      // The orphan stays unselected in the mirror for an older client.
      expect((yield* fixture.database.db.select().from(JolliCredentialTable).all()).map((row) => row.id)).toEqual([
        "old-student",
      ])
      expect(yield* fixture.database.db.select().from(JolliCredentialStateTable).all()).toEqual([
        { id: 1, active_credential_id: null },
      ])
    }),
  ),
)

it.live("sign-in, switch and sign-out replace only the managed account and keep other legacy accounts", () =>
  withDatabase((fixture) =>
    Effect.gen(function* () {
      yield* legacy(fixture)
      yield* fixture.database.db
        .insert(JolliCredentialTable)
        .values({
          id: "other-student",
          subject: "other-student",
          email: "other@example.invalid",
          base_url: "https://school.jolli.ai",
          access_token: "other-access",
          refresh_token: "other-refresh",
          token_expiry: 5000,
          cache_key: "other-cache-key",
          time_created: 30,
          time_updated: 40,
        })
        .run()
      const ids = () =>
        fixture.database.db
          .select({ id: JolliCredentialTable.id })
          .from(JolliCredentialTable)
          .orderBy(JolliCredentialTable.id)
          .all()
          .pipe(Effect.map((rows) => rows.map((row) => row.id)))
      const preflight = yield* fixture.policy.preflight()
      yield* fixture.policy.preflight(preflight.challenge)
      expect(yield* ids()).toEqual(["old-student", "other-student"])
      yield* login(fixture, value("student-b"))
      expect(yield* ids()).toEqual(["other-student", "student-b"])
      yield* fixture.database.db.transaction(fixture.policy.logout)
      expect(yield* ids()).toEqual(["other-student"])
      expect((yield* fixture.database.db.select().from(JolliCredentialTable).get())?.access_token).toBe("other-access")
      expect(yield* fixture.database.db.transaction(fixture.policy.check)).toBe(true)
    }),
  ),
)

it.live("cached legacy files require confirmation even without a credential row", () =>
  withDatabase((fixture) =>
    Effect.gen(function* () {
      yield* Effect.promise(async () => {
        await mkdir(fixture.global.cache, { recursive: true })
        await writeFile(path.join(fixture.global.cache, "jolli-catalog-old.json"), "{}")
      })
      const preflight = yield* fixture.policy.preflight()
      expect(preflight.status).toBe("confirmation-required")
      yield* fixture.policy.preflight(preflight.challenge)
      expect((yield* fixture.database.db.transaction(JolliCredentialMirror.readSnapshot)).credential).toBeUndefined()
    }),
  ),
)

// Root reads any directory, so the refusal cannot be staged there.
;(process.getuid?.() === 0 ? it.live.skip : it.live)(
  "an unreadable cache directory blocks only the takeover, not a store that already completed it",
  () =>
    withDatabase((fixture) =>
      Effect.gen(function* () {
        yield* Effect.acquireRelease(
          Effect.promise(async () => {
            await mkdir(fixture.global.cache, { recursive: true })
            await chmod(fixture.global.cache, 0o000)
          }),
          () => Effect.promise(() => chmod(fixture.global.cache, 0o700)),
        )
        yield* fixture.policy.preflight().pipe(Effect.flip)
        yield* Effect.promise(() => chmod(fixture.global.cache, 0o700))
        yield* login(fixture)
        yield* Effect.promise(() => chmod(fixture.global.cache, 0o000))
        expect((yield* fixture.policy.preflight()).status).toBe("ready")
        yield* fixture.policy.initialize
      }),
    ),
)

it.live("a placeholder null pointer initializes without asking for confirmation", () =>
  withDatabase((fixture) =>
    Effect.gen(function* () {
      yield* fixture.database.db.insert(JolliCredentialStateTable).values({ id: 1, active_credential_id: null }).run()
      expect(yield* fixture.policy.preflight()).toEqual({ status: "ready" })
    }),
  ),
)

it.live("mirror divergence invalidates once, preserves the external mirror, and does not reimport it", () =>
  withDatabase((fixture) =>
    Effect.gen(function* () {
      yield* login(fixture)
      const before = yield* fixture.database.db.transaction(JolliCredentialMirror.readSnapshot)
      yield* fixture.database.db.update(JolliCredentialTable).set({ access_token: "external-access" }).run()
      expect(yield* fixture.database.db.transaction(fixture.policy.readable)).toBe(false)
      expect(yield* fixture.database.db.transaction(fixture.policy.check)).toBe(false)
      const invalidated = yield* fixture.database.db.transaction(JolliCredentialMirror.readSnapshot)
      expect(invalidated.generation).not.toBe(before.generation)
      expect(invalidated.credential).toBeUndefined()
      expect((yield* fixture.database.db.select().from(JolliCredentialTable).get())?.access_token).toBe(
        "external-access",
      )
      expect(yield* fixture.database.db.transaction(fixture.policy.check)).toBe(true)
      expect((yield* fixture.database.db.transaction(JolliCredentialMirror.readSnapshot)).generation).toBe(
        invalidated.generation,
      )
      yield* fixture.policy.preflight()
      expect((yield* fixture.database.db.transaction(JolliCredentialMirror.readSnapshot)).credential).toBeUndefined()
    }),
  ),
)

it.live("the newest OAuth attempt wins and logout prevents a delayed attempt from signing in", () =>
  withDatabase((fixture) =>
    Effect.gen(function* () {
      yield* fixture.policy.preflight()
      const older = yield* fixture.database.db.transaction((tx) => fixture.policy.begin(tx, "older"))
      const newer = yield* fixture.database.db.transaction((tx) => fixture.policy.begin(tx, "newer"))
      expect(
        yield* fixture.database.db.transaction((tx) => fixture.policy.oauth(tx, { ticket: older, value: value() })),
      ).toBeUndefined()
      yield* fixture.database.db.transaction(fixture.policy.logout)
      expect(
        yield* fixture.database.db.transaction((tx) => fixture.policy.oauth(tx, { ticket: newer, value: value() })),
      ).toBeUndefined()
      expect(yield* fixture.database.db.select().from(CredentialTable).all()).toEqual([])
    }),
  ),
)

it.live("a normal refresh preserves cache and generation and leaves a pending OAuth attempt eligible", () =>
  withDatabase((fixture) =>
    Effect.gen(function* () {
      const current = yield* login(fixture)
      const before = yield* fixture.database.db.transaction(JolliCredentialMirror.readSnapshot)
      const ticket = yield* fixture.database.db.transaction((tx) => fixture.policy.begin(tx, "pending-login"))
      if (current.value.type !== "oauth") return yield* Effect.die("Expected OAuth")
      const rotated = { ...current.value, access: "rotated-access", refresh: "rotated-refresh" }
      const refreshed = yield* fixture.database.db.transaction((tx) =>
        fixture.policy.refresh(tx, {
          current,
          value: rotated,
        }),
      )
      const after = yield* fixture.database.db.transaction(JolliCredentialMirror.readSnapshot)
      expect(after.generation).toBe(before.generation)
      expect(JolliCredentialIdentity.metadata(refreshed)?.cacheIdentity).toBe(
        JolliCredentialIdentity.metadata(current.value)?.cacheIdentity,
      )
      expect((yield* fixture.database.db.select().from(JolliCredentialTable).get())?.access_token).toBe(
        "rotated-access",
      )
      const signedIn = yield* fixture.database.db.transaction((tx) =>
        fixture.policy.oauth(tx, { ticket, value: value() }),
      )
      expect(signedIn).toBeDefined()
      expect(JolliCredentialIdentity.metadata(signedIn?.value)?.cacheIdentity).toBe(
        JolliCredentialIdentity.metadata(current.value)?.cacheIdentity,
      )
    }),
  ),
)

it.live("stale refreshes cannot overwrite a new token or a switched account", () =>
  withDatabase((fixture) =>
    Effect.gen(function* () {
      const current = yield* login(fixture)
      if (current.value.type !== "oauth") return yield* Effect.die("Expected OAuth")
      const next = { ...current.value, access: "first-rotation", refresh: "first-refresh" }
      const outdated = { ...current.value, access: "stale-rotation" }
      yield* fixture.database.db.transaction((tx) => fixture.policy.refresh(tx, { current, value: next }))
      const stale = yield* fixture.database.db.transaction((tx) =>
        fixture.policy.refresh(tx, {
          current,
          value: outdated,
        }),
      )
      expect(stale?.access).toBe("first-rotation")
      yield* login(fixture, value("student-b"))
      expect(
        yield* fixture.database.db.transaction((tx) => fixture.policy.refresh(tx, { current, value: next })),
      ).toBeUndefined()
      expect(
        (yield* fixture.database.db.transaction(JolliCredentialMirror.readSnapshot)).credential?.value,
      ).toMatchObject({ access: "access-student-b" })
    }),
  ),
)

it.live("switches and subjectless sign-ins receive different cache identities", () =>
  withDatabase((fixture) =>
    Effect.gen(function* () {
      const first = yield* login(fixture)
      const tenant = yield* login(fixture, value("student-a", "https://another.jolli.ai"))
      expect(JolliCredentialIdentity.metadata(first.value)?.cacheIdentity).not.toBe(
        JolliCredentialIdentity.metadata(tenant.value)?.cacheIdentity,
      )
      const subjectless = JolliCredentialIdentity.fromExchange(
        { token: "anonymous", baseUrl: "https://school.jolli.ai" },
        "https://auth.jolli.ai",
        1000,
      )
      const anonymous = yield* login(fixture, subjectless)
      const again = yield* login(fixture, subjectless)
      expect(JolliCredentialIdentity.metadata(anonymous.value)?.cacheIdentity).not.toBe(
        JolliCredentialIdentity.metadata(again.value)?.cacheIdentity,
      )
      expect(yield* fixture.database.db.select().from(CredentialTable).all()).toHaveLength(1)
    }),
  ),
)

it.live("an incomplete marker blocks reads and explicit login repairs it without reviving the old account", () =>
  withDatabase(
    (fixture) =>
      Effect.gen(function* () {
        yield* login(fixture)
        yield* fixture.database.db.delete(KVTable).where(eq(KVTable.key, JolliCredentialMirror.MIRROR_KEY)).run()
        expect(yield* fixture.database.db.transaction(fixture.policy.readable)).toBe(false)
        expect(yield* fixture.database.db.transaction(fixture.policy.check)).toBe(false)
        const preflight = yield* fixture.policy.preflight()
        expect(preflight.status).toBe("confirmation-required")
        if (!preflight.challenge) return yield* Effect.die("Expected confirmation")
        yield* fixture.policy.preflight(preflight.challenge)
        expect((yield* fixture.database.db.transaction(JolliCredentialMirror.readSnapshot)).credential).toBeUndefined()
        expect(yield* fixture.database.db.transaction(fixture.policy.readable)).toBe(true)
      }),
    true,
  ),
)

it.live("a failed mirror write rolls back the native account and both keys", () =>
  withDatabase((fixture) =>
    Effect.gen(function* () {
      const current = yield* login(fixture)
      const ticket = yield* fixture.database.db.transaction((tx) => fixture.policy.begin(tx, "switch"))
      const before = yield* fixture.database.db.transaction(JolliCredentialMirror.read)
      yield* fixture.database.db.run(
        sql`CREATE TRIGGER reject_mirror BEFORE INSERT ON kv WHEN NEW.key = 'jolli.credential.mirror.v1' BEGIN SELECT RAISE(ABORT, 'fixture failure'); END`,
      )
      const failed = yield* fixture.database.db
        .transaction((tx) => fixture.policy.oauth(tx, { ticket, value: value("student-b") }))
        .pipe(Effect.exit)
      expect(failed._tag).toBe("Failure")
      const after = yield* fixture.database.db.transaction(JolliCredentialMirror.read)
      expect(after.credential?.id).toBe(current.id)
      expect(after.hash).toBe(before.hash)
      expect(after.takeover).toEqual(before.takeover)
    }),
  ),
)

it.live("a rejected refresh cannot log out a newer account", () =>
  withDatabase((fixture) =>
    Effect.gen(function* () {
      const current = yield* login(fixture)
      const before = yield* fixture.database.db.transaction(JolliCredentialMirror.readSnapshot)
      if (current.value.type !== "oauth" || !before.generation) return yield* Effect.die("Expected OAuth")
      const expected = {
        generation: before.generation,
        credentialID: current.id,
        access: current.value.access,
        refresh: current.value.refresh,
      }
      yield* login(fixture, value("student-b"))
      expect(yield* fixture.database.db.transaction((tx) => JolliCredentialPolicy.invalidate(tx, expected))).toBe(false)
      const active = yield* fixture.database.db.transaction(JolliCredentialMirror.readSnapshot)
      if (active.credential?.value.type !== "oauth" || !active.generation)
        return yield* Effect.die("Expected active account")
      const rejected = {
        generation: active.generation,
        credentialID: active.credential.id,
        access: active.credential.value.access,
        refresh: active.credential.value.refresh,
      }
      expect(yield* fixture.database.db.transaction((tx) => JolliCredentialPolicy.invalidate(tx, rejected))).toBe(true)
      expect((yield* fixture.database.db.transaction(JolliCredentialMirror.readSnapshot)).credential).toBeUndefined()
    }),
  ),
)

it.live("an already valid native account takes precedence over legacy data during first initialization", () =>
  withDatabase((fixture) =>
    Effect.gen(function* () {
      yield* legacy(fixture)
      const id = Credential.ID.create()
      yield* fixture.database.db
        .insert(CredentialTable)
        .values({
          id,
          integration_id: JolliCredentialIdentity.integrationID,
          label: "Native",
          value: value(),
          active: true,
        })
        .run()
      const preflight = yield* fixture.policy.preflight()
      yield* fixture.policy.preflight(preflight.challenge)
      const active = yield* fixture.database.db.transaction(JolliCredentialMirror.readSnapshot)
      expect(active.credential?.id).toBe(id)
      expect(active.credential?.value).toMatchObject({ access: "access-student-a" })
      // The adopted native account becomes the active mirror row; the differing legacy active account stays.
      expect(yield* legacyIDs(fixture)).toEqual(["old-student", "student-a"])
      expect(yield* fixture.database.db.select().from(JolliCredentialStateTable).all()).toEqual([
        { id: 1, active_credential_id: "student-a" },
      ])
    }),
  ),
)

it.live("a visible legacy refresh lock refuses initial preflight and confirmation", () =>
  withDatabase((fixture) =>
    Effect.gen(function* () {
      yield* legacy(fixture)
      const preflight = yield* fixture.policy.preflight()
      yield* Effect.acquireRelease(
        Effect.promise(() =>
          Flock.acquire("jolli-refresh:old-student", { dir: path.join(fixture.global.state, "locks") }),
        ),
        (lease) => Effect.promise(() => lease.release()),
      )
      expect((yield* fixture.policy.preflight().pipe(Effect.result))._tag).toBe("Failure")
      expect((yield* fixture.policy.preflight(preflight.challenge).pipe(Effect.result))._tag).toBe("Failure")
      expect(yield* fixture.database.db.select().from(CredentialTable).all()).toEqual([])
    }),
  ),
)

it.live("a live old process also blocks initialized and incomplete stores without changing their native identity", () =>
  withDatabase((fixture) =>
    Effect.gen(function* () {
      yield* Effect.forEach([false, true], (incomplete) =>
        Effect.gen(function* () {
          const current = yield* login(fixture)
          if (incomplete)
            yield* fixture.database.db.delete(KVTable).where(eq(KVTable.key, JolliCredentialMirror.MIRROR_KEY)).run()
          yield* Effect.acquireUseRelease(
            Effect.promise(() =>
              Flock.acquire("jolli-refresh:student-a", { dir: path.join(fixture.global.state, "locks") }),
            ),
            () =>
              Effect.gen(function* () {
                expect(
                  (yield* JolliCredentialMigration.assertInactive(fixture.database, fixture.global).pipe(Effect.result))
                    ._tag,
                ).toBe("Failure")
                expect((yield* fixture.policy.preflight().pipe(Effect.result))._tag).toBe("Failure")
                expect((yield* fixture.database.db.select().from(CredentialTable).get())?.id).toBe(current.id)
              }),
            (lease) => Effect.promise(() => lease.release()),
          )
        }),
      )
    }),
  ),
)

it.live("legacy nullable lifetimes preserve long-lived tokens and estimate renewable ones", () =>
  withDatabase((fixture) =>
    Effect.gen(function* () {
      yield* legacy(fixture)
      const row = yield* fixture.database.db.select().from(JolliCredentialTable).get()
      if (!row) return yield* Effect.die("Expected legacy row")
      expect(
        JolliCredentialIdentity.fromLegacy(
          { ...row, refresh_token: null, token_expiry: null },
          "https://auth.jolli.ai",
          1000,
        ),
      ).toMatchObject({ refresh: "", expires: 0 })
      expect(
        JolliCredentialIdentity.fromLegacy({ ...row, token_expiry: null }, "https://auth.jolli.ai", 1000),
      ).toMatchObject({ refresh: "old-refresh", expires: 3_601_000 })
      expect(JolliCredentialIdentity.fromLegacy(row, "https://auth.jolli.ai", 1000).expires).toBe(5000)
    }),
  ),
)

it.live("a dirty native store clears all Jolli accounts and never selects a fallback", () =>
  withDatabase((fixture) =>
    Effect.gen(function* () {
      yield* login(fixture)
      const otherID = Credential.ID.create()
      yield* fixture.database.db
        .insert(CredentialTable)
        .values([
          {
            id: Credential.ID.create(),
            integration_id: JolliCredentialIdentity.integrationID,
            label: "second",
            value: value("student-b"),
          },
          {
            id: otherID,
            integration_id: Integration.ID.make("other"),
            label: "other",
            value: { type: "key", key: "unrelated" },
          },
        ])
        .run()
      expect(yield* fixture.database.db.transaction(fixture.policy.readable)).toBe(false)
      expect(yield* fixture.database.db.transaction(fixture.policy.check)).toBe(false)
      expect((yield* fixture.database.db.select().from(CredentialTable).all()).map((row) => row.id)).toEqual([otherID])
      expect(yield* fixture.database.db.select().from(JolliCredentialTable).all()).toEqual([])
      expect(
        (yield* fixture.database.db.select().from(JolliCredentialStateTable).get())?.active_credential_id,
      ).toBeNull()
    }),
  ),
)

for (const status of ["missing", "invalid"] as const) {
  it.live(`duplicate native credentials preserve legacy data before takeover (${status})`, () =>
    withDatabase(
      (fixture) =>
        Effect.gen(function* () {
          yield* legacy(fixture)
          yield* fixture.database.db
            .insert(JolliGroupChatCacheTable)
            .values({
              account_id: "old-cache-key",
              chat_id: "chat",
              course_id: "course",
              payload: "{}",
              validated_at: 10,
              accessed_at: 10,
              confirmed: true,
              truncated: false,
            })
            .run()
          yield* fixture.database.db
            .insert(CredentialTable)
            .values(
              ["student-a", "student-b"].map((subject) => ({
                id: Credential.ID.create(),
                integration_id: JolliCredentialIdentity.integrationID,
                label: subject,
                value: value(subject),
              })),
            )
            .run()
          if (status === "invalid")
            yield* fixture.database.db
              .insert(KVTable)
              .values({ key: JolliCredentialMirror.TAKEOVER_KEY, value: { version: 99 } })
              .run()
          expect(yield* fixture.database.db.transaction(fixture.policy.check)).toBe(false)
          expect(yield* fixture.database.db.select().from(CredentialTable).all()).toHaveLength(2)
          const preflight = yield* fixture.policy.preflight()
          expect(yield* fixture.database.db.select().from(JolliCredentialTable).all()).toHaveLength(1)
          expect(yield* fixture.database.db.select().from(JolliGroupChatCacheTable).all()).toHaveLength(1)
          expect(preflight.status).toBe("confirmation-required")
          expect(yield* fixture.database.db.select().from(CredentialTable).all()).toHaveLength(2)
          if (!preflight.challenge || !preflight.backupPath) return yield* Effect.die("Expected backup confirmation")
          const { Database } = yield* Effect.promise(() => import("bun:sqlite"))
          using backup = new Database(preflight.backupPath, { readonly: true })
          expect(backup.query("SELECT count(*) AS count FROM credential").get()).toEqual({ count: 2 })
          expect(backup.query("SELECT count(*) AS count FROM jolli_credential").get()).toEqual({ count: 1 })
          yield* fixture.policy.preflight(preflight.challenge)
          const imported = yield* fixture.database.db.transaction(JolliCredentialMirror.readSnapshot)
          if (status === "invalid") expect(imported.credential).toBeUndefined()
          else expect(imported.credential?.value).toMatchObject({ access: "old-access" })
          expect(yield* fixture.database.db.select().from(JolliGroupChatCacheTable).all()).toHaveLength(1)
        }),
      true,
    ),
  )
}

it.live("all legacy credential fields and inactive rows participate in divergence checks", () =>
  withDatabase((fixture) =>
    Effect.gen(function* () {
      const changes: Partial<typeof JolliCredentialTable.$inferInsert>[] = [
        { subject: "changed" },
        { email: null },
        { base_url: null },
        { access_token: "changed" },
        { refresh_token: null },
        { token_expiry: null },
        { cache_key: "changed" },
        { time_created: 100 },
        { time_updated: 100 },
      ]
      yield* Effect.forEach(changes, (change) =>
        Effect.gen(function* () {
          yield* login(fixture)
          yield* fixture.database.db.update(JolliCredentialTable).set(change).run()
          expect(yield* fixture.database.db.transaction(fixture.policy.check)).toBe(false)
          expect(
            (yield* fixture.database.db.transaction(JolliCredentialMirror.readSnapshot)).credential,
          ).toBeUndefined()
        }),
      )
      yield* login(fixture)
      yield* fixture.database.db
        .insert(JolliCredentialTable)
        .values({
          id: "inactive",
          subject: "inactive",
          access_token: "inactive-access",
          cache_key: "inactive-cache",
        })
        .run()
      expect(yield* fixture.database.db.transaction(fixture.policy.check)).toBe(false)
      expect(yield* fixture.database.db.select().from(JolliCredentialTable).all()).toHaveLength(2)
    }),
  ),
)

it.live("independent database connections observe normal refreshes and account changes", () =>
  withDatabase(
    (fixture) =>
      Effect.gen(function* () {
        const current = yield* login(fixture)
        const ticket = yield* fixture.database.db.transaction((tx) => fixture.policy.begin(tx, "waiting"))
        if (current.value.type !== "oauth") return yield* Effect.die("Expected OAuth")
        const rotated = { ...current.value, access: "other-process-rotation", refresh: "other-process-refresh" }
        yield* Effect.gen(function* () {
          const other = yield* Database.Service
          const policy = JolliCredentialPolicy.make(other, fixture.global)
          yield* other.db.transaction((tx) => policy.refresh(tx, { current, value: rotated }))
          expect(yield* fixture.database.db.transaction(fixture.policy.check)).toBe(true)
          expect(
            yield* fixture.database.db.transaction((tx) => fixture.policy.oauth(tx, { ticket, value: value() })),
          ).toBeDefined()
          yield* login({ ...fixture, database: other, policy }, value("student-b"))
          expect(
            (yield* fixture.database.db.transaction(JolliCredentialMirror.readSnapshot)).credential?.value,
          ).toMatchObject({ access: "access-student-b" })
          expect(
            yield* fixture.database.db.transaction((tx) => fixture.policy.refresh(tx, { current, value: rotated })),
          ).toBeUndefined()
        }).pipe(
          Effect.provide(Database.layer({ path: path.join(fixture.global.data, "source.db") })),
          Effect.provideService(Global.Service, fixture.global),
        )
      }),
    true,
  ),
)

it.live("an account an older client selected after rollback survives the next sign-in", () =>
  withDatabase((fixture) =>
    Effect.gen(function* () {
      yield* login(fixture, value("student-x"))
      yield* rollbackSelects(fixture, "student-y")
      expect(yield* fixture.database.db.transaction(fixture.policy.check)).toBe(false)
      yield* login(fixture, value("student-z"))
      // X left this host's management when the divergence invalidated it, so it stays a legacy account.
      expect(yield* legacyIDs(fixture)).toEqual(["student-x", "student-y", "student-z"])
    }),
  ),
)

it.live("sign-out after rollback removes the signed-out account, not the one the older client selected", () =>
  withDatabase((fixture) =>
    Effect.gen(function* () {
      yield* login(fixture, value("student-x"))
      yield* rollbackSelects(fixture, "student-y")
      yield* fixture.database.db.transaction(fixture.policy.logout)
      expect(yield* legacyIDs(fixture)).toEqual(["student-y"])
    }),
  ),
)

const activityOf = (fixture: Fixture, account: string) =>
  Effect.gen(function* () {
    return {
      events: (yield* fixture.database.db
        .select({ execution: JolliToolActivityEventTable.execution_id })
        .from(JolliToolActivityEventTable)
        .where(eq(JolliToolActivityEventTable.account, account))
        .all()).map((row) => row.execution),
      scopes: yield* fixture.database.db
        .select()
        .from(JolliToolActivityScopeTable)
        .where(eq(JolliToolActivityScopeTable.account, account))
        .all(),
    }
  })

/** A student reporting in two scopes, one of them with the notice acknowledged, and one event waiting. */
const reporting = (fixture: Fixture, account: string) =>
  fixture.database.db.transaction((tx) =>
    Effect.gen(function* () {
      yield* tx
        .insert(JolliToolActivityScopeTable)
        .values([
          { account, scope: "acme:cs", enabled: true, since: "s1", confirmed_at: 1_000, notice_version: 1, dropped: 2 },
          { account, scope: "", enabled: true, since: "s1", confirmed_at: 1_000 },
        ])
        .run()
      yield* tx
        .insert(JolliToolActivityEventTable)
        .values({
          account,
          scope: "acme:cs",
          session_id: "ses_1",
          execution_id: `exec-${account.slice(0, 8)}`,
          since: "s1",
          ended_at: 1_000,
          bytes: 2,
          payload: "{}",
        })
        .run()
    }),
  )

it.live("an explicit sign-out clears that account's activity queue and settings but keeps the notice it saw", () =>
  withDatabase((fixture) =>
    Effect.gen(function* () {
      const record = yield* login(fixture)
      const account = JolliToolActivityQueue.accountKey(JolliCredentialIdentity.metadata(record.value)!)
      yield* reporting(fixture, account)
      yield* reporting(fixture, "someone-else")
      yield* fixture.database.db.transaction(fixture.policy.logout)
      expect(yield* activityOf(fixture, account)).toEqual({
        events: [],
        scopes: [
          {
            account,
            scope: "acme:cs",
            enabled: false,
            since: null,
            confirmed_at: null,
            notice_version: 1,
            dropped: 0,
            dropped_claimed: 0,
            dropped_claimed_until: 0,
          },
        ],
      })
      expect((yield* activityOf(fixture, "someone-else")).events).toHaveLength(1)
    }),
  ),
)

it.live("a refused or expired credential signs out without clearing the activity queue", () =>
  withDatabase((fixture) =>
    Effect.gen(function* () {
      const record = yield* login(fixture)
      const account = JolliToolActivityQueue.accountKey(JolliCredentialIdentity.metadata(record.value)!)
      yield* reporting(fixture, account)
      const before = yield* activityOf(fixture, account)
      const snapshot = yield* fixture.database.db.transaction(JolliCredentialMirror.readSnapshot)
      const oauth = record.value
      if (oauth.type !== "oauth") return yield* Effect.die(new Error("Expected an OAuth credential"))
      expect(
        yield* fixture.database.db.transaction((tx) =>
          JolliCredentialPolicy.invalidate(tx, {
            generation: snapshot.generation!,
            credentialID: record.id,
            access: oauth.access,
            refresh: oauth.refresh,
          }),
        ),
      ).toBe(true)
      expect((yield* fixture.database.db.transaction(JolliCredentialMirror.readSnapshot)).credential).toBeUndefined()
      expect(yield* activityOf(fixture, account)).toEqual(before)
    }),
  ),
)
