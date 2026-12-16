export * as JolliToolActivityQueue from "./tool-activity-queue.js"

import { and, asc, count, eq, gt, inArray, isNull, lt, ne, notInArray, sql } from "drizzle-orm"
import { Cause, Effect, Option } from "effect"
import { JolliToolActivityEvent } from "@opencode/jolli/tool-activity-event"
import type { OrgScope } from "@opencode/jolli/org-scoped-id"
import type { Database } from "../../database/database.js"
import { groupChatOwner } from "./group-chat-cache.js"
import { JolliToolActivityClock } from "./tool-activity-clock.js"
import { JolliToolActivityEventTable, JolliToolActivityScopeTable, JolliToolActivitySessionTable } from "./sql.js"

/** The queue holds at most this many events across every account and scope. */
export const MAX_EVENTS = 5_000
/** And at most this many bytes of event JSON (2 MiB). */
export const MAX_BYTES = 2_097_152
/** The most events one `take` hands out, which is also the most one POST carries. */
export const TAKE_LIMIT = 100
/** How long a `take` holds its rows from every other flush, this process's or another's. */
export const CLAIM_MS = 60_000
/** An event older than this is never sent, even when its session is still unknown. */
export const MAX_EVENT_AGE = 7 * 24 * 60 * 60 * 1000

/**
 * WHOSE EVENTS THESE ARE, AS V1 WROTE IT: the tenant's origin and slug, and the subject or, without one, the sign-in's
 * cache key, hashed.
 *
 * ⚠ THE TENANT, NOT THE DEPLOYMENT. v1 derived the origin from the credential's `base_url`, the student's tenant
 * (`https://acme.jolli.ai`, `https://host/acme`). v2 keeps that URL as `tenant`, normalized to its origin and slug,
 * which parse back to the same two values; `deployment` is the sign-in hub (`https://auth.jolli.ai`) and appears in no
 * v1 key. A credential imported from v1 keeps its `cache_key` as `cacheIdentity`. So a student upgraded from v1 finds
 * the notice they acknowledged and the events they left queued under the same key.
 */
export function accountKey(identity: {
  readonly tenant?: string
  readonly subject?: string
  readonly cacheIdentity: string
}) {
  return groupChatOwner({
    base_url: identity.tenant ?? null,
    subject: identity.subject ?? null,
    cache_key: identity.cacheIdentity,
  })
}

export type ScopeRow = typeof JolliToolActivityScopeTable.$inferSelect

/** A settings answer to apply to one scope. */
export interface SettingsAnswer {
  readonly account: string
  readonly scope: string
  readonly enabled: boolean
  readonly since: string | null
  /** Epoch milliseconds when the request that brought the answer was sent. */
  readonly sentAt: number
}

/** Drops one upload is reporting, and the hold that marks them as its own. */
export interface DroppedClaim {
  readonly count: number
  readonly until: number
}

export interface QueuedEvent {
  readonly account: string
  readonly org: OrgScope | undefined
  readonly sessionId: string
  /** What `JolliToolActivityEvent.encode` made of the event. */
  readonly encoded: NonNullable<ReturnType<typeof JolliToolActivityEvent.encode>>
  /** How the device's clock stood as the event was captured. */
  readonly clock: JolliToolActivityClock.Reading
}

type Executor = Pick<Database.Interface["db"], "insert" | "update" | "delete" | "select">

/**
 * With `leaveBooted`, only the events whose reading has no boot: a process still waiting to read its boot's id cannot
 * yet tell whether a reading taken in a boot was its own, so it leaves those until it can. Those with no boot (queued
 * by v1 before readings were kept, before their process read its id, or on Windows) are never moved.
 */
function bootless(leaveBooted: boolean | undefined) {
  return leaveBooted ? isNull(JolliToolActivityEventTable.clock_boot) : undefined
}

/**
 * An event's `ended_at` moved onto the clock as it stands at `clock`: by how far the clock's reading has moved since
 * the event's capture, under `JolliToolActivityClock.shift`'s rule (same boot, a change of at least its minimum).
 */
function endedOnClock(clock: JolliToolActivityClock.Reading | undefined) {
  const events = JolliToolActivityEventTable
  if (clock?.boot === undefined) return sql`${events.ended_at}`
  return sql`${events.ended_at} + case
    when ${events.clock_boot} = ${clock.boot}
      and abs(${clock.base} - ${events.clock_base}) >= ${JolliToolActivityClock.MIN_CHANGE_MS}
    then ${clock.base} - ${events.clock_base}
    else 0
  end`
}

/** Adds `n` to a scope's `dropped`, creating the scope row when there is none yet. */
function bump(executor: Pick<Executor, "insert">, account: string, scope: string, n: number) {
  const scopes = JolliToolActivityScopeTable
  return executor
    .insert(scopes)
    .values({ account, scope, dropped: n })
    .onConflictDoUpdate({ target: [scopes.account, scopes.scope], set: { dropped: sql`${scopes.dropped} + ${n}` } })
    .run()
}

/**
 * Deletes an account's queued events and what the gateway said for it: what an explicit sign-out leaves behind. Which
 * notice the student was shown stays, so the same student signing in again is not shown it again; a scope row with
 * nothing else to keep goes. Takes the caller's transaction, so the sign-out and this land together.
 */
export function clearAccount(tx: Executor, account: string) {
  const events = JolliToolActivityEventTable
  const scopes = JolliToolActivityScopeTable
  return Effect.gen(function* () {
    yield* tx.delete(events).where(eq(events.account, account)).run()
    yield* tx
      .delete(scopes)
      .where(and(eq(scopes.account, account), isNull(scopes.notice_version)))
      .run()
    yield* tx
      .update(scopes)
      .set({
        enabled: false,
        since: null,
        confirmed_at: null,
        dropped: 0,
        dropped_claimed: 0,
        dropped_claimed_until: 0,
      })
      .where(eq(scopes.account, account))
      .run()
  })
}

/**
 * THE ON-DISK QUEUE OF TOOL EVENTS WAITING TO BE REPORTED, SPLIT BY ACCOUNT AND ORG SCOPE.
 *
 * ⚠ MORE THAN ONE PROCESS MAY SHARE IT. Every read-then-write runs in an immediate transaction: the second writer
 * waits for the first instead of both reading the same rows. `take` claims what it hands out, and a claim that is never
 * released expires.
 *
 * Every time is the caller's (`Clock`), so a test moves it.
 */
export function make(database: Database.Interface) {
  const db = database.db
  const events = JolliToolActivityEventTable
  const scopes = JolliToolActivityScopeTable
  const sessions = JolliToolActivitySessionTable

  return {
    /**
     * Files one event, then holds the queue to its bounds: while it is over {@link MAX_EVENTS} events or
     * {@link MAX_BYTES} bytes, the oldest unclaimed event goes and its scope counts it in `dropped`. An event whose
     * execution is already queued is ignored.
     *
     * ⚠ A CLAIMED EVENT IS NEVER EVICTED. A flush is sending it, and if that send succeeds the event would be both
     * delivered and reported as dropped. So the queue may stay over its bounds, by at most what the flushes in flight
     * hold, until those claims are released or expire and a later enqueue catches them.
     *
     * ⚠ AN EVENT IS FILED ONLY UNDER ITS SCOPE'S CURRENT `since`, WHILE THAT SCOPE IS ON. A call captured before a
     * settings read turned reporting off or restarted it ends after that read; it is discarded, uncounted, as the
     * read's `applySettings` would have discarded it. Checked in the insert's own transaction.
     */
    enqueue: Effect.fn("JolliToolActivityQueue.enqueue")(function* (row: QueuedEvent, now: number) {
      const scope = JolliToolActivityEvent.scopeKey(row.org)
      const event = row.encoded.event
      yield* db
        .transaction(
          (tx) =>
            Effect.gen(function* () {
              const current = yield* tx
                .select({ account: scopes.account })
                .from(scopes)
                .where(
                  and(
                    eq(scopes.account, row.account),
                    eq(scopes.scope, scope),
                    eq(scopes.enabled, true),
                    eq(scopes.since, event.since),
                  ),
                )
                .get()
              if (!current) return
              const ended = Date.parse(event.endedAt)
              yield* tx
                .insert(events)
                .values({
                  account: row.account,
                  scope,
                  org_tenant: row.org?.tenantSlug ?? null,
                  org_slug: row.org?.orgSlug ?? null,
                  session_id: row.sessionId,
                  execution_id: event.executionId,
                  since: event.since,
                  ended_at: Number.isFinite(ended) ? ended : now,
                  bytes: row.encoded.bytes,
                  payload: row.encoded.payload,
                  clock_boot: row.clock.boot ?? null,
                  clock_base: row.clock.base,
                })
                .onConflictDoNothing({ target: events.execution_id })
                .run()
              const totals = yield* tx
                .select({ rows: count(), bytes: sql<number>`coalesce(sum(${events.bytes}), 0)` })
                .from(events)
                .get()
              const excessRows = (totals?.rows ?? 0) - MAX_EVENTS
              const excessBytes = (totals?.bytes ?? 0) - MAX_BYTES
              if (excessRows <= 0 && excessBytes <= 0) return
              // The shortest run of the oldest unclaimed events whose removal brings both totals back under their
              // bounds: an event goes while the ones before it have not yet freed enough rows or bytes. When the
              // unclaimed events cannot free enough, all of them go and the claimed ones keep the queue over.
              const evicted = yield* tx.all<{ id: number; account: string; scope: string }>(sql`
                select id, account, scope from (
                  select
                    ${events.id} as id,
                    ${events.account} as account,
                    ${events.scope} as scope,
                    row_number() over (order by ${events.id}) - 1 as rows_before,
                    sum(${events.bytes}) over (order by ${events.id}) - ${events.bytes} as bytes_before
                  from ${events}
                  where ${events.claimed_until} < ${now}
                )
                where rows_before < ${excessRows} or bytes_before < ${excessBytes}
                order by id
              `)
              if (!evicted.length) return
              yield* tx
                .delete(events)
                .where(
                  inArray(
                    events.id,
                    evicted.map((oldest) => oldest.id),
                  ),
                )
                .run()
              yield* Effect.forEach(
                Map.groupBy(evicted, (oldest) => `${oldest.account}\n${oldest.scope}`).values(),
                (group) => bump(tx, group[0].account, group[0].scope, group.length),
                { discard: true },
              )
            }),
          { behavior: "immediate" },
        )
        .pipe(Effect.orDie)
    }),

    /**
     * Hands out up to {@link TAKE_LIMIT} of one partition's events, oldest first, and claims them for
     * {@link CLAIM_MS}. Only events captured under `since`, of a session the gateway admitted, and not claimed by
     * another flush; with `leaveBooted`, only those with no boot (see {@link bootless}). A payload this version cannot
     * read is never sendable: it is deleted and counted as dropped.
     */
    take: Effect.fn("JolliToolActivityQueue.take")(function* (input: {
      readonly account: string
      readonly scope: string
      readonly since: string
      readonly now: number
      /** Set while the process that will send them is still waiting to read its boot's id. */
      readonly leaveBooted?: boolean
    }) {
      return yield* db
        .transaction(
          (tx) =>
            Effect.gen(function* () {
              const rows = yield* tx
                .select({
                  id: events.id,
                  payload: events.payload,
                  clock_boot: events.clock_boot,
                  clock_base: events.clock_base,
                })
                .from(events)
                .where(
                  and(
                    eq(events.account, input.account),
                    eq(events.scope, input.scope),
                    eq(events.since, input.since),
                    lt(events.claimed_until, input.now),
                    inArray(events.session_id, tx.select({ id: sessions.session_id }).from(sessions)),
                    bootless(input.leaveBooted),
                  ),
                )
                .orderBy(asc(events.id))
                .limit(TAKE_LIMIT)
                .all()
              const read = rows.map((row) => ({
                id: row.id,
                event: Option.getOrUndefined(JolliToolActivityEvent.decode(row.payload)),
                clock: { boot: row.clock_boot, base: row.clock_base },
              }))
              const unreadable = read.filter((row) => row.event === undefined).map((row) => row.id)
              if (unreadable.length) {
                yield* tx.delete(events).where(inArray(events.id, unreadable)).run()
                yield* bump(tx, input.account, input.scope, unreadable.length)
              }
              const taken = read.flatMap((row) => (row.event ? [{ ...row, event: row.event }] : []))
              if (taken.length)
                yield* tx
                  .update(events)
                  .set({ claimed_until: input.now + CLAIM_MS })
                  .where(
                    inArray(
                      events.id,
                      taken.map((row) => row.id),
                    ),
                  )
                  .run()
              return taken
            }),
          { behavior: "immediate" },
        )
        .pipe(Effect.orDie)
    }),

    /**
     * Gives claimed events back to the next flush, those still under the claim that ends at `until`.
     *
     * ⚠ A CLAIM THAT RAN OUT IS NOT THIS FLUSH'S TO GIVE BACK. Another process may have taken the rows since and be
     * sending them; freeing its claim would let a third send them again.
     */
    release: Effect.fn("JolliToolActivityQueue.release")(function* (ids: ReadonlyArray<number>, until: number) {
      if (!ids.length) return
      yield* db
        .update(events)
        .set({ claimed_until: 0 })
        .where(and(inArray(events.id, [...ids]), eq(events.claimed_until, until)))
        .run()
        .pipe(Effect.orDie)
    }),

    /** Deletes events that were sent, or that will never be. Not counted. */
    remove: Effect.fn("JolliToolActivityQueue.remove")(function* (ids: ReadonlyArray<number>) {
      if (!ids.length) return
      yield* db
        .delete(events)
        .where(inArray(events.id, [...ids]))
        .run()
        .pipe(Effect.orDie)
    }),

    /**
     * Deletes unclaimed events that ended more than {@link MAX_EVENT_AGE} ago, counted, and returns how many went. A
     * claimed one is being sent and stays until its claim ends. Also forgets sessions marked known more than
     * {@link MAX_EVENT_AGE} ago that have no events left.
     *
     * ⚠ NOTHING TO DO TAKES NO WRITE LOCK. This runs on each flush, signed in or not, so it only reads until a read
     * finds something to delete.
     *
     * ⚠ AN EVENT'S END IS READ ON THE CLOCK AS IT STANDS NOW. `ended_at` was stamped by the clock as it stood at
     * capture; with `clock`, an event of the same boot is first moved as the send would move it, so a clock set a week
     * forward while it waited does not throw away what the send would have put right.
     */
    ageOut: Effect.fn("JolliToolActivityQueue.ageOut")(function* (
      now: number,
      clock?: JolliToolActivityClock.Reading,
      leaveBooted?: boolean,
    ) {
      // Unclaimed as `take` sees it: a claim is live through its last millisecond.
      const stale = and(
        sql`${endedOnClock(clock)} < ${now - MAX_EVENT_AGE}`,
        lt(events.claimed_until, now),
        bootless(leaveBooted),
      )
      const forgotten = and(
        lt(sessions.known_at, now - MAX_EVENT_AGE),
        notInArray(sessions.session_id, db.select({ id: events.session_id }).from(events)),
      )
      const due = yield* Effect.all([
        db.select({ id: events.id }).from(events).where(stale).limit(1).get(),
        db.select({ id: sessions.session_id }).from(sessions).where(forgotten).limit(1).get(),
      ]).pipe(Effect.orDie)
      if (!due[0] && !due[1]) return 0
      return yield* db
        .transaction(
          (tx) =>
            Effect.gen(function* () {
              yield* tx.delete(sessions).where(forgotten).run()
              const groups = yield* tx
                .select({ account: events.account, scope: events.scope, rows: count() })
                .from(events)
                .where(stale)
                .groupBy(events.account, events.scope)
                .all()
              if (!groups.length) return 0
              yield* tx.delete(events).where(stale).run()
              yield* Effect.forEach(groups, (group) => bump(tx, group.account, group.scope, group.rows), {
                discard: true,
              })
              return groups.reduce((total, group) => total + group.rows, 0)
            }),
          { behavior: "immediate" },
        )
        .pipe(Effect.orDie)
    }),

    scope: Effect.fn("JolliToolActivityQueue.scope")(function* (account: string, scope: string) {
      return yield* db
        .select()
        .from(scopes)
        .where(and(eq(scopes.account, account), eq(scopes.scope, scope)))
        .get()
        .pipe(Effect.orDie)
    }),

    /**
     * Stores a settings answer, and deletes what it says the school no longer asked for: every event when reporting is
     * off, those under any other `since` when it is on. Returns whether it was applied.
     *
     * ⚠ AN OLDER REQUEST'S ANSWER NEVER UNDOES A NEWER ONE'S. Session start, the notice, the 5-minute reads and every
     * upload's answer all write the same scope, and their answers can land out of order. `confirmed_at` is when the
     * applied answer's request was sent, so an answer to a request sent before it is ignored: it would restore an old
     * `since` and delete the events captured under the new one. One transaction, so no answer lands between the
     * check, the delete and the write.
     *
     * ⚠ A WINDOW THAT ENDS TAKES ITS DROPS WITH IT. Off, or under a new `since`, the drop count and any upload's hold on
     * it are cleared with the events: they belong to the window the school closed.
     */
    applySettings: Effect.fn("JolliToolActivityQueue.applySettings")(function* (answer: SettingsAnswer) {
      const where = and(eq(scopes.account, answer.account), eq(scopes.scope, answer.scope))
      const on = answer.enabled && answer.since !== null
      return yield* db
        .transaction(
          (tx) =>
            Effect.gen(function* () {
              const stored = yield* tx
                .select({ since: scopes.since, confirmed_at: scopes.confirmed_at })
                .from(scopes)
                .where(where)
                .get()
              if (stored?.confirmed_at != null && stored.confirmed_at > answer.sentAt) return false
              const ended = !on || stored?.since !== answer.since
              if (ended)
                yield* tx
                  .delete(events)
                  .where(
                    and(
                      eq(events.account, answer.account),
                      eq(events.scope, answer.scope),
                      ...(on && answer.since !== null ? [ne(events.since, answer.since)] : []),
                    ),
                  )
                  .run()
              const fields = {
                enabled: on,
                since: on ? answer.since : null,
                confirmed_at: answer.sentAt,
                ...(ended ? { dropped: 0, dropped_claimed: 0, dropped_claimed_until: 0 } : {}),
              }
              yield* tx
                .insert(scopes)
                .values({ account: answer.account, scope: answer.scope, ...fields })
                .onConflictDoUpdate({ target: [scopes.account, scopes.scope], set: fields })
                .run()
              return true
            }),
          { behavior: "immediate" },
        )
        .pipe(Effect.orDie)
    }),

    /** Records the notice version the student was shown for this scope, creating the row (off) when there is none. */
    saveNotice: Effect.fn("JolliToolActivityQueue.saveNotice")(function* (
      account: string,
      scope: string,
      version: number,
    ) {
      yield* db
        .insert(scopes)
        .values({ account, scope, notice_version: version })
        .onConflictDoUpdate({ target: [scopes.account, scopes.scope], set: { notice_version: version } })
        .run()
        .pipe(Effect.orDie)
    }),

    addDropped: Effect.fn("JolliToolActivityQueue.addDropped")(function* (account: string, scope: string, n: number) {
      if (n <= 0) return
      yield* bump(db, account, scope, n).pipe(Effect.orDie)
    }),

    /**
     * Hands one upload the scope's drops to report, held for {@link CLAIM_MS} like the events it takes.
     *
     * ⚠ THE COUNT IS HELD, NOT CLEARED, UNTIL THE UPLOAD LANDS. An upload cut off mid-request (the exit flush's
     * timeout, a crash) never says how it went; its events come back when their claim ends, and so does its count. While
     * a hold is live, another upload reports none, so two never report the same drops.
     */
    claimDropped: Effect.fn("JolliToolActivityQueue.claimDropped")(function* (
      account: string,
      scope: string,
      now: number,
    ) {
      const where = and(eq(scopes.account, account), eq(scopes.scope, scope))
      return yield* db
        .transaction(
          (tx) =>
            Effect.gen(function* () {
              const row = yield* tx
                .select({
                  dropped: scopes.dropped,
                  claimed: scopes.dropped_claimed,
                  until: scopes.dropped_claimed_until,
                })
                .from(scopes)
                .where(where)
                .get()
              const none: DroppedClaim = { count: 0, until: 0 }
              if (!row) return none
              // Live through its last millisecond, as `take` holds an event's claim.
              if (row.claimed > 0 && row.until >= now) return none
              const total = row.dropped + row.claimed
              if (total === 0) return none
              const until = now + CLAIM_MS
              yield* tx
                .update(scopes)
                .set({ dropped: 0, dropped_claimed: total, dropped_claimed_until: until })
                .where(where)
                .run()
              return { count: total, until } satisfies DroppedClaim
            }),
          { behavior: "immediate" },
        )
        .pipe(Effect.orDie)
    }),

    /** The upload holding `claim` landed: its drops were reported. A hold since taken over is not touched. */
    settleDropped: Effect.fn("JolliToolActivityQueue.settleDropped")(function* (
      account: string,
      scope: string,
      claim: DroppedClaim,
    ) {
      if (claim.count <= 0) return
      yield* db
        .update(scopes)
        .set({ dropped_claimed: 0, dropped_claimed_until: 0 })
        .where(and(eq(scopes.account, account), eq(scopes.scope, scope), eq(scopes.dropped_claimed_until, claim.until)))
        .run()
        .pipe(Effect.orDie)
    }),

    /** The upload holding `claim` did not land: its drops go back to be reported by the next one. */
    returnDropped: Effect.fn("JolliToolActivityQueue.returnDropped")(function* (
      account: string,
      scope: string,
      claim: DroppedClaim,
    ) {
      if (claim.count <= 0) return
      yield* db
        .update(scopes)
        .set({
          dropped: sql`${scopes.dropped} + ${scopes.dropped_claimed}`,
          dropped_claimed: 0,
          dropped_claimed_until: 0,
        })
        .where(
          and(
            eq(scopes.account, account),
            eq(scopes.scope, scope),
            eq(scopes.dropped_claimed_until, claim.until),
            gt(scopes.dropped_claimed, 0),
          ),
        )
        .run()
        .pipe(Effect.orDie)
    }),

    /**
     * Records that the gateway admitted a session, so its held events may be sent. Each call moves `known_at`, so a
     * session still in use is not forgotten by `ageOut`.
     */
    markKnown: Effect.fn("JolliToolActivityQueue.markKnown")(function* (sessionId: string, now: number) {
      yield* db
        .insert(sessions)
        .values({ session_id: sessionId, known_at: now })
        .onConflictDoUpdate({ target: sessions.session_id, set: { known_at: now } })
        .run()
        .pipe(Effect.orDie)
    }),

    /** The org scopes an account has events queued under. */
    partitions: Effect.fn("JolliToolActivityQueue.partitions")(function* (account: string) {
      const rows = yield* db
        .selectDistinct({ scope: events.scope, tenantSlug: events.org_tenant, orgSlug: events.org_slug })
        .from(events)
        .where(eq(events.account, account))
        .all()
        .pipe(Effect.orDie)
      return rows.map((row) => ({
        scope: row.scope,
        org: row.tenantSlug && row.orgSlug ? { tenantSlug: row.tenantSlug, orgSlug: row.orgSlug } : undefined,
      }))
    }),

    clearAccount: Effect.fn("JolliToolActivityQueue.clearAccount")(function* (account: string) {
      yield* db.transaction((tx) => clearAccount(tx, account)).pipe(Effect.orDie)
    }),

    /** Whether any account has an event queued: the flush timer runs only while one has. */
    queued: Effect.fn("JolliToolActivityQueue.queued")(function* () {
      const row = yield* db.select({ id: events.id }).from(events).limit(1).get().pipe(Effect.orDie)
      return row !== undefined
    }),
  }
}

export type Queue = ReturnType<typeof make>

/**
 * The error's category alone, never its message: a cause can carry a request, a request a credential, and an event its
 * payload. The name is the error's tag or class; the code is the first machine code down its causes, such as
 * `SQLITE_BUSY` or `ECONNREFUSED`.
 */
export function errorCategory(cause: Cause.Cause<unknown>) {
  const error = Cause.squash(cause)
  const name =
    typeof error === "object" && error !== null && "_tag" in error && typeof error._tag === "string"
      ? error._tag
      : error instanceof Error
        ? error.name
        : "unknown"
  const code = machineCode(error, 4)
  return code ? { error: name, code } : { error: name }
}

function machineCode(value: unknown, depth: number): string | undefined {
  if (depth === 0 || typeof value !== "object" || value === null) return undefined
  if ("code" in value && typeof value.code === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(value.code)) return value.code
  return (
    ("reason" in value ? machineCode(value.reason, depth - 1) : undefined) ??
    ("cause" in value ? machineCode(value.cause, depth - 1) : undefined)
  )
}
