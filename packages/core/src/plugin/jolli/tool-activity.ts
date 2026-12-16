export * as JolliToolActivity from "./tool-activity.js"

import { JolliToolActivityEvent } from "@opencode/jolli/tool-activity-event"
import { parseOrgScopedId, type OrgScope } from "@opencode/jolli/org-scoped-id"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { Hash } from "@opencode/util/hash"
import { Cause, Clock, Context, Deferred, Duration, Effect, Fiber, Layer, Queue, Scope, Semaphore } from "effect"
import { HttpClient } from "effect/http"
import { Database } from "../../database/database.js"
import { fetchToolEventSettings, JolliApiError, sendToolEvents, TOOL_EVENTS_PATH } from "./api.js"
import { JolliAuth } from "./auth.js"
import type { AccountIdentity, ManagedGatewayAuth } from "./gateway-auth.js"
import { JolliToolActivityClock } from "./tool-activity-clock.js"
import { JolliToolActivityQueue } from "./tool-activity-queue.js"

/** Offline, capture goes on only while the last confirmed "on" is younger than this. */
export const OFFLINE_LIMIT_MS = 24 * 60 * 60 * 1000
/**
 * How long `notice` waits for a settings read before answering from what is stored. The client that asks has no
 * timeout of its own (as in v1), so this is what bounds the notice read.
 */
export const NOTICE_READ_TIMEOUT = "2 seconds"
/** How often the settings of every scope a session started in are read again, on or off. */
export const SETTINGS_INTERVAL = "5 minutes"
/** How often queued events are sent. */
export const FLUSH_INTERVAL = "10 seconds"
/**
 * How long one upload may take, its answer's body included. A body that stalls after the headers would hold every
 * later upload, which take turns.
 */
export const SEND_TIMEOUT_MS = 30_000
/** The largest body one POST carries (96 KiB). The gateway takes up to 128 KiB. */
export const MAX_BODY_BYTES = 98_304
/** The most batches one org scope sends in one flush. */
export const MAX_BATCHES = 50
/** The longest wait, in seconds, after a failure that came with no `Retry-After`. */
export const MAX_BACKOFF_SECONDS = 300
/** The longest `Retry-After`, in seconds, that is honoured. */
export const MAX_RETRY_AFTER_SECONDS = 3600
/**
 * How long this process's first flush waits for it to read its boot's id, so that a process just started puts right
 * the rows queued in this boot. Past it, rows are sent and aged out as captured until the read succeeds.
 */
export const BOOT_WAIT = "2 seconds"
/**
 * How long the last flush may take as the service closes. Shutdown as a whole has ten seconds
 * (`packages/cli/src/shutdown-deadline.ts`); what this one cannot send stays queued for the next start.
 */
export const EXIT_FLUSH_MS = 3_000

/** What a captured call is filed under: whose it is, which org scope, and the `since` it was captured under. */
export interface Capture {
  readonly account: string
  readonly org: OrgScope | undefined
  readonly since: string
}

export interface NoticeState {
  readonly pending: boolean
  readonly version: number
  readonly text: string
  /**
   * The sign-in the notice was read for, opaque; `null` when nobody is signed in. Acknowledging hands it back, so a
   * dismissal counts only for the student it was shown to.
   */
  readonly signIn: string | null
}

export interface Interface {
  /** Whether a tool call starting now is reported, and under what. Never fails. */
  readonly capture: (org: OrgScope | undefined) => Effect.Effect<Capture | undefined>
  /** Queues a finished call. Never fails: a queue that cannot take it is logged, never shown. */
  readonly enqueue: (
    capture: Capture,
    sessionId: string,
    event: JolliToolActivityEvent.ToolEvent,
  ) => Effect.Effect<void>
  /** A course session started a run in `org`: read its settings in the background and keep reading them. */
  readonly sessionStarted: (org: OrgScope | undefined) => Effect.Effect<void>
  /** The gateway admitted a step of this session, so its held events may be sent. Never fails. */
  readonly gatewayKnown: (sessionId: string) => Effect.Effect<void>
  /** Whether the student still has to be shown the notice for `org`. Never fails. */
  readonly notice: (org: OrgScope | undefined) => Effect.Effect<NoticeState>
  /**
   * The student of `signIn` saw `version` of the notice for `org`. Answers whether it was recorded: any version but the
   * current one, any sign-in but the current one, or a store that could not take it, records nothing.
   */
  readonly acknowledge: (org: OrgScope | undefined, version: number, signIn: string) => Effect.Effect<boolean>
  /** Sends what is queued for the signed-in account. Never fails, and takes turns with every other flush. */
  readonly flush: () => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/JolliToolActivity") {}

export interface Options {
  readonly auth: Pick<ManagedGatewayAuth, "current" | "request" | "refused">
  readonly queue: JolliToolActivityQueue.Queue
  readonly http: Layer.Layer<HttpClient.HttpClient>
  /** Defaults to this device's clock. Tests pass one they set forward, back or to another boot. */
  readonly deviceClock?: JolliToolActivityClock.DeviceClock
}

/**
 * The service without its timers: nothing here runs on its own except the settings read `sessionStarted` forks and
 * the boot id read, so tests drive every read and flush by hand.
 */
export function make(options: Options): Effect.Effect<Interface, never, Scope.Scope> {
  return build(options).pipe(Effect.map((built) => built.service))
}

/**
 * THE CAPTURE DECISION AND THE SETTINGS THAT FEED IT.
 *
 * ⚠ CAPTURE TRUSTS THE STORED SCOPE ROW FOR 24 HOURS; SENDING TRUSTS ONLY A READ OF THIS PROCESS. A call is captured
 * while the persisted row says on, with a `since`, the notice acknowledged and a confirmed answer younger than
 * {@link OFFLINE_LIMIT_MS}: a failed read or a restart inside that window does not stop it. Nothing is sent, though,
 * until this process has read the scope's settings for the current sign-in (`fresh`): the school may have turned
 * reporting off and on while the app was closed, and the read's new `since` drops what the old window captured.
 *
 * ⚠ SO DOES A SIGN-IN SWITCH. Each read is filed under the sign-in (`cacheIdentity`) it was made with, and a scope is
 * fresh only while that is still the current sign-in's; after A → B → A, A reads its settings again first.
 *
 * ⚠ NOTHING HERE MAY FAIL A COURSE REQUEST OR A TOOL. Every entry point catches every cause, defects from the queue's
 * `orDie` (`SQLITE_BUSY`) included, and logs the error's name and code only: a cause can carry a request, and a
 * request a credential.
 */
function build(options: Options) {
  return Effect.gen(function* () {
    const scope = yield* Scope.Scope
    const auth = options.auth
    const queue = options.queue
    const http = options.http
    const clock = options.deviceClock ?? JolliToolActivityClock.make()
    /** The read of this boot's id, which never fails. */
    const bootRead = yield* clock.load.pipe(Effect.forkIn(scope))
    const boot = { waited: false, over: false }
    /**
     * The first flush, which runs as the service starts, waits up to {@link BOOT_WAIT} for the boot's id, outside the
     * flush lock; no later one waits, and the flush at exit never does.
     */
    const firstWait = Effect.suspend(() => {
      if (boot.waited) return Effect.void
      boot.waited = true
      // Over only once the read is done or BOOT_WAIT has passed: a flush interrupted as the service closes has not
      // waited, and the flush at exit that follows must still leave the rows with a boot.
      return Fiber.join(bootRead).pipe(
        Effect.timeoutOption(BOOT_WAIT),
        Effect.tap(() =>
          Effect.sync(() => {
            boot.over = true
          }),
        ),
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            boot.waited = false
          }),
        ),
        Effect.asVoid,
      )
    })
    /**
     * ⚠ ONLY WHILE THE FIRST FLUSH IS STILL WAITING FOR THE BOOT'S ID are the rows with a boot left alone, as a flush
     * that does not wait cannot yet tell whether they are of this boot. Once the wait is over, they go as captured
     * until the id is read: left any longer, they would pile up for as long as the id cannot be read.
     */
    const leaveBooted = (reading: JolliToolActivityClock.Reading) => !boot.over && reading.boot === undefined
    /** Scope key → the sign-in whose read made it fresh. */
    const fresh = new Map<string, string>()
    const touched = new Map<string, OrgScope | undefined>()

    /** The current sign-in, when it names a tenant: v1 reported nothing for a credential without one. */
    const signedIn = auth.current().pipe(
      Effect.orElseSucceed(() => undefined),
      Effect.map((identity) => (identity?.tenant ? identity : undefined)),
    )
    const isFresh = (identity: AccountIdentity, org: OrgScope | undefined) =>
      fresh.get(keyOf(JolliToolActivityQueue.accountKey(identity), org)) === identity.cacheIdentity

    /**
     * Stores an answer to a request sent at `sentAt`. Off, nothing queued for the scope was asked for; a new `since`
     * restarts reporting. The notice the student saw is kept either way. An answer to a request older than the stored
     * one's is ignored (the queue's `applySettings`); the scope is fresh all the same, as what is stored is newer.
     */
    const applySettings = Effect.fn("JolliToolActivity.applySettings")(function* (
      account: string,
      org: OrgScope | undefined,
      answer: { readonly enabled: boolean; readonly since: string | null },
      signIn: string,
      sentAt: number,
    ) {
      yield* queue.applySettings({
        account,
        scope: JolliToolActivityEvent.scopeKey(org),
        enabled: answer.enabled,
        since: answer.since,
        sentAt,
      })
      fresh.set(keyOf(account, org), signIn)
    })

    const fetchSettings = Effect.fn("JolliToolActivity.fetchSettings")(function* (
      account: string,
      org: OrgScope | undefined,
    ) {
      const bound = yield* auth.request(org)
      // Another sign-in between choosing the account and asking for its credential: its token is not this account's to
      // use, and its answer is not this account's to store.
      if (!bound || JolliToolActivityQueue.accountKey(bound.identity) !== account) return
      const sentAt = yield* Clock.currentTimeMillis
      const answer = yield* fetchToolEventSettings(bound.request).pipe(Effect.provide(http))
      yield* applySettings(account, org, answer, bound.identity.cacheIdentity, sentAt)
    })

    /** Any failed read is a gap: the next send waits for a read that succeeds. The stored row stays for capture. */
    const readSettings = (account: string, org: OrgScope | undefined) =>
      Effect.suspend(() => fetchSettings(account, org)).pipe(
        Effect.catchCause((cause) =>
          Effect.sync(() => fresh.delete(keyOf(account, org))).pipe(
            Effect.andThen(log("settings could not be read", cause)),
          ),
        ),
      )

    const readTouched = Effect.fn("JolliToolActivity.readTouched")(function* () {
      const identity = yield* signedIn
      if (!identity) return
      const account = JolliToolActivityQueue.accountKey(identity)
      yield* Effect.forEach(
        [...touched].filter(([key]) => key.startsWith(`${account}\n`)),
        ([, org]) => readSettings(account, org),
        { discard: true },
      )
    })

    const capture = Effect.fn("JolliToolActivity.capture")(function* (org: OrgScope | undefined) {
      const identity = yield* signedIn
      if (!identity) return undefined
      const account = JolliToolActivityQueue.accountKey(identity)
      const stored = yield* queue.scope(account, JolliToolActivityEvent.scopeKey(org))
      if (!stored?.enabled || !stored.since) return undefined
      if (stored.notice_version !== JolliToolActivityEvent.TOOL_ACTIVITY_NOTICE_VERSION) return undefined
      const now = yield* Clock.currentTimeMillis
      if (stored.confirmed_at === null || now - stored.confirmed_at >= OFFLINE_LIMIT_MS) return undefined
      return { account, org, since: stored.since } satisfies Capture
    })

    const enqueue = Effect.fn("JolliToolActivity.enqueue")(function* (
      captured: Capture,
      sessionId: string,
      event: JolliToolActivityEvent.ToolEvent,
    ) {
      const encoded = JolliToolActivityEvent.encode(event)
      // Never queued: the upload would refuse it, and every event in its batch with it. Counted as dropped.
      if (!encoded) return yield* queue.addDropped(captured.account, JolliToolActivityEvent.scopeKey(captured.org), 1)
      yield* queue.enqueue(
        { account: captured.account, org: captured.org, sessionId, encoded, clock: clock.read() },
        yield* Clock.currentTimeMillis,
      )
    })

    const sessionStarted = Effect.fn("JolliToolActivity.sessionStarted")(function* (org: OrgScope | undefined) {
      const identity = yield* signedIn
      if (!identity) return
      const account = JolliToolActivityQueue.accountKey(identity)
      touched.set(keyOf(account, org), org)
      yield* readSettings(account, org).pipe(Effect.forkIn(scope))
    })

    const gatewayKnown = Effect.fn("JolliToolActivity.gatewayKnown")(function* (sessionId: string) {
      yield* queue.markKnown(sessionId, yield* Clock.currentTimeMillis)
    })

    const notice = Effect.fn("JolliToolActivity.notice")(function* (org: OrgScope | undefined) {
      const identity = yield* signedIn
      if (!identity) return noticeState(false, null)
      const account = JolliToolActivityQueue.accountKey(identity)
      if (!isFresh(identity, org)) yield* readSettings(account, org).pipe(Effect.timeoutOption(NOTICE_READ_TIMEOUT))
      const stored = yield* queue.scope(account, JolliToolActivityEvent.scopeKey(org))
      return noticeState(
        stored?.enabled === true &&
          stored.since !== null &&
          stored.notice_version !== JolliToolActivityEvent.TOOL_ACTIVITY_NOTICE_VERSION,
        noticeSignIn(identity),
      )
    })

    const acknowledge = Effect.fn("JolliToolActivity.acknowledge")(function* (
      org: OrgScope | undefined,
      version: number,
      signIn: string,
    ) {
      if (version !== JolliToolActivityEvent.TOOL_ACTIVITY_NOTICE_VERSION) return false
      const identity = yield* signedIn
      /**
       * ⚠ ONLY FOR THE SIGN-IN THE NOTICE WAS SHOWN TO. Another client can sign a different student in while the notice
       * is still on screen; saving the dismissal for whoever is signed in now would start reporting for a student who
       * never saw it.
       */
      if (!identity || noticeSignIn(identity) !== signIn) return false
      // Creates the scope row, off, when the setting has never been read on: the notice can be seen first.
      yield* queue.saveNotice(
        JolliToolActivityQueue.accountKey(identity),
        JolliToolActivityEvent.scopeKey(org),
        version,
      )
      return true
    })

    /** Scope key → when that scope may be sent again, and how many failed sends in a row set it. */
    const backoff = new Map<string, { readonly retryAt: number; readonly attempt: number }>()
    const serial = Semaphore.makeUnsafe(1)

    /**
     * Sends one batch, and the halves of it a 413 asks for. "next" lets the scope's next batch go; "stop" ends the
     * scope for this flush. Every row it was given is removed or released before it answers, and the batch's `dropped`
     * is either delivered or put back.
     */
    function deliver(target: Target, batch: Batch, renewed: boolean): Effect.Effect<Outcome> {
      return Effect.gen(function* () {
        const ids = batch.rows.map((row) => row.id)
        const giveBack = queue
          .release(ids, batch.until)
          .pipe(Effect.andThen(queue.returnDropped(target.account, target.scope, batch.dropped)))
        const bound = yield* auth.request(target.org).pipe(Effect.orElseSucceed(() => undefined))
        // ⚠ ANOTHER SIGN-IN SINCE THE PARTITION WAS CHOSEN. Its token is not this account's to send with, and these
        // events are not its to report: nothing goes out until this account's own sign-in is back.
        if (!bound || bound.identity.cacheIdentity !== target.signIn) {
          yield* giveBack
          return "stop"
        }
        const sentAt = yield* Clock.currentTimeMillis
        /**
         * ⚠ NO SEND THAT COULD OUTLAST ITS CLAIM. Once the claim ends, another process takes the same rows and the same
         * drops; the events are deduplicated by the gateway but the drops would be counted twice. A split or a renewal
         * can use up the claim: what is left goes next flush.
         */
        if (sentAt + SEND_TIMEOUT_MS > batch.until) {
          yield* giveBack
          return "stop"
        }
        const sent = sendToolEvents(
          bound.request,
          { events: batch.rows.map((row) => row.event), dropped: batch.dropped.count },
          sentAt,
          // The request's own bound is past this one, so an answer that stalls ends here, with no status.
          Duration.millis(SEND_TIMEOUT_MS + 5_000),
        ).pipe(Effect.provide(http))
        return yield* Effect.timeoutOrElse(sent, {
          duration: Duration.millis(SEND_TIMEOUT_MS),
          // No answer: whether it landed is unknown, so the batch is held as for a network failure.
          orElse: () =>
            Effect.fail(new JolliApiError({ path: TOOL_EVENTS_PATH, message: "Jolli request timed out: tool events" })),
        }).pipe(
          Effect.matchEffect({
            onSuccess: (answer) =>
              Effect.gen(function* () {
                yield* queue.remove(ids)
                yield* queue.settleDropped(target.account, target.scope, batch.dropped)
                backoff.delete(target.key)
                yield* applySettings(
                  target.account,
                  target.org,
                  { enabled: true, since: answer.since },
                  bound.identity.cacheIdentity,
                  sentAt,
                )
                // A new `since` dropped what is left under the old one; the scope starts again next flush.
                return answer.since === target.since ? "next" : "stop"
              }),
            onFailure: (error) =>
              refusedBatch(target, { batch, renewed, identity: bound.identity, token: bound.request.token }, error, {
                giveBack,
                sentAt,
              }),
          }),
        )
      })
    }

    function refusedBatch(
      target: Target,
      sent: {
        readonly batch: Batch
        readonly renewed: boolean
        readonly identity: AccountIdentity
        readonly token: string
      },
      error: JolliApiError,
      after: { readonly giveBack: Effect.Effect<void>; readonly sentAt: number },
    ): Effect.Effect<Outcome> {
      return Effect.gen(function* () {
        const batch = sent.batch
        const ids = batch.rows.map((row) => row.id)
        const status = error.status
        if (status === 413) {
          if (batch.rows.length === 1) {
            // Too large even alone: it can never be sent.
            yield* queue.remove(ids)
            yield* queue.addDropped(target.account, target.scope, 1)
            yield* queue.returnDropped(target.account, target.scope, batch.dropped)
            return "next"
          }
          const half = Math.ceil(batch.rows.length / 2)
          const rest = batch.rows.slice(half)
          const first = yield* deliver(
            target,
            { rows: batch.rows.slice(0, half), dropped: batch.dropped, until: batch.until },
            sent.renewed,
          )
          if (first === "stop") {
            yield* queue.release(
              rest.map((row) => row.id),
              batch.until,
            )
            return "stop"
          }
          return yield* deliver(target, { rows: rest, dropped: NO_DROPS, until: batch.until }, sent.renewed)
        }
        if (status === 401) {
          const renewable =
            !sent.renewed &&
            (yield* auth.refused({ identity: sent.identity, token: sent.token }).pipe(
              Effect.map((token) => token !== undefined),
              Effect.orElseSucceed(() => false),
            ))
          if (renewable) return yield* deliver(target, batch, true)
          // Held: the rows wait for this account's next sign-in, or age out. Until the backoff ends, neither a send nor
          // a refresh is tried again for this scope.
          yield* after.giveBack
          yield* backOff(target, undefined)
          return "stop"
        }
        // ⚠ ONLY THE GATEWAY'S OWN REFUSALS END OR DROP ANYTHING. It answers "off" as 404 `not_enabled` and a batch it
        // will never take as 400 `invalid_events`; the same status without its code is something in front of it (a
        // proxy, a CDN, a deploy) and says nothing about these events.
        if (status === 404 && error.code === "not_enabled") {
          // Released first: an answer older than what is stored leaves them queued, and they go again next flush.
          yield* after.giveBack
          yield* applySettings(target.account, target.org, { enabled: false, since: null }, target.signIn, after.sentAt)
          return "stop"
        }
        if (status === 400 && error.code === "invalid_events") {
          yield* queue.remove(ids)
          yield* queue.addDropped(target.account, target.scope, batch.rows.length)
          yield* queue.returnDropped(target.account, target.scope, batch.dropped)
          return "next"
        }
        // No answer, a 404 or 400 without the gateway's code, any other 4xx, a 5xx, or a 2xx that would not decode (a
        // proxy's page, not the gateway's answer): try again later.
        yield* after.giveBack
        yield* backOff(target, error.retryAfter)
        // A gap: the settings may have changed while nothing got through, so they are read before the next send.
        if (status === undefined) fresh.delete(target.key)
        return "stop"
      })
    }

    /**
     * Holds the scope until `retryAfter` seconds from now, capped at an hour, or without one for 2, 4, 8 … seconds,
     * capped at five minutes, counting every failed send in a row.
     */
    const backOff = Effect.fn("JolliToolActivity.backOff")(function* (target: Target, retryAfter: number | undefined) {
      const now = yield* Clock.currentTimeMillis
      const attempt = (backoff.get(target.key)?.attempt ?? 0) + 1
      const seconds =
        retryAfter === undefined
          ? Math.min(2 ** attempt, MAX_BACKOFF_SECONDS)
          : Math.min(retryAfter, MAX_RETRY_AFTER_SECONDS)
      backoff.set(target.key, { retryAt: now + seconds * 1000, attempt })
    })

    /**
     * Takes the scope's next batch, puts each event on the device's clock as it stands now, cuts the batch to
     * {@link MAX_BODY_BYTES} and sends it.
     *
     * ⚠ THE GATEWAY MOVES A BATCH BY ONE OFFSET, MEASURED AT THE SEND. An event captured before the clock was set
     * forward or back is moved here by that change first, so the offset is right for it too; a sleep moves nothing.
     * Only the copy that is sent is moved, so a batch sent again is moved again from what was captured.
     */
    const sendBatch = Effect.fn("JolliToolActivity.sendBatch")(function* (target: Target) {
      const now = yield* Clock.currentTimeMillis
      const reading = clock.read()
      const taken = yield* queue.take({
        account: target.account,
        scope: target.scope,
        since: target.since,
        now,
        leaveBooted: leaveBooted(reading),
      })
      if (!taken.length) return "stop" satisfies Outcome
      const rows = taken.map((row) => ({
        id: row.id,
        event: JolliToolActivityClock.moved(row.event, JolliToolActivityClock.shift(row.clock, reading)),
      }))
      const until = now + JolliToolActivityQueue.CLAIM_MS
      const dropped = yield* queue.claimDropped(target.account, target.scope, now)
      const fit = fitting(
        rows.map((row) => row.event),
        dropped.count,
      )
      yield* queue.release(
        rows.slice(fit).map((row) => row.id),
        until,
      )
      return yield* deliver(target, { rows: rows.slice(0, fit), dropped, until }, false)
    })

    /** Sends the scope's batches one after another, at most `left` of them, until one says stop. */
    function sendBatches(target: Omit<Target, "since">, left: number): Effect.Effect<void> {
      if (left === 0) return Effect.void
      return Effect.gen(function* () {
        const stored = yield* queue.scope(target.account, target.scope)
        if (!stored?.enabled || !stored.since) return
        if ((yield* sendBatch({ ...target, since: stored.since })) === "stop") return
        yield* sendBatches(target, left - 1)
      })
    }

    const flushPartition = Effect.fn("JolliToolActivity.flushPartition")(function* (
      identity: AccountIdentity,
      partition: { readonly scope: string; readonly org: OrgScope | undefined },
    ) {
      const account = JolliToolActivityQueue.accountKey(identity)
      const key = keyOf(account, partition.org)
      if ((backoff.get(key)?.retryAt ?? 0) > (yield* Clock.currentTimeMillis)) return
      // After any gap, and once per sign-in, the settings are read before the first POST.
      if (!isFresh(identity, partition.org)) yield* readSettings(account, partition.org)
      if (!isFresh(identity, partition.org)) return
      yield* sendBatches(
        { signIn: identity.cacheIdentity, account, org: partition.org, scope: partition.scope, key },
        MAX_BATCHES,
      )
    })

    /**
     * ⚠ ONLY THE SIGNED-IN ACCOUNT'S EVENTS GO, WITH ITS OWN CREDENTIAL. Another account's wait for that account to sign
     * in again, or age out after seven days.
     */
    const flush = Effect.fn("JolliToolActivity.flush")(function* () {
      const reading = clock.read()
      yield* queue.ageOut(yield* Clock.currentTimeMillis, reading, leaveBooted(reading))
      const identity = yield* signedIn
      if (!identity) return
      yield* Effect.forEach(
        yield* queue.partitions(JolliToolActivityQueue.accountKey(identity)),
        (partition) => quietly("events could not be sent", undefined, () => flushPartition(identity, partition)),
        { discard: true },
      )
    })

    const service: Interface = {
      capture: (org) => quietly("capture failed", undefined, () => capture(org)),
      enqueue: (captured, sessionId, event) =>
        quietly("event could not be queued", undefined, () => enqueue(captured, sessionId, event)),
      sessionStarted: (org) => quietly("settings read could not start", undefined, () => sessionStarted(org)),
      gatewayKnown: (sessionId) =>
        quietly("session could not be marked known", undefined, () => gatewayKnown(sessionId)),
      notice: (org) => quietly("notice could not be read", noticeState(false, null), () => notice(org)),
      acknowledge: (org, version, signIn) =>
        quietly("notice could not be acknowledged", false, () => acknowledge(org, version, signIn)),
      flush: () => quietly("flush failed", undefined, () => firstWait.pipe(Effect.andThen(serial.withPermit(flush())))),
    }
    return {
      service,
      readTouched: () => quietly("settings could not be read", undefined, readTouched),
      /** The flush as the service closes: it never waits for the boot's id, as exit has little time. */
      last: () => quietly("flush failed", undefined, () => serial.withPermit(flush())),
    }
  })
}

/**
 * The service with its timers: a flush every 10 seconds while any event is queued, the settings of every scope a
 * session started in every 5 minutes once a session has started, and a last flush of at most {@link EXIT_FLUSH_MS} as
 * its scope closes. The service is process-wide, so the scope that closes it is the background service's own: its
 * shutdown waits for this finalizer, under the ten seconds the CLI gives a signalled shutdown. No client process holds
 * a reporter, so none flushes on its own exit.
 *
 * ⚠ NO TIMER WHILE THERE IS NOTHING TO DO. An idle server keeps no sleep pending, so a workerd Durable Object can
 * hibernate (`packages/server/test/workerd.test.ts`): the flush loop waits on `wake` while the queue is empty, and the
 * settings loop starts at the first session.
 */
export function makeLayer(options: Omit<Options, "auth" | "queue" | "http"> = {}) {
  return Layer.effect(
    Service,
    Effect.gen(function* () {
      const auth = yield* JolliAuth.Service
      const database = yield* Database.Service
      const http = yield* HttpClient.HttpClient
      const queue = JolliToolActivityQueue.make(database)
      const built = yield* build({
        ...options,
        auth,
        queue,
        http: Layer.succeed(HttpClient.HttpClient, http),
      })
      // Added before the loops are forked, so it runs after they are interrupted. Interrupted at the cap, an upload
      // in flight keeps its rows claimed until the claim runs out, and the next start sends them.
      yield* Effect.addFinalizer(() =>
        built.last().pipe(Effect.timeoutOption(Duration.millis(EXIT_FLUSH_MS)), Effect.asVoid),
      )
      // Cleared before the queue is read, so an event queued after that read wakes the loop again.
      const wake = yield* Queue.sliding<void>(1)
      yield* Effect.gen(function* () {
        while (true) {
          yield* Queue.clear(wake)
          // A queue that cannot be read is taken to hold events: the flush logs what fails.
          if (!(yield* queue.queued().pipe(Effect.catchCause(() => Effect.succeed(true))))) {
            yield* Queue.take(wake)
            continue
          }
          yield* built.service.flush()
          yield* Effect.sleep(FLUSH_INTERVAL)
        }
      }).pipe(Effect.forkScoped({ startImmediately: true }))
      const started = yield* Deferred.make<void>()
      yield* Deferred.await(started).pipe(
        Effect.andThen(built.readTouched().pipe(Effect.delay(SETTINGS_INTERVAL), Effect.forever)),
        Effect.forkScoped,
      )
      return Service.of({
        ...built.service,
        enqueue: (captured, sessionId, event) =>
          built.service.enqueue(captured, sessionId, event).pipe(Effect.andThen(Queue.offer(wake, undefined))),
        sessionStarted: (org) =>
          built.service.sessionStarted(org).pipe(Effect.andThen(Deferred.succeed(started, undefined))),
      })
    }),
  )
}

export const node = makeGlobalNode({
  service: Service,
  layer: makeLayer(),
  deps: [JolliAuth.node, Database.node, httpClient],
})

interface Batch {
  readonly rows: ReadonlyArray<{ readonly id: number; readonly event: JolliToolActivityEvent.ToolEvent }>
  /** The scope's drops this batch reports, held until it lands. */
  readonly dropped: JolliToolActivityQueue.DroppedClaim
  /** When the claim on its rows ends: `take`'s `now` plus the queue's claim. */
  readonly until: number
}

/** A batch that reports no drops: the second half of a split, whose first half carries them. */
const NO_DROPS: JolliToolActivityQueue.DroppedClaim = { count: 0, until: 0 }

/** One account's org scope, as one flush sends it. */
interface Target {
  /** The sign-in the scope was chosen under: only its credential may send it. */
  readonly signIn: string
  readonly account: string
  readonly org: OrgScope | undefined
  readonly scope: string
  readonly key: string
  readonly since: string
}

type Outcome = "next" | "stop"

/**
 * How many of `events`, from the first, fit in one body with `dropped` under {@link MAX_BODY_BYTES}. Never fewer than
 * one: a single event over it is sent anyway, and a 413 drops it.
 */
export function fitting(events: ReadonlyArray<JolliToolActivityEvent.ToolEvent>, dropped: number) {
  // `{"events":[a,b],"dropped":n}` is the empty body, each event, and a comma between two.
  const size = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength
  const empty = size({ events: [], dropped })
  const totals = events.reduce<number[]>(
    (sums, event, index) => [...sums, (sums.at(-1) ?? empty) + size(event) + (index ? 1 : 0)],
    [],
  )
  const over = totals.findIndex((total) => total > MAX_BODY_BYTES)
  return over === -1 ? events.length : Math.max(over, 1)
}

/** The org a notice route asks about: an org-scoped course id's own, or the home org for a bare or missing one. */
export function orgOfCourse(courseId: string | undefined) {
  return courseId === undefined ? undefined : parseOrgScopedId(courseId)?.org
}

function keyOf(account: string, org: OrgScope | undefined) {
  return `${account}\n${JolliToolActivityEvent.scopeKey(org)}`
}

function noticeState(pending: boolean, signIn: string | null): NoticeState {
  return {
    pending,
    version: JolliToolActivityEvent.TOOL_ACTIVITY_NOTICE_VERSION,
    text: JolliToolActivityEvent.TOOL_ACTIVITY_NOTICE,
    signIn,
  }
}

/** A sign-in's id for the notice: opaque, and distinct for every sign-in identity, as its `cacheIdentity` is. */
export function noticeSignIn(identity: Pick<AccountIdentity, "cacheIdentity">) {
  return Hash.fast(`tool-activity-notice\n${identity.cacheIdentity}`)
}

/** Runs `effect`, answering `fallback` on any cause, a defect or a throw while building it included. */
function quietly<A, E>(what: string, fallback: A, effect: () => Effect.Effect<A, E>): Effect.Effect<A> {
  return Effect.suspend(effect).pipe(Effect.catchCause((cause) => log(what, cause).pipe(Effect.as(fallback))))
}

function log(what: string, cause: Cause.Cause<unknown>) {
  return Effect.logWarning(`Jolli: tool activity ${what}`, JolliToolActivityQueue.errorCategory(cause))
}
