import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { Timestamps } from "../database/schema.sql"

/**
 * THE SIGNED-IN STUDENT'S JOLLI CREDENTIAL, IN THE DATABASE BOTH SURFACES ALREADY SHARE.
 *
 * ⚠ ONE STORE, BECAUSE TWO WAS THE BUG. The CLI kept this in `auth.json` and the desktop kept it
 * encrypted in the OS keychain, so signing in on one surface left the other signed out and
 * `jolli/credential.ts` had to let an environment variable outrank stored state to keep them apart.
 * `Global.Path.data` is machine-global and the desktop sidecar already reads and writes this same
 * file for sessions and messages; only the credential was missing.
 *
 * ⚠ SEPARATE COLUMNS, NOT ONE JSON VALUE. A refresh updates exactly the access/refresh/expiry
 * triple, and a JSON blob would make every rotation a read-modify-write that races the other
 * process and can resurrect a refresh token the server has already retired. `account/repo.ts`
 * writes its triple as a single UPDATE for the same reason. `token_expiry` is also compared, not
 * just stored.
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
   * `token_expiry` reads as fresh rather than as "unknown, go refresh". See `jolli/session.ts`.
   */
  refresh_token: text(),
  /** Absolute epoch milliseconds. Null when the backend reported no expiry. */
  token_expiry: integer(),
  /**
   * THE CATALOGUE CACHE'S STABLE IDENTITY, MINTED ONCE AT INSERT.
   *
   * ⚠ IT EXISTS BECAUSE THE ACCESS TOKEN ROTATES AND THE CACHE FILENAME MUST NOT. `jolli/cache.ts`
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

/**
 * TOOL EVENTS WAITING TO BE REPORTED, ONE ROW EACH, FILED UNDER THE ACCOUNT AND ORG SCOPE THEY WERE CAPTURED IN.
 *
 * ⚠ THE DESKTOP SIDECAR AND `jollicode run` SHARE THIS FILE AND MAY BOTH FLUSH IT. `claimed_until` is how one of
 * them keeps the other from sending the same rows while its request is out; a claim that is never released
 * simply expires.
 */
export const JolliToolActivityEventTable = sqliteTable(
  "jolli_tool_activity_event",
  {
    id: integer().primaryKey({ autoIncrement: true }),
    /** The account stamp, `groupChatOwner` of the credential that captured it. */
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
    /** Epoch milliseconds of the last settings answer. */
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

/** Sessions the gateway knows, whose events may be sent. */
export const JolliToolActivitySessionTable = sqliteTable("jolli_tool_activity_session", {
  session_id: text().primaryKey(),
  known_at: integer().notNull(),
})
