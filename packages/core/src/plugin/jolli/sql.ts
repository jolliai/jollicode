import type { RevertAnchor } from "@opencode/jolli/reverted-from"
import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { Timestamps } from "../../database/schema.sql.js"
import { type InstructionBlobTable, type SessionMessageTable, SessionTable } from "../../session/sql.js"

/**
 * THE SIGNED-IN STUDENT'S JOLLI CREDENTIAL, IN THE DATABASE BOTH SURFACES ALREADY SHARE.
 *
 * ⚠ ONE STORE, BECAUSE TWO WAS THE BUG. The CLI kept this in `auth.json` and the desktop kept it
 * encrypted in the OS keychain, so signing in on one surface left the other signed out.
 * `Global.Path.data` is machine-global and the desktop sidecar already reads and writes this same
 * file for sessions and messages; only the credential was missing.
 *
 * ⚠ SEPARATE COLUMNS, NOT ONE JSON VALUE. A refresh updates exactly the access/refresh/expiry
 * triple, and a JSON blob would make every rotation a read-modify-write that races the other
 * process and can resurrect a refresh token the server has already retired. The credential bridge
 * must update the three columns together.
 *
 * ⚠ KEYED BY IDENTITY RATHER THAN BEING A SINGLETON. One row is all today's product needs, but a
 * singleton `id` would have to be re-typed to add a second account later, and SQLite cannot change
 * a primary key in place. Keying by tenant instead would be wrong: two students on one machine at
 * the same tenant is exactly the case the catalogue cache key exists to keep apart.
 */
export const JolliCredentialTable = sqliteTable("jolli_credential", {
  /** The backend's subject when it reports one, else the literal `default`. */
  id: text().primaryKey(),
  /** The backend's user id. Null on a backend that predates it. */
  subject: text(),
  /** Display only. */
  email: text(),
  /** The student's tenant, e.g. `https://acme.jolli.ai`. Null when the backend reported none. */
  base_url: text(),
  access_token: text().notNull(),
  /**
   * Null means a legacy long-lived token with nothing to refresh with — which is also why a null
   * expiry by itself does not require renewal.
   */
  refresh_token: text(),
  /** Absolute epoch milliseconds. Null when the backend reported no expiry. */
  token_expiry: integer(),
  /**
   * THE CATALOGUE CACHE'S STABLE IDENTITY, MINTED ONCE AT INSERT.
   *
   * ⚠ IT EXISTS BECAUSE THE ACCESS TOKEN ROTATES AND THE CACHE FILENAME MUST NOT. The catalog cache
   * hashes this into the snapshot's filename so that two students on one machine never read each
   * other's courses; keying that on the token itself would orphan the file on every refresh and
   * drop the student into a cold three-request reload on the startup path.
   *
   * ⚠ A REFRESH AND A RE-SIGN-IN MUST NOT TOUCH IT. Re-minting it on conflict would leave an
   * unreadable-but-findable snapshot behind every time.
   */
  cache_key: text().notNull(),
  ...Timestamps,
})

/**
 * WHICH CREDENTIAL IS ACTIVE. A singleton row, mirroring `account_state`.
 *
 * It carries no weight while there is one credential, and it is what lets a second one arrive
 * without a table rebuild.
 */
export const JolliCredentialStateTable = sqliteTable("jolli_credential_state", {
  id: integer().primaryKey(),
  active_credential_id: text().references(() => JolliCredentialTable.id, { onDelete: "set null" }),
})

/** Bounded read copies live outside the local session and runner tables. */
export const JolliGroupChatCacheTable = sqliteTable(
  "jolli_group_chat_cache",
  {
    account_id: text().notNull(),
    chat_id: text().notNull(),
    course_id: text().notNull(),
    payload: text().notNull(),
    validated_at: integer().notNull(),
    accessed_at: integer().notNull(),
    confirmed: integer({ mode: "boolean" }).notNull(),
    truncated: integer({ mode: "boolean" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.account_id, table.chat_id] })],
)

/** Policy watermarks only. Input provenance belongs to the native Session admission tables. */
export const JolliSessionEgressTable = sqliteTable("jolli_session_egress", {
  session_id: text()
    .$type<typeof SessionTable.$inferSelect.id>()
    .primaryKey()
    .references(() => SessionTable.id, { onDelete: "cascade" }),
  first: integer().notNull(),
  seen: integer().notNull().default(0),
  closed: integer().notNull().default(0),
})

// Prepared before Step.Started, so the message may not exist until after the request leaves.
export const JolliSessionPromptTable = sqliteTable(
  "jolli_session_prompt",
  {
    session_id: text()
      .$type<typeof SessionTable.$inferSelect.id>()
      .notNull()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    message_id: text().$type<typeof SessionMessageTable.$inferSelect.id>().notNull(),
    attempt_id: text().notNull(),
    hash: text().$type<typeof InstructionBlobTable.$inferSelect.hash>().notNull(),
    confirmed: integer({ mode: "boolean" }).notNull().default(false),
    incomplete: integer({ mode: "boolean" }).notNull().default(false),
  },
  (table) => [
    primaryKey({ columns: [table.message_id, table.attempt_id, table.hash] }),
    index("jolli_session_prompt_session_message_idx").on(table.session_id, table.message_id, table.confirmed),
  ],
)

/** Texts are kept whole and judged by the rules of the step that checks them. */
export interface RevertedEvidence {
  readonly student: ReadonlyArray<string>
  readonly sources: ReadonlyArray<string>
  readonly prompts: ReadonlyArray<string>
  readonly media: boolean
}

/**
 * What each committed undo of a guarded course Session removed, as the outlet checks read it: a file that the model
 * wrote may still hold it. The model, the clients and search never see it, and it goes with the Session. An undo that
 * leaves the evidence incomplete adds nothing here and takes the Session off `JolliSessionTrackedTable` instead.
 */
export const JolliSessionRevertedTable = sqliteTable(
  "jolli_session_reverted",
  {
    id: text().primaryKey(),
    session_id: text()
      .$type<typeof SessionTable.$inferSelect.id>()
      .notNull()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    evidence: text({ mode: "json" }).$type<RevertedEvidence>().notNull(),
  },
  (table) => [index("jolli_session_reverted_session_idx").on(table.session_id)],
)

/**
 * Sessions whose evidence is all still there for the outlet checks, listed from their creation. One that is not listed
 * stays unchecked, so evidence that goes missing in a way nobody thought of refuses a call instead of allowing it. That
 * includes every Session from before this table, whose undone answers left no trace.
 *
 * Triggers take a Session off the list when one of its messages or child Sessions is deleted, whichever release of the
 * program does it. An undo that kept what it removed lists the Session again.
 */
export const JolliSessionTrackedTable = sqliteTable("jolli_session_tracked", {
  session_id: text()
    .$type<typeof SessionTable.$inferSelect.id>()
    .primaryKey()
    .references(() => SessionTable.id, { onDelete: "cascade" }),
})

/**
 * The undo a Session has staged, with the gateway anchors it would remove, computed while those messages still
 * exist. One per Session: staging again replaces it, and the commit or clear projection removes it.
 */
export const JolliRevertStagedTable = sqliteTable("jolli_revert_staged", {
  session_id: text()
    .$type<typeof SessionTable.$inferSelect.id>()
    .primaryKey()
    .references(() => SessionTable.id, { onDelete: "cascade" }),
  boundary: text().notNull(),
  anchors: text({ mode: "json" }).notNull().$type<ReadonlyArray<RevertAnchor>>(),
})

/**
 * Committed undos in commit order, projected from `session.revert.committed` with the durable event id as the
 * revision. A projection: replaying the same event cannot add a second marker, and settlement is recorded apart in
 * {@link JolliRevertAckTable} so a replay cannot resurrect a settled one. Settling deletes the marker; only one queued
 * again by a replay outlives its acknowledgement. A fork copies neither table.
 */
export const JolliRevertPendingTable = sqliteTable(
  "jolli_revert_pending",
  {
    session_id: text()
      .$type<typeof SessionTable.$inferSelect.id>()
      .notNull()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    revision: text().notNull(),
    seq: integer().notNull(),
    anchors: text({ mode: "json" }).notNull().$type<ReadonlyArray<RevertAnchor>>(),
  },
  (table) => [primaryKey({ columns: [table.session_id, table.revision] })],
)

/**
 * Revisions the gateway settled (applied or missing), written directly by the reply that carried them. Kept after the
 * settled marker is deleted, as the tombstone that keeps a replayed one settled.
 */
export const JolliRevertAckTable = sqliteTable(
  "jolli_revert_ack",
  {
    session_id: text()
      .$type<typeof SessionTable.$inferSelect.id>()
      .notNull()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    revision: text().notNull(),
  },
  (table) => [primaryKey({ columns: [table.session_id, table.revision] })],
)

/**
 * TOOL CALLS WAITING TO BE REPORTED TO THE SCHOOL, SPLIT BY ACCOUNT AND ORG SCOPE.
 *
 * ⚠ THE SAME TABLE A V1 CLIENT KEPT. v1 created it (`20261207171623_jolli_tool_activity`, then
 * `20261212033507_jolli_tool_activity_clock` for the clock columns) in this same database file, so upgrading takes it
 * over as it stands: its rows are a student's pending events, and its scope rows hold the notice they saw.
 *
 * ⚠ SEVERAL PROCESSES MAY FLUSH IT. `claimed_until` is how one keeps another from sending the same rows while its
 * request is out; a claim that is never released simply expires.
 */
export const JolliToolActivityEventTable = sqliteTable(
  "jolli_tool_activity_event",
  {
    id: integer().primaryKey({ autoIncrement: true }),
    /** The account key (`JolliToolActivityQueue.accountKey`) of the credential that captured it. */
    account: text().notNull(),
    /** `scopeKey` of the org, empty for none. */
    scope: text().notNull(),
    org_tenant: text(),
    org_slug: text(),
    session_id: text().notNull(),
    execution_id: text().notNull().unique(),
    /** The settings `since` the event was captured under. */
    since: text().notNull(),
    /** Epoch milliseconds. */
    ended_at: integer().notNull(),
    /** The UTF-8 length of `payload`, which the queue's size bound sums. */
    bytes: integer().notNull(),
    /** The event as JSON. */
    payload: text().notNull(),
    /** Epoch milliseconds until which a flush holds the row. */
    claimed_until: integer().notNull().default(0),
    /** The boot the event was captured in (`JolliToolActivityClock`); null when none could be read. */
    clock_boot: text(),
    /** The device's wall clock less its time since boot as the event was captured, epoch milliseconds. */
    clock_base: integer(),
  },
  (table) => [index("jolli_tool_activity_event_account_scope_idx").on(table.account, table.scope, table.id)],
)

/** What the gateway last said about reporting for one account and org scope, and what the queue had to drop. */
export const JolliToolActivityScopeTable = sqliteTable(
  "jolli_tool_activity_scope",
  {
    account: text().notNull(),
    scope: text().notNull(),
    enabled: integer({ mode: "boolean" }).notNull().default(false),
    since: text(),
    /** Epoch milliseconds when the request of the last applied settings answer was sent. */
    confirmed_at: integer(),
    /** The notice version the student was last shown. */
    notice_version: integer(),
    /** Events dropped and not yet reported as dropped. */
    dropped: integer().notNull().default(0),
    /** Drops an upload in flight is reporting: cleared once it lands, back in `dropped` if it does not. */
    dropped_claimed: integer().notNull().default(0),
    /** Epoch milliseconds when that upload's hold ends; after it, the next upload reports them again. */
    dropped_claimed_until: integer().notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.account, table.scope] })],
)

/** Sessions the gateway has admitted, whose events may be sent. */
export const JolliToolActivitySessionTable = sqliteTable("jolli_tool_activity_session", {
  session_id: text().primaryKey(),
  known_at: integer().notNull(),
})
