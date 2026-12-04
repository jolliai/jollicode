import { expect } from "bun:test"
import { Session } from "@opencode/schema/session"
import { Global } from "@opencode/util/global"
import { Clock, Deferred, Effect, Fiber, Schema } from "effect"
import { Database } from "../../../src/database/database.js"
import { JolliCourseMcp } from "../../../src/plugin/jolli/course-mcp.js"
import { JolliCredentialIdentity } from "../../../src/plugin/jolli/credential-identity.js"
import { JolliCredentialLifecycle } from "../../../src/plugin/jolli/credential-lifecycle.js"
import { JolliCredentialPolicy } from "../../../src/plugin/jolli/credential-policy.js"
import { layer, make } from "../../fixture/jolli-group-feed.js"
import { testEffect } from "../../lib/effect.js"

const it = testEffect(layer)

const fixture = (course: boolean) =>
  Effect.gen(function* () {
    const native = yield* make()
    const identity = yield* native.auth.current()
    if (!identity) return yield* Effect.die("Missing fixture account")
    const session = Schema.decodeUnknownSync(Session.Info)({
      id: "ses_mcp_credential",
      projectID: "global",
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: 0, updated: 0 },
      location: { directory: "/fixture" },
      ...(course ? { metadata: { jolli: { courseId: "school:course:7", assistantId: "school:course:8" } } } : {}),
    })
    const sent: Array<{ token: string | null; org: string | null }> = []
    const signal = new AbortController()
    const fetch = yield* JolliCourseMcp.transportFetch({
      auth: native.auth,
      identity,
      store: { get: () => Effect.succeed(session) },
      owners: { allows: () => Effect.succeed(true) },
      send: async (_url, init) => {
        const headers = new Headers(init?.headers)
        sent.push({ token: headers.get("authorization"), org: headers.get("x-org-slug") })
        return Response.json({}, { status: sent.length === 1 ? 401 : 200 })
      },
    })
    return {
      ...native,
      identity,
      sent,
      signal,
      call: Effect.tryPromise(() =>
        fetch("https://school.jolli.ai/mcp", {
          method: "POST",
          signal: signal.signal,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: course ? "get_course_members" : "list_user_attachments",
              _meta: { "ai.opencode/sessionID": session.id },
            },
          }),
        }),
      ),
    }
  })

for (const course of [false, true]) {
  it.live(`a ${course ? "course" : "ordinary"} MCP refusal never retries with a reauthorized credential`, () =>
    Effect.gen(function* () {
      const f = yield* fixture(course)
      const database = yield* Database.Service
      const global = yield* Global.Service
      const policy = JolliCredentialPolicy.make(database, global)
      const started = yield* Deferred.make<void>()
      const replacement = yield* Deferred.await(started).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            const value = JolliCredentialIdentity.fromExchange(
              {
                subject: "student",
                token: "replacement-token",
                refreshToken: "fixture-refresh",
                expiresIn: 3600,
                baseUrl: "https://school.jolli.ai",
              },
              "https://jolli.ai",
              yield* Clock.currentTimeMillis,
            )
            // Another process commits through the same policy without publishing to this process's Bus.
            yield* database.db.transaction((tx) =>
              Effect.gen(function* () {
                const ticket = yield* policy.begin(tx, "external-login")
                yield* policy.oauth(tx, { ticket, value })
              }),
            )
          }),
        ),
        Effect.forkChild({ startImmediately: true }),
      )
      const refused = f.auth.refused
      const renewed: string[] = []
      f.auth.refused = (input) =>
        Deferred.succeed(started, undefined).pipe(
          // Native refusal checks await the legacy heartbeat before reading the credential again.
          Effect.andThen(refused(input)),
          Effect.tap((token) => Effect.sync(() => token && renewed.push(token))),
        )

      const result = yield* f.call.pipe(Effect.result)
      yield* Fiber.join(replacement)
      const current = yield* f.auth.current()
      expect(current?.generation).toBe(f.identity.generation)
      expect(JolliCredentialLifecycle.key(current)).not.toBe(JolliCredentialLifecycle.key(f.identity))
      expect(renewed).toEqual(["replacement-token"])
      expect(result._tag).toBe("Failure")
      expect(f.signal.signal.aborted).toBe(false)
      expect(f.sent).toEqual([{ token: "Bearer fixture-token", org: course ? "course" : null }])
    }),
  )
}

it.live("a same-credential native token refresh still retries an MCP refusal", () =>
  Effect.gen(function* () {
    const f = yield* fixture(false)
    const refused = f.auth.refused
    f.auth.refused = (input) => f.refresh().pipe(Effect.andThen(refused(input)))

    const response = yield* f.call
    expect(response.status).toBe(200)
    yield* Effect.promise(() => response.body?.cancel() ?? Promise.resolve())
    expect(JolliCredentialLifecycle.key(yield* f.auth.current())).toBe(JolliCredentialLifecycle.key(f.identity))
    expect(f.sent).toEqual([
      { token: "Bearer fixture-token", org: null },
      { token: "Bearer fixture-refreshed-token", org: null },
    ])
  }),
)
