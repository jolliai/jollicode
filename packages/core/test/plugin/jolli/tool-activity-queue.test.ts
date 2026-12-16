import { expect, test } from "bun:test"
import { and, asc, eq } from "drizzle-orm"
import { Effect } from "effect"
import type { JolliToolActivityEvent } from "@opencode/jolli/tool-activity-event"
import { Global } from "@opencode/util/global"
import { Database } from "../../../src/database/database.js"
import {
  JolliToolActivityEventTable,
  JolliToolActivityScopeTable,
  JolliToolActivitySessionTable,
} from "../../../src/plugin/jolli/sql.js"
import type { JolliToolActivityClock } from "../../../src/plugin/jolli/tool-activity-clock.js"
import { JolliToolActivityQueue } from "../../../src/plugin/jolli/tool-activity-queue.js"

const { CLAIM_MS, MAX_EVENT_AGE } = JolliToolActivityQueue
type ToolEvent = JolliToolActivityEvent.ToolEvent
type Queue = JolliToolActivityQueue.Queue

const NOW = Date.parse("2026-12-07T12:00:00Z")
const SINCE = "2026-12-01T00:00:00Z"
const ORG = { tenantSlug: "school", orgSlug: "course" }

function event(n: number, overrides: Partial<ToolEvent> = {}): ToolEvent {
  return {
    sessionId: "ses_1",
    executionId: `exec-${n}`,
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
    guard: "not_applicable",
    guardRefusal: null,
    startedAt: new Date(NOW - 1000).toISOString(),
    endedAt: new Date(NOW).toISOString(),
    providerId: null,
    modelId: null,
    surface: "cli",
    clientVersion: "local",
    since: SINCE,
    ...overrides,
  }
}

/** The queue's payload as is, without the upload's name rules, so a test can make one as large as it needs. */
function encoded(value: ToolEvent) {
  const payload = JSON.stringify(value)
  return { event: value, payload, bytes: new TextEncoder().encode(payload).byteLength }
}

let database: Database.Interface

function run(check: (queue: Queue, database: Database.Interface) => Effect.Effect<void>) {
  return Effect.runPromise(
    Effect.gen(function* () {
      database = yield* Database.Service
      yield* check(JolliToolActivityQueue.make(database), database)
    }).pipe(
      Effect.provide(Database.layer({ path: ":memory:" })),
      Effect.provideService(Global.Service, Global.make({})),
      Effect.scoped,
    ),
  )
}

const NO_BOOT: JolliToolActivityClock.Reading = { boot: undefined, base: 0 }

/** Files an event as the reporter does. Without `clock`, the row keeps no reading, as v1 queued before it kept them. */
function put(
  queue: Queue,
  row: {
    readonly account: string
    readonly org: typeof ORG | undefined
    readonly sessionId: string
    readonly event: ToolEvent
    readonly clock?: JolliToolActivityClock.Reading
  },
  now = NOW,
) {
  return queue
    .enqueue(
      {
        account: row.account,
        org: row.org,
        sessionId: row.sessionId,
        encoded: encoded(row.event),
        clock: row.clock ?? NO_BOOT,
      },
      now,
    )
    .pipe(
      Effect.andThen(
        row.clock
          ? Effect.void
          : database.db
              .update(JolliToolActivityEventTable)
              .set({ clock_base: null })
              .where(eq(JolliToolActivityEventTable.execution_id, row.event.executionId))
              .run()
              .pipe(Effect.orDie, Effect.asVoid),
      ),
    )
}

/** Writes a scope row's columns directly, as a v1 client or an earlier answer left it. */
function saveScope(row: {
  readonly account: string
  readonly scope: string
  readonly enabled?: boolean
  readonly since?: string | null
  readonly confirmed_at?: number | null
}) {
  const scopes = JolliToolActivityScopeTable
  const fields = {
    ...(row.enabled === undefined ? {} : { enabled: row.enabled }),
    ...(row.since === undefined ? {} : { since: row.since }),
    ...(row.confirmed_at === undefined ? {} : { confirmed_at: row.confirmed_at }),
  }
  return database.db
    .insert(scopes)
    .values({ account: row.account, scope: row.scope, ...fields })
    .onConflictDoUpdate({ target: [scopes.account, scopes.scope], set: fields })
    .run()
    .pipe(Effect.orDie, Effect.asVoid)
}

function scopes(account: string) {
  return database.db
    .select()
    .from(JolliToolActivityScopeTable)
    .where(eq(JolliToolActivityScopeTable.account, account))
    .all()
    .pipe(Effect.orDie)
}

function known(sessionId: string) {
  return database.db
    .select()
    .from(JolliToolActivitySessionTable)
    .where(and(eq(JolliToolActivitySessionTable.session_id, sessionId)))
    .get()
    .pipe(
      Effect.orDie,
      Effect.map((row) => row !== undefined),
    )
}

const executions = (taken: ReadonlyArray<{ event: ToolEvent }>) => taken.map((row) => row.event.executionId)

/** Claims a scope's drops and settles the claim, as an upload that landed does; returns how many it reported. */
function reported(queue: Queue, account: string, scope: string, now = NOW) {
  return Effect.gen(function* () {
    const claim = yield* queue.claimDropped(account, scope, now)
    yield* queue.settleDropped(account, scope, claim)
    return claim.count
  })
}

/** Turns reporting on for a scope under `since`: the queue files only events captured under that. */
const open = (_queue: Queue, account: string, scope: string, since = SINCE) =>
  saveScope({ account, scope, enabled: true, since, confirmed_at: NOW })

test(
  "a full queue drops the oldest events and counts them in dropped",
  () =>
    run((queue, database) =>
      Effect.gen(function* () {
        // Small enough that 5,000 of them stay under 2 MiB, so the count bound is the one that trips.
        const small = (n: number) =>
          event(n, {
            executionId: `e${n}`,
            sessionId: "s",
            tool: "r",
            kind: "mcp",
            status: "failed",
            guard: "off",
            startedAt: "2026-12-07",
            endedAt: "2026-12-07",
            since: "s",
          })
        expect(JSON.stringify(small(5_000)).length).toBeLessThan(2_097_152 / 5_000)
        yield* open(queue, "a", "", "s")
        for (let n = 0; n <= 5_000; n++)
          yield* put(queue, { account: "a", org: undefined, sessionId: "s", event: small(n) })
        expect(yield* reported(queue, "a", "")).toBe(1)
        expect(yield* reported(queue, "a", "")).toBe(0)
        const rows = yield* database.db
          .select({ execution: JolliToolActivityEventTable.execution_id })
          .from(JolliToolActivityEventTable)
          .orderBy(asc(JolliToolActivityEventTable.id))
          .all()
          .pipe(Effect.orDie)
        expect(rows).toHaveLength(5_000)
        expect(rows[0].execution).toBe("e1")
      }),
    ),
  60_000,
)

test("a queue over 2 MiB drops the oldest events and counts them against their own scope", () =>
  run((queue) =>
    Effect.gen(function* () {
      // Each event is a little over 300,000 bytes, so six fit under 2,097,152 and seven do not.
      const big = "x".repeat(300_000)
      yield* open(queue, "a", "")
      yield* open(queue, "a", "school:course")
      for (let n = 0; n < 8; n++)
        yield* put(queue, {
          account: "a",
          org: n < 2 ? ORG : undefined,
          sessionId: "ses_1",
          event: event(n, { ref: big }),
        })
      expect(yield* reported(queue, "a", "school:course")).toBe(2)
      expect(yield* reported(queue, "a", "")).toBe(0)
      yield* queue.markKnown("ses_1", NOW)
      expect(executions(yield* queue.take({ account: "a", scope: "", since: SINCE, now: NOW }))).toEqual([
        "exec-2",
        "exec-3",
        "exec-4",
        "exec-5",
        "exec-6",
        "exec-7",
      ])
    }),
  ))

test("take never mixes accounts or scopes, holds unknown sessions, and stops at 100", () =>
  run((queue) =>
    Effect.gen(function* () {
      yield* open(queue, "a", "")
      yield* open(queue, "b", "")
      yield* open(queue, "a", "school:course")
      for (let n = 0; n < 150; n++)
        yield* put(queue, { account: "a", org: undefined, sessionId: "ses_1", event: event(n) })
      yield* put(queue, { account: "b", org: undefined, sessionId: "ses_1", event: event(200) })
      yield* put(queue, { account: "a", org: ORG, sessionId: "ses_1", event: event(201) })
      yield* put(queue, {
        account: "a",
        org: undefined,
        sessionId: "ses_2",
        event: event(202, { sessionId: "ses_2" }),
      })
      // Filed while "old" was current; take asks for the current since only.
      yield* open(queue, "a", "", "old")
      yield* put(queue, { account: "a", org: undefined, sessionId: "ses_1", event: event(203, { since: "old" }) })
      yield* open(queue, "a", "")
      yield* queue.markKnown("ses_1", NOW)

      const first = yield* queue.take({ account: "a", scope: "", since: SINCE, now: NOW })
      expect(executions(first)).toEqual(Array.from({ length: 100 }, (_, n) => `exec-${n}`))
      const second = yield* queue.take({ account: "a", scope: "", since: SINCE, now: NOW })
      expect(executions(second)).toEqual(Array.from({ length: 50 }, (_, n) => `exec-${n + 100}`))
      expect(yield* queue.take({ account: "a", scope: "", since: SINCE, now: NOW })).toEqual([])

      expect(yield* known("ses_2")).toBe(false)
      yield* queue.markKnown("ses_2", NOW)
      expect(yield* known("ses_2")).toBe(true)
      expect(executions(yield* queue.take({ account: "a", scope: "", since: SINCE, now: NOW }))).toEqual(["exec-202"])
      expect(executions(yield* queue.take({ account: "a", scope: "school:course", since: SINCE, now: NOW }))).toEqual([
        "exec-201",
      ])
      expect(executions(yield* queue.take({ account: "b", scope: "", since: SINCE, now: NOW }))).toEqual(["exec-200"])
      expect(yield* queue.partitions("a")).toEqual(
        expect.arrayContaining([
          { scope: "", org: undefined },
          { scope: "school:course", org: ORG },
        ]),
      )
    }),
  ))

test("claimed rows are not taken twice until the claim expires", () =>
  run((queue) =>
    Effect.gen(function* () {
      yield* open(queue, "a", "")
      for (let n = 0; n < 3; n++)
        yield* put(queue, { account: "a", org: undefined, sessionId: "ses_1", event: event(n) })
      yield* queue.markKnown("ses_1", NOW)
      const input = { account: "a", scope: "", since: SINCE }

      const claimed = yield* queue.take({ ...input, now: NOW })
      expect(claimed).toHaveLength(3)
      expect(yield* queue.take({ ...input, now: NOW + 1 })).toEqual([])
      expect(yield* queue.take({ ...input, now: NOW + CLAIM_MS })).toEqual([])
      expect(executions(yield* queue.take({ ...input, now: NOW + CLAIM_MS + 1 }))).toEqual([
        "exec-0",
        "exec-1",
        "exec-2",
      ])

      // A released claim is free again at once; a removed row is gone for good.
      const later = NOW + 10 * CLAIM_MS
      const retaken = yield* queue.take({ ...input, now: later })
      yield* queue.release(
        retaken.slice(0, 1).map((row) => row.id),
        later + CLAIM_MS,
      )
      yield* queue.remove(retaken.slice(1).map((row) => row.id))
      expect(executions(yield* queue.take({ ...input, now: later }))).toEqual(["exec-0"])
    }),
  ))

test("take deletes a payload this version cannot read, counts it as dropped, and still takes the rest", () =>
  run((queue, database) =>
    Effect.gen(function* () {
      yield* open(queue, "a", "")
      for (let n = 0; n < 4; n++)
        yield* put(queue, { account: "a", org: undefined, sessionId: "ses_1", event: event(n) })
      yield* queue.markKnown("ses_1", NOW)
      // Payloads as another client version might have left them: not JSON at all, and a status this one does not know.
      const unreadable = [
        ["exec-1", "{not json"],
        ["exec-3", JSON.stringify({ ...event(3), status: "exploded" })],
      ]
      for (const [execution, payload] of unreadable)
        yield* database.db
          .update(JolliToolActivityEventTable)
          .set({ payload })
          .where(eq(JolliToolActivityEventTable.execution_id, execution))
          .run()
          .pipe(Effect.orDie)
      const input = { account: "a", scope: "", since: SINCE }

      expect(executions(yield* queue.take({ ...input, now: NOW }))).toEqual(["exec-0", "exec-2"])
      const rows = yield* database.db
        .select({
          execution: JolliToolActivityEventTable.execution_id,
          claimed: JolliToolActivityEventTable.claimed_until,
        })
        .from(JolliToolActivityEventTable)
        .orderBy(asc(JolliToolActivityEventTable.id))
        .all()
        .pipe(Effect.orDie)
      expect(rows).toEqual([
        { execution: "exec-0", claimed: NOW + CLAIM_MS },
        { execution: "exec-2", claimed: NOW + CLAIM_MS },
      ])
      expect(yield* reported(queue, "a", "")).toBe(2)
      expect(yield* queue.take({ ...input, now: NOW + 1 })).toEqual([])
    }),
  ))

test("a claim that ran out and was taken again is not released by its first holder", () =>
  run((queue) =>
    Effect.gen(function* () {
      yield* open(queue, "a", "")
      yield* put(queue, { account: "a", org: undefined, sessionId: "ses_1", event: event(0) })
      yield* queue.markKnown("ses_1", NOW)
      const input = { account: "a", scope: "", since: SINCE }
      const first = yield* queue.take({ ...input, now: NOW })
      const second = yield* queue.take({ ...input, now: NOW + CLAIM_MS + 1 })
      expect(executions(second)).toEqual(["exec-0"])

      // The first holder gives its rows back late: the second holder's claim stands.
      yield* queue.release(
        first.map((row) => row.id),
        NOW + CLAIM_MS,
      )
      expect(yield* queue.take({ ...input, now: NOW + CLAIM_MS + 2 })).toEqual([])

      yield* queue.release(
        second.map((row) => row.id),
        NOW + 2 * CLAIM_MS + 1,
      )
      expect(executions(yield* queue.take({ ...input, now: NOW + CLAIM_MS + 2 }))).toEqual(["exec-0"])
    }),
  ))

test("ageOut removes events that ended more than 7 days ago and counts them", () =>
  run((queue) =>
    Effect.gen(function* () {
      const old = new Date(NOW - MAX_EVENT_AGE - 1).toISOString()
      yield* open(queue, "a", "")
      yield* put(queue, { account: "a", org: undefined, sessionId: "ses_1", event: event(0, { endedAt: old }) })
      yield* put(queue, { account: "a", org: undefined, sessionId: "ses_2", event: event(1, { endedAt: old }) })
      yield* put(queue, { account: "a", org: undefined, sessionId: "ses_1", event: event(2) })
      yield* queue.markKnown("ses_1", NOW)
      yield* queue.markKnown("ses_2", NOW)

      expect(yield* queue.ageOut(NOW)).toBe(2)
      expect(yield* queue.ageOut(NOW)).toBe(0)
      expect(yield* reported(queue, "a", "")).toBe(2)
      expect(executions(yield* queue.take({ account: "a", scope: "", since: SINCE, now: NOW }))).toEqual(["exec-2"])
    }),
  ))

test("applySettings keeps only the new since's events when on, and none when off", () =>
  run((queue) =>
    Effect.gen(function* () {
      // Each filed while its since was current.
      yield* open(queue, "a", "", "s1")
      yield* put(queue, { account: "a", org: undefined, sessionId: "ses_1", event: event(0, { since: "s1" }) })
      yield* open(queue, "a", "", "s2")
      yield* put(queue, { account: "a", org: undefined, sessionId: "ses_1", event: event(1, { since: "s2" }) })
      yield* open(queue, "a", "school:course", "s1")
      yield* put(queue, { account: "a", org: ORG, sessionId: "ses_1", event: event(2, { since: "s1" }) })
      yield* queue.markKnown("ses_1", NOW)
      // The stored period is s1 when the answer naming s2 arrives.
      yield* saveScope({ account: "a", scope: "", since: "s1" })

      expect(yield* queue.applySettings({ account: "a", scope: "", enabled: true, since: "s2", sentAt: NOW + 1 })).toBe(
        true,
      )
      expect(yield* queue.take({ account: "a", scope: "", since: "s1", now: NOW })).toEqual([])
      expect(yield* reported(queue, "a", "")).toBe(0)
      expect((yield* queue.scope("a", ""))?.confirmed_at).toBe(NOW + 1)
      expect(executions(yield* queue.take({ account: "a", scope: "school:course", since: "s1", now: NOW }))).toEqual([
        "exec-2",
      ])

      yield* queue.applySettings({ account: "a", scope: "", enabled: false, since: null, sentAt: NOW + 2 })
      expect(yield* queue.take({ account: "a", scope: "", since: "s2", now: NOW + CLAIM_MS + 1 })).toEqual([])
      expect(yield* queue.scope("a", "")).toMatchObject({ enabled: false, since: null, confirmed_at: NOW + 2 })
    }),
  ))

test("applySettings clears the drops of a window that ends, and keeps them while the since stays", () =>
  run((queue) =>
    Effect.gen(function* () {
      yield* open(queue, "a", "", "s1")
      yield* queue.addDropped("a", "", 3)
      // The same window: its drops are still to be reported.
      yield* queue.applySettings({ account: "a", scope: "", enabled: true, since: "s1", sentAt: NOW + 1 })
      expect((yield* queue.scope("a", ""))?.dropped).toBe(3)

      // A new since: the drops were the old window's.
      yield* queue.applySettings({ account: "a", scope: "", enabled: true, since: "s2", sentAt: NOW + 2 })
      expect(yield* reported(queue, "a", "", NOW + 2)).toBe(0)

      // An upload's hold on drops ends with its window too, and gives nothing back.
      yield* queue.addDropped("a", "", 4)
      const claim = yield* queue.claimDropped("a", "", NOW + 3)
      expect(claim.count).toBe(4)
      yield* queue.applySettings({ account: "a", scope: "", enabled: false, since: null, sentAt: NOW + 4 })
      yield* queue.returnDropped("a", "", claim)
      expect(yield* queue.scope("a", "")).toMatchObject({ dropped: 0, dropped_claimed: 0, dropped_claimed_until: 0 })
    }),
  ))

test("an answer to a request sent before the applied one changes nothing and deletes nothing", () =>
  run((queue) =>
    Effect.gen(function* () {
      yield* queue.saveNotice("a", "", 1)
      yield* queue.applySettings({ account: "a", scope: "", enabled: true, since: "s2", sentAt: NOW + 10 })
      yield* put(queue, { account: "a", org: undefined, sessionId: "ses_1", event: event(0, { since: "s2" }) })
      yield* queue.markKnown("ses_1", NOW)

      // A read sent earlier, answering with the period before, lands late; so does one saying it was off.
      expect(yield* queue.applySettings({ account: "a", scope: "", enabled: true, since: "s1", sentAt: NOW + 5 })).toBe(
        false,
      )
      expect(
        yield* queue.applySettings({ account: "a", scope: "", enabled: false, since: null, sentAt: NOW + 9 }),
      ).toBe(false)
      expect(yield* queue.scope("a", "")).toMatchObject({
        enabled: true,
        since: "s2",
        confirmed_at: NOW + 10,
        notice_version: 1,
      })
      expect(executions(yield* queue.take({ account: "a", scope: "", since: "s2", now: NOW }))).toEqual(["exec-0"])

      // One sent at the same moment or later is applied.
      expect(
        yield* queue.applySettings({ account: "a", scope: "", enabled: true, since: "s3", sentAt: NOW + 10 }),
      ).toBe(true)
      expect((yield* queue.scope("a", ""))?.since).toBe("s3")
    }),
  ))

test("an upload's drops are held until it lands, and come back when it does not", () =>
  run((queue) =>
    Effect.gen(function* () {
      yield* queue.addDropped("a", "", 3)
      const first = yield* queue.claimDropped("a", "", NOW)
      expect(first).toEqual({ count: 3, until: NOW + CLAIM_MS })
      // Held: another upload reports none of them, but a drop since is its to report later.
      yield* queue.addDropped("a", "", 1)
      expect(yield* queue.claimDropped("a", "", NOW + 1)).toEqual({ count: 0, until: 0 })
      // It did not land: the 3 go back with the 1.
      yield* queue.returnDropped("a", "", first)
      const second = yield* queue.claimDropped("a", "", NOW + 2)
      expect(second.count).toBe(4)
      // It landed: none are left.
      yield* queue.settleDropped("a", "", second)
      expect(yield* queue.claimDropped("a", "", NOW + 3)).toEqual({ count: 0, until: 0 })
    }),
  ))

test("an upload cut off mid-request has its drops reported again once its hold ends", () =>
  run((queue) =>
    Effect.gen(function* () {
      yield* queue.addDropped("a", "", 2)
      const lost = yield* queue.claimDropped("a", "", NOW)
      expect(lost.count).toBe(2)
      // Never settled nor returned: the process stopped. Until the hold ends nobody reports them.
      expect((yield* queue.claimDropped("a", "", NOW + CLAIM_MS)).count).toBe(0)
      yield* queue.addDropped("a", "", 1)
      const next = yield* queue.claimDropped("a", "", NOW + CLAIM_MS + 1)
      expect(next.count).toBe(3)
      // The cut-off upload answering late neither clears nor returns the hold the next one took over.
      yield* queue.settleDropped("a", "", lost)
      yield* queue.returnDropped("a", "", lost)
      expect(yield* queue.scope("a", "")).toMatchObject({ dropped: 0, dropped_claimed: 3 })
      yield* queue.settleDropped("a", "", next)
      expect(yield* queue.scope("a", "")).toMatchObject({ dropped: 0, dropped_claimed: 0 })
    }),
  ))

test("clearAccount removes that account's events and settings, keeps the notice it saw, and touches nothing else", () =>
  run((queue) =>
    Effect.gen(function* () {
      yield* saveScope({ account: "a", scope: "school:course", enabled: true, since: SINCE, confirmed_at: NOW })
      yield* saveScope({ account: "a", scope: "", enabled: true, since: SINCE, confirmed_at: NOW })
      yield* queue.saveNotice("a", "", 1)
      yield* queue.addDropped("a", "", 2)
      yield* saveScope({ account: "b", scope: "school:course", enabled: true, since: SINCE, confirmed_at: NOW })
      yield* put(queue, { account: "a", org: ORG, sessionId: "ses_1", event: event(0) })
      yield* put(queue, { account: "b", org: ORG, sessionId: "ses_1", event: event(1) })

      yield* queue.clearAccount("a")
      expect(yield* queue.partitions("a")).toEqual([])
      // Only the notice it was shown is left, off, with nothing to report.
      expect(yield* scopes("a")).toEqual([
        {
          account: "a",
          scope: "",
          enabled: false,
          since: null,
          confirmed_at: null,
          notice_version: 1,
          dropped: 0,
          dropped_claimed: 0,
          dropped_claimed_until: 0,
        },
      ])
      expect(yield* queue.partitions("b")).toEqual([{ scope: "school:course", org: ORG }])
      expect(yield* scopes("b")).toHaveLength(1)
    }),
  ))

test("queued says whether any account has an event, which is when the flush timer runs", () =>
  run((queue) =>
    Effect.gen(function* () {
      expect(yield* queue.queued()).toBe(false)
      yield* queue.addDropped("a", "", 2)
      expect(yield* queue.queued()).toBe(false)
      yield* saveScope({ account: "b", scope: "school:course", enabled: true, since: SINCE, confirmed_at: NOW })
      yield* put(queue, { account: "b", org: ORG, sessionId: "ses_1", event: event(0) })
      expect(yield* queue.queued()).toBe(true)
      yield* queue.clearAccount("b")
      expect(yield* queue.queued()).toBe(false)
    }),
  ))

test("saveScope writes only the columns it is given and addDropped creates a missing scope", () =>
  run((queue) =>
    Effect.gen(function* () {
      yield* queue.addDropped("a", "", 3)
      expect(yield* queue.scope("a", "")).toMatchObject({
        enabled: false,
        since: null,
        notice_version: null,
        dropped: 3,
      })
      yield* queue.saveNotice("a", "", 1)
      yield* saveScope({ account: "a", scope: "", enabled: true, since: SINCE, confirmed_at: NOW })
      expect(yield* queue.scope("a", "")).toEqual({
        account: "a",
        scope: "",
        enabled: true,
        since: SINCE,
        confirmed_at: NOW,
        notice_version: 1,
        dropped: 3,
        dropped_claimed: 0,
        dropped_claimed_until: 0,
      })
      yield* saveScope({ account: "a", scope: "", enabled: false })
      expect(yield* queue.scope("a", "")).toMatchObject({ enabled: false, since: SINCE, notice_version: 1, dropped: 3 })
      expect(yield* reported(queue, "a", "")).toBe(3)
      expect(yield* queue.scope("a", "")).toMatchObject({ dropped: 0, notice_version: 1 })
    }),
  ))

// Each a little over 300,000 bytes, so six fit under 2 MiB and seven do not.
const BIG = "x".repeat(300_000)

function queued(database: Database.Interface) {
  return database.db
    .select({ execution: JolliToolActivityEventTable.execution_id })
    .from(JolliToolActivityEventTable)
    .orderBy(asc(JolliToolActivityEventTable.id))
    .all()
    .pipe(
      Effect.orDie,
      Effect.map((rows) => rows.map((row) => row.execution)),
    )
}

test("eviction skips claimed rows and does not count them", () =>
  run((queue, database) =>
    Effect.gen(function* () {
      yield* open(queue, "a", "")
      for (let n = 0; n < 6; n++)
        yield* put(
          queue,
          { account: "a", org: undefined, sessionId: n < 3 ? "ses_1" : "ses_2", event: event(n, { ref: BIG }) },
          NOW,
        )
      yield* queue.markKnown("ses_1", NOW)
      expect(executions(yield* queue.take({ account: "a", scope: "", since: SINCE, now: NOW }))).toEqual([
        "exec-0",
        "exec-1",
        "exec-2",
      ])

      for (let n = 6; n < 8; n++)
        yield* put(queue, { account: "a", org: undefined, sessionId: "ses_2", event: event(n, { ref: BIG }) }, NOW)
      expect(yield* queued(database)).toEqual(["exec-0", "exec-1", "exec-2", "exec-5", "exec-6", "exec-7"])
      expect(yield* reported(queue, "a", "")).toBe(2)
    }),
  ))

test("a released claim still over the cap is evicted on the next enqueue", () =>
  run((queue, database) =>
    Effect.gen(function* () {
      yield* open(queue, "a", "")
      for (let n = 0; n < 6; n++)
        yield* put(queue, { account: "a", org: undefined, sessionId: "ses_1", event: event(n, { ref: BIG }) }, NOW)
      yield* queue.markKnown("ses_1", NOW)
      const claimed = yield* queue.take({ account: "a", scope: "", since: SINCE, now: NOW })

      // Every older row is claimed, so the new event is the only one that can go.
      yield* put(queue, { account: "a", org: undefined, sessionId: "ses_1", event: event(6, { ref: BIG }) }, NOW)
      expect(yield* queued(database)).toEqual(["exec-0", "exec-1", "exec-2", "exec-3", "exec-4", "exec-5"])
      expect(yield* reported(queue, "a", "")).toBe(1)

      yield* queue.release(
        claimed.map((row) => row.id),
        NOW + CLAIM_MS,
      )
      yield* put(queue, { account: "a", org: undefined, sessionId: "ses_1", event: event(7, { ref: BIG }) }, NOW)
      expect(yield* queued(database)).toEqual(["exec-1", "exec-2", "exec-3", "exec-4", "exec-5", "exec-7"])
      expect(yield* reported(queue, "a", "")).toBe(1)
    }),
  ))

test("eviction ends when only claimed rows keep the queue over the cap", () =>
  run((queue, database) =>
    Effect.gen(function* () {
      // Claimed rows already over the cap: what two processes enqueueing around one claim can leave.
      yield* database.db
        .insert(JolliToolActivityEventTable)
        .values(
          Array.from({ length: 8 }, (_, n) => ({
            account: "a",
            scope: "",
            session_id: "ses_1",
            execution_id: `claimed-${n}`,
            since: SINCE,
            ended_at: NOW,
            bytes: 300_000,
            payload: JSON.stringify(event(n)),
            claimed_until: NOW + CLAIM_MS,
          })),
        )
        .run()
        .pipe(Effect.orDie)

      yield* open(queue, "a", "")
      yield* put(queue, { account: "a", org: undefined, sessionId: "ses_1", event: event(100) }, NOW)
      expect(yield* queued(database)).toEqual(Array.from({ length: 8 }, (_, n) => `claimed-${n}`))
      expect(yield* reported(queue, "a", "")).toBe(1)
    }),
  ))

test("ageOut skips claimed rows until their claim ends", () =>
  run((queue) =>
    Effect.gen(function* () {
      const old = new Date(NOW - MAX_EVENT_AGE - 1).toISOString()
      yield* open(queue, "a", "")
      yield* put(queue, { account: "a", org: undefined, sessionId: "ses_1", event: event(0, { endedAt: old }) }, NOW)
      yield* put(queue, { account: "a", org: undefined, sessionId: "ses_2", event: event(1, { endedAt: old }) }, NOW)
      yield* queue.markKnown("ses_1", NOW)
      expect(yield* queue.take({ account: "a", scope: "", since: SINCE, now: NOW })).toHaveLength(1)

      expect(yield* queue.ageOut(NOW + 1)).toBe(1)
      expect(yield* reported(queue, "a", "")).toBe(1)
      expect(yield* queue.partitions("a")).toHaveLength(1)

      // Claimed through its last millisecond, as `take` sees it: never delivered and counted dropped at once.
      expect(yield* queue.ageOut(NOW + CLAIM_MS)).toBe(0)
      expect(yield* queue.ageOut(NOW + CLAIM_MS + 1)).toBe(1)
      expect(yield* queue.partitions("a")).toEqual([])
    }),
  ))

test("ageOut forgets sessions known more than 7 days ago that have no events left", () =>
  run((queue) =>
    Effect.gen(function* () {
      const old = NOW - MAX_EVENT_AGE - 1
      yield* queue.markKnown("ses_idle", old)
      yield* queue.markKnown("ses_waiting", old)
      yield* queue.markKnown("ses_recent", NOW)
      yield* open(queue, "a", "")
      yield* put(queue, { account: "a", org: undefined, sessionId: "ses_waiting", event: event(0) }, NOW)

      yield* queue.ageOut(NOW)
      expect(yield* known("ses_idle")).toBe(false)
      expect(yield* known("ses_waiting")).toBe(true)
      expect(yield* known("ses_recent")).toBe(true)
    }),
  ))

test("an event captured under an old since is discarded silently, not counted", () =>
  run((queue, database) =>
    Effect.gen(function* () {
      // No scope row yet: nothing was ever read on.
      yield* put(queue, { account: "a", org: undefined, sessionId: "ses_1", event: event(0) }, NOW)
      // On under another since: a call captured before the read restarted reporting.
      yield* open(queue, "a", "", "s2")
      yield* put(queue, { account: "a", org: undefined, sessionId: "ses_1", event: event(1) }, NOW)
      // Off, with the since it had: a call captured before the read turned reporting off.
      yield* saveScope({ account: "a", scope: "", enabled: false, since: SINCE })
      yield* put(queue, { account: "a", org: undefined, sessionId: "ses_1", event: event(2) }, NOW)
      // Another scope's since does not open this one.
      yield* open(queue, "a", "school:course")
      yield* put(queue, { account: "a", org: undefined, sessionId: "ses_1", event: event(3) }, NOW)
      expect(yield* queued(database)).toEqual([])
      expect(yield* reported(queue, "a", "")).toBe(0)

      yield* open(queue, "a", "")
      yield* put(queue, { account: "a", org: undefined, sessionId: "ses_1", event: event(4) }, NOW)
      expect(yield* queued(database)).toEqual(["exec-4"])
    }),
  ))

test("an event keeps the device clock reading it was queued with; one queued without keeps none", () =>
  run((queue) =>
    Effect.gen(function* () {
      yield* open(queue, "a", "school:course")
      yield* queue.markKnown("ses_1", NOW)
      yield* put(
        queue,
        { account: "a", org: ORG, sessionId: "ses_1", event: event(1), clock: { boot: "boot-1", base: 1_234_567 } },
        NOW,
      )
      yield* put(queue, { account: "a", org: ORG, sessionId: "ses_1", event: event(2) }, NOW)
      const taken = yield* queue.take({ account: "a", scope: "school:course", since: SINCE, now: NOW })
      expect(taken.map((row) => [row.event.executionId, row.clock])).toEqual([
        ["exec-1", { boot: "boot-1", base: 1_234_567 }],
        ["exec-2", { boot: null, base: null }],
      ])
    }),
  ))

const DAY = 24 * 60 * 60 * 1000
const BASE = 1_000_000_000

/** Queues event `n`, ended at `endedAt` by the clock of the time, with a reading taken in `boot`. */
function endedAt(queue: Queue, n: number, endedAt: number, boot: string) {
  return put(
    queue,
    {
      account: "a",
      org: ORG,
      sessionId: "ses_1",
      event: event(n, { endedAt: new Date(endedAt).toISOString() }),
      clock: { boot, base: BASE },
    },
    NOW,
  )
}

function queuedIds(queue: Queue) {
  return Effect.gen(function* () {
    yield* queue.markKnown("ses_1", NOW)
    const rows = yield* queue.take({ account: "a", scope: "school:course", since: SINCE, now: NOW })
    return rows.map((row) => row.event.executionId)
  })
}

test("ageOut keeps an event whose clock was set forward since, within its boot", () =>
  run((queue) =>
    Effect.gen(function* () {
      yield* open(queue, "a", "school:course")
      // Ended 8 days ago by a clock that was 8 days slow and has since been set right: it ended just now.
      yield* endedAt(queue, 1, NOW - 8 * DAY, "boot-1")
      // The same in an earlier boot: its reading can't be related to the clock now, so it is aged out as before.
      yield* endedAt(queue, 2, NOW - 8 * DAY, "boot-0")
      expect(yield* queue.ageOut(NOW, { boot: "boot-1", base: BASE + 8 * DAY })).toBe(1)
      expect(yield* queuedIds(queue)).toEqual(["exec-1"])
    }),
  ))

test("ageOut drops an event whose clock was set back since, as it ended over a week ago", () =>
  run((queue) =>
    Effect.gen(function* () {
      yield* open(queue, "a", "school:course")
      // Ended now by a clock 8 days fast that has since been set right: it ended 8 days ago.
      yield* endedAt(queue, 1, NOW, "boot-1")
      // A change under the minimum moves nothing.
      expect(yield* queue.ageOut(NOW, { boot: "boot-1", base: BASE - 1_000 })).toBe(0)
      expect(yield* queue.ageOut(NOW, { boot: "boot-1", base: BASE - 8 * DAY })).toBe(1)
      expect(yield* queuedIds(queue)).toEqual([])
    }),
  ))

test("with leaveBooted, neither take nor ageOut touches an event with a boot; without it, one is aged out by its stored end", () =>
  run((queue) =>
    Effect.gen(function* () {
      yield* open(queue, "a", "school:course")
      yield* endedAt(queue, 1, NOW - 8 * DAY, "boot-1")
      // No reading: never moved, so a process without its boot can handle it.
      yield* put(
        queue,
        {
          account: "a",
          org: ORG,
          sessionId: "ses_1",
          event: event(2, { endedAt: new Date(NOW - 8 * DAY).toISOString() }),
        },
        NOW,
      )
      yield* put(queue, { account: "a", org: ORG, sessionId: "ses_1", event: event(3) }, NOW)
      yield* put(
        queue,
        { account: "a", org: ORG, sessionId: "ses_1", event: event(4), clock: { boot: "boot-1", base: BASE } },
        NOW,
      )
      const unknown = { boot: undefined, base: BASE + 8 * DAY }
      expect(yield* queue.ageOut(NOW, unknown, true)).toBe(1)
      yield* queue.markKnown("ses_1", NOW)
      const taken = yield* queue.take({
        account: "a",
        scope: "school:course",
        since: SINCE,
        now: NOW,
        leaveBooted: true,
      })
      expect(taken.map((row) => row.event.executionId)).toEqual(["exec-3"])
      // Given up on the boot: the clock may have moved 8 days since, but the end is read as stored.
      expect(yield* queue.ageOut(NOW, unknown)).toBe(1)
      // exec-3 is still claimed by the take above; exec-4, which has a boot, goes as captured.
      expect(yield* queuedIds(queue)).toEqual(["exec-4"])
    }),
  ))
