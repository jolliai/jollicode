import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { asc } from "drizzle-orm"
import { Clock, Effect, Exit, Fiber, Layer, Scope } from "effect"
import { TestClock } from "effect/testing"
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/unstable/http"
import { Database } from "../src/database/database"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { groupChatOwner } from "../src/jolli/group-chat-cache"
import type { OrgScope } from "../src/jolli/org-scoped-id"
import { JolliSession } from "../src/jolli/session"
import { JolliToolActivityEventTable } from "../src/jolli/sql"
import { JolliStore } from "../src/jolli/store"
import { JolliToolActivityClock } from "../src/jolli/tool-activity-clock"
import {
  BOOT_WAIT,
  make,
  makeLayer,
  MAX_BODY_BYTES,
  MAX_RETRY_AFTER_SECONDS,
  noticeSignIn,
  OFFLINE_LIMIT_MS,
  Service,
  surfaceOf,
  type Interface,
} from "../src/jolli/tool-activity"
import {
  scopeKey,
  TOOL_ACTIVITY_NOTICE,
  TOOL_ACTIVITY_NOTICE_VERSION,
  type ToolEvent,
} from "../src/jolli/tool-activity-event"
import { CLAIM_MS, MAX_EVENT_AGE, type ToolActivityQueue } from "../src/jolli/tool-activity-queue"
import { JolliToolActivityExit } from "../src/jolli/tool-activity-exit"

const TENANT = "https://acme.jolli.ai"
const ORG = { tenantSlug: "acme", orgSlug: "cs" }
const OTHER_ORG = { tenantSlug: "acme", orgSlug: "math" }
const S1 = "2026-12-01T00:00:00.000Z"
const S2 = "2026-12-05T00:00:00.000Z"
const SETTINGS = "GET /api/jollicode/tool-events/settings"
const POST = "POST /api/jollicode/tool-events"

const on = (since: string) => ({ enabled: true, since })
const OFF = { enabled: false, since: null }

const ENV = ["JOLLICODE_JOLLI_TOKEN", "JOLLICODE_JOLLI_BASE_URL", "JOLLICODE_MANAGED_CLI", "JOLLICODE_LOCKDOWN_STRICT"]
const saved = new Map<string, string | undefined>()
beforeEach(() => {
  for (const key of ENV) {
    saved.set(key, process.env[key])
    delete process.env[key]
  }
})
afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

type Answer = { readonly enabled: boolean; readonly since: string | null } | 404 | "offline"
/** How the gateway answers one POST: a status, a status with headers, no answer at all, or a crash. */
type PostAnswer =
  | number
  | { readonly status: number; readonly headers: Record<string, string> }
  | "offline"
  | "die"
  /** A 200 whose body is a proxy's page, not the gateway's JSON. */
  | "garbled"
  /** A status answered by something in front of the gateway: its own page, without the gateway's code. */
  | { readonly status: number; readonly page: true }
  /** A 200 whose headers arrive and whose body never does. */
  | "stall"

interface Post {
  readonly org: string
  readonly token: string
  readonly bytes: number
  readonly status: number | "offline" | "garbled" | "stall"
  readonly events: ReadonlyArray<ToolEvent>
  readonly dropped: number
  /** The device's clock as it sent the batch, from its `x-jolli-sent-at` header. */
  readonly sentAt: string | undefined
}

/** A gateway whose answers the test changes as it goes, recording every request it gets. */
function gateway(initial: Answer) {
  const state = {
    answer: initial,
    requests: [] as string[],
    posts: [] as Post[],
    /** Answers for the next POSTs, in order. Once they run out: a 200 carrying the current `since`. */
    postAnswers: [] as PostAnswer[],
    /** A POST body over this many bytes is answered 413. */
    maxBytes: Number.POSITIVE_INFINITY,
    /** Access tokens a POST is answered 401 for. */
    rejected: new Set<string>(),
  }
  const offline = (request: HttpClientRequest.HttpClientRequest) =>
    Effect.fail(
      new HttpClientError.HttpClientError({
        reason: new HttpClientError.TransportError({ request, description: "getaddrinfo ENOTFOUND" }),
      }),
    )
  const post = (request: HttpClientRequest.HttpClientRequest) => {
    const text = request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : ""
    const body = JSON.parse(text) as { events: ToolEvent[]; dropped: number }
    const token = (request.headers.authorization ?? "").replace(/^Bearer /, "")
    const bytes = Buffer.byteLength(text)
    const next = state.postAnswers.shift()
    const record = (status: Post["status"]) =>
      state.posts.push({
        org: request.headers["x-org-slug"] ?? "-",
        token,
        bytes,
        status,
        events: body.events,
        dropped: body.dropped,
        sentAt: request.headers["x-jolli-sent-at"],
      })
    if (next === "die") throw new Error("the gateway crashed")
    if (next === "offline") {
      record("offline")
      return offline(request)
    }
    if (next === "garbled") {
      record("garbled")
      return Effect.succeed(HttpClientResponse.fromWeb(request, new Response("<html>Gateway</html>", { status: 200 })))
    }
    if (next === "stall") {
      record("stall")
      const never = new ReadableStream({ start() {} })
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(never, { status: 200, headers: { "content-type": "application/json" } }),
        ),
      )
    }
    if (typeof next === "object" && "page" in next) {
      record(next.status)
      return Effect.succeed(
        HttpClientResponse.fromWeb(request, new Response("<html>Not here</html>", { status: next.status })),
      )
    }
    const [status, headers] = state.rejected.has(token)
      ? [401, {}]
      : bytes > state.maxBytes
        ? [413, {}]
        : typeof next === "number"
          ? [next, {}]
          : next
            ? [next.status, next.headers]
            : [200, {}]
    record(status)
    const since = typeof state.answer === "object" ? state.answer.since : null
    // The gateway's own refusals, with the codes it answers them with.
    const code = ({ 400: "invalid_events", 404: "not_enabled", 413: "events_too_large" } as Record<number, string>)[
      status
    ]
    const response =
      status === 200
        ? Response.json({ accepted: body.events.length, duplicates: 0, rejected: {}, since }, { status })
        : Response.json(code ? { code } : { error: "No" }, { status, headers })
    return Effect.succeed(HttpClientResponse.fromWeb(request, response))
  }
  const layer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request: HttpClientRequest.HttpClientRequest) =>
      Effect.suspend(() => {
        const url = new URL(request.url)
        state.requests.push(`${request.method} ${url.pathname} ${request.headers["x-org-slug"] ?? "-"}`)
        if (request.method === "POST") return post(request)
        if (state.answer === "offline") return offline(request)
        const response =
          state.answer === 404
            ? Response.json({ error: "Not found" }, { status: 404 })
            : Response.json(state.answer, { status: 200 })
        return Effect.succeed(HttpClientResponse.fromWeb(request, response))
      }),
    ),
  )
  return { state, layer }
}

interface Harness {
  readonly activity: Interface
  readonly gateway: ReturnType<typeof gateway>
  readonly queue: ToolActivityQueue
  readonly account: string
  readonly store: JolliStore.Interface
  readonly database: Database.Interface
}

const services = LayerNode.group([JolliSession.node, JolliStore.node, Database.node])

interface RunOptions {
  readonly queue?: (queue: ToolActivityQueue) => ToolActivityQueue
  readonly session?: (session: JolliSession.Interface, store: JolliStore.Interface) => JolliSession.Interface
  readonly testClock?: boolean
  /** The device's clock, its boot id already read. Defaults to {@link STEADY_CLOCK}. */
  readonly deviceClock?: () => JolliToolActivityClock.Reading
  /** The device's clock with the read of its boot id: overrides `deviceClock`. */
  readonly device?: JolliToolActivityClock.DeviceClock
}

/**
 * A device clock whose boot id is already read and that never changes, so no test reads the real one: on a machine
 * where it cannot be read, a test on the test clock would wait for its retries forever.
 */
const STEADY_CLOCK: JolliToolActivityClock.DeviceClock = {
  read: () => ({ boot: "boot-test", base: 1_765_000_000_000 }),
  load: Effect.void,
}

function run(
  initial: Answer,
  body: (h: Harness) => Effect.Effect<void, unknown, Scope.Scope>,
  options: RunOptions = {},
) {
  const program = Effect.gen(function* () {
    if (options.testClock) yield* TestClock.setTime(Date.now())
    const store = yield* JolliStore.Service
    const session = yield* JolliSession.Service
    const database = yield* Database.Service
    const row = yield* signIn(store, "usr_1")
    const queue = store.toolActivity!
    const fake = gateway(initial)
    const activity = yield* make({
      session: options.session?.(session, store) ?? session,
      queue: options.queue?.(queue) ?? queue,
      http: fake.layer,
      deviceClock: options.device ?? { read: options.deviceClock ?? STEADY_CLOCK.read, load: Effect.void },
    })
    yield* body({ activity, gateway: fake, queue, account: groupChatOwner(row), store, database })
  })
  return Effect.runPromise(
    program.pipe(
      options.testClock ? Effect.provide(TestClock.layer()) : (effect) => effect,
      Effect.provide(AppNodeBuilder.build(services, [[Database.node, Database.layerFromPath(":memory:")]])),
      Effect.scoped,
    ),
  )
}

function signIn(store: JolliStore.Interface, subject: string | undefined, accessToken = `access-${subject}`) {
  return store.persist({
    subject,
    baseUrl: TENANT,
    accessToken,
    refreshToken: `refresh-${subject}`,
    expiry: Date.now() + 30 * 24 * 60 * 60 * 1000,
  })
}

/** Waits until the forked settings read has stored `answer` for `org`. */
function settled(
  h: Harness,
  org: OrgScope | undefined,
  answer: { enabled: boolean; since: string | null },
  account = h.account,
) {
  return until(() =>
    h.queue
      .scope(account, scopeKey(org))
      .pipe(
        Effect.map((row) => row?.enabled === answer.enabled && row.since === answer.since && row.confirmed_at !== null),
      ),
  )
}

function until(check: () => Effect.Effect<boolean>, tries = 400): Effect.Effect<void> {
  return Effect.gen(function* () {
    if (yield* check()) return
    if (tries === 0) return yield* Effect.die(new Error("the condition never held"))
    // Real time, not the Effect clock, so a test clock cannot stall the wait.
    yield* Effect.promise(() => Bun.sleep(5))
    yield* until(check, tries - 1)
  })
}

/** A tool call: queued when the service captures it, and the capture it ran under. */
function call(
  h: Harness,
  org: OrgScope | undefined,
  executionId: string,
  fields: Partial<ToolEvent> = {},
  sessionId = "ses_1",
) {
  return Effect.gen(function* () {
    const captured = yield* h.activity.capture(org)
    if (captured)
      yield* h.activity.enqueue(captured, sessionId, {
        ...toolEvent(executionId, captured.since),
        sessionId,
        ...fields,
      })
    return captured
  })
}

/**
 * Like {@link call}, but files the event in the queue as given: a test of the queue's bounds or the upload's size
 * limits needs events larger than any name the upload accepts, which `enqueue` would send as `null`.
 */
function raw(h: Harness, org: OrgScope | undefined, executionId: string, fields: Partial<ToolEvent> = {}) {
  return Effect.gen(function* () {
    const captured = yield* h.activity.capture(org)
    if (captured)
      yield* h.queue.enqueue({
        account: captured.account,
        org: captured.org,
        sessionId: "ses_1",
        event: { ...toolEvent(executionId, captured.since), sessionId: "ses_1", ...fields },
      })
    return captured
  })
}

/** The sign-in the notice would name now. */
function signInNow(h: Harness) {
  return h.store.active().pipe(Effect.map((row) => noticeSignIn(row!)))
}

/** The signed-in account. */
function accountNow(h: Harness) {
  return h.store.active().pipe(Effect.map((row) => groupChatOwner(row!)))
}

/**
 * The signed-in student is reporting in `org`: the notice seen, the settings read, and the gateway knowing
 * `sessionId`.
 */
function ready(h: Harness, org: OrgScope | undefined, sessionId = "ses_1") {
  return Effect.gen(function* () {
    const account = yield* accountNow(h)
    const answer = h.gateway.state.answer
    if (typeof answer !== "object") return yield* Effect.die(new Error("ready needs the settings on"))
    yield* h.activity.acknowledge(org, TOOL_ACTIVITY_NOTICE_VERSION, yield* signInNow(h))
    yield* h.activity.sessionStarted(org)
    yield* settled(h, org, answer, account)
    yield* h.activity.gatewayKnown(sessionId)
  })
}

/** The execution ids the gateway accepted, in the order it got them. */
function delivered(fake: ReturnType<typeof gateway>) {
  return fake.state.posts
    .filter((post) => post.status === 200)
    .flatMap((post) => post.events.map((event) => event.executionId))
}

function queued(h: Harness) {
  return h.database.db
    .select({ execution: JolliToolActivityEventTable.execution_id, since: JolliToolActivityEventTable.since })
    .from(JolliToolActivityEventTable)
    .orderBy(asc(JolliToolActivityEventTable.id))
    .all()
    .pipe(Effect.orDie)
}

const posts = (h: Harness) => h.gateway.state.requests.filter((request) => request.startsWith("POST"))

describe("JolliToolActivity", () => {
  test("captures nothing while agentActivity is off", () =>
    run(OFF, (h) =>
      Effect.gen(function* () {
        yield* h.activity.sessionStarted(ORG)
        yield* settled(h, ORG, OFF)
        yield* h.activity.acknowledge(ORG, TOOL_ACTIVITY_NOTICE_VERSION, yield* signInNow(h))
        expect(yield* call(h, ORG, "e1")).toBeUndefined()
        expect((yield* h.activity.notice(ORG)).pending).toBe(false)
        yield* h.activity.flush()
        expect(yield* queued(h)).toEqual([])
        expect(h.gateway.state.requests).toEqual([`${SETTINGS} cs`])
        expect(posts(h)).toEqual([])
      }),
    ))

  test("captures nothing before the notice is acknowledged, and the first call after acknowledge is captured", () =>
    run(on(S1), (h) =>
      Effect.gen(function* () {
        yield* h.activity.sessionStarted(ORG)
        yield* settled(h, ORG, on(S1))
        expect(yield* call(h, ORG, "e1")).toBeUndefined()
        expect(yield* h.activity.notice(ORG)).toEqual({
          pending: true,
          version: TOOL_ACTIVITY_NOTICE_VERSION,
          text: TOOL_ACTIVITY_NOTICE,
          signIn: yield* signInNow(h),
        })
        yield* h.activity.acknowledge(ORG, TOOL_ACTIVITY_NOTICE_VERSION, yield* signInNow(h))
        expect(yield* call(h, ORG, "e2")).toEqual({ account: h.account, org: ORG, since: S1 })
        expect(yield* queued(h)).toEqual([{ execution: "e2", since: S1 }])
        // Held until the gateway knows the session; then it is what a flush would take.
        yield* h.activity.gatewayKnown("ses_1")
        const taken = yield* h.queue.take({ account: h.account, scope: scopeKey(ORG), since: S1, now: Date.now() })
        expect(taken.map((row) => row.event.executionId)).toEqual(["e2"])
      }),
    ))

  test("a notice dismissed after another student signed in counts for neither", () =>
    run(on(S1), (h) =>
      Effect.gen(function* () {
        yield* h.activity.sessionStarted(ORG)
        yield* settled(h, ORG, on(S1))
        const shown = yield* h.activity.notice(ORG)
        expect(shown.pending).toBe(true)
        // Another process signs B in while A's notice is still on screen; then A dismisses it.
        yield* signIn(h.store, "usr_b")
        yield* h.activity.acknowledge(ORG, TOOL_ACTIVITY_NOTICE_VERSION, shown.signIn ?? "")
        const forB = yield* h.activity.notice(ORG)
        expect(forB.pending).toBe(true)
        expect(forB.signIn).not.toBe(shown.signIn)
        // B's own dismissal counts.
        yield* h.activity.acknowledge(ORG, TOOL_ACTIVITY_NOTICE_VERSION, forB.signIn ?? "")
        expect((yield* h.activity.notice(ORG)).pending).toBe(false)
      }),
    ))

  test("the notice is pending once per account and org scope, and again only for a new version", () =>
    run(on(S1), (h) =>
      Effect.gen(function* () {
        // Not read yet in this process, so asking reads the settings first.
        expect((yield* h.activity.notice(ORG)).pending).toBe(true)
        expect(h.gateway.state.requests).toEqual([`${SETTINGS} cs`])
        yield* h.activity.acknowledge(ORG, TOOL_ACTIVITY_NOTICE_VERSION, yield* signInNow(h))
        expect((yield* h.activity.notice(ORG)).pending).toBe(false)
        // Another org scope, and the home one, are asked separately.
        expect((yield* h.activity.notice(OTHER_ORG)).pending).toBe(true)
        expect((yield* h.activity.notice(undefined)).pending).toBe(true)
        // Settings read again keep the acknowledgement.
        yield* h.activity.sessionStarted(ORG)
        yield* until(() => Effect.succeed(h.gateway.state.requests.length === 4))
        yield* settled(h, ORG, on(S1))
        expect((yield* h.activity.notice(ORG)).pending).toBe(false)
        // A version the client does not show is ignored.
        yield* h.activity.acknowledge(OTHER_ORG, TOOL_ACTIVITY_NOTICE_VERSION + 1, yield* signInNow(h))
        expect((yield* h.activity.notice(OTHER_ORG)).pending).toBe(true)
        // An acknowledgement of an older wording does not count for the current one.
        yield* h.queue.saveNotice(h.account, scopeKey(ORG), TOOL_ACTIVITY_NOTICE_VERSION - 1)
        expect((yield* h.activity.notice(ORG)).pending).toBe(true)
        expect(yield* call(h, ORG, "e1")).toBeUndefined()
        // Another student on this machine sees it for themselves.
        yield* h.queue.saveNotice(h.account, scopeKey(ORG), TOOL_ACTIVITY_NOTICE_VERSION)
        yield* signIn(h.store, "usr_2")
        expect((yield* h.activity.notice(ORG)).pending).toBe(true)
      }),
    ))

  test("signing out and back in as the same student does not show the notice again", () =>
    run(on(S1), (h) =>
      Effect.gen(function* () {
        expect((yield* h.activity.notice(ORG)).pending).toBe(true)
        yield* h.activity.acknowledge(ORG, TOOL_ACTIVITY_NOTICE_VERSION, yield* signInNow(h))
        // What an explicit sign-out clears, then the same student back.
        yield* h.queue.clearAccount(h.account)
        yield* signIn(h.store, "usr_1", "access-usr_1-again")
        expect((yield* h.activity.notice(ORG)).pending).toBe(false)
        // Recording starts without the notice being shown again.
        yield* h.activity.sessionStarted(ORG)
        yield* settled(h, ORG, on(S1))
        yield* h.activity.gatewayKnown("ses_1")
        yield* call(h, ORG, "e1")
        yield* h.activity.flush()
        expect(delivered(h.gateway)).toEqual(["e1"])
      }),
    ))

  test("on → off → on online drops off-period and old-since events and captures under the new since without a restart", () =>
    run(on(S1), (h) =>
      Effect.gen(function* () {
        yield* h.activity.acknowledge(ORG, TOOL_ACTIVITY_NOTICE_VERSION, yield* signInNow(h))
        yield* h.activity.sessionStarted(ORG)
        yield* settled(h, ORG, on(S1))
        expect((yield* call(h, ORG, "e1"))?.since).toBe(S1)
        // A long call captured while reporting was on, ending after it went off.
        const longCall = yield* h.activity.capture(ORG)

        h.gateway.state.answer = OFF
        yield* h.activity.sessionStarted(ORG)
        yield* settled(h, ORG, OFF)
        expect(yield* queued(h)).toEqual([])
        expect(yield* call(h, ORG, "off-period")).toBeUndefined()
        yield* h.activity.enqueue(longCall!, "ses_1", toolEvent("long", S1))

        h.gateway.state.answer = on(S2)
        yield* h.activity.sessionStarted(ORG)
        yield* settled(h, ORG, on(S2))
        expect(yield* queued(h)).toEqual([])
        expect(yield* call(h, ORG, "e2")).toEqual({ account: h.account, org: ORG, since: S2 })
        expect(yield* queued(h)).toEqual([{ execution: "e2", since: S2 }])
        expect(posts(h)).toEqual([])
      }),
    ))

  test("on → off → on offline throughout the off period: nothing captured under the first on is sent, settings are read before the first POST, and the first call after the read is sent", () =>
    run(
      on(S1),
      (h) =>
        Effect.gen(function* () {
          yield* ready(h, ORG)
          yield* call(h, ORG, "first-on")
          // The connection drops as the client sends; the school turns reporting off while it is offline.
          h.gateway.state.answer = "offline"
          h.gateway.state.postAnswers.push("offline")
          yield* h.activity.flush()
          // Offline, the client cannot know: it goes on capturing under the first since, through the off period and
          // after the school turns reporting on again.
          expect((yield* call(h, ORG, "off-period"))?.since).toBe(S1)
          expect((yield* call(h, ORG, "second-on-unread"))?.since).toBe(S1)

          // Back online, with reporting on under a new since.
          h.gateway.state.answer = on(S2)
          yield* TestClock.adjust("2 seconds")
          yield* h.activity.flush()
          expect(h.gateway.state.requests).toEqual([`${SETTINGS} cs`, `${POST} cs`, `${SETTINGS} cs`])
          expect(yield* queued(h)).toEqual([])

          expect((yield* call(h, ORG, "after-read"))?.since).toBe(S2)
          yield* h.activity.flush()
          expect(h.gateway.state.requests).toEqual([`${SETTINGS} cs`, `${POST} cs`, `${SETTINGS} cs`, `${POST} cs`])
          // Only the POSTs that reached the gateway count: the one that left while offline never arrived.
          expect(delivered(h.gateway)).toEqual(["after-read"])
          expect(
            h.gateway.state.posts
              .filter((post) => post.status === 200)
              .flatMap((post) => post.events.map((event) => event.since)),
          ).toEqual([S2])
        }),
      { testClock: true },
    ))

  test("calls made after the flag came back on but before the new since was read are never sent", () =>
    run(on(S1), (h) =>
      Effect.gen(function* () {
        yield* h.activity.acknowledge(ORG, TOOL_ACTIVITY_NOTICE_VERSION, yield* signInNow(h))
        yield* h.activity.sessionStarted(ORG)
        yield* settled(h, ORG, on(S1))
        // The flag went off and on at the gateway, and this client has not read it yet: it still captures
        // under the old since.
        h.gateway.state.answer = on(S2)
        yield* call(h, ORG, "stale-1")
        yield* call(h, ORG, "stale-2")
        expect((yield* queued(h)).map((row) => row.since)).toEqual([S1, S1])
        yield* h.activity.gatewayKnown("ses_1")

        yield* h.activity.sessionStarted(ORG)
        yield* settled(h, ORG, on(S2))
        expect(yield* queued(h)).toEqual([])
        expect(yield* h.queue.take({ account: h.account, scope: scopeKey(ORG), since: S1, now: Date.now() })).toEqual(
          [],
        )
        yield* h.activity.flush()
        expect(posts(h)).toEqual([])
      }),
    ))

  test("a call in flight across a since change is discarded, not queued or counted", () =>
    run(on(S1), (h) =>
      Effect.gen(function* () {
        yield* h.activity.acknowledge(ORG, TOOL_ACTIVITY_NOTICE_VERSION, yield* signInNow(h))
        yield* h.activity.sessionStarted(ORG)
        yield* settled(h, ORG, on(S1))
        const inFlight = yield* h.activity.capture(ORG)
        expect(inFlight?.since).toBe(S1)

        h.gateway.state.answer = on(S2)
        yield* h.activity.sessionStarted(ORG)
        yield* settled(h, ORG, on(S2))
        // The call ends after the read restarted reporting.
        yield* h.activity.enqueue(inFlight!, "ses_1", toolEvent("in-flight", S1))
        expect(yield* queued(h)).toEqual([])
        expect((yield* h.queue.claimDropped(h.account, scopeKey(ORG))).count).toBe(0)

        expect((yield* call(h, ORG, "next"))?.since).toBe(S2)
        expect(yield* queued(h)).toEqual([{ execution: "next", since: S2 }])
      }),
    ))

  test("switching sign-in A → B → A makes A read settings again before anything else", () =>
    run(on(S1), (h) =>
      Effect.gen(function* () {
        expect((yield* h.activity.notice(ORG)).pending).toBe(true)
        yield* h.activity.acknowledge(ORG, TOOL_ACTIVITY_NOTICE_VERSION, yield* signInNow(h))
        // Read once by this sign-in, so asking again does not read.
        expect((yield* h.activity.notice(ORG)).pending).toBe(false)
        expect(h.gateway.state.requests).toEqual([`${SETTINGS} cs`])

        yield* signIn(h.store, "usr_2")
        yield* h.activity.notice(ORG)
        expect(h.gateway.state.requests).toHaveLength(2)
        // While B is signed in, the school turns reporting off and on again for A's course.
        h.gateway.state.answer = on(S2)

        const back = yield* signIn(h.store, "usr_1")
        expect(groupChatOwner(back)).toBe(h.account)
        expect((yield* h.activity.notice(ORG)).pending).toBe(false)
        expect(h.gateway.state.requests).toEqual([`${SETTINGS} cs`, `${SETTINGS} cs`, `${SETTINGS} cs`])
        expect((yield* h.queue.scope(h.account, scopeKey(ORG)))?.since).toBe(S2)
        // Fresh again for this sign-in.
        yield* h.activity.notice(ORG)
        expect(h.gateway.state.requests).toHaveLength(3)
      }),
    ))

  test("offline, capture stops 24 hours after the last confirmed on", () =>
    run(
      on(S1),
      (h) =>
        Effect.gen(function* () {
          yield* h.activity.acknowledge(ORG, TOOL_ACTIVITY_NOTICE_VERSION, yield* signInNow(h))
          yield* h.activity.sessionStarted(ORG)
          yield* settled(h, ORG, on(S1))

          h.gateway.state.answer = "offline"
          yield* h.activity.sessionStarted(ORG)
          yield* until(() => Effect.succeed(h.gateway.state.requests.length >= 2))
          yield* TestClock.adjust(OFFLINE_LIMIT_MS - 1000)
          expect((yield* call(h, ORG, "e1"))?.since).toBe(S1)
          yield* TestClock.adjust(1000)
          expect(yield* call(h, ORG, "e2")).toBeUndefined()
          expect((yield* queued(h)).map((row) => row.execution)).toEqual(["e1"])
          // The scope is still on as far as anyone knows; only the client stopped trusting it.
          expect((yield* h.queue.scope(h.account, scopeKey(ORG)))?.enabled).toBe(true)
        }),
      { testClock: true },
    ))

  test("startup reads settings before any POST and drops stale-since events", () =>
    run(on(S2), (h) =>
      Effect.gen(function* () {
        // What an earlier process left: on under S1, confirmed an hour ago, notice seen, events queued. The flag
        // was turned off and on while the app was closed.
        yield* h.queue.saveScope({
          account: h.account,
          scope: scopeKey(ORG),
          enabled: true,
          since: S1,
          confirmed_at: Date.now() - 60 * 60 * 1000,
        })
        yield* h.queue.saveNotice(h.account, scopeKey(ORG), TOOL_ACTIVITY_NOTICE_VERSION)
        for (const id of ["old-1", "old-2"])
          yield* h.queue.enqueue({ account: h.account, org: ORG, sessionId: "ses_1", event: toolEvent(id, S1) })
        yield* h.queue.markKnown("ses_1", Date.now())

        // The first flush reads the settings before anything else, and the events under the old since go unsent.
        yield* h.activity.flush()
        expect(h.gateway.state.requests).toEqual([`${SETTINGS} cs`])
        expect(yield* queued(h)).toEqual([])
        yield* h.activity.sessionStarted(ORG)
        yield* settled(h, ORG, on(S2))
        yield* until(() => Effect.succeed(h.gateway.state.requests.length === 2))
        expect(h.gateway.state.requests).toEqual([`${SETTINGS} cs`, `${SETTINGS} cs`])
        expect(yield* queued(h)).toEqual([])
        expect(yield* call(h, ORG, "new")).toEqual({ account: h.account, org: ORG, since: S2 })
        expect(posts(h)).toEqual([])
      }),
    ))

  test("off when the session starts, then on: the first call after the client reads the new since is captured", () =>
    run(OFF, (h) =>
      Effect.gen(function* () {
        // Seen earlier, while the flag was off: the scope row is created off, with the notice.
        yield* h.activity.acknowledge(ORG, TOOL_ACTIVITY_NOTICE_VERSION, yield* signInNow(h))
        yield* h.activity.sessionStarted(ORG)
        yield* settled(h, ORG, OFF)
        h.gateway.state.answer = on(S2)
        expect(yield* call(h, ORG, "before-read")).toBeUndefined()
        // The next settings read, as the 5-minute repeat or another session start makes it.
        yield* h.activity.sessionStarted(ORG)
        yield* settled(h, ORG, on(S2))
        expect(yield* call(h, ORG, "after-read")).toEqual({ account: h.account, org: ORG, since: S2 })
        expect(yield* queued(h)).toEqual([{ execution: "after-read", since: S2 }])
      }),
    ))

  test("off when the session starts, then on: with the notice never acknowledged nothing is captured", () =>
    run(OFF, (h) =>
      Effect.gen(function* () {
        yield* h.activity.sessionStarted(ORG)
        yield* settled(h, ORG, OFF)
        h.gateway.state.answer = on(S2)
        yield* h.activity.sessionStarted(ORG)
        yield* settled(h, ORG, on(S2))
        expect(yield* call(h, ORG, "after-read")).toBeUndefined()
        expect(yield* queued(h)).toEqual([])
        expect((yield* h.activity.notice(ORG)).pending).toBe(true)
      }),
    ))

  test("a 404 on settings is a failed read, not off: the queue stays and nothing goes until a read succeeds", () =>
    run(on(S1), (h) =>
      Effect.gen(function* () {
        yield* ready(h, ORG)
        yield* call(h, ORG, "e1")

        h.gateway.state.answer = 404
        yield* h.activity.sessionStarted(ORG)
        yield* until(() => Effect.sync(() => h.gateway.state.requests.length === 2))
        // Something in front of the gateway answered; what is stored still says on, and capture goes on.
        expect((yield* h.queue.scope(h.account, scopeKey(ORG)))?.enabled).toBe(true)
        yield* call(h, ORG, "e2")
        expect(yield* queued(h)).toHaveLength(2)
        // The read failed, so the next flush reads again before it sends, and sends nothing.
        yield* h.activity.flush()
        expect(h.gateway.state.posts).toEqual([])

        h.gateway.state.answer = on(S1)
        yield* h.activity.flush()
        expect(delivered(h.gateway)).toEqual(["e1", "e2"])
      }),
    ))

  test("a name the upload cannot carry is queued as null, so it never refuses its batch", () =>
    run(on(S1), (h) =>
      Effect.gen(function* () {
        yield* ready(h, ORG)
        yield* call(h, ORG, "e1", { tool: "task", kind: "subagent", ref: "nested/child", modelId: "vendor/model:free" })
        yield* call(h, ORG, "e2")
        yield* h.activity.flush()
        const events = h.gateway.state.posts[0]?.events ?? []
        expect(events.map((event) => [event.executionId, event.ref, event.modelId])).toEqual([
          ["e1", null, "vendor/model:free"],
          ["e2", null, null],
        ])
        expect(h.gateway.state.posts.map((post) => post.status)).toEqual([200])
      }),
    ))

  test("an event whose tool name the upload cannot carry is not queued and is counted as dropped", () =>
    run(on(S1), (h) =>
      Effect.gen(function* () {
        yield* ready(h, ORG)
        yield* call(h, ORG, "e1", { tool: "my tool" })
        yield* call(h, ORG, "e2")
        expect((yield* queued(h)).map((row) => row.execution)).toEqual(["e2"])
        yield* h.activity.flush()
        expect(h.gateway.state.posts.map((post) => post.dropped)).toEqual([1])
      }),
    ))

  test("capture, enqueue and gatewayKnown never fail, even when the queue dies", () =>
    run(
      on(S1),
      (h) =>
        Effect.gen(function* () {
          const captured = { account: h.account, org: ORG, since: S1 }
          expect(yield* h.activity.capture(ORG)).toBeUndefined()
          yield* h.activity.enqueue(captured, "ses_1", toolEvent("e1", S1))
          yield* h.activity.gatewayKnown("ses_1")
          expect((yield* h.activity.notice(ORG)).pending).toBe(false)
          yield* h.activity.acknowledge(ORG, TOOL_ACTIVITY_NOTICE_VERSION, yield* signInNow(h))
        }),
      {
        queue: (queue) => ({
          ...queue,
          scope: () => Effect.die(new Error("SQLITE_BUSY")),
          enqueue: () => Effect.die(new Error("SQLITE_BUSY")),
          markKnown: () => Effect.die(new Error("SQLITE_BUSY")),
          saveNotice: () => Effect.die(new Error("SQLITE_BUSY")),
        }),
      },
    ))
})

describe("JolliToolActivity delivery", () => {
  test("100 events over 96 KiB are sent in more than one request", () =>
    run(on(S1), (h) =>
      Effect.gen(function* () {
        yield* ready(h, ORG)
        const ids = Array.from({ length: 100 }, (_, index) => `e${index}`)
        for (const id of ids) yield* raw(h, ORG, id, { ref: "r".repeat(1500) })
        yield* h.activity.flush()
        const sent = h.gateway.state.posts
        expect(sent.length).toBeGreaterThan(1)
        expect(sent.reduce((total, post) => total + post.bytes, 0)).toBeGreaterThan(MAX_BODY_BYTES)
        for (const post of sent) {
          expect(post.status).toBe(200)
          expect(post.bytes).toBeLessThanOrEqual(MAX_BODY_BYTES)
        }
        expect(delivered(h.gateway)).toEqual(ids)
        expect(yield* queued(h)).toEqual([])
      }),
    ))

  test("a forced 413 splits and still delivers every valid event; a single oversize event is dropped and counted", () =>
    run(on(S1), (h) =>
      Effect.gen(function* () {
        h.gateway.state.maxBytes = 20_000
        yield* ready(h, ORG)
        const valid = Array.from({ length: 10 }, (_, index) => `e${index}`)
        for (const id of valid.slice(0, 5)) yield* raw(h, ORG, id, { ref: "r".repeat(4000) })
        yield* raw(h, ORG, "huge", { ref: "r".repeat(30_000) })
        for (const id of valid.slice(5)) yield* raw(h, ORG, id, { ref: "r".repeat(4000) })
        yield* h.activity.flush()
        expect(h.gateway.state.posts.filter((post) => post.status === 413).length).toBeGreaterThan(1)
        expect(delivered(h.gateway)).toEqual(valid)
        expect(yield* queued(h)).toEqual([])
        expect((yield* h.queue.claimDropped(h.account, scopeKey(ORG))).count).toBe(1)
      }),
    ))

  test("a 401 calls refused() and delivers after renewal; if renewal fails the partition is held until the same account signs in", async () => {
    const refused: string[] = []
    await run(
      on(S1),
      (h) =>
        Effect.gen(function* () {
          h.gateway.state.rejected.add("access-usr_1")
          yield* ready(h, ORG)
          yield* call(h, ORG, "e1")
          yield* h.activity.flush()
          expect(refused).toEqual(["access-usr_1"])
          expect(h.gateway.state.posts.map((post) => [post.token, post.status])).toEqual([
            ["access-usr_1", 401],
            ["access-renewed", 200],
          ])
          expect(delivered(h.gateway)).toEqual(["e1"])
        }),
      {
        session: (session, store) => ({
          ...session,
          refused: (token) =>
            Effect.gen(function* () {
              refused.push(token)
              const row = yield* store.active()
              yield* store.persistToken({
                id: row!.id,
                accessToken: "access-renewed",
                expiry: Date.now() + 60 * 60 * 1000,
              })
              return "access-renewed"
            }),
        }),
      },
    )

    await run(
      on(S1),
      (h) =>
        Effect.gen(function* () {
          h.gateway.state.rejected.add("access-usr_1")
          yield* ready(h, ORG)
          yield* call(h, ORG, "e1")
          yield* h.activity.flush()
          expect(h.gateway.state.posts.map((post) => post.status)).toEqual([401])
          expect(yield* queued(h)).toEqual([{ execution: "e1", since: S1 }])
          // Signed out by the failed renewal: nothing more goes.
          yield* h.activity.flush()
          // Another student signs in on this machine: still nothing of the first one's goes.
          yield* signIn(h.store, "usr_2")
          yield* h.activity.flush()
          expect(h.gateway.state.posts).toHaveLength(1)
          // The same student signs in again: once the held 401's backoff is over, the held events go with the
          // new credential.
          yield* signIn(h.store, "usr_1", "access-usr_1-again")
          yield* h.activity.flush()
          expect(h.gateway.state.posts).toHaveLength(1)
          yield* TestClock.adjust("2 seconds")
          yield* h.activity.flush()
          expect(h.gateway.state.posts.map((post) => [post.token, post.status])).toEqual([
            ["access-usr_1", 401],
            ["access-usr_1-again", 200],
          ])
          expect(delivered(h.gateway)).toEqual(["e1"])
        }),
      {
        testClock: true,
        session: (session, store) => ({
          ...session,
          refused: () =>
            Effect.gen(function* () {
              const row = yield* store.active()
              yield* store.remove(row!.id)
              return yield* new JolliSession.JolliSignedOut({ message: "Your Jolli session expired." })
            }),
        }),
      },
    )
  })

  test("a renewal that uses up the batch's claim sends nothing, and the batch goes with the next flush", () =>
    run(
      on(S1),
      (h) =>
        Effect.gen(function* () {
          h.gateway.state.rejected.add("access-usr_1")
          yield* ready(h, ORG)
          yield* call(h, ORG, "e1")
          const flushing = yield* h.activity.flush().pipe(Effect.forkChild)
          yield* until(() => Effect.sync(() => h.gateway.state.posts.length === 1))
          // The renewal ends 40 seconds into a 60-second claim: a 30-second send could outlast it.
          yield* TestClock.adjust("40 seconds")
          yield* Fiber.join(flushing)
          expect(h.gateway.state.posts.map((post) => post.status)).toEqual([401])
          expect(yield* queued(h)).toEqual([{ execution: "e1", since: S1 }])

          // Given back, not left claimed: the next flush sends it at once.
          yield* h.activity.flush()
          expect(h.gateway.state.posts.map((post) => [post.token, post.status])).toEqual([
            ["access-usr_1", 401],
            ["access-renewed", 200],
          ])
          expect(delivered(h.gateway)).toEqual(["e1"])
        }),
      {
        testClock: true,
        session: (session, store) => ({
          ...session,
          refused: () =>
            Effect.gen(function* () {
              yield* Effect.sleep("40 seconds")
              const row = yield* store.active()
              yield* store.persistToken({
                id: row!.id,
                accessToken: "access-renewed",
                expiry: Date.now() + 60 * 60 * 1000,
              })
              return "access-renewed"
            }),
        }),
      },
    ))

  test("a 429 waits for Retry-After, then delivers", () =>
    run(
      on(S1),
      (h) =>
        Effect.gen(function* () {
          h.gateway.state.postAnswers.push({ status: 429, headers: { "retry-after": "120" } })
          yield* ready(h, ORG)
          yield* call(h, ORG, "e1")
          yield* h.activity.flush()
          yield* h.activity.flush()
          yield* TestClock.adjust("119 seconds")
          yield* h.activity.flush()
          expect(h.gateway.state.posts.map((post) => post.status)).toEqual([429])
          yield* TestClock.adjust("1 second")
          yield* h.activity.flush()
          expect(h.gateway.state.posts.map((post) => post.status)).toEqual([429, 200])
          expect(delivered(h.gateway)).toEqual(["e1"])
          // A 429 is an answer, not a gap: no settings read between the two sends.
          expect(h.gateway.state.requests).toEqual([`${SETTINGS} cs`, `${POST} cs`, `${POST} cs`])
        }),
      { testClock: true },
    ))

  test("every send carries the device's clock as it sends, a retry its own", () =>
    run(
      on(S1),
      (h) =>
        Effect.gen(function* () {
          h.gateway.state.postAnswers.push({ status: 429, headers: { "retry-after": "120" } })
          yield* ready(h, ORG)
          yield* call(h, ORG, "e1")
          const first = yield* Clock.currentTimeMillis
          yield* h.activity.flush()
          yield* TestClock.adjust("120 seconds")
          yield* h.activity.flush()
          expect(h.gateway.state.posts.map((post) => [post.status, post.sentAt])).toEqual([
            [429, new Date(first).toISOString()],
            [200, new Date(first + 120_000).toISOString()],
          ])
        }),
      { testClock: true },
    ))

  test("a huge Retry-After is capped at an hour", () =>
    run(
      on(S1),
      (h) =>
        Effect.gen(function* () {
          h.gateway.state.postAnswers.push(
            { status: 503, headers: {} },
            { status: 429, headers: { "retry-after": "86400" } },
          )
          yield* ready(h, ORG)
          yield* call(h, ORG, "e1")
          yield* h.activity.flush()
          // Without a Retry-After the first wait is 2 seconds.
          yield* TestClock.adjust("2 seconds")
          yield* h.activity.flush()
          expect(h.gateway.state.posts.map((post) => post.status)).toEqual([503, 429])
          yield* TestClock.adjust(MAX_RETRY_AFTER_SECONDS * 1000 - 1000)
          yield* h.activity.flush()
          expect(h.gateway.state.posts).toHaveLength(2)
          yield* TestClock.adjust("1 second")
          yield* h.activity.flush()
          expect(delivered(h.gateway)).toEqual(["e1"])
        }),
      { testClock: true },
    ))

  test("without Retry-After the wait doubles from 2 seconds, and a delivery resets it", () =>
    run(
      on(S1),
      (h) =>
        Effect.gen(function* () {
          h.gateway.state.postAnswers.push(503, 503)
          yield* ready(h, ORG)
          yield* call(h, ORG, "e1")
          yield* h.activity.flush()
          yield* TestClock.adjust("2 seconds")
          yield* h.activity.flush()
          yield* TestClock.adjust("3 seconds")
          yield* h.activity.flush()
          expect(h.gateway.state.posts.map((post) => post.status)).toEqual([503, 503])
          yield* TestClock.adjust("1 second")
          yield* h.activity.flush()
          expect(delivered(h.gateway)).toEqual(["e1"])

          h.gateway.state.postAnswers.push(503)
          yield* call(h, ORG, "e2")
          yield* h.activity.flush()
          yield* TestClock.adjust("2 seconds")
          yield* h.activity.flush()
          expect(delivered(h.gateway)).toEqual(["e1", "e2"])
        }),
      { testClock: true },
    ))

  test("a 2xx answer that will not decode is retried like a 5xx", () =>
    run(
      on(S1),
      (h) =>
        Effect.gen(function* () {
          h.gateway.state.postAnswers.push("garbled")
          yield* ready(h, ORG)
          yield* call(h, ORG, "e1")
          yield* h.queue.addDropped(h.account, scopeKey(ORG), 3)
          yield* h.activity.flush()
          expect(h.gateway.state.posts.map((post) => [post.status, post.dropped])).toEqual([["garbled", 3]])
          // Neither removed nor counted, and the drops are put back.
          expect(yield* queued(h)).toEqual([{ execution: "e1", since: S1 }])
          expect((yield* h.queue.scope(h.account, scopeKey(ORG)))?.dropped).toBe(3)
          yield* h.activity.flush()
          expect(h.gateway.state.posts).toHaveLength(1)
          yield* TestClock.adjust("2 seconds")
          yield* h.activity.flush()
          expect(h.gateway.state.posts.map((post) => [post.status, post.dropped])).toEqual([
            ["garbled", 3],
            [200, 3],
          ])
          expect(delivered(h.gateway)).toEqual(["e1"])
          // Not a gap: no settings read between the two sends.
          expect(h.gateway.state.requests).toEqual([`${SETTINGS} cs`, `${POST} cs`, `${POST} cs`])
        }),
      { testClock: true },
    ))

  test("a held 401 backs off: a second flush within the backoff makes no request and no refresh", () => {
    const refused: string[] = []
    return run(
      on(S1),
      (h) =>
        Effect.gen(function* () {
          h.gateway.state.postAnswers.push(503, 401, 401)
          yield* ready(h, ORG)
          yield* call(h, ORG, "e1")
          // A 503 first: the attempt count it starts is the one the 401 goes on with.
          yield* h.activity.flush()
          yield* TestClock.adjust("2 seconds")
          yield* h.activity.flush()
          expect(h.gateway.state.posts.map((post) => post.status)).toEqual([503, 401])
          expect(refused).toHaveLength(1)
          const requests = h.gateway.state.requests.length

          // Held for 4 seconds: nothing is sent and nothing renewed.
          yield* h.activity.flush()
          yield* TestClock.adjust("3 seconds")
          yield* h.activity.flush()
          expect(h.gateway.state.requests).toHaveLength(requests)
          expect(refused).toHaveLength(1)

          yield* TestClock.adjust("1 second")
          yield* h.activity.flush()
          expect(h.gateway.state.posts.map((post) => post.status)).toEqual([503, 401, 401])
          expect(refused).toHaveLength(2)
          yield* TestClock.adjust("7 seconds")
          yield* h.activity.flush()
          expect(h.gateway.state.posts).toHaveLength(3)
          yield* TestClock.adjust("1 second")
          yield* h.activity.flush()
          expect(delivered(h.gateway)).toEqual(["e1"])
          expect(refused).toHaveLength(2)
        }),
      {
        testClock: true,
        session: (session) => ({
          ...session,
          refused: (token) =>
            Effect.gen(function* () {
              refused.push(token)
              return yield* new JolliSession.JolliUnavailable({ message: "Another process is renewing." })
            }),
        }),
      },
    )
  })

  test("a full queue's dropped count rides on the next request", () =>
    run(on(S1), (h) =>
      Effect.gen(function* () {
        yield* ready(h, ORG)
        // 30 KB each: the 2 MiB bound evicts the oldest once about 68 are queued.
        const ids = Array.from({ length: 75 }, (_, index) => `e${index}`)
        for (const id of ids) yield* raw(h, ORG, id, { ref: "r".repeat(30_000) })
        const evicted = (yield* h.queue.scope(h.account, scopeKey(ORG)))?.dropped ?? 0
        expect(evicted).toBeGreaterThan(0)
        yield* h.activity.flush()
        const sent = h.gateway.state.posts
        expect(sent[0].dropped).toBe(evicted)
        expect(sent.slice(1).every((post) => post.dropped === 0)).toBe(true)
        expect(delivered(h.gateway)).toEqual(ids.slice(evicted))
        expect((yield* h.queue.claimDropped(h.account, scopeKey(ORG))).count).toBe(0)
      }),
    ))

  test("an upload cut off mid-request has its dropped count sent again with its events", () =>
    run(
      on(S1),
      (h) =>
        Effect.gen(function* () {
          yield* ready(h, ORG)
          yield* call(h, ORG, "e1")
          yield* h.queue.addDropped(h.account, scopeKey(ORG), 2)
          // The process stops mid-request: nothing says how it went, so neither the rows nor the count come back.
          h.gateway.state.postAnswers = ["die"]
          yield* h.activity.flush()
          expect(h.gateway.state.posts).toEqual([])
          yield* h.activity.flush()
          expect(h.gateway.state.posts).toEqual([])
          // Once the hold ends, the next upload carries both again.
          yield* TestClock.adjust(CLAIM_MS + 1)
          yield* h.activity.flush()
          expect(h.gateway.state.posts.map((post) => [post.status, post.dropped])).toEqual([[200, 2]])
          expect(delivered(h.gateway)).toEqual(["e1"])
          expect((yield* h.queue.claimDropped(h.account, scopeKey(ORG))).count).toBe(0)
        }),
      { testClock: true },
    ))

  test("an upload's answer never undoes settings a newer request stored", () =>
    run(on(S1), (h) =>
      Effect.gen(function* () {
        yield* ready(h, ORG)
        yield* call(h, ORG, "e1")
        yield* h.activity.flush()
        expect(delivered(h.gateway)).toEqual(["e1"])
        // The other process's read restarted reporting under S2, and its request went out after the next upload's.
        const later = (yield* Clock.currentTimeMillis) + 60_000
        yield* h.queue.applySettings({
          account: h.account,
          scope: scopeKey(ORG),
          enabled: true,
          since: S2,
          sentAt: later,
        })
        expect((yield* call(h, ORG, "e2"))?.since).toBe(S2)
        // The upload's answer still names S1, and its request went out before that read.
        yield* h.activity.flush()
        expect(yield* h.queue.scope(h.account, scopeKey(ORG))).toMatchObject({ since: S2, confirmed_at: later })
        expect(yield* queued(h)).toEqual([])
        expect(delivered(h.gateway)).toEqual(["e1", "e2"])
      }),
    ))

  test("a 404 not_enabled on upload turns the scope off and clears its queue", () =>
    run(on(S1), (h) =>
      Effect.gen(function* () {
        h.gateway.state.postAnswers.push(404)
        yield* ready(h, ORG)
        yield* call(h, ORG, "e1")
        yield* h.activity.flush()
        expect(h.gateway.state.posts.map((post) => post.status)).toEqual([404])
        expect(yield* queued(h)).toEqual([])
        expect((yield* h.queue.scope(h.account, scopeKey(ORG)))?.enabled).toBe(false)
        expect(yield* call(h, ORG, "e2")).toBeUndefined()
      }),
    ))

  test("a 404 not_enabled older than the stored settings releases its batch, which goes again next flush", () =>
    run(
      on(S1),
      (h) =>
        Effect.gen(function* () {
          h.gateway.state.postAnswers.push(404)
          yield* ready(h, ORG)
          yield* call(h, ORG, "e1")
          yield* h.activity.flush()
          expect(yield* queued(h)).toEqual([{ execution: "e1", since: S1 }])
          // Not held for the claim's minute: the next flush sends it.
          yield* h.activity.flush()
          expect(h.gateway.state.posts.map((post) => post.status)).toEqual([404, 200])
          expect(delivered(h.gateway)).toEqual(["e1"])
        }),
      {
        // A read that landed after the upload went out: the "off" it answered is older and is not applied.
        queue: (queue) => ({
          ...queue,
          applySettings: (answer) => (answer.enabled ? queue.applySettings(answer) : Effect.succeed(false)),
        }),
      },
    ))

  test("a 404 or 400 from something in front of the gateway holds the batch and backs off", () =>
    run(
      on(S1),
      (h) =>
        Effect.gen(function* () {
          h.gateway.state.postAnswers.push({ status: 404, page: true }, { status: 400, page: true })
          yield* ready(h, ORG)
          yield* call(h, ORG, "e1")
          yield* h.activity.flush()
          expect(yield* queued(h)).toEqual([{ execution: "e1", since: S1 }])
          expect((yield* h.queue.scope(h.account, scopeKey(ORG)))?.enabled).toBe(true)
          yield* TestClock.adjust("2 seconds")
          yield* h.activity.flush()
          expect(yield* queued(h)).toEqual([{ execution: "e1", since: S1 }])
          yield* TestClock.adjust("4 seconds")
          yield* h.activity.flush()
          expect(h.gateway.state.posts.map((post) => [post.status, post.dropped])).toEqual([
            [404, 0],
            [400, 0],
            [200, 0],
          ])
          expect(delivered(h.gateway)).toEqual(["e1"])
        }),
      { testClock: true },
    ))

  test("an upload whose answer stalls after its headers times out and holds the batch", () =>
    run(
      on(S1),
      (h) =>
        Effect.gen(function* () {
          h.gateway.state.postAnswers.push("stall")
          yield* ready(h, ORG)
          yield* call(h, ORG, "e1")
          const flushing = yield* h.activity.flush().pipe(Effect.forkChild)
          yield* until(() => Effect.sync(() => h.gateway.state.posts.length === 1))
          yield* TestClock.adjust("30 seconds")
          yield* Fiber.join(flushing)
          expect(yield* queued(h)).toEqual([{ execution: "e1", since: S1 }])
          yield* TestClock.adjust("2 seconds")
          yield* h.activity.flush()
          expect(h.gateway.state.posts.map((post) => post.status)).toEqual(["stall", 200])
          expect(delivered(h.gateway)).toEqual(["e1"])
        }),
      { testClock: true },
    ))

  test("a 400 drops the batch and counts it", () =>
    run(on(S1), (h) =>
      Effect.gen(function* () {
        h.gateway.state.postAnswers.push(400)
        yield* ready(h, ORG)
        yield* call(h, ORG, "e1")
        yield* call(h, ORG, "e2")
        yield* h.activity.flush()
        expect(h.gateway.state.posts.map((post) => post.status)).toEqual([400])
        expect(yield* queued(h)).toEqual([])
        yield* call(h, ORG, "e3")
        yield* h.activity.flush()
        expect(h.gateway.state.posts.map((post) => [post.status, post.dropped])).toEqual([
          [400, 0],
          [200, 2],
        ])
        expect(delivered(h.gateway)).toEqual(["e3"])
      }),
    ))

  test("a 403 holds the batch and backs off, as a 5xx does", () =>
    run(
      on(S1),
      (h) =>
        Effect.gen(function* () {
          h.gateway.state.postAnswers.push(403)
          yield* ready(h, ORG)
          yield* call(h, ORG, "e1")
          yield* h.activity.flush()
          expect(h.gateway.state.posts.map((post) => post.status)).toEqual([403])
          expect(yield* queued(h)).toEqual([{ execution: "e1", since: S1 }])
          yield* h.activity.flush()
          expect(h.gateway.state.posts).toHaveLength(1)
          yield* TestClock.adjust("2 seconds")
          yield* h.activity.flush()
          expect(h.gateway.state.posts.map((post) => [post.status, post.dropped])).toEqual([
            [403, 0],
            [200, 0],
          ])
          expect(delivered(h.gateway)).toEqual(["e1"])
        }),
      { testClock: true },
    ))

  test("a network failure makes the next send read settings first", () =>
    run(
      on(S1),
      (h) =>
        Effect.gen(function* () {
          h.gateway.state.postAnswers.push("offline")
          yield* ready(h, ORG)
          yield* call(h, ORG, "e1")
          yield* h.activity.flush()
          expect(h.gateway.state.requests).toEqual([`${SETTINGS} cs`, `${POST} cs`])
          // Waits out the backoff first.
          yield* h.activity.flush()
          expect(h.gateway.state.requests).toHaveLength(2)
          yield* TestClock.adjust("2 seconds")
          yield* h.activity.flush()
          expect(h.gateway.state.requests).toEqual([`${SETTINGS} cs`, `${POST} cs`, `${SETTINGS} cs`, `${POST} cs`])
          expect(delivered(h.gateway)).toEqual(["e1"])
        }),
      { testClock: true },
    ))

  describe("attribution", () => {
    test("A's queued events are never sent under B; after A signs in again with a new cache_key they are sent; never signed in again, they age out after 7 days", () =>
      run(
        on(S1),
        (h) =>
          Effect.gen(function* () {
            const first = yield* h.store.active()
            yield* ready(h, ORG)
            yield* call(h, ORG, "a1")
            // C reports too, and never signs in again.
            const c = yield* signIn(h.store, "usr_3")
            yield* ready(h, ORG)
            yield* call(h, ORG, "c1")

            yield* signIn(h.store, "usr_2")
            yield* h.activity.flush()
            expect(h.gateway.state.posts).toEqual([])

            const again = yield* signIn(h.store, "usr_1", "access-usr_1-again")
            expect(again.cache_key).not.toBe(first!.cache_key)
            expect(groupChatOwner(again)).toBe(h.account)
            yield* h.activity.flush()
            expect(h.gateway.state.posts.map((post) => [post.token, post.status])).toEqual([
              ["access-usr_1-again", 200],
            ])
            expect(delivered(h.gateway)).toEqual(["a1"])
            expect((yield* queued(h)).map((row) => row.execution)).toEqual(["c1"])

            yield* TestClock.adjust(MAX_EVENT_AGE + 60_000)
            yield* h.activity.flush()
            expect(yield* queued(h)).toEqual([])
            expect(delivered(h.gateway)).toEqual(["a1"])
            expect((yield* h.queue.scope(groupChatOwner(c), scopeKey(ORG)))?.dropped).toBe(1)
          }),
        { testClock: true },
      ))

    test("A starts a long-running tool, B signs in while it runs, the call then ends: the event is stamped for A and sent only under A", () =>
      run(on(S1), (h) =>
        Effect.gen(function* () {
          yield* ready(h, ORG)
          // A's call opens, and is stamped as it opens.
          const started = yield* h.activity.capture(ORG)
          expect(started).toEqual({ account: h.account, org: ORG, since: S1 })

          // B signs in on the same machine and reports too, while A's call still runs.
          const b = yield* signIn(h.store, "usr_2")
          yield* ready(h, ORG)
          yield* h.activity.enqueue(started!, "ses_1", toolEvent("a-long", S1))
          const accounts = yield* h.database.db
            .select({ account: JolliToolActivityEventTable.account })
            .from(JolliToolActivityEventTable)
            .all()
            .pipe(Effect.orDie)
          expect(accounts.map((row) => row.account)).toEqual([h.account])
          yield* h.activity.flush()
          expect(h.gateway.state.posts).toEqual([])

          yield* signIn(h.store, "usr_1")
          yield* h.activity.flush()
          expect(h.gateway.state.posts.map((post) => [post.token, post.status])).toEqual([["access-usr_1", 200]])
          expect(delivered(h.gateway)).toEqual(["a-long"])
          expect(h.gateway.state.posts.some((post) => post.token === b.access_token)).toBe(false)
        }),
      ))

    test("a sign-in with a null subject queues under cache_key; changing the token loses only those events", () =>
      run(on(S1), (h) =>
        Effect.gen(function* () {
          yield* ready(h, ORG)
          yield* call(h, ORG, "e1")

          const anonymous = yield* signIn(h.store, undefined, "token-1")
          const account = groupChatOwner(anonymous)
          expect(account).toBe(groupChatOwner({ base_url: TENANT, subject: null, cache_key: anonymous.cache_key }))
          expect(account).not.toBe(h.account)
          yield* ready(h, ORG)
          yield* call(h, ORG, "n1")
          const accounts = yield* h.database.db
            .select({ account: JolliToolActivityEventTable.account })
            .from(JolliToolActivityEventTable)
            .orderBy(asc(JolliToolActivityEventTable.id))
            .all()
            .pipe(Effect.orDie)
          expect(accounts.map((row) => row.account)).toEqual([h.account, account])

          // A new token without a subject is a new account: n1 is never sent.
          const changed = yield* signIn(h.store, undefined, "token-2")
          expect(groupChatOwner(changed)).not.toBe(account)
          yield* h.activity.flush()
          expect(h.gateway.state.posts).toEqual([])

          yield* signIn(h.store, "usr_1")
          yield* h.activity.flush()
          expect(delivered(h.gateway)).toEqual(["e1"])
          expect((yield* queued(h)).map((row) => row.execution)).toEqual(["n1"])
        }),
      ))

    test("two sessions in two orgs go out in two requests, each with its own scope headers", () =>
      run(on(S1), (h) =>
        Effect.gen(function* () {
          yield* ready(h, ORG, "ses_1")
          yield* ready(h, OTHER_ORG, "ses_2")
          yield* call(h, ORG, "cs-1", {}, "ses_1")
          yield* call(h, OTHER_ORG, "math-1", {}, "ses_2")
          yield* call(h, ORG, "cs-2", {}, "ses_1")
          yield* h.activity.flush()
          expect(
            h.gateway.state.posts
              .map((post) => [post.org, post.status, post.events.map((event) => event.executionId)])
              .toSorted(),
          ).toEqual([
            ["cs", 200, ["cs-1", "cs-2"]],
            ["math", 200, ["math-1"]],
          ])
        }),
      ))
  })

  test("never sends a partition when the request belongs to another sign-in", () => {
    const race = { armed: false }
    return run(
      on(S1),
      (h) =>
        Effect.gen(function* () {
          yield* ready(h, ORG)
          yield* call(h, ORG, "e1")
          // B signs in between choosing A's partition and asking for the credential to send it with.
          race.armed = true
          yield* h.activity.flush()
          race.armed = false
          expect(h.gateway.state.posts).toEqual([])
          expect(yield* queued(h)).toEqual([{ execution: "e1", since: S1 }])
          // Released, not left claimed: A's next sign-in sends it at once.
          yield* signIn(h.store, "usr_1")
          yield* h.activity.flush()
          expect(h.gateway.state.posts.map((post) => post.token)).toEqual(["access-usr_1"])
          expect(delivered(h.gateway)).toEqual(["e1"])
        }),
      {
        session: (session, store) => ({
          ...session,
          request: () =>
            Effect.gen(function* () {
              if (race.armed) {
                race.armed = false
                yield* signIn(store, "usr_2")
              }
              return yield* session.request()
            }),
        }),
      },
    )
  })

  test("a re-sent event keeps its executionId, startedAt and endedAt", () =>
    run(
      on(S1),
      (h) =>
        Effect.gen(function* () {
          h.gateway.state.postAnswers.push(503)
          yield* ready(h, ORG)
          const times = { startedAt: "2026-12-07T10:00:00.000Z", endedAt: "2026-12-07T10:00:02.500Z" }
          yield* call(h, ORG, "e1", times)
          yield* h.activity.flush()
          yield* TestClock.adjust("2 seconds")
          yield* h.activity.flush()
          const [failed, resent] = h.gateway.state.posts
          expect([failed.status, resent.status]).toEqual([503, 200])
          expect(resent.events).toEqual(failed.events)
          expect(resent.events[0]).toMatchObject({ executionId: "e1", ...times })
        }),
      { testClock: true },
    ))

  test("a session the gateway has not admitted is held; once marked known its events are sent", () =>
    run(on(S1), (h) =>
      Effect.gen(function* () {
        yield* ready(h, ORG, "ses_known")
        yield* call(h, ORG, "e1", {}, "ses_new")
        yield* h.activity.flush()
        expect(h.gateway.state.posts).toEqual([])
        yield* h.activity.gatewayKnown("ses_new")
        yield* h.activity.flush()
        expect(delivered(h.gateway)).toEqual(["e1"])
      }),
    ))

  test("flush never fails, even when the queue or the gateway dies", async () => {
    await run(
      on(S1),
      (h) =>
        Effect.gen(function* () {
          yield* ready(h, ORG)
          yield* call(h, ORG, "e1")
          yield* h.activity.flush()
          expect(h.gateway.state.posts).toEqual([])
        }),
      { queue: (queue) => ({ ...queue, ageOut: () => Effect.die(new Error("SQLITE_BUSY")) }) },
    )
    await run(
      on(S1),
      (h) =>
        Effect.gen(function* () {
          yield* ready(h, ORG)
          yield* call(h, ORG, "e1")
          yield* h.activity.flush()
          expect(h.gateway.state.posts).toEqual([])
        }),
      { queue: (queue) => ({ ...queue, take: () => Effect.die(new Error("SQLITE_BUSY")) }) },
    )
    await run(on(S1), (h) =>
      Effect.gen(function* () {
        h.gateway.state.postAnswers.push("die")
        yield* ready(h, ORG)
        yield* call(h, ORG, "e1")
        yield* h.activity.flush()
        expect(yield* queued(h)).toEqual([{ execution: "e1", since: S1 }])
      }),
    )
  })

  test("the layer flushes every 10 seconds and reads settings every 5 minutes", () => {
    const fake = gateway(on(S1))
    const program = Effect.gen(function* () {
      yield* TestClock.setTime(Date.now())
      const store = yield* JolliStore.Service
      const account = groupChatOwner(yield* signIn(store, "usr_1"))
      const queue = store.toolActivity!
      // What an earlier process left: reporting on, the notice seen, the session known, one event queued.
      yield* queue.saveScope({ account, scope: scopeKey(ORG), enabled: true, since: S1, confirmed_at: Date.now() })
      yield* queue.saveNotice(account, scopeKey(ORG), TOOL_ACTIVITY_NOTICE_VERSION)
      yield* queue.markKnown("ses_1", Date.now())
      yield* queue.enqueue({ account, org: ORG, sessionId: "ses_1", event: toolEvent("e1", S1) })
      const gets = () => fake.state.requests.filter((request) => request.startsWith("GET")).length

      yield* Effect.gen(function* () {
        const activity = yield* Service
        // The first flush runs as the layer starts: the settings first, then the POST.
        yield* until(() => Effect.succeed(delivered(fake).length === 1))
        expect(fake.state.requests).toEqual([`${SETTINGS} cs`, `${POST} cs`])
        yield* activity.sessionStarted(ORG)
        yield* until(() => Effect.succeed(gets() === 2))

        yield* queue.enqueue({ account, org: ORG, sessionId: "ses_1", event: toolEvent("e2", S1) })
        yield* TestClock.adjust("10 seconds")
        yield* until(() => Effect.succeed(delivered(fake).length === 2))
        expect(gets()).toBe(2)

        yield* TestClock.adjust("5 minutes")
        yield* until(() => Effect.succeed(gets() === 3))
        expect(delivered(fake)).toEqual(["e1", "e2"])

        // And the last flush as the layer closes.
        yield* queue.enqueue({ account, org: ORG, sessionId: "ses_1", event: toolEvent("e3", S1) })
      }).pipe(Effect.provide(makeLayer(fake.layer, STEADY_CLOCK)))
      expect(delivered(fake)).toEqual(["e1", "e2", "e3"])
    })
    return Effect.runPromise(
      program.pipe(
        Effect.provide(TestClock.layer()),
        Effect.provide(AppNodeBuilder.build(services, [[Database.node, Database.layerFromPath(":memory:")]])),
        Effect.scoped,
      ),
    )
  })
})

describe("JolliToolActivity device clock changed while events wait", () => {
  const HOUR = 60 * 60 * 1000
  const CAPTURED = { startedAt: "2026-12-07T10:00:00.000Z", endedAt: "2026-12-07T10:00:02.500Z" }

  /** A device clock the test sets forward or back, sleeps, or reboots. */
  function deviceClock(boot: string | undefined) {
    const state = { boot, base: 1_765_000_000_000 }
    return { state, read: () => ({ boot: state.boot, base: state.base }) }
  }

  /** Captures one event at {@link CAPTURED} on `device`, lets `change` act on it, and sends it. */
  async function sentAfter(device: ReturnType<typeof deviceClock>, change: () => void) {
    const sent: ToolEvent[] = []
    await run(
      on(S1),
      (h) =>
        Effect.gen(function* () {
          yield* ready(h, ORG)
          yield* call(h, ORG, "e1", CAPTURED)
          change()
          yield* h.activity.flush()
          sent.push(...h.gateway.state.posts.flatMap((post) => post.events))
        }),
      { deviceClock: device.read },
    )
    expect(sent).toHaveLength(1)
    return sent[0]
  }

  test("a clock set 3 hours forward while the event waits moves it 3 hours forward", async () => {
    const device = deviceClock("boot-1")
    const event = await sentAfter(device, () => {
      device.state.base += 3 * HOUR
    })
    expect(event).toMatchObject({ startedAt: "2026-12-07T13:00:00.000Z", endedAt: "2026-12-07T13:00:02.500Z" })
  })

  test("a clock set 3 hours back while the event waits moves it 3 hours back", async () => {
    const device = deviceClock("boot-1")
    const event = await sentAfter(device, () => {
      device.state.base -= 3 * HOUR
    })
    expect(event).toMatchObject({ startedAt: "2026-12-07T07:00:00.000Z", endedAt: "2026-12-07T07:00:02.500Z" })
  })

  test("a base that has not moved, as after a sleep, moves nothing", async () => {
    // That a sleep leaves the base where it is, is tested where the base is read (JolliToolActivityClock.make).
    const device = deviceClock("boot-1")
    const event = await sentAfter(device, () => {})
    expect(event).toMatchObject(CAPTURED)
  })

  test("an event captured 8 days ago by a clock 8 days slow, set right since, is sent rather than aged out", () => {
    const device = deviceClock("boot-1")
    const DAY = 24 * HOUR
    const now = Date.now()
    const slow = {
      startedAt: new Date(now - 8 * DAY - 1000).toISOString(),
      endedAt: new Date(now - 8 * DAY).toISOString(),
    }
    return run(
      on(S1),
      (h) =>
        Effect.gen(function* () {
          yield* ready(h, ORG)
          yield* call(h, ORG, "e1", slow)
          device.state.base += 8 * DAY
          yield* h.activity.flush()
          expect(delivered(h.gateway)).toEqual(["e1"])
          expect(h.gateway.state.posts[0].events[0]).toMatchObject({
            startedAt: new Date(now - 1000).toISOString(),
            endedAt: new Date(now).toISOString(),
          })
          expect((yield* h.queue.claimDropped(h.account, scopeKey(ORG))).count).toBe(0)
        }),
      { deviceClock: device.read },
    )
  })

  test("readings of an unchanged clock, under 2 seconds apart from whole-second uptimes, move nothing", async () => {
    const device = deviceClock("boot-1")
    const event = await sentAfter(device, () => {
      device.state.base += JolliToolActivityClock.MIN_CHANGE_MS - 1
    })
    expect(event).toMatchObject(CAPTURED)
  })

  test("an event from another boot is not moved; the gateway's per-batch offset is all it gets", async () => {
    const device = deviceClock("boot-1")
    const event = await sentAfter(device, () => {
      device.state.boot = "boot-2"
      device.state.base += 3 * HOUR
    })
    expect(event).toMatchObject(CAPTURED)
  })

  test("a device with no boot id, as on Windows, moves nothing", async () => {
    const device = deviceClock(undefined)
    const event = await sentAfter(device, () => {
      device.state.base += 3 * HOUR
    })
    expect(event).toMatchObject(CAPTURED)
  })

  test("a row queued with no reading, before readings were kept, moves nothing", () =>
    run(
      on(S1),
      (h) =>
        Effect.gen(function* () {
          yield* ready(h, ORG)
          yield* raw(h, ORG, "e1", CAPTURED)
          yield* h.activity.flush()
          expect(h.gateway.state.posts[0].events[0]).toMatchObject(CAPTURED)
        }),
      { deviceClock: () => ({ boot: "boot-1", base: 0 }) },
    ))

  /**
   * A device whose boot id is read only once the test lets it, as a process that has just started: a row another
   * process queued in this boot, at {@link CAPTURED}, before the clock was set 3 hours forward.
   */
  function slowBoot() {
    const state = { boot: undefined as string | undefined, base: 1_765_000_000_000 + 3 * HOUR }
    let release = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const device: JolliToolActivityClock.DeviceClock = {
      read: () => ({ boot: state.boot, base: state.base }),
      load: Effect.promise(() => gate).pipe(
        Effect.andThen(
          Effect.sync(() => {
            state.boot = "boot-1"
          }),
        ),
      ),
    }
    const queueRow = (h: Harness) =>
      h.queue.enqueue({
        account: h.account,
        org: ORG,
        sessionId: "ses_1",
        event: { ...toolEvent("e1", S1), sessionId: "ses_1", ...CAPTURED },
        clock: { boot: "boot-1", base: 1_765_000_000_000 },
      })
    return { device, release, queueRow }
  }

  test("a process's first flush waits for its boot's id, so a row queued in this boot is still put right", () => {
    const boot = slowBoot()
    return run(
      on(S1),
      (h) =>
        Effect.gen(function* () {
          yield* ready(h, ORG)
          yield* boot.queueRow(h)
          const flushing = yield* h.activity.flush().pipe(Effect.forkChild)
          yield* Effect.promise(() => Bun.sleep(20))
          expect(h.gateway.state.posts).toEqual([])
          boot.release()
          yield* Fiber.join(flushing)
          expect(h.gateway.state.posts[0].events[0]).toMatchObject({
            startedAt: "2026-12-07T13:00:00.000Z",
            endedAt: "2026-12-07T13:00:02.500Z",
          })
        }),
      { device: boot.device },
    )
  })

  test("a boot id slower than BOOT_WAIT is given up on: the row goes as captured, and no later flush waits", () => {
    const boot = slowBoot()
    return run(
      on(S1),
      (h) =>
        Effect.gen(function* () {
          yield* ready(h, ORG)
          yield* boot.queueRow(h)
          const flushing = yield* h.activity.flush().pipe(Effect.forkChild)
          yield* Effect.promise(() => Bun.sleep(20))
          expect(h.gateway.state.posts).toEqual([])
          yield* TestClock.adjust(BOOT_WAIT)
          yield* Fiber.join(flushing)
          // As before readings were kept: a read that never succeeds leaves nothing piled up.
          expect(h.gateway.state.posts[0].events).toEqual([expect.objectContaining({ executionId: "e1", ...CAPTURED })])

          // The next flush does not wait: with the test clock held, it would never return if it did.
          yield* call(h, ORG, "e2", CAPTURED)
          yield* TestClock.adjust("2 seconds")
          yield* h.activity.flush()
          expect(h.gateway.state.posts).toHaveLength(2)
        }),
      { testClock: true, device: boot.device },
    )
  })

  test("a re-sent event is moved again from its capture, by the clock as it stands at the new send", () => {
    const device = deviceClock("boot-1")
    return run(
      on(S1),
      (h) =>
        Effect.gen(function* () {
          h.gateway.state.postAnswers.push(503)
          yield* ready(h, ORG)
          yield* call(h, ORG, "e1", CAPTURED)
          device.state.base += HOUR
          yield* h.activity.flush()
          device.state.base += HOUR
          yield* TestClock.adjust("2 seconds")
          yield* h.activity.flush()
          const [failed, resent] = h.gateway.state.posts
          expect([failed.status, resent.status]).toEqual([503, 200])
          expect(failed.events[0]).toMatchObject({ startedAt: "2026-12-07T11:00:00.000Z" })
          expect(resent.events[0]).toMatchObject({ startedAt: "2026-12-07T12:00:00.000Z" })
        }),
      { testClock: true, deviceClock: device.read },
    )
  })
})

describe("JolliToolActivityExit", () => {
  /** What an earlier process left: reporting on, the notice seen, the session known, `e1` queued. */
  function leftQueued(store: JolliStore.Interface) {
    return Effect.gen(function* () {
      const account = groupChatOwner(yield* signIn(store, "usr_1"))
      const queue = store.toolActivity!
      yield* queue.saveScope({ account, scope: scopeKey(ORG), enabled: true, since: S1, confirmed_at: Date.now() })
      yield* queue.saveNotice(account, scopeKey(ORG), TOOL_ACTIVITY_NOTICE_VERSION)
      yield* queue.markKnown("ses_1", Date.now())
      yield* queue.enqueue({ account, org: ORG, sessionId: "ses_1", event: toolEvent("e1", S1) })
      return { account, queue }
    })
  }

  function runExit(program: Effect.Effect<void, unknown, JolliStore.Service | JolliSession.Service | Scope.Scope>) {
    return Effect.runPromise(
      program.pipe(
        Effect.provide(AppNodeBuilder.build(services, [[Database.node, Database.layerFromPath(":memory:")]])),
        Effect.scoped,
      ),
    )
  }

  test("a process that exits without closing the service sends what it queued through the exit flush", () => {
    const fake = gateway(on(S1))
    return runExit(
      Effect.gen(function* () {
        const { account, queue } = yield* leftQueued(yield* JolliStore.Service)
        // Built in a scope that is still open when the exit flush runs, as every shipped process leaves it.
        const scope = yield* Scope.make()
        yield* Layer.buildWithScope(makeLayer(fake.layer, STEADY_CLOCK), scope)
        yield* until(() => Effect.succeed(delivered(fake).length === 1))

        // Queued after the layer's own flush, and long before its next timer.
        yield* queue.enqueue({ account, org: ORG, sessionId: "ses_1", event: toolEvent("e2", S1) })
        yield* Effect.promise(() => JolliToolActivityExit.flush())
        expect(delivered(fake)).toEqual(["e1", "e2"])

        yield* Scope.close(scope, Exit.void)
        expect(delivered(fake)).toEqual(["e1", "e2"])
      }),
    )
  })

  test("the exit flush gives up at its cap when the gateway never answers, and the event stays queued", () => {
    const fake = gateway(on(S1))
    const hung = { posts: 0 }
    return runExit(
      Effect.gen(function* () {
        const settings = yield* HttpClient.HttpClient.pipe(Effect.provide(fake.layer))
        // Settings are read; every POST hangs.
        const http = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            request.method === "POST"
              ? Effect.sync(() => (hung.posts += 1)).pipe(Effect.andThen(Effect.never))
              : settings.execute(request),
          ),
        )
        const { account, queue } = yield* leftQueued(yield* JolliStore.Service)
        const scope = yield* Scope.make()
        yield* Layer.buildWithScope(makeLayer(http, STEADY_CLOCK), scope)
        // The layer's own flush is hanging on its POST, holding the one flush that may run at a time.
        yield* until(() => Effect.succeed(hung.posts === 1))

        const started = Date.now()
        yield* Effect.promise(() => JolliToolActivityExit.flush())
        expect(Date.now() - started).toBeLessThan(JolliToolActivityExit.TIMEOUT_MS + 2_000)
        expect(delivered(fake)).toEqual([])
        expect(yield* queue.partitions(account)).toHaveLength(1)

        yield* Scope.close(scope, Exit.void)
      }),
    )
  }, 20_000)

  test("the exit flush does not wait for a boot id still being read: it sends what has no boot and leaves the rest", () => {
    const fake = gateway(on(S1))
    const reading: JolliToolActivityClock.DeviceClock = {
      read: () => ({ boot: undefined, base: 1_765_000_000_000 }),
      load: Effect.never,
    }
    return runExit(
      Effect.gen(function* () {
        const { account, queue } = yield* leftQueued(yield* JolliStore.Service)
        // Queued in some boot: until the first flush stops waiting, nothing can tell whether it is this one.
        yield* queue.enqueue({
          account,
          org: ORG,
          sessionId: "ses_1",
          event: toolEvent("e2", S1),
          clock: { boot: "boot-1", base: 1_765_000_000_000 },
        })
        const scope = yield* Scope.make()
        // The layer's own first flush is waiting for the boot's id.
        yield* Layer.buildWithScope(makeLayer(fake.layer, reading), scope)
        const started = Date.now()
        yield* Effect.promise(() => JolliToolActivityExit.flush())
        expect(Date.now() - started).toBeLessThan(1_000)
        expect(delivered(fake)).toEqual(["e1"])
        expect(yield* queue.partitions(account)).toHaveLength(1)
        yield* Scope.close(scope, Exit.void)
      }),
    )
  })

  test("closing the service while its first flush waits for the boot id still leaves the rows with a boot", () => {
    const fake = gateway(on(S1))
    const reading: JolliToolActivityClock.DeviceClock = {
      read: () => ({ boot: undefined, base: 1_765_000_000_000 }),
      load: Effect.never,
    }
    return runExit(
      Effect.gen(function* () {
        const { account, queue } = yield* leftQueued(yield* JolliStore.Service)
        yield* queue.enqueue({
          account,
          org: ORG,
          sessionId: "ses_1",
          event: toolEvent("e2", S1),
          clock: { boot: "boot-1", base: 1_765_000_000_000 },
        })
        const scope = yield* Scope.make()
        yield* Layer.buildWithScope(makeLayer(fake.layer, reading), scope)
        yield* Effect.promise(() => Bun.sleep(20))
        // Interrupts the waiting flush, then runs the last one.
        yield* Scope.close(scope, Exit.void)
        expect(delivered(fake)).toEqual(["e1"])
        expect(yield* queue.partitions(account)).toHaveLength(1)
      }),
    )
  })

  test("with no service built, the exit flush returns at once", async () => {
    const started = Date.now()
    await JolliToolActivityExit.flush()
    expect(Date.now() - started).toBeLessThan(100)
  })
})

describe("surfaceOf", () => {
  test("names the managed CLI, the desktop by its strict lockdown, and the plain CLI otherwise", () => {
    expect(surfaceOf()).toBe("cli")
    process.env.JOLLICODE_LOCKDOWN_STRICT = "1"
    expect(surfaceOf()).toBe("desktop")
    process.env.JOLLICODE_MANAGED_CLI = "1"
    expect(surfaceOf()).toBe("managed_cli")
  })
})

function toolEvent(executionId: string, since: string): ToolEvent {
  return {
    sessionId: "ses_1",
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
    guard: "not_applicable",
    guardRefusal: null,
    startedAt: new Date().toISOString(),
    endedAt: new Date().toISOString(),
    providerId: null,
    modelId: null,
    surface: "cli",
    clientVersion: "local",
    since,
  }
}
