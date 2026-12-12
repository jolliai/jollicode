export * as JolliToolActivity from "./tool-activity"

import { Cause, Clock, Context, Duration, Effect, Fiber, Layer, Schedule, Scope, Semaphore } from "effect"
import { FetchHttpClient, HttpClient } from "effect/unstable/http"
import { makeGlobalNode } from "../effect/app-node"
import { Flag } from "../flag/flag"
import { fetchToolEventSettings, JolliApiError, scopedRequest, sendToolEvents, TOOL_EVENTS_PATH } from "./api"
import { Hash } from "../util/hash"
import { groupChatOwner } from "./group-chat-cache"
import type { OrgScope } from "./org-scoped-id"
import { JolliSession } from "./session"
import { JolliStore } from "./store"
import { JolliToolActivityClock } from "./tool-activity-clock"
import { JolliToolActivityExit } from "./tool-activity-exit"
import {
  scopeKey,
  TOOL_ACTIVITY_NOTICE,
  TOOL_ACTIVITY_NOTICE_VERSION,
  type Surface,
  type ToolEvent,
  wireSafe,
} from "./tool-activity-event"
import { CLAIM_MS, type DroppedClaim, type ToolActivityQueue } from "./tool-activity-queue"

/** Offline, capture goes on only while the last confirmed "on" is younger than this. */
export const OFFLINE_LIMIT_MS = 24 * 60 * 60 * 1000
/** How long `notice` waits for a settings read before answering from what is stored. */
const NOTICE_READ_TIMEOUT = "2 seconds"
/** How often the settings of every scope a session started in are read again, on or off. */
const SETTINGS_INTERVAL = "5 minutes"
/** How often queued events are sent. */
const FLUSH_INTERVAL = "10 seconds"
/**
 * How long one upload may take, its answer's body included. The request's own timeout ends when the headers
 * arrive; a body that stalls after them would hold every later upload, which take turns.
 */
const SEND_TIMEOUT_MS = 30_000
/** The largest body one POST carries (96 KiB). The gateway takes up to 128 KiB. */
export const MAX_BODY_BYTES = 98_304
/** The most batches one org scope sends in one flush. */
const MAX_BATCHES = 50
/** The longest wait, in seconds, after a failure that came with no `Retry-After`. */
const MAX_BACKOFF_SECONDS = 300
/**
 * How long this process's first flush waits for it to read its boot's id, so that a process just started puts right
 * the rows queued in this boot. A read that takes longer is given up on: rows are then sent and aged out as captured
 * until it succeeds, as before readings were kept.
 */
export const BOOT_WAIT = "2 seconds"
/** The longest `Retry-After`, in seconds, that is honoured. */
export const MAX_RETRY_AFTER_SECONDS = 3600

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
   * The sign-in the notice was read for, opaque; `null` when nobody is signed in. Acknowledging hands it back, so
   * a dismissal counts only for the student it was shown to.
   */
  readonly signIn: string | null
}

export interface Interface {
  /** Whether a tool call starting now is reported, and under what. Never fails. */
  readonly capture: (org: OrgScope | undefined) => Effect.Effect<Capture | undefined>
  /** Queues a finished call. Never fails: a queue that cannot take it is logged, never shown. */
  readonly enqueue: (capture: Capture, sessionId: string, event: ToolEvent) => Effect.Effect<void>
  /** A bound session started in `org`: read its settings in the background and keep reading them. */
  readonly sessionStarted: (org: OrgScope | undefined) => Effect.Effect<void>
  /** The gateway knows this session, so its held events may be sent. Never fails. */
  readonly gatewayKnown: (sessionId: string) => Effect.Effect<void>
  /** Whether the student still has to be shown the notice for `org`. */
  readonly notice: (org: OrgScope | undefined) => Effect.Effect<NoticeState>
  /**
   * The student of `signIn` saw `version` of the notice for `org`. Any version but the current one, or any sign-in
   * but the current one, is ignored.
   */
  readonly acknowledge: (org: OrgScope | undefined, version: number, signIn: string) => Effect.Effect<void>
  readonly flush: () => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/JolliToolActivity") {}

/** Which client a report comes from. */
export function surfaceOf(): Surface {
  if (Flag.JOLLICODE_MANAGED_CLI) return "managed_cli"
  if (Flag.JOLLICODE_LOCKDOWN_STRICT) return "desktop"
  return "cli"
}

export interface Options {
  readonly session: JolliSession.Interface
  readonly queue: ToolActivityQueue
  /** Defaults to `fetch`. Tests pass a fake gateway. */
  readonly http?: Layer.Layer<HttpClient.HttpClient>
  /** Defaults to this device's clock. Tests pass one they set forward, back or to another boot. */
  readonly deviceClock?: JolliToolActivityClock.DeviceClock
}

/**
 * The service without its timers: nothing here runs on its own except the settings read `sessionStarted`
 * forks, so tests drive every read and flush by hand.
 */
export function make(options: Options): Effect.Effect<Interface, never, Scope.Scope> {
  return build(options).pipe(Effect.map((built) => built.service))
}

/**
 * THE CAPTURE DECISION AND THE SETTINGS THAT FEED IT.
 *
 * ⚠ PROCESS START COUNTS AS A GAP. `fresh` holds the scopes whose settings this process has read since its last
 * failed read, and it starts empty, so a `since` persisted by an earlier process is never trusted for sending
 * until it is read again: the flag may have been turned off and on while the app was closed.
 *
 * ⚠ SO DOES A SIGN-IN SWITCH. Each read is filed under the `cache_key` it was made with, and a scope is fresh only
 * while that is still the current sign-in's. Every sign-in mints a new one, so after A → B → A, A reads its
 * settings again first: while B was signed in, nobody read A's.
 *
 * ⚠ NOTHING HERE MAY FAIL THE TOOL PATH. `capture`, `enqueue` and `gatewayKnown` catch every cause, defects
 * from the queue's `orDie` (`SQLITE_BUSY`) included, and log the error's name only.
 */
function build(options: Options) {
  return Effect.gen(function* () {
    const scope = yield* Scope.Scope
    const http = options.http ?? FetchHttpClient.layer
    const session = options.session
    const queue = options.queue
    const clock = options.deviceClock ?? JolliToolActivityClock.make()
    const deviceClock = clock.read
    /** The read of this boot's id, which never fails. */
    const bootRead = yield* clock.load.pipe(Effect.forkIn(scope))
    let bootWaited = false
    let bootWaitOver = false
    /**
     * The first flush, which runs as the service starts, waits up to {@link BOOT_WAIT} for the boot's id, outside the
     * flush lock; no later one waits, and the flush at exit never does.
     */
    const firstWait = () =>
      Effect.suspend(() => {
        if (bootWaited) return Effect.void
        bootWaited = true
        // Over only once the read is done or BOOT_WAIT has passed: a flush interrupted as the service closes has not
        // waited, and the flush at exit that follows must still leave the rows with a boot.
        return Fiber.join(bootRead).pipe(
          Effect.timeoutOption(BOOT_WAIT),
          Effect.tap(() =>
            Effect.sync(() => {
              bootWaitOver = true
            }),
          ),
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              bootWaited = false
            }),
          ),
          Effect.asVoid,
        )
      })
    /**
     * ⚠ ONLY WHILE THE FIRST FLUSH IS STILL WAITING FOR THE BOOT'S ID are the rows with a boot left alone, as a flush
     * that does not wait (another timer's, or the one at exit) cannot yet tell whether they are of this boot. Once the
     * wait is over, they go as captured until the id is read: left any longer, they would pile up for as long as the
     * id cannot be read.
     */
    const leaveBooted = (clock: JolliToolActivityClock.Reading) => !bootWaitOver && clock.boot === undefined
    /** Scope key → the `cache_key` of the sign-in whose read made it fresh. */
    const fresh = new Map<string, string>()
    const touched = new Map<string, OrgScope | undefined>()

    const signedIn = () => session.current().pipe(Effect.map((row) => (row?.base_url ? row : undefined)))
    const currentAccount = () => signedIn().pipe(Effect.map((row) => (row ? groupChatOwner(row) : undefined)))
    /** Whether `row`'s settings for `org` were read by this sign-in since its last failed read. */
    const isFresh = (row: JolliStore.Row, org: OrgScope | undefined) =>
      fresh.get(keyOf(groupChatOwner(row), org)) === row.cache_key

    /**
     * Stores an answer to a request sent at `sentAt`. Off, nothing queued for the scope was asked for; a new
     * `since` restarts reporting, so what was captured under the old one is never sent. The notice the student saw
     * is kept either way. An answer to a request older than the stored one's is ignored (see the queue's
     * `applySettings`); the scope is fresh all the same, since what is stored is newer than this read.
     */
    const applySettings = Effect.fn("JolliToolActivity.applySettings")(function* (
      account: string,
      org: OrgScope | undefined,
      answer: { readonly enabled: boolean; readonly since: string | null },
      identity: string,
      sentAt: number,
    ) {
      yield* queue.applySettings({
        account,
        scope: scopeKey(org),
        enabled: answer.enabled,
        since: answer.since,
        sentAt,
      })
      fresh.set(keyOf(account, org), identity)
    })

    const fetchSettings = Effect.fn("JolliToolActivity.fetchSettings")(function* (
      account: string,
      org: OrgScope | undefined,
    ) {
      const request = yield* session.request()
      const row = yield* session.current()
      // Another sign-in between choosing the account and asking for its credential: its token is not this
      // account's to use, and its answer is not this account's to store.
      if (!request || !row || groupChatOwner(row) !== account || request.identity !== row.cache_key) return
      const sentAt = yield* Clock.currentTimeMillis
      // ⚠ A 404 IS A FAILED READ, NOT "OFF". The route answers every signed-in read, off included, with its settings;
      // a 404 is something in front of it (a proxy, an ingress, a server without the route), and taking it as off
      // would throw the queue away.
      const answer = yield* fetchToolEventSettings(scopedRequest(request, org)).pipe(Effect.provide(http))
      yield* applySettings(account, org, answer, request.identity, sentAt)
    })

    /** Any failed read is a gap: the next send waits for a read that succeeds. */
    const readSettings = (account: string, org: OrgScope | undefined) =>
      Effect.suspend(() => fetchSettings(account, org)).pipe(
        Effect.catchCause((cause) =>
          Effect.sync(() => fresh.delete(keyOf(account, org))).pipe(
            Effect.andThen(log("settings could not be read", cause)),
          ),
        ),
      )

    const readTouched = Effect.fn("JolliToolActivity.readTouched")(function* () {
      const account = yield* currentAccount()
      if (!account) return
      yield* Effect.forEach(
        [...touched].filter(([key]) => key.startsWith(`${account}\n`)),
        ([, org]) => readSettings(account, org),
        { discard: true },
      )
    })

    const capture = Effect.fn("JolliToolActivity.capture")(function* (org: OrgScope | undefined) {
      const account = yield* currentAccount()
      if (!account) return undefined
      const stored = yield* queue.scope(account, scopeKey(org))
      if (!stored?.enabled || !stored.since) return undefined
      if (stored.notice_version !== TOOL_ACTIVITY_NOTICE_VERSION) return undefined
      const now = yield* Clock.currentTimeMillis
      if (stored.confirmed_at === null || now - stored.confirmed_at >= OFFLINE_LIMIT_MS) return undefined
      return { account, org, since: stored.since } satisfies Capture
    })

    const enqueue = Effect.fn("JolliToolActivity.enqueue")(function* (
      capture: Capture,
      sessionId: string,
      event: ToolEvent,
    ) {
      const wire = wireSafe(event)
      // Never queued: the upload would refuse it, and every event in its batch with it. Counted as dropped.
      if (!wire) return yield* queue.addDropped(capture.account, scopeKey(capture.org), 1)
      yield* queue.enqueue({
        account: capture.account,
        org: capture.org,
        sessionId,
        event: wire,
        clock: deviceClock(),
      })
    })

    const sessionStarted = Effect.fn("JolliToolActivity.sessionStarted")(function* (org: OrgScope | undefined) {
      const account = yield* currentAccount()
      if (!account) return
      touched.set(keyOf(account, org), org)
      yield* readSettings(account, org).pipe(Effect.forkIn(scope))
    })

    const gatewayKnown = Effect.fn("JolliToolActivity.gatewayKnown")(function* (sessionId: string) {
      yield* queue.markKnown(sessionId, yield* Clock.currentTimeMillis)
    })

    const notice = Effect.fn("JolliToolActivity.notice")(function* (org: OrgScope | undefined) {
      const row = yield* signedIn()
      if (!row) return noticeState(false, null)
      const account = groupChatOwner(row)
      if (!isFresh(row, org)) yield* readSettings(account, org).pipe(Effect.timeoutOption(NOTICE_READ_TIMEOUT))
      const stored = yield* queue.scope(account, scopeKey(org))
      return noticeState(
        stored?.enabled === true && stored.since !== null && stored.notice_version !== TOOL_ACTIVITY_NOTICE_VERSION,
        noticeSignIn(row),
      )
    })

    const acknowledge = Effect.fn("JolliToolActivity.acknowledge")(function* (
      org: OrgScope | undefined,
      version: number,
      signIn: string,
    ) {
      if (version !== TOOL_ACTIVITY_NOTICE_VERSION) return
      const row = yield* signedIn()
      /**
       * ⚠ ONLY FOR THE SIGN-IN THE NOTICE WAS SHOWN TO. Another process can sign a different student in while the
       * notice is still on screen; saving the dismissal for whoever is signed in now would start reporting for a
       * student who never saw it.
       */
      if (!row || noticeSignIn(row) !== signIn) return
      // Creates the scope row, off, when the flag has never been read on: the notice can be seen first.
      yield* queue.saveNotice(groupChatOwner(row), scopeKey(org), version)
    })

    /** Scope key → when that scope may be sent again, and how many failed sends in a row set it. */
    const backoff = new Map<string, { readonly retryAt: number; readonly attempt: number }>()
    const serial = Semaphore.makeUnsafe(1)

    /**
     * Sends one batch, and the halves of it a 413 asks for. "next" lets the scope's next batch go; "stop" ends
     * the scope for this flush. Every row it was given is removed or released before it answers, and the
     * batch's `dropped` is either delivered or put back.
     */
    function deliver(target: Target, batch: Batch, renewed: boolean): Effect.Effect<Outcome> {
      return Effect.gen(function* () {
        const ids = batch.rows.map((row) => row.id)
        const giveBack = queue
          .release(ids, batch.until)
          .pipe(Effect.andThen(queue.returnDropped(target.account, target.scope, batch.dropped)))
        const request = yield* session.request().pipe(Effect.orElseSucceed(() => undefined))
        // ⚠ ANOTHER SIGN-IN SINCE THE PARTITION WAS CHOSEN. Its token is not this account's to send with, and
        // these events are not its to report: nothing goes out until this account's own sign-in is back.
        if (!request || request.identity !== target.row.cache_key) {
          yield* giveBack
          return "stop"
        }
        const sentAt = yield* Clock.currentTimeMillis
        /**
         * ⚠ NO SEND THAT COULD OUTLAST ITS CLAIM. Once the claim ends, another process sharing the store takes the
         * same rows and the same drops; the events are deduplicated by the gateway but the drops would be counted
         * twice. A split or a renewal can use up the claim: what is left goes next flush.
         */
        if (sentAt + SEND_TIMEOUT_MS > batch.until) {
          yield* giveBack
          return "stop"
        }
        const sent = sendToolEvents(
          scopedRequest(request, target.org),
          { events: batch.rows.map((row) => row.event), dropped: batch.dropped.count },
          sentAt,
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
                  request.identity,
                  sentAt,
                )
                // A new `since` dropped what is left under the old one; the scope starts again next flush.
                return answer.since === target.since ? "next" : "stop"
              }),
            onFailure: (error) => refusedBatch(target, batch, renewed, request.token, error, giveBack, sentAt),
          }),
        )
      })
    }

    function refusedBatch(
      target: Target,
      batch: Batch,
      renewed: boolean,
      token: string,
      error: JolliApiError,
      giveBack: Effect.Effect<void>,
      sentAt: number,
    ): Effect.Effect<Outcome> {
      return Effect.gen(function* () {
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
            renewed,
          )
          if (first === "stop") {
            yield* queue.release(
              rest.map((row) => row.id),
              batch.until,
            )
            return "stop"
          }
          return yield* deliver(target, { rows: rest, dropped: NO_DROPS, until: batch.until }, renewed)
        }
        if (status === 401) {
          const renewable =
            !renewed &&
            (yield* session.refused(token).pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            ))
          if (renewable) return yield* deliver(target, batch, true)
          // Held: the rows wait for this account's next sign-in, or age out. Until the backoff ends, neither a
          // send nor a refresh is tried again for this scope.
          yield* giveBack
          yield* backOff(target, undefined)
          return "stop"
        }
        // ⚠ ONLY THE GATEWAY'S OWN REFUSALS END OR DROP ANYTHING. It answers "off" as 404 `not_enabled` and a batch
        // it will never take as 400 `invalid_events`; the same status without its code is something in front of it
        // (a proxy, a CDN, a deploy, a request it could not place) and says nothing about these events.
        if (status === 404 && error.code === "not_enabled") {
          // Released first: an answer older than what is stored leaves them queued, and they go again next flush.
          yield* giveBack
          yield* applySettings(
            target.account,
            target.org,
            { enabled: false, since: null },
            target.row.cache_key,
            sentAt,
          )
          return "stop"
        }
        // Any other 4xx says nothing about the batch (an auth layer, a proxy), so it is held like a 5xx rather than
        // throwing up to a queue's worth away in one flush.
        if (status === 400 && error.code === "invalid_events") {
          yield* queue.remove(ids)
          yield* queue.addDropped(target.account, target.scope, batch.rows.length)
          yield* queue.returnDropped(target.account, target.scope, batch.dropped)
          return "next"
        }
        // No answer, a 404 or 400 without the gateway's code, any other 4xx, a 5xx, or a 2xx that would not decode
        // (a proxy's page, not the gateway's answer): try again later.
        yield* giveBack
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
      const clock = deviceClock()
      const taken = yield* queue.take({
        account: target.account,
        scope: target.scope,
        since: target.since,
        now,
        leaveBooted: leaveBooted(clock),
      })
      if (!taken.length) return "stop" satisfies Outcome
      const rows = taken.map((row) => ({
        id: row.id,
        event: JolliToolActivityClock.moved(row.event, JolliToolActivityClock.shift(row.clock, clock)),
      }))
      const until = now + CLAIM_MS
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

    const flushPartition = Effect.fn("JolliToolActivity.flushPartition")(function* (
      row: JolliStore.Row,
      account: string,
      partition: { readonly scope: string; readonly org: OrgScope | undefined },
    ) {
      const key = keyOf(account, partition.org)
      if ((backoff.get(key)?.retryAt ?? 0) > (yield* Clock.currentTimeMillis)) return
      // After any gap, and once per sign-in, the settings are read before the first POST.
      if (!isFresh(row, partition.org)) yield* readSettings(account, partition.org)
      if (!isFresh(row, partition.org)) return
      yield* sendBatches({ row, account, org: partition.org, scope: partition.scope, key }, MAX_BATCHES)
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

    /**
     * ⚠ ONLY THE SIGNED-IN ACCOUNT'S EVENTS GO, WITH ITS OWN CREDENTIAL. Another account's wait for that account
     * to sign in again, or age out after seven days.
     */
    const flush = Effect.fn("JolliToolActivity.flush")(function* () {
      const clock = deviceClock()
      yield* queue.ageOut(yield* Clock.currentTimeMillis, clock, leaveBooted(clock))
      const row = yield* signedIn()
      if (!row) return
      const account = groupChatOwner(row)
      yield* Effect.forEach(
        yield* queue.partitions(account),
        (partition) => quietly("events could not be sent", undefined, () => flushPartition(row, account, partition)),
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
        quietly("notice could not be acknowledged", undefined, () => acknowledge(org, version, signIn)),
      // Runs on timers: one at a time, and it never fails.
      flush: () =>
        quietly("flush failed", undefined, () => firstWait().pipe(Effect.andThen(serial.withPermit(flush())))),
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
 * The service with its timers: a flush every 10 seconds, the settings of every scope a session started in every
 * 5 minutes, and a last flush as it closes or, since nothing shipped closes it, as the process exits
 * (`JolliToolActivityExit`). `http` defaults to `fetch`; tests pass a fake gateway.
 */
export function makeLayer(http?: Layer.Layer<HttpClient.HttpClient>, deviceClock?: JolliToolActivityClock.DeviceClock) {
  return Layer.effect(
    Service,
    Effect.gen(function* () {
      const session = yield* JolliSession.Service
      const store = yield* JolliStore.Service
      if (!store.toolActivity) return Service.of(disabled)
      const built = yield* build({
        session,
        queue: store.toolActivity,
        ...(http ? { http } : {}),
        ...(deviceClock ? { deviceClock } : {}),
      })
      const last = built.last().pipe(Effect.timeout(JolliToolActivityExit.TIMEOUT_MS), Effect.ignore)
      // Added before the loops are forked, so it runs after they are interrupted.
      yield* Effect.addFinalizer(() => last)
      // ⚠ NO SHIPPED SURFACE CLOSES THIS SCOPE: each exit path runs the last flush through the exit registry, with
      // what the timers run with — the loggers included.
      const context = yield* Effect.context()
      yield* Effect.acquireRelease(
        Effect.sync(() => JolliToolActivityExit.register(() => Effect.runPromiseWith(context)(last))),
        (unregister) => Effect.sync(unregister),
      )
      yield* built.service.flush().pipe(Effect.repeat(Schedule.spaced(FLUSH_INTERVAL)), Effect.forkScoped)
      yield* built.readTouched().pipe(Effect.repeat(Schedule.spaced(SETTINGS_INTERVAL)), Effect.forkScoped)
      return Service.of(built.service)
    }),
  )
}

const layer = makeLayer()

export const node = makeGlobalNode({ service: Service, layer, deps: [JolliSession.node, JolliStore.node] })

/** A store with no queue reports nothing. */
const disabled: Interface = {
  capture: () => Effect.succeed(undefined),
  enqueue: () => Effect.void,
  sessionStarted: () => Effect.void,
  gatewayKnown: () => Effect.void,
  notice: () => Effect.succeed(noticeState(false, null)),
  acknowledge: () => Effect.void,
  flush: () => Effect.void,
}

interface Batch {
  readonly rows: ReadonlyArray<{ readonly id: number; readonly event: ToolEvent }>
  /** The scope's drops this batch reports, held until it lands. */
  readonly dropped: DroppedClaim
  /** When the claim on its rows ends: `take`'s `now` plus {@link CLAIM_MS}. */
  readonly until: number
}

/** A batch that reports no drops: the second half of a split, whose first half carries them. */
const NO_DROPS: DroppedClaim = { count: 0, until: 0 }

/** One account's org scope, as one flush sends it. */
interface Target {
  /** The sign-in the scope was chosen under: only its credential may send it. */
  readonly row: JolliStore.Row
  readonly account: string
  readonly org: OrgScope | undefined
  readonly scope: string
  readonly key: string
  readonly since: string
}

type Outcome = "next" | "stop"

/**
 * How many of `events`, from the first, fit in one body with `dropped` under {@link MAX_BODY_BYTES}. Never fewer
 * than one: a single event over it is sent anyway, and a 413 drops it.
 */
export function fitting(events: ReadonlyArray<ToolEvent>, dropped: number) {
  // `{"events":[a,b],"dropped":n}` is the empty body, each event, and a comma between two.
  const empty = Buffer.byteLength(JSON.stringify({ events: [], dropped }))
  const totals = events.reduce<number[]>(
    (sums, event, index) => [
      ...sums,
      (sums.at(-1) ?? empty) + Buffer.byteLength(JSON.stringify(event)) + (index ? 1 : 0),
    ],
    [],
  )
  const over = totals.findIndex((total) => total > MAX_BODY_BYTES)
  return over === -1 ? events.length : Math.max(over, 1)
}

function keyOf(account: string, org: OrgScope | undefined) {
  return `${account}\n${scopeKey(org)}`
}

function noticeState(pending: boolean, signIn: string | null): NoticeState {
  return { pending, version: TOOL_ACTIVITY_NOTICE_VERSION, text: TOOL_ACTIVITY_NOTICE, signIn }
}

/** A sign-in's id for the notice: opaque, and distinct for every sign-in, as its `cache_key` is. */
export function noticeSignIn(row: JolliStore.Row) {
  return Hash.fast(`tool-activity-notice\n${row.cache_key}`)
}

/** Runs `effect`, answering `fallback` on any cause, a defect or a throw while building it included. */
function quietly<A, E>(what: string, fallback: A, effect: () => Effect.Effect<A, E>): Effect.Effect<A> {
  return Effect.suspend(effect).pipe(Effect.catchCause((cause) => log(what, cause).pipe(Effect.as(fallback))))
}

/** The error's name alone: a cause can carry a request, and a request a credential. */
function log(what: string, cause: Cause.Cause<unknown>) {
  const error = Cause.squash(cause)
  const name =
    typeof error === "object" && error !== null && "_tag" in error && typeof error._tag === "string"
      ? error._tag
      : error instanceof Error
        ? error.name
        : "unknown"
  return Effect.logWarning(`Jolli: tool activity ${what}`, { error: name })
}
