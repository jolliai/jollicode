import { Jolli } from "@opencode/schema/jolli"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Cause, Effect, Exit, Schema, Scope } from "effect"
import { JolliSignedOut, JolliUnavailable } from "@opencode/jolli/credential-error"
import { JolliSkills } from "../../../src/plugin/jolli/skills.js"
import type { JolliCredentialTable } from "../../../src/plugin/jolli/sql.js"
import type { GatewayAuth } from "../../../src/plugin/jolli/gateway-auth.js"
import { parseJolliUrl } from "@opencode/jolli/origin"
import { render } from "@opencode/jolli/skills"

type LegacyRow = typeof JolliCredentialTable.$inferSelect
type FixtureAuth = Pick<GatewayAuth, "request" | "refused"> & {
  current(): Effect.Effect<LegacyRow | undefined>
}
let owner: Scope.Closeable
let clients: WeakMap<FixtureAuth, Effect.Success<ReturnType<typeof JolliSkills.make>>>
beforeEach(() => {
  owner = Scope.makeUnsafe()
  clients = new WeakMap()
})
afterEach(() => Effect.runPromise(Scope.close(owner, Exit.void)))

function skills(auth: FixtureAuth) {
  const current = clients.get(auth)
  if (current) return current
  const client = Effect.runSync(
    JolliSkills.make({
      localRequest: () =>
        auth.current().pipe(
          Effect.map((row) =>
            row?.base_url
              ? {
                  ...parseJolliUrl(row.base_url),
                  token: row.access_token,
                  identity: row.cache_key,
                }
              : undefined,
          ),
        ),
      request: auth.request,
      refused: auth.refused,
    }).pipe(Effect.provideService(Scope.Scope, owner)),
  )
  clients.set(auth, client)
  return client
}

const choice = { id: 8, name: "Quiz", command: "quiz", description: "Practice with one question at a time" }
const reference = {
  type: "course_skill_ref" as const,
  messageId: 42,
  skillId: 8,
  name: "Quiz",
  command: "quiz",
  toolCallId: "course-call",
}
const session = { id: "ses_course_a", metadata: { jolli: { courseId: "7", assistantId: "11" } } }

function credential(baseUrl: string, identity = "student-a"): LegacyRow {
  return {
    id: identity,
    subject: null,
    email: null,
    base_url: baseUrl,
    access_token: "test-token",
    refresh_token: null,
    token_expiry: null,
    cache_key: identity,
    time_created: 0,
    time_updated: 0,
  }
}

function gateway(handler: (path: string, request: Request) => Response | Promise<Response>) {
  const seen: string[] = []
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const path = new URL(request.url).pathname
      seen.push(path)
      return handler(path, request)
    },
  })
  const unused = () => Effect.die("Unexpected credential operation")
  const authentication = { calls: 0 }
  const jolli = {
    current: () => Effect.succeed(credential(server.url.origin)),
    token: unused,
    request: () =>
      Effect.sync(() => {
        authentication.calls++
        return { origin: server.url.origin, token: "test-token", identity: "student-a" }
      }),
    refused: () => Effect.succeed("renewed-token"),
    signIn: unused,
    signOut: unused,
  }
  return { server, jolli, seen, authentication }
}

describe("course skill loading", () => {
  test("keeps a recently accessed catalog when the cache is full", async () => {
    const remote = gateway(() => Response.json([choice]))
    try {
      const client = skills(remote.jolli)
      const others = Array.from({ length: 128 }, (_, index) => ({ ...session, id: `ses_course_cache_${index}` }))
      const first = others[0]
      const next = others[127]
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* client.list(session)
          yield* Effect.forEach(others.slice(0, -1), (other) => client.list(other), { discard: true })
          yield* client.list(session)
          yield* client.list(next)
          expect(yield* client.list(session)).toHaveLength(1)
          expect(remote.seen).toHaveLength(129)
          expect(yield* client.list(first)).toHaveLength(1)
          expect(remote.seen).toHaveLength(130)
        }),
      )
    } finally {
      await remote.server.stop(true)
    }
  })

  test("retains warm metadata when renewing a refused token fails transiently", async () => {
    let refused = false
    const remote = gateway(() => (refused ? Response.json({}, { status: 401 }) : Response.json([choice])))
    const jolli = {
      ...remote.jolli,
      refused: () => Effect.fail(new JolliUnavailable({ message: "Refresh unavailable" })),
    }
    try {
      expect(await Effect.runPromise(skills(jolli).list(session))).toHaveLength(1)
      refused = true
      expect(await Effect.runPromise(skills(jolli).list(session, true))).toHaveLength(1)
    } finally {
      await remote.server.stop(true)
    }
  })

  test("clears warm metadata when renewing a refused token signs out", async () => {
    let refused = false
    const remote = gateway(() => (refused ? Response.json({}, { status: 401 }) : Response.json([choice])))
    const jolli = {
      ...remote.jolli,
      refused: () => Effect.fail(new JolliSignedOut({ message: "Sign in again" })),
    }
    try {
      expect(await Effect.runPromise(skills(jolli).list(session))).toHaveLength(1)
      refused = true
      const result = await Effect.runPromise(skills(jolli).list(session, true).pipe(Effect.result))
      expect(result).toMatchObject({ _tag: "Failure", failure: { status: 401 } })
      expect(await Effect.runPromise(skills(jolli).list(session).pipe(Effect.result))).toEqual(result)
    } finally {
      await remote.server.stop(true)
    }
  })

  test("does not republish a catalog after an invocation invalidates its pending refresh", async () => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let refreshing = false
    const remote = gateway(async (path) => {
      if (path.endsWith("/invocations")) return Response.json({}, { status: 403 })
      if (refreshing) {
        started.resolve()
        await release.promise
      }
      return Response.json([choice])
    })
    try {
      const [selected] = await Effect.runPromise(skills(remote.jolli).list(session))
      expect(selected).toBeDefined()
      refreshing = true
      const pending = Effect.runPromiseExit(skills(remote.jolli).list(session, true))
      await started.promise
      await Effect.runPromiseExit(skills(remote.jolli).invoke(session, selected, "course-call"))
      release.resolve()
      expect((await pending)._tag).toBe("Failure")
      refreshing = false
      const count = remote.seen.length
      expect(await Effect.runPromise(skills({ ...remote.jolli }).list(session))).toHaveLength(1)
      expect(remote.seen.length).toBeGreaterThan(count)
    } finally {
      release.resolve()
      await remote.server.stop(true)
    }
  })

  test("does not recover stale catalog metadata from disk after service recreation", async () => {
    const remote = gateway(() => Response.json([choice]))
    const restarted = {
      ...remote.jolli,
      request: () => Effect.fail(new JolliUnavailable({ message: "Offline" })),
    }
    try {
      expect(await Effect.runPromise(skills(remote.jolli).list(session))).toHaveLength(1)
      expect((await Effect.runPromiseExit(skills(restarted).list(session, true)))._tag).toBe("Failure")
      const refused = { ...remote.jolli, request: () => Effect.succeed(undefined) }
      await Effect.runPromiseExit(skills(refused).list(session, true))
      expect((await Effect.runPromiseExit(skills({ ...restarted }).list(session, true)))._tag).toBe("Failure")
    } finally {
      await remote.server.stop(true)
    }
  })

  test("reuses a catalog until the next user turn refreshes it", async () => {
    let description = "First version"
    const remote = gateway(() => Response.json([{ ...choice, description }]))
    try {
      expect((await Effect.runPromise(skills(remote.jolli).list(session)))[0]?.description).toBe("First version")
      description = "Edited version"
      expect((await Effect.runPromise(skills(remote.jolli).list(session)))[0]?.description).toBe("First version")
      expect(remote.seen).toHaveLength(1)
      expect(remote.authentication.calls).toBe(1)
      expect((await Effect.runPromise(skills(remote.jolli).list(session, true)))[0]?.description).toBe("Edited version")
      expect(remote.seen).toHaveLength(2)
    } finally {
      await remote.server.stop(true)
    }
  })

  test("shares one in-flight catalog request between concurrent callers", async () => {
    const ready = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const remote = gateway(async () => {
      ready.resolve()
      await release.promise
      return Response.json([choice])
    })
    try {
      const result = Effect.runPromise(
        Effect.all([skills(remote.jolli).list(session, true), skills(remote.jolli).list(session, true)], {
          concurrency: "unbounded",
        }),
      )
      await ready.promise
      release.resolve()
      expect(await result).toEqual([[{ ...choice, toolName: "course:quiz" }], [{ ...choice, toolName: "course:quiz" }]])
      expect(remote.seen).toHaveLength(1)
    } finally {
      release.resolve()
      await remote.server.stop(true)
    }
  })

  test("discards an in-flight catalog response after the account changes", async () => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const remote = gateway(async () => {
      started.resolve()
      await release.promise
      return Response.json([choice])
    })
    let identity = "student-a"
    const jolli = { ...remote.jolli, current: () => Effect.succeed(credential(remote.server.url.origin, identity)) }
    try {
      const pending = Effect.runPromise(skills(jolli).list(session))
      await started.promise
      identity = "student-b"
      release.resolve()
      expect(await pending).toEqual([])
    } finally {
      release.resolve()
      await remote.server.stop(true)
    }
  })

  test("does not reuse metadata after the authenticated account changes", async () => {
    let identity = "student-a"
    const remote = gateway(() => Response.json(identity === "student-a" ? [choice] : []))
    const jolli = {
      ...remote.jolli,
      current: () => Effect.succeed(credential(remote.server.url.origin, identity)),
      request: () => Effect.succeed({ origin: remote.server.url.origin, token: identity, identity }),
    }
    try {
      expect(await Effect.runPromise(skills(jolli).list(session))).toHaveLength(1)
      identity = "student-b"
      expect(await Effect.runPromise(skills(jolli).list(session))).toEqual([])
      expect(remote.seen).toHaveLength(2)
    } finally {
      await remote.server.stop(true)
    }
  })

  test("retains metadata across transient authentication failures for the same account", async () => {
    const remote = gateway(() => Response.json([choice]))
    let unavailable = false
    const jolli = {
      ...remote.jolli,
      request: () =>
        unavailable
          ? Effect.fail(new JolliUnavailable({ message: "Authentication temporarily unavailable" }))
          : remote.jolli.request(),
    }
    try {
      const first = await Effect.runPromise(skills(jolli).list(session))
      unavailable = true
      expect(await Effect.runPromise(skills(jolli).list(session, true))).toEqual(first)
      expect(await Effect.runPromise(skills(jolli).list(session))).toEqual(first)
      expect(remote.seen).toHaveLength(1)
      unavailable = false
      expect(await Effect.runPromise(skills(jolli).list(session, true))).toEqual(first)
      expect(remote.seen).toHaveLength(2)
    } finally {
      await remote.server.stop(true)
    }
  })

  test("does not return a cached catalog after sign-out", async () => {
    const remote = gateway(() => Response.json([choice]))
    let signedIn = true
    const jolli = {
      ...remote.jolli,
      current: () => Effect.succeed(signedIn ? credential(remote.server.url.origin) : undefined),
    }
    try {
      await Effect.runPromise(skills(jolli).list(session))
      signedIn = false
      const result = await Effect.runPromise(skills(jolli).list(session).pipe(Effect.result))
      expect(result._tag).toBe("Failure")
      expect(remote.authentication.calls).toBe(1)
    } finally {
      await remote.server.stop(true)
    }
  })

  test("keeps a tenant's cached metadata isolated from another tenant", async () => {
    const remote = gateway((path, request) =>
      Response.json(request.headers.get("x-tenant-slug") === "second" ? [] : [choice]),
    )
    let tenantSlug = "first"
    const jolli = {
      ...remote.jolli,
      current: () => Effect.succeed(credential(`${remote.server.url.origin}/${tenantSlug}`)),
      request: () =>
        Effect.succeed({ origin: remote.server.url.origin, tenantSlug, token: "test-token", identity: "student-a" }),
    }
    try {
      expect(await Effect.runPromise(skills(jolli).list(session))).toHaveLength(1)
      tenantSlug = "second"
      expect(await Effect.runPromise(skills(jolli).list(session))).toEqual([])
      expect(remote.seen).toHaveLength(2)
    } finally {
      await remote.server.stop(true)
    }
  })

  test("gives authentication and catalog I/O separate time budgets", async () => {
    const remote = gateway(async () => {
      await Bun.sleep(3000)
      return Response.json([choice])
    })
    const jolli = {
      ...remote.jolli,
      request: () => Effect.sleep("2500 millis").pipe(Effect.andThen(remote.jolli.request())),
    }
    try {
      expect(await Effect.runPromise(skills(jolli).list(session))).toHaveLength(1)
    } finally {
      await remote.server.stop(true)
    }
  }, 10000)

  test("invokes selected metadata without a second catalog lookup", async () => {
    const remote = gateway((path) => Response.json(path.endsWith("/invocations") ? reference : [choice]))
    let reads = 0
    const jolli = {
      ...remote.jolli,
      current: () =>
        Effect.sync(() => {
          reads++
          return credential(remote.server.url.origin)
        }),
    }
    try {
      const selected = await Effect.runPromise(skills(jolli).select(session, "course:quiz"))
      const readsBeforeInvocation = reads
      expect(await Effect.runPromise(skills(jolli).invoke(session, selected, "course-call"))).toEqual(reference)
      expect(reads).toBe(readsBeforeInvocation)
      expect(remote.seen).toHaveLength(2)
    } finally {
      await remote.server.stop(true)
    }
  })

  test("retries a transient cold failure after the gateway recovers", async () => {
    let failed = true
    const remote = gateway(() => (failed ? Response.json({}, { status: 503 }) : Response.json([choice])))
    try {
      const result = await Effect.runPromise(skills(remote.jolli).list(session).pipe(Effect.result))
      expect(result._tag).toBe("Failure")
      const requests = remote.seen.length
      failed = false
      expect(await Effect.runPromise(skills(remote.jolli).list(session))).toHaveLength(1)
      expect(remote.seen.length).toBeGreaterThan(requests)
    } finally {
      await remote.server.stop(true)
    }
  })

  test("retains the previous catalog when a refresh times out", async () => {
    const release = Promise.withResolvers<void>()
    let blocked = false
    const remote = gateway(async () => {
      if (blocked) await release.promise
      return Response.json([choice])
    })
    try {
      const first = await Effect.runPromise(skills(remote.jolli).list(session))
      blocked = true
      expect(await Effect.runPromise(skills(remote.jolli).list(session, true))).toEqual(first)
      expect(await Effect.runPromise(skills(remote.jolli).list(session))).toEqual(first)
      expect(remote.seen).toHaveLength(2)
    } finally {
      release.resolve()
      await remote.server.stop(true)
    }
  }, 10000)

  test("invalidates metadata on refusal and never falls back for a previously known session", async () => {
    let status = 200
    const remote = gateway(() =>
      Response.json(status === 200 ? [choice] : status === 404 ? { code: "session_not_found" } : {}, { status }),
    )
    try {
      await Effect.runPromise(skills(remote.jolli).list(session))
      for (const refused of [403, 404, 409]) {
        status = refused
        expect((await Effect.runPromise(skills(remote.jolli).list(session, true).pipe(Effect.result)))._tag).toBe(
          "Failure",
        )
      }
      expect(remote.seen.some((path) => path.includes("assistant-choices"))).toBe(false)
      expect(
        (await Effect.runPromise(skills(remote.jolli).load(session, "course:quiz", "course-call").pipe(Effect.result)))
          ._tag,
      ).toBe("Failure")
      expect(remote.seen.some((path) => path.endsWith("/8"))).toBe(false)
    } finally {
      await remote.server.stop(true)
    }
  })

  test("caches real refusals until the next user turn and never creates remote sessions", async () => {
    for (const status of [401, 403, 404]) {
      const remote = gateway((_path, request) => {
        expect(request.method).toBe("GET")
        return Response.json({}, { status })
      })
      try {
        expect((await Effect.runPromiseExit(skills(remote.jolli).list(session)))._tag).toBe("Failure")
        const calls = remote.seen.length
        for (let step = 0; step < 5; step++)
          expect((await Effect.runPromiseExit(skills(remote.jolli).list(session)))._tag).toBe("Failure")
        expect(remote.seen).toHaveLength(calls)
        await Effect.runPromiseExit(skills(remote.jolli).list(session, true))
        expect(remote.seen.length).toBeGreaterThan(calls)
      } finally {
        await remote.server.stop(true)
      }
    }
  })

  test("a missing invocation does not revoke the catalog for every other skill", async () => {
    const remote = gateway((path) =>
      path.endsWith("/invocations") ? Response.json({}, { status: 404 }) : Response.json([choice]),
    )
    try {
      const [selected] = await Effect.runPromise(skills(remote.jolli).list(session))
      expect(selected).toBeDefined()
      await Effect.runPromiseExit(skills(remote.jolli).invoke(session, selected, "missing"))
      const count = remote.seen.length
      expect(await Effect.runPromise(skills(remote.jolli).list(session))).toHaveLength(1)
      expect(remote.seen).toHaveLength(count)
    } finally {
      await remote.server.stop(true)
    }
  })

  test("stores only a private server-message reference in tool history", () => {
    const text = render(reference)
    expect(JSON.parse(text)).toEqual(reference)
    expect(text).not.toContain("instructions")
    expect(text).not.toContain("skill_content")
  })

  test("lists only session metadata and never loads bodies during discovery", async () => {
    const remote = gateway((path) => Response.json(path.includes("ses_course_a") ? [choice] : []))
    try {
      expect(await Effect.runPromise(skills(remote.jolli).list(undefined))).toEqual([])
      expect(remote.seen).toEqual([])
      expect(await Effect.runPromise(skills(remote.jolli).list(session))).toEqual([
        { ...choice, toolName: "course:quiz" },
      ])
      expect(await Effect.runPromise(skills(remote.jolli).list({ ...session, id: "ses_course_b" }))).toEqual([])
      expect(remote.seen).toEqual(["/api/agent/convos/ses_course_a/skills", "/api/agent/convos/ses_course_b/skills"])
    } finally {
      await remote.server.stop(true)
    }
  })

  test("reads unsynced session metadata without creating a conversation or discarding an opener", async () => {
    const remote = gateway((path, request) => {
      expect(request.method).toBe("GET")
      if (path.includes("assistant-choices"))
        return Response.json([
          {
            id: 11,
            name: "Tutor",
            blurb: "",
            icon: "book",
            accent: 0,
            worksThroughProblems: true,
            answersFromMaterialsOnly: false,
            showCitations: false,
            modelId: "model",
            allowedModelIds: [],
            opensConversation: true,
            skills: [choice],
          },
        ])
      return Response.json({ code: "conversation_not_found" }, { status: 404 })
    })
    try {
      expect(await Effect.runPromise(skills(remote.jolli).list(session))).toEqual([
        { ...choice, toolName: "course:quiz" },
      ])
      expect(remote.seen).toEqual(["/api/agent/convos/ses_course_a/skills", "/api/courses/7/assistant-choices"])
    } finally {
      await remote.server.stop(true)
    }
  })

  test("a generic catalog 404 does not disclose or fall back to assistant choices", async () => {
    const remote = gateway(() => Response.json({}, { status: 404 }))
    try {
      await expect(Effect.runPromise(skills(remote.jolli).list(session))).rejects.toThrow("GET")
      expect(remote.seen).toEqual(["/api/agent/convos/ses_course_a/skills"])
    } finally {
      await remote.server.stop(true)
    }
  })

  test("an org-scoped binding reads the assistant choices in its org, by the numeric ids", async () => {
    const scopes: (string | null)[] = []
    const remote = gateway((path, request) => {
      scopes.push(
        request.headers.get("x-jolli-org-scope") &&
          `${request.headers.get("x-tenant-slug")}/${request.headers.get("x-org-slug")}`,
      )
      if (path.includes("assistant-choices"))
        return Response.json([
          {
            id: 11,
            name: "Tutor",
            blurb: "",
            icon: "book",
            accent: 0,
            worksThroughProblems: true,
            answersFromMaterialsOnly: false,
            showCitations: false,
            modelId: "model",
            allowedModelIds: [],
            skills: [choice],
          },
        ])
      return Response.json({ code: "session_not_found" }, { status: 404 })
    })
    const scoped = {
      id: "ses_course_org",
      metadata: { jolli: { courseId: "acme:main:7", assistantId: "acme:main:11" } },
    }
    try {
      expect(await Effect.runPromise(skills(remote.jolli).list(scoped))).toEqual([
        { ...choice, toolName: "course:quiz" },
      ])
      expect(remote.seen).toEqual(["/api/agent/convos/ses_course_org/skills", "/api/courses/7/assistant-choices"])
      expect(scopes).toEqual(["acme/main", "acme/main"])
    } finally {
      await remote.server.stop(true)
    }
  })

  test("an org-scoped session invokes and forks its course skills in its org", async () => {
    const scopes: (string | null)[] = []
    const remote = gateway((path, request) => {
      scopes.push(request.headers.get("x-org-slug"))
      if (path.endsWith("/invocations")) return Response.json(reference)
      if (path.endsWith("/fork"))
        return Response.json([{ sourceMessageId: reference.messageId, reference: { ...reference, messageId: 101 } }])
      return Response.json([choice])
    })
    const scoped = {
      id: "ses_course_org",
      metadata: { jolli: { courseId: "acme:main:7", assistantId: "acme:main:11" } },
    }
    try {
      await Effect.runPromise(skills(remote.jolli).load(scoped, "course:quiz", "course-call"))
      await Effect.runPromise(
        skills(remote.jolli).fork({ source: scoped, sessionID: "ses_fork", references: [reference] }),
      )
      expect(remote.seen).toEqual([
        "/api/agent/convos/ses_course_org/skills",
        "/api/agent/convos/ses_course_org/skills/8/invocations",
        "/api/agent/convos/ses_course_org/skills/fork",
      ])
      expect(scopes).toEqual(["main", "main", "main"])
    } finally {
      await remote.server.stop(true)
    }
  })

  test("renews a refused credential and records an invocation without downloading instructions", async () => {
    const remote = gateway((path, request) => {
      if (request.headers.get("authorization") === "Bearer test-token") return Response.json({}, { status: 401 })
      return Response.json(path.endsWith("/invocations") ? reference : [choice])
    })
    try {
      const loaded = await Effect.runPromise(skills(remote.jolli).load(session, "course:quiz", "course-call"))
      expect(loaded).toEqual(reference)
      expect(render(loaded)).not.toContain("Base directory")
      expect(remote.seen.filter((path) => path.endsWith("/invocations"))).toHaveLength(2)
    } finally {
      await remote.server.stop(true)
    }
  })

  test("refuses a skill absent from this session without querying its body", async () => {
    const remote = gateway(() => Response.json([]))
    try {
      const result = await Effect.runPromise(
        skills(remote.jolli).load(session, "course:other", "course-call").pipe(Effect.result),
      )
      expect(result._tag).toBe("Failure")
      expect(remote.seen).toEqual(["/api/agent/convos/ses_course_a/skills"])
    } finally {
      await remote.server.stop(true)
    }
  })

  test("shares a bounded catalog producer without propagating caller interruption", async () => {
    const release = Promise.withResolvers<void>()
    const remote = gateway(async () => {
      await release.promise
      return Response.json([choice])
    })
    const jolli = {
      ...remote.jolli,
      request: () => Effect.sleep("250 millis").pipe(Effect.andThen(remote.jolli.request())),
    }
    try {
      const first = Effect.runPromiseExit(skills(jolli).list(session))
      await Bun.sleep(300)
      const second = Effect.runPromiseExit(skills(jolli).list(session))
      const exits = await Promise.all([first, second])
      for (const exit of exits) {
        expect(exit._tag).toBe("Failure")
        if (exit._tag === "Failure") expect(Cause.hasInterrupts(exit.cause)).toBe(false)
      }
      expect(remote.seen).toHaveLength(1)
    } finally {
      release.resolve()
      await remote.server.stop(true)
    }
  }, 10000)

  test("a refused invocation invalidates only its own session catalog", async () => {
    const remote = gateway((path) =>
      path.endsWith("/invocations") ? Response.json({}, { status: 403 }) : Response.json([choice]),
    )
    const other = { ...session, id: "ses_other" }
    try {
      await Effect.runPromise(skills(remote.jolli).list(session))
      await Effect.runPromise(skills(remote.jolli).list(other))
      await Effect.runPromiseExit(skills(remote.jolli).load(session, "course:quiz", "course-call"))
      const before = remote.seen.length
      expect(await Effect.runPromise(skills(remote.jolli).list(other))).toHaveLength(1)
      expect(remote.seen).toHaveLength(before)
      expect((await Effect.runPromiseExit(skills(remote.jolli).list(session)))._tag).toBe("Failure")
      expect(remote.seen).toHaveLength(before)
      expect(await Effect.runPromise(skills(remote.jolli).list(session, true))).toHaveLength(1)
      expect(remote.seen).toHaveLength(before + 1)
    } finally {
      await remote.server.stop(true)
    }
  })

  test("transfers every fork snapshot in bounded batches without downloading instructions", async () => {
    const batches: number[] = []
    const remote = gateway(async (path, request) => {
      expect(path).toBe("/api/agent/convos/ses_course_a/skills/fork")
      const body = Schema.decodeUnknownSync(Schema.Struct({ references: Schema.Array(Jolli.CourseSkillReference) }))(
        await request.json(),
      )
      batches.push(body.references.length)
      return Response.json(
        body.references.map((item) => ({
          sourceMessageId: item.messageId,
          reference: { ...item, messageId: item.messageId + 1000 },
        })),
      )
    })
    try {
      const refs = Array.from({ length: 101 }, (_, index) => ({ ...reference, messageId: index + 1 }))
      const copies = await Effect.runPromise(
        skills(remote.jolli).fork({ source: session, sessionID: "ses_fork", references: refs }),
      )
      expect(copies).toHaveLength(101)
      expect(batches).toEqual([100, 1])
      expect(copies[0].reference.messageId).toBe(1001)
      expect(copies[100].reference.messageId).toBe(1101)
    } finally {
      await remote.server.stop(true)
    }
  })

  test("refuses a partial course skill fork mapping", async () => {
    const remote = gateway(() =>
      Response.json([{ sourceMessageId: reference.messageId, reference: { ...reference, messageId: 101 } }]),
    )
    try {
      await expect(
        Effect.runPromise(
          skills(remote.jolli).fork({
            source: session,
            sessionID: "ses_fork",
            references: [reference, { ...reference, messageId: 43 }],
          }),
        ),
      ).rejects.toThrow("complete snapshot mapping")
    } finally {
      await remote.server.stop(true)
    }
  })

  test("reports the exact source response and ordinal for an anonymous course invocation", async () => {
    const remote = gateway(async (path, request) => {
      if (!path.endsWith("/invocations")) return Response.json([choice])
      expect(await request.json()).toMatchObject({ source: { messageId: "msg_response", toolIndex: 1 } })
      return Response.json(reference)
    })
    try {
      const [selected] = await Effect.runPromise(skills(remote.jolli).list(session))
      expect(selected).toBeDefined()
      expect(
        await Effect.runPromise(
          skills(remote.jolli).invoke(session, selected, "course-call", "turn", {
            messageId: "msg_response",
            toolIndex: 1,
          }),
        ),
      ).toEqual(reference)
    } finally {
      await remote.server.stop(true)
    }
  })

  test("records the source turn with a course invocation to disambiguate reused provider ids", async () => {
    const remote = gateway(async (path, request) => {
      if (path.endsWith("/invocations")) {
        expect(await request.json()).toEqual({
          toolCallId: "course-call",
          name: "course:quiz",
          turnId: "msg-source-turn",
        })
        return Response.json(reference)
      }
      return Response.json([choice])
    })
    try {
      expect(
        await Effect.runPromise(skills(remote.jolli).load(session, "course:quiz", "course-call", "msg-source-turn")),
      ).toEqual(reference)
    } finally {
      await remote.server.stop(true)
    }
  })
})
