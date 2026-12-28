import { NodeHttpServer } from "@effect/platform-node"
import { afterAll, describe, expect } from "bun:test"
import { mkdir, readFile, rm, utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { Global } from "@opencode-ai/core/global"
import { CATALOG_SCHEMA, catalogCachePath } from "@opencode-ai/core/jolli/cache"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { Hash } from "@opencode-ai/core/util/hash"
import { Context, Effect, Layer, ManagedRuntime, Option } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpRouter } from "effect/unstable/http"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { gatewayRequest, type GatewayRequest } from "@opencode-ai/core/jolli/api"
import { groupChatOwner, makeGroupChatCache, type GroupChatCache } from "@opencode-ai/core/jolli/group-chat-cache"
import { groupChatID } from "@opencode-ai/core/jolli/org-scoped-id"
import { Database } from "@opencode-ai/core/database/database"
import { JolliSession } from "@opencode-ai/core/jolli/session"
import { JolliStore } from "@opencode-ai/core/jolli/store"
import { JolliToolActivity } from "@opencode-ai/core/jolli/tool-activity"
import { TOOL_ACTIVITY_NOTICE, TOOL_ACTIVITY_NOTICE_VERSION } from "@opencode-ai/core/jolli/tool-activity-event"
import type { OrgScope } from "@opencode-ai/core/jolli/org-scoped-id"
import { Auth } from "../../src/auth"
import { Config } from "../../src/config/config"
import { Installation } from "../../src/installation"
import { Session } from "../../src/session/session"
import { SessionID } from "../../src/session/schema"
import { NotFoundError } from "../../src/storage/storage"
import { MoveSession } from "@opencode-ai/core/control-plane/move-session"
import { ServerAuth } from "../../src/server/auth"
import { RootHttpApi } from "../../src/server/routes/instance/httpapi/api"
import { JolliPaths } from "../../src/server/routes/instance/httpapi/groups/jolli"
import { controlHandlers } from "../../src/server/routes/instance/httpapi/handlers/control"
import { controlPlaneHandlers } from "../../src/server/routes/instance/httpapi/handlers/control-plane"
import { globalHandlers } from "../../src/server/routes/instance/httpapi/handlers/global"
import { jolliHandlers } from "../../src/server/routes/instance/httpapi/handlers/jolli"
import { authorizationLayer } from "../../src/server/routes/instance/httpapi/middleware/authorization"
import { schemaErrorLayer } from "../../src/server/routes/instance/httpapi/middleware/schema-error"
import { testEffect } from "../lib/effect"

/** What files a catalogue snapshot. Stable across token rotation — see `GatewayRequest.identity`. */
const IDENTITY = "student-a"

/**
 * ⚠ THE SESSION SERVICE IS MOCKED DOWN TO `request()`, WHICH IS ALL THIS HANDLER USES. Every case
 * below is one the renderer actually meets before a student has signed in — the session screen asks
 * for this catalogue whether or not there is a credential — and all of them must answer rather than
 * fail.
 *
 * ⚠ THE MOCK BUILDS ITS REQUEST WITH THE REAL `gatewayRequest`, so the allowlist refusal below is
 * still the product's refusal rather than the test's.
 */
function apiLayer(
  credential?: { baseUrl?: string; token?: string; subject?: string; email?: string },
  refused?: (token: string) => void,
  gateway: typeof globalThis.fetch = globalThis.fetch,
  local: ReadonlyArray<Session.Info> = [],
  /** The group chat routes reach the gateway with the global `fetch`, so their cases point it at a local server. */
  direct?: GatewayRequest,
  /** The offline group chat copies, for the cases that need the open route to keep one. */
  chatCache?: GroupChatCache,
  /** The credential `current()` answers, for the cases where it changes while a request is out. */
  active?: () => JolliStore.Row | undefined,
  /** The tool activity service, for the cases that ask about its notice. Absent, reporting is off. */
  activity: JolliToolActivity.Interface = noActivity,
) {
  const request =
    direct ??
    (credential?.baseUrl && credential.token
      ? gatewayRequest(credential.baseUrl, { token: credential.token, identity: IDENTITY })
      : undefined)
  /**
   * ⚠ `current()` IS MOCKED SEPARATELY FROM `request()` BECAUSE THE HANDLER READS THEM SEPARATELY,
   * and that separation is the behaviour under test: the viewer comes off the stored token without
   * touching the network, so a credential with no `baseUrl` still names the student while
   * `request()` answers nothing.
   */
  const row = credential?.token
    ? ({
        id: "test",
        /**
         * ⚠ NULL UNLESS A CASE ASKS FOR ONE, WHICH IS WHAT KEEPS THE WHOLE-BODY `toEqual`S IN THIS
         * FILE GREEN. `account` is filed off these two columns and is omitted when there is neither.
         */
        subject: credential.subject ?? null,
        email: credential.email ?? null,
        base_url: credential.baseUrl ?? null,
        access_token: credential.token,
        refresh_token: null,
        token_expiry: null,
        cache_key: IDENTITY,
        time_created: 0,
        time_updated: 0,
      } satisfies JolliStore.Row)
    : undefined
  return HttpRouter.serve(
    HttpApiBuilder.layer(RootHttpApi).pipe(
      Layer.provide([controlHandlers, controlPlaneHandlers, globalHandlers, jolliHandlers]),
      Layer.provide([authorizationLayer, schemaErrorLayer]),
      // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
      HttpRouter.provideRequest(Layer.succeedContext(Context.empty() as Context.Context<unknown>)),
    ),
    { disableListenLog: true, disableLogger: true },
  ).pipe(
    Layer.provideMerge(NodeHttpServer.layerTest),
    Layer.provide(
      Layer.mock(JolliSession.Service)({
        // Declared even when absent: `Layer.mock` answers an unmocked member with a dying effect, not undefined.
        chatCache,
        current: () => Effect.sync(() => (active ? active() : row)),
        request: () => Effect.succeed(request),
        /**
         * ⚠ DECLARED EVEN WHERE NO CASE CALLS IT, because the handler reaches for it on a refused
         * catalogue and `Layer.mock` throws for anything it was not given — a 401 would surface as
         * a crashed route rather than as the "unreachable" every other failure answers with.
         */
        refused: (token: string) => Effect.sync(() => refused?.(token)).pipe(Effect.as(token)),
      }),
    ),
    Layer.provide(Layer.succeed(JolliToolActivity.Service, activity)),
    // `controlHandlers` shares this router and still owns every other provider's credentials.
    Layer.provide(Layer.mock(Auth.Service)({})),
    Layer.provide(Layer.mock(Config.Service)({})),
    Layer.provide(Layer.mock(MoveSession.Service)({})),
    // The assignment routes look a task's sessions up on this machine, and the share routes a session's course.
    Layer.provide(
      Layer.mock(Session.Service)({
        get: (id) => {
          // A session held here whose row cannot be read: the database is locked, say.
          if (id === "ses_unreadable") return Effect.die(new Error("database is locked"))
          const found = local.find((info) => info.id === id)
          return found ? Effect.succeed(found) : Effect.fail(new NotFoundError({ message: `Session not found: ${id}` }))
        },
      }),
    ),
    Layer.provide(Layer.mock(Installation.Service)({})),
    Layer.provide(ServerAuth.Config.configLayer({ password: Option.none(), username: "opencode" })),
    /**
     * ⚠ THE `Fetch` REFERENCE, NOT `globalThis.fetch`. `loadCatalog` provides `FetchHttpClient`
     * itself, and that client reads this reference off the fiber — so a global stub is simply not
     * consulted and the case below makes a real DNS lookup instead. Overriding the reference is
     * also the only way to stub this without touching `globalThis`.
     */
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, gateway)),
  )
}

/** Reporting off: nothing is pending and an acknowledgement is ignored. */
const noActivity: JolliToolActivity.Interface = {
  capture: () => Effect.succeed(undefined),
  enqueue: () => Effect.void,
  sessionStarted: () => Effect.void,
  gatewayKnown: () => Effect.void,
  notice: () =>
    Effect.succeed({ pending: false, version: TOOL_ACTIVITY_NOTICE_VERSION, text: TOOL_ACTIVITY_NOTICE, signIn: null }),
  acknowledge: () => Effect.void,
  flush: () => Effect.void,
}

const signedOut = testEffect(apiLayer())

/**
 * ⚠ THE WHOLE-BODY ASSERTIONS IN THIS FILE NOW DEPEND ON `"jwt"` NOT BEING A JWT. The route answers
 * with an optional `viewer` decoded from the credential; the literal `"jwt"` these cases use as a
 * key has no `.` segments, so nothing decodes and the field is omitted rather than sent. If a future
 * edit makes those fixtures look like real tokens, these `toEqual`s will start failing for a reason
 * that has nothing to do with what they are testing.
 */
describe("jolli HttpApi", () => {
  signedOut.live("answers unreachable rather than failing when signed out", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.get(JolliPaths.course).pipe(HttpClient.execute)
      expect(response.status).toBe(200)
      expect(yield* response.json).toEqual({ status: "unreachable", courses: [], assistants: [], modelTiers: {} })
    }),
  )
})

/** A syntactically real JWT whose payload we control. Never signed; nothing here verifies one. */
function fakeToken(payload: Record<string, unknown>) {
  return `${base64Encode(JSON.stringify({ alg: "RS256" }))}.${base64Encode(JSON.stringify(payload))}.signature`
}

const withIdentity = (payload: Record<string, unknown>) => testEffect(apiLayer({ token: fakeToken(payload) }))

/**
 * WHO IS SIGNED IN SURVIVES AN UNREACHABLE GATEWAY.
 *
 * ⚠ THAT IS THE WHOLE POINT OF THE ORDERING IN THE HANDLER, AND IT IS WHAT THESE CASES PIN. Every
 * credential below has no `baseUrl`, so the route answers `unreachable` — and still names the
 * student, because the name came out of the token rather than off the network. Decoding after the
 * reachability guards would blank a student's own name because their Wi-Fi dropped.
 */
describe("jolli HttpApi — the viewer", () => {
  withIdentity({ name: "Ada Lovelace", email: "ada@jolli.ai" }).live("names the student from the token", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.get(JolliPaths.course).pipe(HttpClient.execute)
      expect(yield* response.json).toEqual({
        status: "unreachable",
        courses: [],
        assistants: [],
        modelTiers: {},
        viewer: { name: "Ada Lovelace", email: "ada@jolli.ai" },
      })
    }),
  )

  withIdentity({ email: "ada@jolli.ai" }).live("falls back to the address when there is no name", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.get(JolliPaths.course).pipe(HttpClient.execute)
      const body = (yield* response.json) as { viewer?: { name?: string; email?: string } }
      expect(body.viewer).toEqual({ name: "ada", email: "ada@jolli.ai" })
    }),
  )

  withIdentity({ name: "李雷" }).live("carries a non-ASCII name through unmangled", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.get(JolliPaths.course).pipe(HttpClient.execute)
      const body = (yield* response.json) as { viewer?: { name?: string } }
      expect(body.viewer?.name).toBe("李雷")
    }),
  )

  /** ⚠ OMITTED, NOT NULL. `optional` drops `undefined` on encode, which is what keeps the cases above green. */
  withIdentity({ sub: "user_123" }).live("omits the field entirely when the token will not say", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.get(JolliPaths.course).pipe(HttpClient.execute)
      expect(yield* response.json).toEqual({ status: "unreachable", courses: [], assistants: [], modelTiers: {} })
    }),
  )
})

/**
 * WHOSE CATALOGUE THIS IS, FOR A CLIENT THAT HAS SOMETHING TO FILE UNDER IT.
 *
 * ⚠ IT COMES OFF THE ROW, NOT THE TOKEN, AND THE CASE ABOVE IS WHY THAT IS VISIBLE HERE. A payload
 * carrying `sub: "user_123"` produces no `account` at all when the stored credential records no
 * subject — the claim is the viewer's business and `Jolli.Catalog.account` is the store's.
 */
describe("jolli HttpApi — the account", () => {
  const withAccount = (subject?: string, email?: string) =>
    testEffect(apiLayer({ token: "jwt", ...(subject ? { subject } : {}), ...(email ? { email } : {}) }))

  withAccount("user_123").live("names the account from the stored subject", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.get(JolliPaths.course).pipe(HttpClient.execute)
      const body = (yield* response.json) as { account?: string }
      expect(body.account).toBe("user_123")
    }),
  )

  /** ⚠ THE FALLBACK, FOR A BACKEND THAT REPORTS NO SUBJECT. An address still tells two students apart. */
  withAccount(undefined, "ada@jolli.ai").live("falls back to the stored address", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.get(JolliPaths.course).pipe(HttpClient.execute)
      const body = (yield* response.json) as { account?: string }
      expect(body.account).toBe("ada@jolli.ai")
    }),
  )

  /** ⚠ THE SUBJECT OUTRANKS THE ADDRESS, because an address can be changed and still be the same student. */
  withAccount("user_123", "ada@jolli.ai").live("prefers the subject over the address", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.get(JolliPaths.course).pipe(HttpClient.execute)
      const body = (yield* response.json) as { account?: string }
      expect(body.account).toBe("user_123")
    }),
  )

  /**
   * ⚠ OMITTED RATHER THAN GUESSED. A client that files a preference under this has to be told when
   * two people would share the bucket; inventing a key here would hide that from it.
   */
  withAccount().live("says nothing when the credential names nobody", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.get(JolliPaths.course).pipe(HttpClient.execute)
      expect(yield* response.json).toEqual({ status: "unreachable", courses: [], assistants: [], modelTiers: {} })
    }),
  )
})

/**
 * ⚠ A CREDENTIAL WITHOUT A TENANT IS THE SAME EMPTY ANSWER, NOT AN ATTEMPT. `cli-exchange` on an
 * older backend reports no `baseUrl`, and there is no origin to guess — Brand.gatewayUrl is a
 * gateway root, which mounts the model routes but is not known to serve a course list.
 */
const noTenant = testEffect(apiLayer({ token: "jwt" }))

describe("jolli HttpApi — credential without a tenant", () => {
  noTenant.live("answers unreachable rather than guessing an origin", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.get(JolliPaths.course).pipe(HttpClient.execute)
      expect(response.status).toBe(200)
      expect(yield* response.json).toEqual({ status: "unreachable", courses: [], assistants: [], modelTiers: {} })
    }),
  )
})

/**
 * ⚠ A TENANT OUTSIDE THE ALLOWLIST IS NOT CALLED, AND THE REFUSAL IS SILENT. A stored `baseUrl` is
 * not trusted just because it was stored — this request carries the student's JWT — and the screen
 * asking has an empty state that already reads correctly.
 */
const strangeTenant = testEffect(apiLayer({ token: "jwt", baseUrl: "https://evil.example" }))

describe("jolli HttpApi — a tenant outside the allowlist", () => {
  strangeTenant.live("answers unreachable rather than sending the credential there", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.get(JolliPaths.course).pipe(HttpClient.execute)
      expect(response.status).toBe(200)
      expect(yield* response.json).toEqual({ status: "unreachable", courses: [], assistants: [], modelTiers: {} })
    }),
  )
})

/**
 * ⚠ THE CACHE IS SEEDED RATHER THAN THE GATEWAY STUBBED, because that is how this route actually
 * gets its answer: the desktop's main process writes the snapshot before the sidecar forks, and
 * this handler reads it. A fresh file is served with no request at all.
 */
const TENANT = "https://httpapi-jolli.jolli.ai"
const TOKEN = "jwt"
/**
 * ⚠ THE REAL FUNCTION RATHER THAN A MIRROR OF IT. A test that recomputed the key would keep passing
 * while agreeing with nothing — it would seed the path IT chose, not the one the product reads. It
 * did recompute it, and the day the key stopped being the token was the day that would have shown.
 */
const cacheFile = catalogCachePath({ origin: TENANT, token: TOKEN, identity: IDENTITY })

await mkdir(Global.Path.cache, { recursive: true })
await writeFile(
  cacheFile,
  JSON.stringify({
    schema: CATALOG_SCHEMA,
    courses: [
      {
        id: 7,
        name: "Systems Programming",
        description: "Pointers and their consequences",
        code: "CS 310",
        status: "published",
        requiresCoding: true,
        endsOn: null,
        viewerRole: "course-student",
        isStaff: false,
      },
    ],
    assistants: {
      "7": [
        {
          id: 12,
          name: "Pair programmer",
          blurb: "Works through the problem with you",
          icon: "Terminal",
          accent: 0,
          worksThroughProblems: true,
          answersFromMaterialsOnly: false,
          showCitations: true,
          modelId: "uuid-opus",
          allowedModelIds: ["uuid-opus"],
        },
      ],
    },
    models: [
      {
        id: "uuid-opus",
        name: "claude-opus-4-8",
        category: "Premium",
        description: null,
        isActive: true,
        protocol: "anthropic",
      },
    ],
  }),
)
afterAll(() => rm(cacheFile, { force: true }))

const enrolled = testEffect(apiLayer({ token: TOKEN, baseUrl: TENANT }))

describe("jolli HttpApi — a signed-in student", () => {
  /**
   * ⚠ WHAT CROSSES THIS BOUNDARY IS A COURSE, NOT THE GATEWAY'S SHAPES. Registry UUIDs become
   * opencode model keys, numeric ids become strings, and `viewerRole` never appears at all.
   */
  enrolled.live("maps the cached catalogue into the shapes the renderer renders", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.get(JolliPaths.course).pipe(HttpClient.execute)
      expect(response.status).toBe(200)
      const body = (yield* response.json) as {
        status: string
        courses: { id: string; code: string; entryState: string; assistantIds: string[] }[]
        assistants: { id: string; courseId: string; isDefault?: boolean; allowedModelIds: string[] }[]
        modelTiers: Record<string, string>
      }
      /**
       * ⚠ THE ONLY ANSWER THAT MAY SAY `ok`. Every branch that never reached the gateway reports
       * `unreachable` above, which is what stops an empty list being read as "you are enrolled in
       * nothing" when it means "we could not ask".
       */
      expect(body.status).toBe("ok")
      expect(body.courses).toHaveLength(1)
      expect(body.courses[0]).toMatchObject({ id: "7", code: "CS 310", assistantIds: ["12"] })
      // Computed per request against today, never read from the snapshot.
      expect(body.courses[0]?.entryState).toBe("open")
      expect(body.assistants[0]).toMatchObject({ id: "12", courseId: "7", isDefault: true })
      expect(body.assistants[0]?.allowedModelIds).toEqual(["jolli-anthropic/uuid-opus"])
      expect(body.modelTiers).toEqual({ "jolli-anthropic/uuid-opus": "premium" })
    }),
  )
})

/**
 * A CREDENTIAL THE GATEWAY REFUSES, WHICH IS NOT THE SAME THING AS AN OUTAGE.
 *
 * ⚠ THE STUDENT WHO NEVER SENDS A MESSAGE IS THE WHOLE REASON THIS PATH EXISTS. The model call
 * reaches the refresh path on its own 401; somebody who only opens the app would otherwise sit in
 * front of an empty course list until their token expired — up to three days of being told nothing
 * is reachable when the real answer is that their sign-in ended.
 *
 * ⚠ A TENANT OF ITS OWN, NOT JUST A TOKEN OF ITS OWN. `catalogCachePath` keys on the origin and the
 * stable `identity`, deliberately NOT on the access token — a rotating token must not orphan the
 * snapshot. So a second credential at the same tenant reads the seeded file above and answers `ok`
 * without ever reaching the gateway, which is exactly what this case needs not to happen.
 */
const REFUSED_TENANT = "https://httpapi-jolli-refused.jolli.ai"
const REFUSED_TOKEN = "refused-jwt"
const refusals: string[] = []
/**
 * A GATEWAY THAT REFUSES ONE TENANT AND NOTHING ELSE.
 *
 * ⚠ ONLY THE TENANT IS ANSWERED HERE. The test client reaches its own server through this same
 * reference, so a stub that refused everything would 401 the request under test before it ever
 * reached the route.
 */
// Asserted because `typeof fetch` carries `preconnect`, which a stub has no business having.
const refusing = (tenant: string) =>
  (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString()
    if (new URL(url).origin === new URL(tenant).origin) return new Response("", { status: 401 })
    return globalThis.fetch(input, init)
  }) as typeof fetch

const refusedByGateway = testEffect(
  apiLayer(
    { token: REFUSED_TOKEN, baseUrl: REFUSED_TENANT },
    (token) => refusals.push(token),
    refusing(REFUSED_TENANT),
  ),
)

describe("jolli HttpApi — a credential the gateway refuses", () => {
  refusedByGateway.live("renews rather than reporting an outage it is not", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.get(JolliPaths.course).pipe(HttpClient.execute)

      expect(response.status).toBe(200)
      // This request is already lost either way; what renewing decides is what the NEXT one sees —
      // a working token, or a deleted credential and a screen that says to sign in.
      expect(yield* response.json).toMatchObject({ status: "unreachable" })
      expect(refusals).toEqual([REFUSED_TOKEN])
    }),
  )
})

/**
 * THE SAME REFUSAL, FOR THE STUDENT WHO HAS ACTUALLY BEEN USING THE PRODUCT.
 *
 * ⚠ A SNAPSHOT ON DISK TURNS THE REFUSAL INTO AN `ok`, AND THAT IS WHY THIS CASE EXISTS SEPARATELY.
 * `cache.ts` serves what it has when a refresh fails — right for an outage, and right here too —
 * but the renewal above only ran on the failure branch, so it ran for the student with an empty
 * cache and never for the one with a stale one. Whose screen, meanwhile, looked entirely normal:
 * yesterday's courses, listed as `ok`, behind a credential the backend had already retired.
 */
const STALE_TENANT = "https://httpapi-jolli-stale.jolli.ai"
const STALE_TOKEN = "stale-jwt"
const staleRefusals: string[] = []
const staleFile = catalogCachePath({ origin: STALE_TENANT, token: STALE_TOKEN, identity: IDENTITY })

await writeFile(staleFile, await readFile(cacheFile, "utf8"))
// Older than the five-minute TTL, so the refresh that meets the 401 actually happens.
await utimes(staleFile, new Date(Date.now() - 60 * 60_000), new Date(Date.now() - 60 * 60_000))
afterAll(() => rm(staleFile, { force: true }))

const refusedWithSnapshot = testEffect(
  apiLayer({ token: STALE_TOKEN, baseUrl: STALE_TENANT }, (token) => staleRefusals.push(token), refusing(STALE_TENANT)),
)

describe("jolli HttpApi — a refused credential with a catalogue still on disk", () => {
  refusedWithSnapshot.live("serves the stale answer AND still renews", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.get(JolliPaths.course).pipe(HttpClient.execute)

      expect(response.status).toBe(200)
      // Serving what we have is not in question — a student on a train needs it. Doing it silently is.
      expect(yield* response.json).toMatchObject({ status: "ok" })
      expect(staleRefusals).toEqual([STALE_TOKEN])
    }),
  )
})

/**
 * `?fresh=true` ASKS THE GATEWAY PAST A SNAPSHOT STILL INSIDE ITS TTL.
 *
 * ⚠ THE CLIENTS ASK THIS AFTER A REFUSED START, which means the snapshot just said something the
 * gateway disagrees with — an assistant whose window has since closed. Without it this route serves
 * that snapshot again and the draft stays on the closed assistant.
 */
const FRESH_TENANT = "https://httpapi-jolli-fresh.jolli.ai"
const freshFile = catalogCachePath({ origin: FRESH_TENANT, token: TOKEN, identity: IDENTITY })
await writeFile(freshFile, await readFile(cacheFile, "utf8"))
afterAll(() => rm(freshFile, { force: true }))

/** The org the signed-in student's sign-in is homed in, as the cross-org course list names it. */
const HOME_ORG = {
  tenantSlug: "acme",
  orgSlug: "main",
  tenantId: "t1",
  orgId: "o1",
  institutionName: "Acme University",
  orgName: "Acme University",
}

const freshCalls: string[] = []
const answering = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const request = new Request(input, init)
  const url = new URL(request.url)
  if (url.origin !== FRESH_TENANT) return globalThis.fetch(request)
  const path = url.pathname
  freshCalls.push(path)
  const body =
    path === "/api/me/courses"
      ? {
          courses: [
            {
              id: 7,
              name: "Systems Programming",
              description: null,
              code: "CS 311",
              status: "published",
              requiresCoding: true,
              endsOn: null,
              viewerRole: "course-student",
              isStaff: false,
              org: HOME_ORG,
            },
          ],
          unavailable: [],
          home: HOME_ORG,
        }
      : []
  return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } })
}) as typeof fetch

const freshGateway = testEffect(apiLayer({ token: TOKEN, baseUrl: FRESH_TENANT }, undefined, answering))

describe("jolli HttpApi — asked for a fresh catalogue", () => {
  freshGateway.live("serves the snapshot unasked, and asks the gateway when told to", () =>
    Effect.gen(function* () {
      const cached = yield* HttpClientRequest.get(JolliPaths.course).pipe(HttpClient.execute)
      expect(yield* cached.json).toMatchObject({ status: "ok", courses: [{ code: "CS 310" }] })
      expect(freshCalls).toEqual([])

      const fresh = yield* HttpClientRequest.get(`${JolliPaths.course}?fresh=true`).pipe(HttpClient.execute)
      expect(fresh.status).toBe(200)
      expect(yield* fresh.json).toMatchObject({ status: "ok", courses: [{ code: "CS 311" }] })
      expect(freshCalls).toContain("/api/me/courses")
    }),
  )
})

/**
 * THE SHARE ROUTES, AGAINST A STUB GATEWAY.
 *
 * ⚠ THE STUB ANSWERS BY METHOD AND PATH, THE WAY JOLLIEDU ROUTES THEM, so each case states the
 * gateway's side of the exchange rather than a call count.
 *
 * ⚠ AND IT ANSWERS ONLY THE GATEWAY'S HOST. The `Fetch` reference it replaces is also what this
 * test's own client reads to reach the server under test, so anything else goes to the real fetch.
 */
/** `scope` is the org a call was scoped to, as `tenant/org`; a call with no scope has none. */
type GatewayCall = { method: string; path: string; body?: unknown; scope?: string }

function gatewayStub(answer: (call: GatewayCall) => Response) {
  const calls: GatewayCall[] = []
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    if (new URL(request.url).hostname !== "acme.jolli.ai") return globalThis.fetch(request)
    const text = await request.text()
    const call = {
      method: request.method,
      path: new URL(request.url).pathname,
      ...(text ? { body: JSON.parse(text) } : {}),
      ...(request.headers.get("x-jolli-org-scope")
        ? { scope: `${request.headers.get("x-tenant-slug")}/${request.headers.get("x-org-slug")}` }
        : {}),
    }
    calls.push(call)
    return answer(call)
  }) as typeof globalThis.fetch
  return { calls, fetch }
}

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

const VISIBILITY = {
  courseCode: "CS 310",
  courseId: 7,
  mayControl: true,
  shares: [{ subjectIsClass: false, subjectUserId: 2, name: "Grace Hopper", detail: "grace@jolli.ai", access: "view" }],
}

const ROSTER = [
  { userId: 1, role: "course-student", userName: "Ada Lovelace", userEmail: "ada@jolli.ai" },
  { userId: 2, role: "course-instructor", userName: "Grace Hopper", userEmail: "grace@jolli.ai" },
  { userId: 3, role: "course-student", userName: "Alan Turing", userEmail: "alan@jolli.ai" },
]

const signedInAs = (fetch: typeof globalThis.fetch, local: ReadonlyArray<Session.Info> = []) =>
  testEffect(
    apiLayer(
      { baseUrl: "https://acme.jolli.ai", token: fakeToken({ email: "ada@jolli.ai" }) },
      undefined,
      fetch,
      local,
    ),
  )

const sharePath = (sessionID: string) => JolliPaths.share.replace(":sessionID", sessionID)

describe("jolli HttpApi — session share", () => {
  signedOut.live("answers unreachable rather than failing when signed out", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.get(sharePath("ses_1")).pipe(HttpClient.execute)
      expect(response.status).toBe(200)
      expect(yield* response.json).toEqual({
        status: "unreachable",
        courseId: null,
        courseCode: null,
        readers: [],
        members: [],
        classSize: 0,
        roster: "unavailable",
      })
    }),
  )

  const read = gatewayStub((call) =>
    call.path === "/api/agent/convos/ses_1" ? reply({ visibility: VISIBILITY }) : reply(ROSTER),
  )
  signedInAs(read.fetch).live("reads the readers and the roster, without the student themself", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.get(sharePath("ses_1")).pipe(HttpClient.execute)
      expect(yield* response.json).toEqual({
        status: "ok",
        courseId: "7",
        courseCode: "CS 310",
        readers: [{ kind: "person", userId: 2, name: "Grace Hopper", detail: "grace@jolli.ai", access: "view" }],
        members: [
          { userId: 2, name: "Grace Hopper", detail: "grace@jolli.ai", kind: "staff" },
          { userId: 3, name: "Alan Turing", detail: "alan@jolli.ai", kind: "student" },
        ],
        // Ada and Alan: the signed-in student is still one of the class.
        classSize: 2,
        roster: "ok",
      })
      expect(read.calls.map((call) => call.path)).toEqual(["/api/agent/convos/ses_1", "/api/spaces/7/members"])
    }),
  )

  /** ⚠ 404 IS A SESSION THE GATEWAY HAS NOT SEEN YET, NOT AN OUTAGE — the panel words the two apart. */
  const unsynced = gatewayStub(() => reply({ error: "Conversation not found" }, 404))
  signedInAs(unsynced.fetch).live("answers unsynced for a conversation the gateway does not have", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.get(sharePath("ses_new")).pipe(HttpClient.execute)
      expect(((yield* response.json) as { status: string }).status).toBe("unsynced")
      expect(unsynced.calls).toHaveLength(1)
    }),
  )

  /** ⚠ THE GRANTS ARE THE HALF THAT MATTERS; A ROSTER FAILURE ONLY EMPTIES THE PICKER. */
  const noRoster = gatewayStub((call) =>
    call.path.startsWith("/api/agent/convos/") ? reply({ visibility: VISIBILITY }) : reply({ error: "boom" }, 500),
  )
  signedInAs(noRoster.fetch).live("keeps the readers when the roster cannot be read", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.get(sharePath("ses_1")).pipe(HttpClient.execute)
      const body = (yield* response.json) as { status: string; readers: unknown[]; members: unknown[]; roster: string }
      expect(body.status).toBe("ok")
      expect(body.readers).toHaveLength(1)
      expect(body.members).toEqual([])
      expect(body.roster).toBe("unavailable")
    }),
  )

  const readersPath = (sessionID: string) => JolliPaths.shareReaders.replace(":sessionID", sessionID)

  /** ⚠ THE HEADER'S READ: THE READERS ALONE, ANSWERED AS A WRITE IS — NO TIMELINE AND NO ROSTER. */
  const readers = gatewayStub(() => reply(VISIBILITY))
  signedInAs(readers.fetch).live("reads the readers alone from the shares route", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.get(readersPath("ses_1")).pipe(HttpClient.execute)
      expect(yield* response.json).toEqual({
        status: "ok",
        courseId: "7",
        courseCode: "CS 310",
        readers: [{ kind: "person", userId: 2, name: "Grace Hopper", detail: "grace@jolli.ai", access: "view" }],
        members: [],
        classSize: 0,
        roster: "unavailable",
      })
      expect(readers.calls).toEqual([{ method: "GET", path: "/api/agent/convos/ses_1/shares" }])
    }),
  )

  const readersUnsynced = gatewayStub(() => reply({ error: "Conversation not found" }, 404))
  signedInAs(readersUnsynced.fetch).live("answers unsynced on the shares route's own 404", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.get(readersPath("ses_new")).pipe(HttpClient.execute)
      expect(((yield* response.json) as { status: string }).status).toBe("unsynced")
      expect(readersUnsynced.calls.map((call) => call.path)).toEqual(["/api/agent/convos/ses_new/shares"])
    }),
  )

  const add = gatewayStub(() => reply(VISIBILITY))
  signedInAs(add.fetch).live("writes a grant at the one writable level", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.post(sharePath("ses_1")).pipe(
        HttpClientRequest.bodyJsonUnsafe({ subject: 2 }),
        HttpClient.execute,
      )
      const body = (yield* response.json) as { status: string; readers: unknown[]; members: unknown[] }
      expect(body.status).toBe("ok")
      expect(body.readers).toHaveLength(1)
      expect(add.calls).toEqual([
        { method: "POST", path: "/api/agent/convos/ses_1/shares", body: { subjectUserId: 2, access: "view" } },
      ])
    }),
  )

  const refused = gatewayStub(() => reply({ error: "nope", code: "subject_not_in_course" }, 400))
  signedInAs(refused.fetch).live("words a refusal as its code", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.post(sharePath("ses_1")).pipe(
        HttpClientRequest.bodyJsonUnsafe({ subject: 99 }),
        HttpClient.execute,
      )
      const body = (yield* response.json) as { status: string; refusal?: string }
      expect(body.status).toBe("refused")
      expect(body.refusal).toBe("subject_not_in_course")
    }),
  )

  const remove = gatewayStub(() => reply({ ...VISIBILITY, shares: [] }))
  signedInAs(remove.fetch).live("takes the class grant back by its literal", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.delete(`${sharePath("ses_1")}/everyone`).pipe(HttpClient.execute)
      expect(((yield* response.json) as { readers: unknown[] }).readers).toEqual([])
      expect(remove.calls).toEqual([{ method: "DELETE", path: "/api/agent/convos/ses_1/shares/everyone" }])
    }),
  )

  const never = gatewayStub(() => reply({}))
  signedInAs(never.fetch).live("refuses a malformed subject without asking the gateway", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.delete(`${sharePath("ses_1")}/nobody`).pipe(HttpClient.execute)
      expect(((yield* response.json) as { status: string }).status).toBe("refused")
      expect(never.calls).toEqual([])
    }),
  )

  const neverAdd = gatewayStub(() => reply({}))
  signedInAs(neverAdd.fetch).live("refuses a grant to a user id that cannot exist without asking the gateway", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.post(sharePath("ses_1")).pipe(
        HttpClientRequest.bodyJsonUnsafe({ subject: 0 }),
        HttpClient.execute,
      )
      expect(((yield* response.json) as { status: string }).status).toBe("refused")
      expect(neverAdd.calls).toEqual([])
    }),
  )
})

describe("jolli HttpApi — an org-scoped session's share", () => {
  // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- only `id` and `metadata` are read.
  const scopedSession = {
    id: SessionID.make("ses_org"),
    metadata: { jolli: { courseId: "acme:main:7", assistantId: "acme:main:12" } },
  } as unknown as Session.Info
  const read = gatewayStub((call) =>
    call.path === "/api/agent/convos/ses_org" ? reply({ visibility: VISIBILITY }) : reply(ROSTER),
  )
  signedInAs(read.fetch, [scopedSession]).live("reads the conversation and the roster in the session's org", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.get(sharePath("ses_org")).pipe(HttpClient.execute)
      // The gateway's course 7 is that org's, so the answer names it as the catalogue does.
      expect(((yield* response.json) as { status: string; courseId: string }).courseId).toBe("acme:main:7")
      expect(read.calls).toEqual([
        { method: "GET", path: "/api/agent/convos/ses_org", scope: "acme/main" },
        { method: "GET", path: "/api/spaces/7/members", scope: "acme/main" },
      ])
    }),
  )

  const writes = gatewayStub(() => reply(VISIBILITY))
  signedInAs(writes.fetch, [scopedSession]).live("reads and writes the grants in the session's org", () =>
    Effect.gen(function* () {
      yield* HttpClientRequest.get(JolliPaths.shareReaders.replace(":sessionID", "ses_org")).pipe(HttpClient.execute)
      yield* HttpClientRequest.post(sharePath("ses_org")).pipe(
        HttpClientRequest.bodyJsonUnsafe({ subject: 2 }),
        HttpClient.execute,
      )
      yield* HttpClientRequest.delete(`${sharePath("ses_org")}/everyone`).pipe(HttpClient.execute)
      expect(writes.calls.map((call) => call.scope)).toEqual(["acme/main", "acme/main", "acme/main"])
    }),
  )
})

describe("jolli HttpApi — a session whose course cannot be read", () => {
  const stub = gatewayStub(() => reply({ visibility: VISIBILITY }))
  signedInAs(stub.fetch).live("answers unreachable rather than asking the home org about it", () =>
    Effect.gen(function* () {
      const read = yield* HttpClientRequest.get(sharePath("ses_unreadable")).pipe(HttpClient.execute)
      expect(((yield* read.json) as { status: string }).status).toBe("unreachable")
      const write = yield* HttpClientRequest.post(sharePath("ses_unreadable")).pipe(
        HttpClientRequest.bodyJsonUnsafe({ subject: 2 }),
        HttpClient.execute,
      )
      expect(((yield* write.json) as { status: string }).status).toBe("unreachable")
      expect(stub.calls).toEqual([])
    }),
  )
})

const assignmentPath = (courseId: string, assignmentId: string) =>
  JolliPaths.assignment.replace(":courseId", courseId).replace(":assignmentId", assignmentId)

const STUDENT_ASSIGNMENT = {
  id: 40,
  courseId: 7,
  title: "Lab 4: Linked lists",
  description: "",
  opensAt: null,
  dueAt: null,
  stopAtDue: false,
  status: "published",
  progress: { state: "in_progress", partsSubmitted: 0, partsTotal: 1, turnedInAt: null },
  authorName: null,
  parts: [
    {
      id: 42,
      assistantId: 13,
      assistantName: "CS 310 Lab Assistant",
      assistantBlurb: "",
      assistantStatus: "live",
      turnIn: { transcript: true, summary: false, reflection: false },
      reflectionPrompt: null,
      workedIn: "jolli_code",
      attempts: [{ id: 1, conversationId: "not-a-session", countedAt: null }],
      submission: null,
      owed: true,
    },
  ],
}

describe("jolli HttpApi — an assignment", () => {
  /** ⚠ THE GATEWAY'S SESSION IDS ARE NOT TRUSTED TO BE SESSION IDS; one that is not is simply not here. */
  const foreign = gatewayStub((call) =>
    call.path.endsWith("/assignments/40/student-view") ? reply(STUDENT_ASSIGNMENT) : reply({}, 404),
  )
  signedInAs(foreign.fetch).live("reads an assignment whose task names a session id that is not one", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.get(`${assignmentPath("7", "40")}?fresh=true`).pipe(HttpClient.execute)
      expect(response.status).toBe(200)
      const body = (yield* response.json) as { status: string; assignment: { tasks: { local: unknown }[] } }
      expect(body.status).toBe("ok")
      expect(body.assignment.tasks[0]?.local).toBeNull()
    }),
  )

  const scoped = gatewayStub((call) =>
    call.path.endsWith("/assignments/40/student-view") ? reply(STUDENT_ASSIGNMENT) : reply({}, 404),
  )
  signedInAs(scoped.fetch).live("reads an org-scoped course's assignment in that org, by its numeric id", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.get(
        `${assignmentPath(encodeURIComponent("acme:main:7"), "40")}?fresh=true`,
      ).pipe(HttpClient.execute)
      expect(((yield* response.json) as { status: string }).status).toBe("ok")
      // The catalogue naming the course is the account's own, read without a scope — here through the
      // home-only list, which a stub without the cross-org one is asked for. Its three reads go out
      // together on a cold start, so only the assignment read after them has a place in the order.
      expect(scoped.calls.slice(0, 3).toSorted((a, b) => a.path.localeCompare(b.path))).toEqual([
        { method: "GET", path: "/api/agent/models" },
        { method: "GET", path: "/api/courses" },
        { method: "GET", path: "/api/me/courses" },
      ])
      expect(scoped.calls.slice(3)).toEqual([
        { method: "GET", path: "/api/courses/7/assignments/40/student-view", scope: "acme/main" },
      ])
    }),
  )

  const never = gatewayStub(() => reply({}, 404))
  signedInAs(never.fetch).live("answers unreachable for a course id that names half an org, asking nobody", () =>
    Effect.gen(function* () {
      for (const courseId of ["acme:7", "a:b:c:7", "acme:main:07"]) {
        const response = yield* HttpClientRequest.get(assignmentPath(encodeURIComponent(courseId), "40")).pipe(
          HttpClient.execute,
        )
        expect(yield* response.json).toEqual({ status: "unreachable" })
        const turnIn = yield* HttpClientRequest.post(
          `${assignmentPath(encodeURIComponent(courseId), "40")}/turn-in`,
        ).pipe(HttpClient.execute)
        expect(yield* turnIn.json).toEqual({ status: "unreachable" })
      }
      expect(never.calls).toEqual([])
    }),
  )

  const turnedIn = gatewayStub((call) =>
    call.path.endsWith("/assignments/42/turn-in")
      ? reply({
          ...STUDENT_ASSIGNMENT,
          id: 42,
          progress: { ...STUDENT_ASSIGNMENT.progress, turnedInAt: "2026-10-22T10:00:00Z" },
        })
      : reply({}, 404),
  )
  signedInAs(turnedIn.fetch).live("turns an assignment in with the chats the student was shown, or with no body", () =>
    Effect.gen(function* () {
      const handIn = [{ partId: 42, chats: [{ attemptId: 3, throughSeq: 8 }] }]
      const path = `${assignmentPath("7", "42")}/turn-in`
      const sent = () => turnedIn.calls.filter((call) => call.path.endsWith("/turn-in"))

      const several = yield* HttpClientRequest.post(path).pipe(
        HttpClientRequest.bodyJson({ handIn }),
        Effect.flatMap(HttpClient.execute),
      )
      expect(yield* several.json).toMatchObject({ status: "ok", assignment: { turnedIn: true } })
      expect(sent().at(-1)?.body).toEqual({ handIn })

      // One with no such task is turned in as it always was, whether the caller names none or sends nothing.
      for (const request of [
        HttpClientRequest.post(path),
        yield* HttpClientRequest.post(path).pipe(HttpClientRequest.bodyJson({ handIn: [] })),
      ]) {
        const response = yield* HttpClient.execute(request)
        expect(yield* response.json).toMatchObject({ status: "ok" })
        expect(sent().at(-1)).not.toHaveProperty("body")
      }
      expect(sent()).toHaveLength(3)
    }),
  )

  const AT = "2026-10-22T10:00:00Z"
  const team = (ada: string | null) => ({
    ...STUDENT_ASSIGNMENT,
    id: 43,
    group: {
      id: 5,
      name: "Team 5",
      members: [
        { id: 1, name: "Ada" },
        { id: 2, name: "Ben" },
      ],
      ready: [
        { id: 1, readyAt: ada },
        { id: 2, readyAt: null },
      ],
    },
  })
  const saidReady = gatewayStub((call) => {
    if (call.path.endsWith("/43/turn-in")) return reply(team(AT))
    if (call.path.endsWith("/43/student-view")) return reply(team(null))
    return reply({}, 404)
  })
  const token = fakeToken({ email: "ada@jolli.ai" })
  testEffect(
    apiLayer(
      { baseUrl: "https://acme.jolli.ai", token, subject: "1" },
      undefined,
      saidReady.fetch,
      [],
      // An account of their own: a viewer once known is remembered for it, and a case below needs one that isn't.
      { origin: "https://acme.jolli.ai", token, identity: "student-in-a-group" },
    ),
  ).live("says a group member is ready with what they were shown, and leaves the assignment to be turned in", () =>
    Effect.gen(function* () {
      const read = yield* HttpClientRequest.get(assignmentPath("7", "43")).pipe(HttpClient.execute)
      const confirm = { id: 5, memberIds: [1, 2], turnsIn: false }
      expect(yield* read.json).toMatchObject({
        assignment: { readyToTurnIn: true, group: { ready: { said: false, waitingOn: ["Ben"], confirm } } },
      })

      const response = yield* HttpClientRequest.post(`${assignmentPath("7", "43")}/turn-in`).pipe(
        HttpClientRequest.bodyJson({ handIn: [], expectedGroup: confirm }),
        Effect.flatMap(HttpClient.execute),
      )
      expect(saidReady.calls.at(-1)?.body).toEqual({ expectedGroup: confirm })
      expect(yield* response.json).toMatchObject({
        status: "ok",
        assignment: { turnedIn: false, group: { ready: { said: true, waitingOn: ["Ben"] } } },
      })
    }),
  )

  /** ⚠ A 2XX THAT WOULD NOT DECODE WAS TURNED IN; it must not read as a refusal to try again. */
  const garbled = gatewayStub((call) => {
    if (call.path.endsWith("/turn-in")) return reply({ unexpected: true })
    if (call.path.endsWith("/assignments/41/student-view")) return reply({ ...STUDENT_ASSIGNMENT, id: 41 })
    return reply({}, 404)
  })
  const reads = () => garbled.calls.filter((call) => call.path.endsWith("/41/student-view")).length
  signedInAs(garbled.fetch).live("answers unreachable, not refused, when a turn-in's answer will not decode", () =>
    Effect.gen(function* () {
      yield* HttpClientRequest.get(assignmentPath("7", "41")).pipe(HttpClient.execute)
      expect(reads()).toBe(1)
      const response = yield* HttpClientRequest.post(`${assignmentPath("7", "41")}/turn-in`).pipe(HttpClient.execute)
      expect(((yield* response.json) as { status: string }).status).toBe("unreachable")
      expect(garbled.calls.map((call) => call.path)).toContain("/api/courses/7/assignments/41/turn-in")
      // The turn-in may have landed, so the copy kept before it is gone and the retry asks the gateway.
      yield* HttpClientRequest.get(assignmentPath("7", "41")).pipe(HttpClient.execute)
      expect(reads()).toBe(2)
    }),
  )
})

/** What a fake gateway was asked to point each composer at. */
const targets: unknown[] = []
const taskChatRequests: unknown[] = []
const withdrawals: string[] = []
const groupGateway = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const path = new URL(request.url).pathname
    if (path === "/api/courses/7/group-chats/task-chat") {
      taskChatRequests.push(await request.json())
      return Response.json({ publicSessionId: "task-chat-1" })
    }
    if (path === "/api/agent/convos/chat-1/cards/55/withdraw") {
      withdrawals.push(request.method)
      return new Response(null, { status: 204 })
    }
    if (path === "/api/agent/convos/ses_abc/open")
      return Response.json({
        access: "reader",
        transcript: {
          title: "Linked list",
          owner: { userId: 7, name: "Ana" },
          timeline: [{ kind: "message", id: 1, seq: 1, role: "user", content: "Help", timestamp: "t1" }],
        },
      })
    if (path === "/api/agent/convos/ses_gone/open")
      return Response.json(
        { code: "conversation_access_revoked", error: "conversation_access_revoked" },
        { status: 404 },
      )
    if (path !== "/api/agent/convos/chat-1/composer-target")
      return Response.json({ error: "Unexpected fake route" }, { status: 404 })
    targets.push(await request.json())
    return new Response(null, { status: 204 })
  },
})
afterAll(() => groupGateway.stop(true))
const groupChats = testEffect(
  apiLayer({ token: TOKEN, baseUrl: TENANT }, undefined, undefined, [], {
    origin: groupGateway.url.origin,
    token: TOKEN,
    identity: IDENTITY,
  }),
)

describe("jolli HttpApi — assignment task chat", () => {
  const path = (assignment: string, task: string) =>
    `/jolli/course/school:org:7/assignment/${assignment}/task/${task}/group-chat`

  groupChats.live("opens with canonical IDs and returns the web destination without reading the chat", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.post(path("41", "42")).pipe(HttpClient.execute)
      expect(yield* response.json).toEqual({
        status: "ok",
        createdId: "school:org:task-chat-1",
        createdUrl: `${groupGateway.url.origin}/t/school/o/org/chat/task-chat-1`,
      })
      expect(taskChatRequests).toEqual([{ assignmentId: 41, partId: 42 }])
    }),
  )

  groupChats.live("refuses noncanonical numeric IDs before contacting the gateway", () =>
    Effect.gen(function* () {
      const calls = taskChatRequests.length
      for (const [assignment, task] of [
        ["0x29", "42"],
        ["41", "4e1"],
        ["41", "0"],
      ]) {
        const response = yield* HttpClientRequest.post(path(assignment, task)).pipe(HttpClient.execute)
        expect(yield* response.json).toEqual({ status: "refused", httpStatus: 400, code: "invalid_request" })
      }
      expect(taskChatRequests).toHaveLength(calls)
    }),
  )
})

describe("jolli HttpApi — shared session cards", () => {
  const chat = `/jolli/group-chat/${encodeURIComponent("school:org:chat-1")}`

  groupChats.live("withdraws the reader's own card through the chat's route", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.post(`${chat}/cards/55/withdraw`).pipe(HttpClient.execute)
      expect(yield* response.json).toEqual({ status: "ok" })
      expect(withdrawals).toEqual(["POST"])
    }),
  )

  groupChats.live("reads a card's session read only, and a refused read never says the chat is gone", () =>
    Effect.gen(function* () {
      const read = yield* HttpClientRequest.get(`${chat}/shared-session/ses_abc`).pipe(HttpClient.execute)
      expect(yield* read.json).toEqual({
        status: "ok",
        sharedSession: {
          title: "Linked list",
          ownerName: "Ana",
          messages: [{ id: 1, role: "user", content: "Help", timestamp: "t1" }],
        },
      })
      const gone = yield* HttpClientRequest.get(`${chat}/shared-session/ses_gone`).pipe(HttpClient.execute)
      expect(yield* gone.json).toMatchObject({ status: "refused", httpStatus: 404 })
    }),
  )
})

describe("jolli HttpApi — group chat composer target", () => {
  const path = `/jolli/group-chat/${encodeURIComponent("school:org:chat-1")}/composer-target`

  groupChats.live(
    "a request with no body, as the generated client sends for the whole group, points at the group",
    () =>
      Effect.gen(function* () {
        targets.length = 0
        const bare = yield* HttpClientRequest.put(path).pipe(HttpClient.execute)
        expect(bare.status).toBe(200)
        expect(yield* bare.json).toEqual({ status: "ok" })
        // An empty body that still names JSON as its type is the same request.
        const typed = yield* HttpClientRequest.put(path).pipe(
          HttpClientRequest.setHeader("content-type", "application/json"),
          HttpClient.execute,
        )
        expect(typed.status).toBe(200)
        for (const body of [{}, { assistantId: 21 }]) {
          const response = yield* HttpClientRequest.put(path).pipe(
            HttpClientRequest.bodyJsonUnsafe(body),
            HttpClient.execute,
          )
          expect(response.status).toBe(200)
        }
        expect(targets).toEqual([
          { assistantId: null },
          { assistantId: null },
          { assistantId: null },
          { assistantId: 21 },
        ])
      }),
  )
})

/** The offline copies the open route keeps, in a database that stays open for the whole file. */
const offlineDatabase = ManagedRuntime.make(Database.layerFromPath(":memory:"))
afterAll(() => offlineDatabase.dispose())
const offline = makeGroupChatCache(
  await offlineDatabase.runPromise(
    Effect.gen(function* () {
      return yield* Database.Service
    }),
  ),
)
const school = { tenantSlug: "school", orgSlug: "org" }
const movingChat = groupChatID(school, "chat-9")
let opens = 0
/** How many of the next open reads see the chat's access move while they are out, as a membership change does. */
let moving = 0
/** Whether the viewer lookup fails, as it does when `/api/profile` cannot be reached. */
let profileFails = false
const openGateway = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const path = new URL(request.url).pathname
    if (path === "/api/me/courses") return Response.json({ home: school, courses: [{ id: 7, org: school }] })
    if (path === "/api/profile")
      return profileFails ? Response.json({ error: "Unavailable" }, { status: 503 }) : Response.json({ userId: 1 })
    if (path !== "/api/agent/convos/chat-9/open")
      return Response.json({ error: "Unexpected fake route" }, { status: 404 })
    opens++
    if (moving > 0) {
      moving--
      await offline.unconfirm(IDENTITY, movingChat)
    }
    return Response.json({
      access: "participant",
      detail: {
        kind: "group",
        title: "Lab",
        spaceId: 7,
        group: { ownerId: 1, participants: [], formerPeople: [], aliases: [] },
        timeline: [],
      },
    })
  },
})
afterAll(() => openGateway.stop(true))
const openingChats = testEffect(
  apiLayer(
    { token: TOKEN, baseUrl: TENANT },
    undefined,
    undefined,
    [],
    { origin: openGateway.url.origin, token: TOKEN, identity: IDENTITY },
    offline,
  ),
)

describe("jolli HttpApi — a group chat whose access moves while it is opened", () => {
  const path = `/jolli/group-chat/${encodeURIComponent(movingChat)}`

  // First in the file on purpose: a viewer once looked up is remembered for the account, and never falls back.
  openingChats.live("shows a read whose viewer lookup failed but keeps no offline copy of it", () =>
    Effect.gen(function* () {
      opens = 0
      moving = 0
      profileFails = true
      const response = yield* HttpClientRequest.get(path).pipe(HttpClient.execute)
      profileFails = false
      expect(yield* response.json).toMatchObject({ status: "ok", source: "server", chat: { viewerId: null } })
      expect(yield* Effect.promise(() => offline.get(IDENTITY, movingChat))).toBeUndefined()
      // The next read learns the viewer, and that one is kept.
      yield* HttpClientRequest.get(path).pipe(HttpClient.execute)
      expect((yield* Effect.promise(() => offline.get(IDENTITY, movingChat)))?.chat.viewerId).toBe(1)
    }),
  )

  openingChats.live("reads it once more and answers that read, keeping its offline copy", () =>
    Effect.gen(function* () {
      opens = 0
      moving = 1
      const response = yield* HttpClientRequest.get(path).pipe(HttpClient.execute)
      expect(yield* response.json).toMatchObject({ status: "ok", source: "server", chat: { id: movingChat } })
      expect(opens).toBe(2)
      expect((yield* Effect.promise(() => offline.get(IDENTITY, movingChat)))?.chat.id).toBe(movingChat)
    }),
  )

  openingChats.live("answers unreachable only when access moves under the second read too", () =>
    Effect.gen(function* () {
      opens = 0
      moving = 2
      const response = yield* HttpClientRequest.get(path).pipe(HttpClient.execute)
      expect(yield* response.json).toEqual({ status: "unreachable" })
      expect(opens).toBe(2)
    }),
  )
})

/** The credential the list's session holds; the gateway replaces it while a list is out when a case asks. */
const LISTER = "student-lists"
let listerKey = LISTER
let replaceWhileListing = false
const lister = (): JolliStore.Row => ({
  id: "usr_1",
  subject: "usr_1",
  email: null,
  base_url: TENANT,
  access_token: TOKEN,
  refresh_token: null,
  token_expiry: null,
  cache_key: listerKey,
  time_created: 0,
  time_updated: 0,
})
const listGateway = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(request) {
    const path = new URL(request.url).pathname
    if (path === "/api/me/courses") return Response.json({ home: school, courses: [{ id: 7, org: school }] })
    if (path === "/api/auth/session-config") return Response.json({ groupChatsEnabled: true })
    if (path !== "/api/me/agent-convos") return Response.json({ error: "Unexpected fake route" }, { status: 404 })
    // Somebody signs in elsewhere while the list is out: the credential it was read with is gone.
    if (replaceWhileListing) listerKey = "student-replaced"
    return Response.json({ convos: [], unavailable: [] })
  },
})
const listDirect = { origin: listGateway.url.origin, token: TOKEN, identity: LISTER }
afterAll(() => {
  listGateway.stop(true)
  return rm(catalogCachePath(listDirect), { force: true })
})
const listingChats = testEffect(
  apiLayer({ token: TOKEN, baseUrl: TENANT }, undefined, undefined, [], listDirect, undefined, lister),
)

describe("jolli HttpApi — whose group chats a list holds", () => {
  listingChats.live("names the person the list was read as, and nobody once that credential was replaced", () =>
    Effect.gen(function* () {
      listerKey = LISTER
      replaceWhileListing = false
      const read = yield* HttpClientRequest.get("/jolli/group-chat").pipe(HttpClient.execute)
      expect(yield* read.json).toMatchObject({ status: "ok", owner: groupChatOwner(lister()) })
      replaceWhileListing = true
      const replaced = yield* HttpClientRequest.get("/jolli/group-chat").pipe(HttpClient.execute)
      const answer = yield* replaced.json
      expect(answer).toMatchObject({ status: "ok", chats: [] })
      expect(answer).not.toHaveProperty("owner")
    }),
  )
})

/** The credential the opener's session holds; the gateway replaces it while a chat is opened when a case asks. */
const OPENER = "student-opens"
let openerKey = OPENER
let replaceWhileOpening = false
/** Whether the gateway answers the open read 503, which the open route answers from the offline copy. */
let openerOffline = false
const opener = (): JolliStore.Row => ({ ...lister(), cache_key: openerKey })
const openedChat = groupChatID(school, "chat-11")
const openerGateway = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(request) {
    const path = new URL(request.url).pathname
    if (path === "/api/me/courses") return Response.json({ home: school, courses: [{ id: 7, org: school }] })
    if (path === "/api/profile") return Response.json({ userId: 1 })
    if (path !== "/api/agent/convos/chat-11/open")
      return Response.json({ error: "Unexpected fake route" }, { status: 404 })
    if (openerOffline) return Response.json({ error: "Unavailable" }, { status: 503 })
    // Somebody signs in elsewhere while the chat is opened: the credential it was read with is gone.
    if (replaceWhileOpening) openerKey = "student-replaced"
    return Response.json({
      access: "participant",
      detail: {
        kind: "group",
        title: "Lab",
        spaceId: 7,
        group: { ownerId: 1, participants: [], formerPeople: [], aliases: [] },
        timeline: [],
      },
    })
  },
})
const openerDirect = { origin: openerGateway.url.origin, token: TOKEN, identity: OPENER }
afterAll(() => {
  openerGateway.stop(true)
  return rm(catalogCachePath(openerDirect), { force: true })
})
const openingAsOpener = testEffect(
  apiLayer({ token: TOKEN, baseUrl: TENANT }, undefined, undefined, [], openerDirect, offline, opener),
)

describe("jolli HttpApi — whose group chat an open answer holds", () => {
  const path = `/jolli/group-chat/${encodeURIComponent(openedChat)}`

  openingAsOpener.live(
    "names the person a live or offline read was made as, and nobody once that credential was replaced",
    () =>
      Effect.gen(function* () {
        openerKey = OPENER
        replaceWhileOpening = false
        openerOffline = false
        const live = yield* HttpClientRequest.get(path).pipe(HttpClient.execute)
        expect(yield* live.json).toMatchObject({ status: "ok", source: "server", owner: groupChatOwner(opener()) })
        openerOffline = true
        const cached = yield* HttpClientRequest.get(path).pipe(HttpClient.execute)
        expect(yield* cached.json).toMatchObject({ status: "ok", source: "cache", owner: groupChatOwner(opener()) })
        openerOffline = false
        replaceWhileOpening = true
        const replaced = yield* HttpClientRequest.get(path).pipe(HttpClient.execute)
        const answer = yield* replaced.json
        expect(answer).toMatchObject({ status: "ok", source: "server", chat: { id: openedChat } })
        expect(answer).not.toHaveProperty("owner")
      }),
  )
})

/**
 * A STAND-IN FOR THE SERVICE'S NOTICE, KEYED BY ORG SO THAT WHICH ORG THE ROUTE ASKED ABOUT SHOWS.
 * The real rules (flag, acknowledgement, version) have their own cases; these pin the route: the org it
 * takes off the course id, and that the answer and the acknowledgement travel as the client sees them.
 */
const SIGN_IN = "sign-in-1"

function noticeActivity(on: boolean) {
  const seen = new Map<string, number>()
  const key = (org: OrgScope | undefined) => (org ? `${org.tenantSlug}:${org.orgSlug}` : "home")
  const activity: JolliToolActivity.Interface = {
    ...noActivity,
    notice: (org) =>
      Effect.succeed({
        pending: on && seen.get(key(org)) !== TOOL_ACTIVITY_NOTICE_VERSION,
        version: TOOL_ACTIVITY_NOTICE_VERSION,
        text: TOOL_ACTIVITY_NOTICE,
        signIn: SIGN_IN,
      }),
    acknowledge: (org, version, signIn) => Effect.sync(() => void (signIn === SIGN_IN && seen.set(key(org), version))),
  }
  return activity
}

const noticeOn = testEffect(
  apiLayer(undefined, undefined, undefined, [], undefined, undefined, undefined, noticeActivity(true)),
)
const noticeOff = testEffect(
  apiLayer(undefined, undefined, undefined, [], undefined, undefined, undefined, noticeActivity(false)),
)

const readNotice = (courseId?: string) =>
  HttpClientRequest.get(JolliPaths.toolActivity).pipe(
    HttpClientRequest.setUrlParams(courseId === undefined ? {} : { courseId }),
    HttpClient.execute,
    Effect.flatMap((response) => response.json),
  )
const acknowledgeNotice = (version: number, courseId?: string, signIn = SIGN_IN) =>
  HttpClientRequest.post(JolliPaths.toolActivity).pipe(
    HttpClientRequest.bodyJsonUnsafe(courseId === undefined ? { version, signIn } : { courseId, version, signIn }),
    HttpClient.execute,
  )

describe("jolli HttpApi — the tool activity notice", () => {
  noticeOn.live("toolActivityNotice is pending with the notice text when the flag is on and not acknowledged", () =>
    Effect.gen(function* () {
      expect(yield* readNotice()).toEqual({
        pending: true,
        version: TOOL_ACTIVITY_NOTICE_VERSION,
        text: TOOL_ACTIVITY_NOTICE,
        signIn: SIGN_IN,
      })
    }),
  )

  noticeOn.live("acknowledging the current version clears it; an old version does not", () =>
    Effect.gen(function* () {
      const course = "acme:cs:7"
      expect(((yield* readNotice(course)) as { pending: boolean }).pending).toBe(true)
      expect((yield* acknowledgeNotice(TOOL_ACTIVITY_NOTICE_VERSION - 1, course)).status).toBe(200)
      expect(((yield* readNotice(course)) as { pending: boolean }).pending).toBe(true)
      // The sign-in the notice named travels to the service: another one does not count.
      expect((yield* acknowledgeNotice(TOOL_ACTIVITY_NOTICE_VERSION, course, "sign-in-2")).status).toBe(200)
      expect(((yield* readNotice(course)) as { pending: boolean }).pending).toBe(true)
      expect((yield* acknowledgeNotice(TOOL_ACTIVITY_NOTICE_VERSION, course)).status).toBe(200)
      expect(((yield* readNotice(course)) as { pending: boolean }).pending).toBe(false)
      // Another org, and the home org, are still owed it.
      expect(((yield* readNotice("acme:math:7")) as { pending: boolean }).pending).toBe(true)
      expect(((yield* readNotice("7")) as { pending: boolean }).pending).toBe(true)
      expect(((yield* readNotice()) as { pending: boolean }).pending).toBe(true)
    }),
  )

  noticeOff.live("the notice is not pending when the flag is off", () =>
    Effect.gen(function* () {
      expect(yield* readNotice()).toEqual({
        pending: false,
        version: TOOL_ACTIVITY_NOTICE_VERSION,
        text: TOOL_ACTIVITY_NOTICE,
        signIn: SIGN_IN,
      })
    }),
  )
})
