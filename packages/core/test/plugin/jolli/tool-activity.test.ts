import { describe, expect } from "bun:test"
import { asc } from "drizzle-orm"
import { Effect, Exit, Fiber, Layer, Logger, Scope } from "effect"
import { TestClock } from "effect/testing"
import { HttpClient, HttpClientError, type HttpClientRequest, HttpClientResponse } from "effect/http"
import { JolliToolActivityEvent } from "@opencode/jolli/tool-activity-event"
import type { OrgScope } from "@opencode/jolli/org-scoped-id"
import { Global } from "@opencode/util/global"
import { Database } from "../../../src/database/database.js"
import { JolliAuth } from "../../../src/plugin/jolli/auth.js"
import type { AccountIdentity } from "../../../src/plugin/jolli/gateway-auth.js"
import { JolliToolActivityEventTable, JolliToolActivityScopeTable } from "../../../src/plugin/jolli/sql.js"
import { JolliToolActivity } from "../../../src/plugin/jolli/tool-activity.js"
import { JolliToolActivityClock } from "../../../src/plugin/jolli/tool-activity-clock.js"
import { JolliToolActivityQueue } from "../../../src/plugin/jolli/tool-activity-queue.js"
import { it } from "../../lib/effect.js"

type ToolEvent = JolliToolActivityEvent.ToolEvent

const T0 = Date.parse("2026-12-07T12:00:00.000Z")
const HOUR = 60 * 60 * 1000
const ORG = { tenantSlug: "acme", orgSlug: "cs" }
const S1 = "2026-12-01T00:00:00.000Z"
const S2 = "2026-12-05T00:00:00.000Z"
const ORIGIN = "https://acme.jolli.ai"

// ── A fake gateway at the HTTP client boundary ────────────────────────────────────────────────

type Settings = { readonly enabled: boolean; readonly since: string | null } | 404 | 500 | 503 | "offline"
type PostAnswer =
  | number
  | { readonly status: number; readonly headers?: Record<string, string>; readonly page?: true }
  | "offline"
  | "never"

interface Post {
  readonly token: string
  readonly org: string
  readonly bytes: number
  readonly status: number | "offline" | "never"
  readonly events: ReadonlyArray<ToolEvent>
  readonly dropped: number
  readonly sentAt: string | undefined
  readonly text: string
}

function gateway(initial: Settings) {
  const state = {
    settings: initial,
    reads: 0,
    posts: [] as Post[],
    answers: [] as PostAnswer[],
    maxBytes: Number.POSITIVE_INFINITY,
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
    const bytes = new TextEncoder().encode(text).byteLength
    const next = state.answers.shift()
    const record = (status: Post["status"]) =>
      state.posts.push({
        token: (request.headers.authorization ?? "").replace(/^Bearer /, ""),
        org: request.headers["x-org-slug"] ?? "-",
        bytes,
        status,
        events: body.events,
        dropped: body.dropped,
        sentAt: request.headers["x-jolli-sent-at"],
        text,
      })
    if (next === "offline") {
      record("offline")
      return offline(request)
    }
    if (next === "never") {
      record("never")
      return Effect.never
    }
    const answer = typeof next === "object" ? next : { status: next ?? (bytes > state.maxBytes ? 413 : 200) }
    record(answer.status)
    const since = typeof state.settings === "object" ? state.settings.since : null
    const code = ({ 400: "invalid_events", 404: "not_enabled", 413: "events_too_large" } as Record<number, string>)[
      answer.status
    ]
    const response =
      answer.status === 200
        ? Response.json({ accepted: body.events.length, duplicates: 0, rejected: {}, since })
        : answer.page
          ? new Response("<html>Not here</html>", { status: answer.status, headers: answer.headers })
          : Response.json(code ? { code } : { error: "No" }, { status: answer.status, headers: answer.headers })
    return Effect.succeed(HttpClientResponse.fromWeb(request, response))
  }
  const layer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.suspend(() => {
        if (request.method === "POST") return post(request)
        state.reads++
        if (state.settings === "offline") return offline(request)
        const response =
          typeof state.settings === "number"
            ? Response.json({ error: "No" }, { status: state.settings })
            : Response.json(state.settings)
        return Effect.succeed(HttpClientResponse.fromWeb(request, response))
      }),
    ),
  )
  return { state, layer }
}

// ── A credential source the test signs in and out ──────────────────────────────────────────────

function identity(subject: string, cacheIdentity = `cache-${subject}`): AccountIdentity {
  return {
    generation: `generation-${subject}`,
    deployment: "https://auth.jolli.ai",
    tenant: ORIGIN,
    cacheIdentity,
    subject,
    connection: { type: "credential", id: "crd_1" as never, label: "Jolli", method: "oauth" },
    source: "stored",
  }
}

function credentials(initial: AccountIdentity | undefined) {
  const state = { current: initial, token: "access-1", renewals: 0, renewable: true, refused: 0 }
  const auth: JolliToolActivity.Options["auth"] = {
    current: () => Effect.sync(() => state.current),
    request: (scope?: OrgScope) =>
      Effect.sync(() =>
        state.current
          ? {
              identity: state.current,
              request: {
                origin: ORIGIN,
                token: state.token,
                identity: state.current.cacheIdentity,
                ...(scope ? { scope } : {}),
              },
            }
          : undefined,
      ),
    refused: () =>
      Effect.suspend(() => {
        state.refused++
        if (!state.renewable) return Effect.fail(new Error("signed out"))
        state.renewals++
        state.token = `access-${state.renewals + 1}`
        return Effect.succeed(state.token)
      }),
  }
  return { state, auth }
}

// ── Harness ─────────────────────────────────────────────────────────────────────────────────────

/** A device clock whose boot id is already read and that never changes, unless the test moves it. */
function deviceClock() {
  const state: { boot: string | undefined; base: number } = { boot: "boot-test", base: 1_765_000_000_000 }
  const clock: JolliToolActivityClock.DeviceClock = {
    read: () => ({ boot: state.boot, base: state.base }),
    load: Effect.void,
  }
  return { state, clock }
}

interface Harness {
  readonly activity: JolliToolActivity.Interface
  readonly gateway: ReturnType<typeof gateway>
  readonly auth: ReturnType<typeof credentials>
  readonly device: ReturnType<typeof deviceClock>
  readonly queue: JolliToolActivityQueue.Queue
  readonly database: Database.Interface
  readonly account: () => string
}

const withDatabase = <A, E>(body: (database: Database.Interface) => Effect.Effect<A, E, Scope.Scope>) =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    return yield* body(database)
  }).pipe(Effect.provide(Database.layer({ path: ":memory:" })), Effect.provideService(Global.Service, Global.make({})))

function harness(
  database: Database.Interface,
  options: {
    readonly settings?: Settings
    readonly signedIn?: AccountIdentity
    readonly queue?: (queue: JolliToolActivityQueue.Queue) => JolliToolActivityQueue.Queue
    readonly gateway?: ReturnType<typeof gateway>
    readonly auth?: ReturnType<typeof credentials>
    readonly device?: ReturnType<typeof deviceClock>
  } = {},
) {
  return Effect.gen(function* () {
    const fake = options.gateway ?? gateway(options.settings ?? { enabled: true, since: S1 })
    const auth = options.auth ?? credentials(options.signedIn ?? identity("usr_1"))
    const device = options.device ?? deviceClock()
    const real = JolliToolActivityQueue.make(database)
    const activity = yield* JolliToolActivity.make({
      auth: auth.auth,
      queue: options.queue?.(real) ?? real,
      http: fake.layer,
      deviceClock: device.clock,
    })
    return {
      activity,
      gateway: fake,
      auth,
      device,
      queue: real,
      database,
      account: () => JolliToolActivityQueue.accountKey(auth.state.current!),
    } satisfies Harness
  })
}

function toolEvent(executionId: string, since: string, fields: Partial<ToolEvent> = {}): ToolEvent {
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
    startedAt: "2026-12-07T11:59:59.000Z",
    endedAt: "2026-12-07T12:00:00.000Z",
    providerId: "jolli-anthropic",
    modelId: "claude-sonnet",
    surface: "cli",
    clientVersion: "2.4.3",
    since,
    ...fields,
  }
}

/** A tool call: queued when the service captures it. Answers the capture it ran under. */
function call(h: Harness, org: OrgScope | undefined, executionId: string, fields: Partial<ToolEvent> = {}) {
  return Effect.gen(function* () {
    const captured = yield* h.activity.capture(org)
    if (captured)
      yield* h.activity.enqueue(captured, fields.sessionId ?? "ses_1", toolEvent(executionId, captured.since, fields))
    return captured
  })
}

/** The signed-in student is reporting in `org`: the notice seen, its settings read, and the session admitted. */
function ready(h: Harness, org: OrgScope | undefined, sessionId = "ses_1") {
  return Effect.gen(function* () {
    const shown = yield* h.activity.notice(org)
    expect(yield* h.activity.acknowledge(org, shown.version, shown.signIn!)).toBe(true)
    yield* h.activity.gatewayKnown(sessionId)
  })
}

function queued(h: Pick<Harness, "database">) {
  return h.database.db
    .select({ execution: JolliToolActivityEventTable.execution_id, claimed: JolliToolActivityEventTable.claimed_until })
    .from(JolliToolActivityEventTable)
    .orderBy(asc(JolliToolActivityEventTable.id))
    .all()
    .pipe(
      Effect.orDie,
      Effect.map((rows) => rows.map((row) => row.execution)),
    )
}

const delivered = (h: Harness) =>
  h.gateway.state.posts.filter((post) => post.status === 200).flatMap((post) => post.events.map((e) => e.executionId))

const scopeRow = (h: Harness, org: OrgScope | undefined) =>
  h.queue.scope(h.account(), JolliToolActivityEvent.scopeKey(org))

/** Waits, in real time and at most 5 seconds, for `condition` to hold: a forked read or upload works on its own. */
function waitFor(condition: () => boolean | Effect.Effect<boolean>) {
  return Effect.gen(function* () {
    for (let tries = 0; tries < 1_000; tries++) {
      const held = condition()
      if (typeof held === "boolean" ? held : yield* held) return
      yield* TestClock.withLive(Effect.sleep("5 millis"))
    }
    return yield* Effect.die(new Error("the condition never held"))
  })
}

/**
 * Runs `effect` while moving the test clock a second at a time: a failed read or upload waits out the gateway client's
 * retries and timeouts, which only the clock ends.
 */
function drive<A, E>(effect: Effect.Effect<A, E>) {
  return Effect.gen(function* () {
    const fiber = yield* effect.pipe(Effect.forkChild({ startImmediately: true }))
    for (let step = 0; step < 120 && !fiber.pollUnsafe(); step++) {
      yield* TestClock.withLive(Effect.sleep("1 millis"))
      yield* TestClock.adjust("1 second")
    }
    return yield* Fiber.join(fiber)
  })
}

/** Waits for the settings read `sessionStarted` forked to store `on` for `org`. */
const settled = (h: Harness, org: OrgScope | undefined, enabled: boolean) =>
  waitFor(() => scopeRow(h, org).pipe(Effect.map((row) => row?.enabled === enabled && row.confirmed_at !== null)))

/** Runs on the test clock, set to T0. */
const at = <A, E>(body: (database: Database.Interface) => Effect.Effect<A, E, Scope.Scope>) =>
  TestClock.setTime(T0).pipe(Effect.andThen(withDatabase(body)))

// ── Capture and the notice ──────────────────────────────────────────────────────────────────────

describe("capture and the notice", () => {
  it.effect("captures nothing while the school has reporting off, or before the notice is acknowledged", () =>
    at((database) =>
      Effect.gen(function* () {
        const h = yield* harness(database, { settings: { enabled: false, since: null } })
        const off = yield* h.activity.notice(ORG)
        expect(off).toMatchObject({ pending: false, version: 1, text: JolliToolActivityEvent.TOOL_ACTIVITY_NOTICE })
        expect(yield* call(h, ORG, "e1")).toBeUndefined()

        h.gateway.state.settings = { enabled: true, since: S1 }
        yield* h.activity.sessionStarted(ORG)
        // On, read, but the notice was never acknowledged: a course still runs, nothing is captured.
        yield* settled(h, ORG, true)
        expect(yield* call(h, ORG, "e2")).toBeUndefined()
        expect(yield* h.activity.notice(ORG)).toMatchObject({ pending: true })

        yield* ready(h, ORG)
        expect(yield* h.activity.notice(ORG)).toMatchObject({ pending: false })
        expect(yield* call(h, ORG, "e3")).toMatchObject({ since: S1, org: ORG })
        expect(yield* queued(h)).toEqual(["e3"])
      }),
    ),
  )

  it.effect("an acknowledgement for another version or another sign-in records nothing", () =>
    at((database) =>
      Effect.gen(function* () {
        const h = yield* harness(database)
        const shown = yield* h.activity.notice(ORG)
        expect(shown.pending).toBe(true)
        expect(yield* h.activity.acknowledge(ORG, 2, shown.signIn!)).toBe(false)
        // Another student signs in while the notice is on screen: the first student's dismissal counts for neither.
        h.auth.state.current = identity("usr_2")
        expect(yield* h.activity.acknowledge(ORG, 1, shown.signIn!)).toBe(false)
        expect((yield* h.activity.notice(ORG)).pending).toBe(true)
        h.auth.state.current = undefined
        expect(yield* h.activity.notice(ORG)).toEqual({
          pending: false,
          version: 1,
          text: JolliToolActivityEvent.TOOL_ACTIVITY_NOTICE,
          signIn: null,
        })
        expect(yield* h.activity.acknowledge(ORG, 1, shown.signIn!)).toBe(false)
      }),
    ),
  )

  it.effect("the notice is per org scope and account, and an acknowledgement before reporting is on still counts", () =>
    at((database) =>
      Effect.gen(function* () {
        const h = yield* harness(database, { settings: { enabled: false, since: null } })
        const shown = yield* h.activity.notice(undefined)
        expect(yield* h.activity.acknowledge(undefined, 1, shown.signIn!)).toBe(true)
        h.gateway.state.settings = { enabled: true, since: S1 }
        yield* h.activity.sessionStarted(undefined)
        yield* h.activity.sessionStarted(ORG)
        yield* settled(h, undefined, true)
        yield* settled(h, ORG, true)
        expect(yield* call(h, undefined, "home")).toBeDefined()
        expect(yield* call(h, ORG, "org")).toBeUndefined()
        expect((yield* h.activity.notice(ORG)).pending).toBe(true)
      }),
    ),
  )

  it.effect("a settings read that hangs answers the notice from what is stored after two seconds", () =>
    at((database) =>
      Effect.gen(function* () {
        const h = yield* harness(database)
        const hanging = gateway({ enabled: true, since: S1 })
        const stalled = yield* harness(database, {
          gateway: {
            ...hanging,
            layer: Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.never),
            ),
          },
          auth: h.auth,
        })
        const fiber = yield* stalled.activity.notice(ORG).pipe(Effect.forkChild({ startImmediately: true }))
        yield* Effect.yieldNow
        yield* TestClock.adjust(JolliToolActivity.NOTICE_READ_TIMEOUT)
        expect(yield* Fiber.join(fiber)).toMatchObject({ pending: false, signIn: expect.any(String) })
      }),
    ),
  )
})

describe("the 24 hour window", () => {
  it.effect("a failed read or a restart inside 24 hours keeps capturing; after 24 hours capture stops", () =>
    at((database) =>
      Effect.gen(function* () {
        const h = yield* harness(database)
        yield* ready(h, ORG)
        expect(yield* call(h, ORG, "e1")).toBeDefined()

        // Offline from here on: the reads fail, and the stored row keeps serving capture.
        h.gateway.state.settings = "offline"
        yield* TestClock.adjust(12 * HOUR)
        const reads = h.gateway.state.reads
        yield* h.activity.sessionStarted(ORG)
        yield* waitFor(() => h.gateway.state.reads > reads)
        expect(yield* call(h, ORG, "e2")).toBeDefined()

        // A restart: a new service on the same database, which has read nothing yet.
        const restarted = yield* harness(database, { auth: h.auth, gateway: h.gateway })
        yield* TestClock.adjust(11 * HOUR)
        expect(yield* call(restarted, ORG, "e3")).toBeDefined()

        // A settings 5xx is also a failed read, not off.
        restarted.gateway.state.settings = 500
        yield* drive(restarted.activity.flush())
        expect((yield* scopeRow(restarted, ORG))?.enabled).toBe(true)

        yield* TestClock.adjust(HOUR)
        expect(yield* call(restarted, ORG, "e4")).toBeUndefined()
        expect(yield* queued(h)).toEqual(["e1", "e2", "e3"])
        // Nothing went out: no read has succeeded since, so nothing was fresh to send.
        expect(h.gateway.state.posts).toEqual([])
      }),
    ),
  )

  it.effect("a 404 on settings is a failed read, not off: the queue stays and nothing goes until a read succeeds", () =>
    at((database) =>
      Effect.gen(function* () {
        const h = yield* harness(database)
        yield* ready(h, ORG)
        yield* call(h, ORG, "e1")
        const restarted = yield* harness(database, { auth: h.auth, gateway: h.gateway })
        h.gateway.state.settings = 404
        yield* restarted.activity.flush()
        expect(h.gateway.state.posts).toEqual([])
        expect(yield* queued(h)).toEqual(["e1"])
        h.gateway.state.settings = { enabled: true, since: S1 }
        yield* restarted.activity.flush()
        expect(delivered(restarted)).toEqual(["e1"])
      }),
    ),
  )
})

describe("delivery", () => {
  it.effect("sends only events of sessions the gateway admitted, with the device clock and the scope headers", () =>
    at((database) =>
      Effect.gen(function* () {
        const h = yield* harness(database)
        yield* ready(h, ORG)
        yield* call(h, ORG, "held", { sessionId: "ses_unadmitted" })
        yield* call(h, ORG, "sent")
        yield* h.activity.flush()
        expect(delivered(h)).toEqual(["sent"])
        expect(h.gateway.state.posts[0]).toMatchObject({
          token: "access-1",
          org: "cs",
          dropped: 0,
          sentAt: new Date(T0).toISOString(),
        })
        expect(yield* queued(h)).toEqual(["held"])
        yield* h.activity.gatewayKnown("ses_unadmitted")
        yield* h.activity.flush()
        expect(delivered(h)).toEqual(["sent", "held"])
        expect(yield* queued(h)).toEqual([])
      }),
    ),
  )

  it.effect("an execution queued twice is sent once", () =>
    at((database) =>
      Effect.gen(function* () {
        const h = yield* harness(database)
        yield* ready(h, ORG)
        yield* call(h, ORG, "same")
        yield* call(h, ORG, "same", { status: "failed" })
        yield* h.activity.flush()
        expect(delivered(h)).toEqual(["same"])
        expect(h.gateway.state.posts[0].events[0].status).toBe("completed")
      }),
    ),
  )

  it.effect("a name the upload cannot carry is sent as null; a tool name it cannot carry is dropped and counted", () =>
    at((database) =>
      Effect.gen(function* () {
        const h = yield* harness(database)
        yield* ready(h, ORG)
        yield* call(h, ORG, "nested", { kind: "subagent", tool: "subagent", ref: "nested/child", modelId: "a b" })
        yield* call(h, ORG, "spaced", { tool: "bad tool" })
        yield* h.activity.flush()
        expect(h.gateway.state.posts[0].events).toHaveLength(1)
        expect(h.gateway.state.posts[0].events[0]).toMatchObject({ ref: null, modelId: null })
        expect(h.gateway.state.posts[0].dropped).toBe(1)
      }),
    ),
  )

  it.effect("100 events over 96 KiB go in more than one request, each under the cap", () =>
    at((database) =>
      Effect.gen(function* () {
        const h = yield* harness(database)
        yield* ready(h, ORG)
        const captured = (yield* h.activity.capture(ORG))!
        // The upload's name rules would trim a long field, so the rows are filed as given.
        for (let n = 0; n < 100; n++) {
          const event = toolEvent(`big-${n}`, captured.since, { clientVersion: "x".repeat(2_000) })
          const payload = JSON.stringify(event)
          yield* h.queue.enqueue(
            {
              account: captured.account,
              org: ORG,
              sessionId: "ses_1",
              encoded: { event, payload, bytes: payload.length },
              clock: h.device.clock.read(),
            },
            T0,
          )
        }
        yield* h.activity.flush()
        expect(h.gateway.state.posts.length).toBeGreaterThan(1)
        expect(h.gateway.state.posts.every((post) => post.bytes <= JolliToolActivity.MAX_BODY_BYTES)).toBe(true)
        expect(h.gateway.state.posts.every((post) => post.sentAt === new Date(T0).toISOString())).toBe(true)
        expect(delivered(h)).toHaveLength(100)
      }),
    ),
  )

  it.effect("a 413 splits the batch in half and delivers both; a single event too large is dropped and counted", () =>
    at((database) =>
      Effect.gen(function* () {
        const h = yield* harness(database)
        yield* ready(h, ORG)
        for (const n of [1, 2, 3, 4]) yield* call(h, ORG, `e${n}`)
        h.gateway.state.answers = [413]
        yield* h.activity.flush()
        expect(h.gateway.state.posts.map((post) => [post.status, post.events.length])).toEqual([
          [413, 4],
          [200, 2],
          [200, 2],
        ])
        yield* call(h, ORG, "alone")
        h.gateway.state.answers = [413]
        yield* h.activity.flush()
        expect(yield* queued(h)).toEqual([])
        yield* call(h, ORG, "next")
        yield* h.activity.flush()
        expect(h.gateway.state.posts.at(-1)).toMatchObject({ status: 200, dropped: 1 })
      }),
    ),
  )

  it.effect("a 401 renews once and sends again; a failed renewal holds the batch and backs off", () =>
    at((database) =>
      Effect.gen(function* () {
        const h = yield* harness(database)
        yield* ready(h, ORG)
        yield* call(h, ORG, "e1")
        h.gateway.state.answers = [401]
        yield* h.activity.flush()
        expect(h.gateway.state.posts.map((post) => [post.status, post.token])).toEqual([
          [401, "access-1"],
          [200, "access-2"],
        ])

        yield* call(h, ORG, "e2")
        h.auth.state.renewable = false
        h.gateway.state.answers = [401]
        yield* h.activity.flush()
        expect(yield* queued(h)).toEqual(["e2"])
        // Within the backoff nothing is tried, not even a refresh.
        yield* h.activity.flush()
        expect(h.gateway.state.posts).toHaveLength(3)
        expect(h.auth.state.refused).toBe(2)
        yield* TestClock.adjust("2 seconds")
        yield* h.activity.flush()
        expect(h.gateway.state.posts.map((post) => post.sentAt)).toEqual([
          new Date(T0).toISOString(),
          new Date(T0).toISOString(),
          new Date(T0).toISOString(),
          new Date(T0 + 2_000).toISOString(),
        ])
        expect(delivered(h)).toEqual(["e1", "e2"])
      }),
    ),
  )

  it.effect("404 not_enabled turns reporting off and clears the scope's queue", () =>
    at((database) =>
      Effect.gen(function* () {
        const h = yield* harness(database)
        yield* ready(h, ORG)
        yield* call(h, ORG, "e1")
        h.gateway.state.answers = [404]
        yield* h.activity.flush()
        expect(yield* scopeRow(h, ORG)).toMatchObject({ enabled: false, since: null, notice_version: 1 })
        expect(yield* queued(h)).toEqual([])
        expect(yield* call(h, ORG, "e2")).toBeUndefined()
      }),
    ),
  )

  it.effect("a 404 or 400 from something in front of the gateway holds the batch and backs off", () =>
    at((database) =>
      Effect.gen(function* () {
        const h = yield* harness(database)
        yield* ready(h, ORG)
        yield* call(h, ORG, "e1")
        h.gateway.state.answers = [{ status: 404, page: true }]
        yield* h.activity.flush()
        h.gateway.state.answers = [{ status: 400, page: true }]
        yield* TestClock.adjust("2 seconds")
        yield* h.activity.flush()
        expect(yield* queued(h)).toEqual(["e1"])
        expect((yield* scopeRow(h, ORG))?.enabled).toBe(true)
        // Two failures in a row: the second waits 4 seconds.
        yield* TestClock.adjust("3 seconds")
        yield* h.activity.flush()
        expect(h.gateway.state.posts).toHaveLength(2)
        yield* TestClock.adjust("1 second")
        yield* h.activity.flush()
        expect(delivered(h)).toEqual(["e1"])
      }),
    ),
  )

  it.effect("400 invalid_events drops the batch and counts it", () =>
    at((database) =>
      Effect.gen(function* () {
        const h = yield* harness(database)
        yield* ready(h, ORG)
        yield* call(h, ORG, "e1")
        yield* call(h, ORG, "e2")
        h.gateway.state.answers = [400]
        yield* h.activity.flush()
        expect(yield* queued(h)).toEqual([])
        yield* call(h, ORG, "e3")
        yield* h.activity.flush()
        expect(h.gateway.state.posts.at(-1)).toMatchObject({ status: 200, dropped: 2 })
      }),
    ),
  )

  it.effect("a 429 waits for Retry-After, capped at an hour; a 5xx doubles from 2 seconds up to 5 minutes", () =>
    at((database) =>
      Effect.gen(function* () {
        const h = yield* harness(database)
        yield* ready(h, ORG)
        yield* call(h, ORG, "e1")
        h.gateway.state.answers = [{ status: 429, headers: { "retry-after": "99999" } }]
        yield* h.activity.flush()
        yield* TestClock.adjust(JolliToolActivity.MAX_RETRY_AFTER_SECONDS * 1000 - 1)
        yield* h.activity.flush()
        expect(h.gateway.state.posts).toHaveLength(1)
        yield* TestClock.adjust(1)
        // Eight 5xx in a row: 4, 8 … 256, then capped at 300 seconds.
        h.gateway.state.answers = Array.from({ length: 8 }, () => 503)
        const waits = Array.from({ length: 8 }, (_, n) => Math.min(2 ** (n + 2), JolliToolActivity.MAX_BACKOFF_SECONDS))
        expect(waits.at(-1)).toBe(300)
        for (const seconds of waits) {
          yield* h.activity.flush()
          // A moment short of the wait, the scope is still held: nothing more goes out.
          const posted = h.gateway.state.posts.length
          yield* TestClock.adjust(seconds * 1000 - 1)
          yield* h.activity.flush()
          expect(h.gateway.state.posts).toHaveLength(posted)
          yield* TestClock.adjust(1)
        }
        yield* h.activity.flush()
        expect(delivered(h)).toEqual(["e1"])
      }),
    ),
  )

  it.effect("an upload that never answers times out after 30 seconds, holds the batch, and reads settings first", () =>
    at((database) =>
      Effect.gen(function* () {
        const h = yield* harness(database)
        yield* ready(h, ORG)
        yield* call(h, ORG, "e1")
        h.gateway.state.answers = ["never"]
        const fiber = yield* h.activity.flush().pipe(Effect.forkChild({ startImmediately: true }))
        yield* Effect.yieldNow
        yield* TestClock.adjust(JolliToolActivity.SEND_TIMEOUT_MS)
        yield* Fiber.join(fiber)
        expect(yield* queued(h)).toEqual(["e1"])
        const reads = h.gateway.state.reads
        yield* TestClock.adjust("2 seconds")
        yield* h.activity.flush()
        expect(h.gateway.state.reads).toBe(reads + 1)
        expect(delivered(h)).toEqual(["e1"])
      }),
    ),
  )

  it.effect("a new since in an upload's answer drops what was captured under the old one", () =>
    at((database) =>
      Effect.gen(function* () {
        const h = yield* harness(database)
        yield* ready(h, ORG)
        for (const n of [1, 2]) yield* call(h, ORG, `e${n}`)
        h.gateway.state.settings = { enabled: true, since: S2 }
        yield* h.activity.flush()
        expect(yield* scopeRow(h, ORG)).toMatchObject({ since: S2 })
        expect(yield* call(h, ORG, "e3")).toMatchObject({ since: S2 })
      }),
    ),
  )
})

describe("accounts", () => {
  it.effect("switching sign-in sends only the signed-in account's queue, with its own credential", () =>
    at((database) =>
      Effect.gen(function* () {
        const h = yield* harness(database)
        yield* ready(h, ORG)
        yield* call(h, ORG, "a1")
        h.auth.state.current = identity("usr_2")
        h.auth.state.token = "access-b"
        yield* ready(h, ORG, "ses_b")
        yield* call(h, ORG, "b1", { sessionId: "ses_b" })
        yield* h.activity.flush()
        expect(h.gateway.state.posts.map((post) => [post.token, post.events.map((e) => e.executionId)])).toEqual([
          ["access-b", ["b1"]],
        ])
        h.auth.state.current = identity("usr_1")
        h.auth.state.token = "access-a"
        yield* h.activity.flush()
        expect(h.gateway.state.posts.at(-1)).toMatchObject({ token: "access-a" })
        expect(delivered(h)).toEqual(["b1", "a1"])
      }),
    ),
  )

  it.effect("signed out, nothing is captured or sent and the queue waits", () =>
    at((database) =>
      Effect.gen(function* () {
        const h = yield* harness(database)
        yield* ready(h, ORG)
        yield* call(h, ORG, "e1")
        h.auth.state.current = undefined
        expect(yield* call(h, ORG, "e2")).toBeUndefined()
        yield* h.activity.flush()
        expect(h.gateway.state.posts).toEqual([])
        expect(yield* queued(h)).toEqual(["e1"])
      }),
    ),
  )

  it.effect("the account key of a v1 credential is the one its upgraded v2 credential gets", () =>
    Effect.sync(() => {
      // v1 keyed on the tenant base URL; v2 keeps it normalized as `tenant`. Neither uses the sign-in hub.
      for (const base_url of ["https://acme.jolli.ai", "https://acme.jolli.ai/", "https://jolli-local.me/dev/"])
        for (const subject of ["usr_1", null]) {
          const row = { base_url, subject, cache_key: "cache-v1" }
          const tenant = new URL(base_url)
          const normalized = `${tenant.origin}${tenant.pathname.split("/").filter(Boolean)[0] ? `/${tenant.pathname.split("/").filter(Boolean)[0]}` : ""}`
          const v1 = JolliToolActivityQueue.accountKey({
            tenant: row.base_url,
            ...(subject ? { subject } : {}),
            cacheIdentity: row.cache_key,
          })
          const v2 = JolliToolActivityQueue.accountKey({
            tenant: normalized,
            ...(subject ? { subject } : {}),
            cacheIdentity: "cache-v1",
          })
          expect(v2).toBe(v1)
        }
    }),
  )
})

describe("two processes and claims", () => {
  it.effect("a batch claimed by a hanging upload is not sent by another process until its claim runs out", () =>
    at((database) =>
      Effect.gen(function* () {
        const first = yield* harness(database)
        yield* ready(first, ORG)
        yield* call(first, ORG, "e1")
        first.gateway.state.answers = ["never"]
        const hanging = yield* first.activity.flush().pipe(Effect.forkChild({ startImmediately: true }))
        yield* Effect.yieldNow
        const second = yield* harness(database, { auth: first.auth })
        yield* second.activity.flush()
        expect(second.gateway.state.posts).toEqual([])
        yield* Fiber.interrupt(hanging)
        yield* TestClock.adjust(JolliToolActivityQueue.CLAIM_MS + 1)
        yield* second.activity.flush()
        expect(delivered(second)).toEqual(["e1"])
      }),
    ),
  )
})

describe("device clock", () => {
  it.effect(
    "a clock set 3 hours forward while the event waits moves the sent copy by 3 hours; a sleep moves nothing",
    () =>
      at((database) =>
        Effect.gen(function* () {
          const h = yield* harness(database)
          yield* ready(h, ORG)
          yield* call(h, ORG, "slept")
          h.device.state.base += 1_000
          yield* h.activity.flush()
          expect(h.gateway.state.posts[0].events[0].startedAt).toBe("2026-12-07T11:59:59.000Z")

          yield* call(h, ORG, "set")
          h.device.state.base += 3 * HOUR
          yield* h.activity.flush()
          expect(h.gateway.state.posts[1].events[0]).toMatchObject({
            startedAt: "2026-12-07T14:59:59.000Z",
            endedAt: "2026-12-07T15:00:00.000Z",
          })
          // The stored row is untouched: a resend is moved again from the capture.
          expect(yield* queued(h)).toEqual([])
        }),
      ),
  )

  it.effect(
    "an event from another boot, or with no boot id (Windows, a VM guest such as WSL), is sent as captured",
    () =>
      at((database) =>
        Effect.gen(function* () {
          const guest = deviceClock()
          guest.state.boot = undefined
          const h = yield* harness(database, { device: guest })
          yield* ready(h, ORG)
          yield* call(h, ORG, "guest")
          guest.state.base += 3 * HOUR
          guest.state.boot = "boot-later"
          yield* call(h, ORG, "rebooted")
          guest.state.boot = "boot-other"
          guest.state.base += 3 * HOUR
          yield* h.activity.flush()
          expect(h.gateway.state.posts[0].events.map((event) => event.startedAt)).toEqual([
            "2026-12-07T11:59:59.000Z",
            "2026-12-07T11:59:59.000Z",
          ])
        }),
      ),
  )

  it.effect("the first flush waits at most 2 seconds for the boot id, leaving rows with a boot alone until then", () =>
    at((database) =>
      Effect.gen(function* () {
        const reading = { boot: undefined as string | undefined, base: 1_765_000_000_000 }
        const slow: JolliToolActivityClock.DeviceClock = { read: () => ({ ...reading }), load: Effect.never }
        const h = yield* harness(database, { device: { state: reading as never, clock: slow } })
        yield* ready(h, ORG)
        yield* call(h, ORG, "booted")
        yield* database.db
          .update(JolliToolActivityEventTable)
          .set({ clock_boot: "boot-1", clock_base: reading.base })
          .run()
          .pipe(Effect.orDie)
        yield* call(h, ORG, "bootless")
        const fiber = yield* h.activity.flush().pipe(Effect.forkChild({ startImmediately: true }))
        yield* Effect.yieldNow
        expect(h.gateway.state.posts).toEqual([])
        yield* TestClock.adjust(JolliToolActivity.BOOT_WAIT)
        yield* Fiber.join(fiber)
        // Given up on the id: both go as captured.
        expect(delivered(h).sort()).toEqual(["booted", "bootless"])
      }),
    ),
  )
})

describe("failure isolation", () => {
  it.effect("capture, enqueue, gatewayKnown, notice, acknowledge and flush never fail when the store is busy", () =>
    at((database) =>
      Effect.gen(function* () {
        const busy = () =>
          Effect.die(
            Object.assign(new Error("database is locked: SELECT payload FROM secret"), { code: "SQLITE_BUSY" }),
          )
        const messages: unknown[] = []
        const logger = Logger.layer([Logger.make((options) => void messages.push(options.message))])
        const h = yield* harness(database, {
          queue: (queue) => ({
            ...queue,
            scope: busy,
            enqueue: busy,
            markKnown: busy,
            saveNotice: busy,
            ageOut: busy,
            addDropped: busy,
          }),
        })
        yield* Effect.gen(function* () {
          expect(yield* h.activity.capture(ORG)).toBeUndefined()
          yield* h.activity.enqueue({ account: h.account(), org: ORG, since: S1 }, "ses_1", toolEvent("e1", S1))
          yield* h.activity.gatewayKnown("ses_1")
          expect((yield* h.activity.notice(ORG)).pending).toBe(false)
          expect(yield* h.activity.acknowledge(ORG, 1, JolliToolActivity.noticeSignIn(identity("usr_1")))).toBe(false)
          yield* h.activity.flush()
        }).pipe(Effect.provide(logger))
        expect(messages.length).toBeGreaterThanOrEqual(6)
        // The category alone: no message, statement, token or payload.
        for (const message of messages)
          expect(JSON.stringify(message)).not.toMatch(/locked|SELECT|secret|access-|executionId/)
        expect(messages).toContainEqual([
          "Jolli: tool activity capture failed",
          { error: "Error", code: "SQLITE_BUSY" },
        ])
      }),
    ),
  )

  it.effect("a settings 5xx or an upload failure never reaches the caller", () =>
    at((database) =>
      Effect.gen(function* () {
        const h = yield* harness(database)
        yield* ready(h, ORG)
        yield* call(h, ORG, "e1")
        h.gateway.state.settings = 503
        h.gateway.state.answers = ["offline"]
        const restarted = yield* harness(database, { auth: h.auth, gateway: h.gateway })
        expect(Exit.isSuccess(yield* drive(restarted.activity.flush().pipe(Effect.exit)))).toBe(true)
        expect(Exit.isSuccess(yield* restarted.activity.sessionStarted(ORG).pipe(Effect.exit))).toBe(true)
        expect((yield* drive(restarted.activity.notice(ORG))).signIn).toEqual(expect.any(String))
        expect(yield* queued(h)).toEqual(["e1"])
      }),
    ),
  )
})

describe("the service's timers and its last flush", () => {
  const fakeAuth = (auth: ReturnType<typeof credentials>) =>
    Layer.succeed(JolliAuth.Service, {
      ...auth.auth,
      current: () => Effect.sync(() => auth.state.current),
      localRequest: auth.auth.request,
      assertCurrent: () => Effect.void,
      refresh: (value) => Effect.succeed(value),
    } satisfies JolliAuth.Interface)

  const service = (
    fake: ReturnType<typeof gateway>,
    auth: ReturnType<typeof credentials>,
    database: Database.Interface,
  ) =>
    JolliToolActivity.makeLayer({ deviceClock: deviceClock().clock }).pipe(
      Layer.provide(fakeAuth(auth)),
      Layer.provide(Layer.succeed(Database.Service, database)),
      Layer.provide(fake.layer),
    )

  it.effect("flushes every 10 seconds and reads the scopes sessions started in every 5 minutes", () =>
    at((database) =>
      Effect.gen(function* () {
        const fake = gateway({ enabled: true, since: S1 })
        const auth = credentials(identity("usr_1"))
        const scope = yield* Scope.make()
        const context = yield* Layer.buildWithScope(service(fake, auth, database), scope)
        const activity = Layer.succeedContext(context)
        const h = yield* harness(database, { gateway: fake, auth })
        yield* Effect.gen(function* () {
          const live = yield* JolliToolActivity.Service
          yield* live.sessionStarted(ORG)
          yield* settled(h, ORG, true)
          const shown = yield* live.notice(ORG)
          yield* live.acknowledge(ORG, 1, shown.signIn!)
          yield* live.gatewayKnown("ses_1")
          yield* call({ ...h, activity: live }, ORG, "timed")
        }).pipe(Effect.provide(activity))
        const reads = fake.state.reads
        yield* TestClock.adjust(JolliToolActivity.FLUSH_INTERVAL)
        yield* waitFor(() => delivered({ ...h, gateway: fake }).length === 1)
        expect(delivered({ ...h, gateway: fake })).toEqual(["timed"])
        yield* TestClock.adjust(JolliToolActivity.SETTINGS_INTERVAL)
        yield* waitFor(() => fake.state.reads > reads)
        yield* Scope.close(scope, Exit.void)
      }),
    ),
  )

  it.effect("closing the service flushes once more, gives up after 3 seconds, and the next start sends the rest", () =>
    at((database) =>
      Effect.gen(function* () {
        const fake = gateway({ enabled: true, since: S1 })
        const auth = credentials(identity("usr_1"))
        const h = yield* harness(database, { gateway: fake, auth })
        yield* ready(h, ORG)
        yield* call(h, ORG, "last")
        // Signed out while the service starts, so its first timer flush sends nothing; the last one tries.
        auth.state.current = undefined
        const scope = yield* Scope.make()
        yield* Layer.buildWithScope(service(fake, auth, database), scope)
        yield* TestClock.withLive(Effect.sleep("5 millis"))
        auth.state.current = identity("usr_1")
        fake.state.answers = ["never"]
        const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild({ startImmediately: true }))
        yield* waitFor(() => fake.state.posts.length === 1)
        expect(closing.pollUnsafe()).toBeUndefined()
        yield* TestClock.adjust(JolliToolActivity.EXIT_FLUSH_MS)
        yield* Fiber.join(closing)
        expect(fake.state.posts.map((post) => post.status)).toEqual(["never"])
        expect(yield* queued(h)).toEqual(["last"])

        // The next start: once the claim the cut-off upload held runs out, the event goes.
        yield* TestClock.adjust(JolliToolActivityQueue.CLAIM_MS)
        const next = yield* harness(database, { gateway: fake, auth })
        yield* next.activity.flush()
        expect(delivered(next)).toEqual(["last"])
      }),
    ),
  )
})

describe("the persisted scope", () => {
  it.effect("explicitly clearing an account keeps the acknowledged notice and drops its queue and settings", () =>
    at((database) =>
      Effect.gen(function* () {
        const h = yield* harness(database)
        yield* ready(h, ORG)
        yield* call(h, ORG, "e1")
        yield* h.queue.clearAccount(h.account())
        expect(yield* queued(h)).toEqual([])
        const rows = yield* database.db.select().from(JolliToolActivityScopeTable).all().pipe(Effect.orDie)
        expect(rows).toEqual([expect.objectContaining({ enabled: false, since: null, notice_version: 1 })])
        // Signing back in as the same student does not show the notice again.
        expect((yield* h.activity.notice(ORG)).pending).toBe(false)
      }),
    ),
  )
})
