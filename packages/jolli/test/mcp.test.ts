import { describe, expect, test } from "bun:test"
import { jolliMcpFetch, type JolliMcpAccess } from "../src/mcp.js"
import type { OrgScope } from "../src/org-scoped-id.js"

const SERVER = "https://app.jolli.ai/mcp"

/** A transport stand-in that records what each request carried and answers from a script. */
function recorder(statuses: number[]) {
  const seen: Array<{ url: string; authorization: string | null; body: unknown }> = []
  const sent: Headers[] = []
  async function send(input: string | URL, init?: RequestInit) {
    const headers = new Headers(init?.headers)
    seen.push({ url: input.toString(), authorization: headers.get("authorization"), body: init?.body })
    sent.push(headers)
    return new Response("{}", { status: statuses[seen.length - 1] ?? 200 })
  }
  return { send, seen, sent }
}

/** The scope lookup for a call made in no org, or outside any course session. */
const unscoped = () => undefined

function access(token = "live-jwt", tenantSlug?: string): JolliMcpAccess {
  return { token, identity: "student-a", ...(tenantSlug ? { tenantSlug } : {}) }
}

function credential(token = "live-jwt", renewed = "renewed-jwt", tenantSlug?: string) {
  const refusals: JolliMcpAccess[] = []
  return {
    refusals,
    request: () => Promise.resolve(access(token, tenantSlug)),
    refused: (previous: JolliMcpAccess) => {
      refusals.push(previous)
      return Promise.resolve(access(renewed, tenantSlug))
    },
  }
}

describe("jolliMcpFetch", () => {
  test("attaches the session's current token to every request, replacing a configured one", async () => {
    const transport = recorder([200])
    const fetch = jolliMcpFetch(credential(), unscoped, transport.send)

    const answer = await fetch(new URL(SERVER), {
      method: "POST",
      headers: { Authorization: "Bearer stale", "x-tenant-slug": "acme" },
      body: "{}",
    })

    expect(answer.status).toBe(200)
    expect(transport.seen).toEqual([{ url: SERVER, authorization: "Bearer live-jwt", body: "{}" }])
  })

  test("reads the token per request, so a rotated credential is used without reconnecting", async () => {
    const transport = recorder([200, 200])
    let token = "first-jwt"
    const fetch = jolliMcpFetch(
      { request: () => Promise.resolve(access(token)), refused: () => Promise.resolve(access(token)) },
      unscoped,
      transport.send,
    )

    await fetch(SERVER, { method: "POST", body: "{}" })
    token = "second-jwt"
    await fetch(SERVER, { method: "POST", body: "{}" })

    expect(transport.seen.map((request) => request.authorization)).toEqual(["Bearer first-jwt", "Bearer second-jwt"])
  })

  test("renews once after a refusal and retries with the replacement", async () => {
    const transport = recorder([401, 200])
    const session = credential()
    const fetch = jolliMcpFetch(session, unscoped, transport.send)

    const answer = await fetch(SERVER, { method: "POST", body: "{}" })

    expect(answer.status).toBe(200)
    expect(session.refusals).toEqual([access()])
    expect(transport.seen.map((request) => request.authorization)).toEqual(["Bearer live-jwt", "Bearer renewed-jwt"])
  })

  test("does not resend the same token when renewal could not replace it", async () => {
    const transport = recorder([401])
    const fetch = jolliMcpFetch(credential("live-jwt", "live-jwt"), unscoped, transport.send)

    const answer = await fetch(SERVER, { method: "POST", body: "{}" })

    expect(answer.status).toBe(401)
    expect(transport.seen).toHaveLength(1)
  })

  test.each([
    { identity: "student-b", tenantSlug: "home" },
    { identity: "student-a", tenantSlug: "another-home" },
  ])("keeps a refusal when the replacement is from $identity at $tenantSlug", async (replacement) => {
    const transport = recorder([401, 200])
    const previous = access("live-jwt", "home")
    const fetch = jolliMcpFetch(
      {
        request: () => Promise.resolve(previous),
        refused: (rejected) => {
          expect(rejected).toEqual(previous)
          return Promise.resolve({ ...replacement, token: "renewed-jwt" })
        },
      },
      unscoped,
      transport.send,
    )

    expect((await fetch(SERVER, { method: "POST" })).status).toBe(401)
    expect(transport.seen.map((request) => request.authorization)).toEqual(["Bearer live-jwt"])
  })

  test("answers the refusal when renewal fails outright", async () => {
    const transport = recorder([401])
    const fetch = jolliMcpFetch(
      { request: () => Promise.resolve(access()), refused: () => Promise.reject(new Error("signed out")) },
      unscoped,
      transport.send,
    )

    expect((await fetch(SERVER, { method: "POST", body: "{}" })).status).toBe(401)
    expect(transport.seen).toHaveLength(1)
  })

  test("stops waiting for a renewing token as soon as the request is cancelled", async () => {
    const transport = recorder([200])
    // A token that never arrives: renewal is stuck behind a lock or a slow backend.
    const fetch = jolliMcpFetch(
      { request: () => new Promise(() => {}), refused: () => new Promise(() => {}) },
      unscoped,
      transport.send,
    )
    const controller = new AbortController()

    const pending = fetch(SERVER, { method: "POST", body: "{}", signal: controller.signal })
    controller.abort()

    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
    expect(transport.seen).toHaveLength(0)
  })

  test("rejects a request cancelled before it began, without sending anything", async () => {
    const transport = recorder([200])
    let asked = 0
    const fetch = jolliMcpFetch(
      {
        request: () => {
          asked += 1
          return Promise.resolve(access())
        },
        refused: () => Promise.resolve(access()),
      },
      unscoped,
      transport.send,
    )
    const controller = new AbortController()
    controller.abort()

    await expect(fetch(SERVER, { method: "POST", signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError",
    })
    expect(transport.seen).toHaveLength(0)
    expect(asked).toBe(1)
  })

  test("answers a cancellation during renewal with the cancellation, not the refusal", async () => {
    const transport = recorder([401, 200])
    const controller = new AbortController()
    const fetch = jolliMcpFetch(
      {
        request: () => Promise.resolve(access()),
        refused: () => {
          controller.abort()
          return new Promise(() => {})
        },
      },
      unscoped,
      transport.send,
    )

    await expect(fetch(SERVER, { method: "POST", body: "{}", signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError",
    })
    expect(transport.seen).toHaveLength(1)
  })

  test("never sends the credential outside a Jolli origin", async () => {
    const transport = recorder([200, 200])
    const session = credential()
    const fetch = jolliMcpFetch(session, unscoped, transport.send)

    await fetch("https://coursework.example/mcp", { method: "POST", headers: { Authorization: "Bearer theirs" } })
    await fetch("http://app.jolli.ai/mcp", { method: "POST" })

    // The repository's own header reaches its own server untouched, and nothing of the student's goes anywhere.
    expect(transport.seen.map((request) => request.authorization)).toEqual(["Bearer theirs", null])
    expect(session.refusals).toEqual([])
  })

  describe("the org a call is made in", () => {
    const ACME: OrgScope = { tenantSlug: "acme", orgSlug: "main" }
    const configuredHeaders = { "X-Jolli-Org-Scope": "1", "X-Tenant-Slug": "previous", "X-Org-Slug": "class" }

    /** The scope lookup, answering `org` and counting how often it was asked. */
    function scopes(org: OrgScope | undefined) {
      const lookup = {
        asked: 0,
        scope: () => {
          lookup.asked += 1
          return { org }
        },
      }
      return lookup
    }

    function scopeHeaders(headers: Headers) {
      return {
        scope: headers.get("x-jolli-org-scope"),
        tenant: headers.get("x-tenant-slug"),
        org: headers.get("x-org-slug"),
      }
    }

    test("a call made in an org names it", async () => {
      const transport = recorder([200])
      const fetch = jolliMcpFetch(credential("live-jwt", "renewed-jwt", "home"), scopes(ACME).scope, transport.send)

      await fetch(SERVER, { method: "POST", headers: configuredHeaders, body: "{}" })

      expect(transport.sent.map(scopeHeaders)).toEqual([{ scope: "1", tenant: "acme", org: "main" }])
    })

    test.each([undefined, "home"])("an unscoped call uses only its trusted home tenant (%s)", async (tenantSlug) => {
      const transport = recorder([200])
      const fetch = jolliMcpFetch(credential("live-jwt", "renewed-jwt", tenantSlug), unscoped, transport.send)

      await fetch(SERVER, { method: "POST", headers: configuredHeaders, body: "{}" })

      expect(transport.sent.map(scopeHeaders)).toEqual([{ scope: null, tenant: tenantSlug ?? null, org: null }])
    })

    test("the renewed retry keeps the scope", async () => {
      const transport = recorder([401, 200])
      const lookup = scopes(ACME)
      const fetch = jolliMcpFetch(credential(), lookup.scope, transport.send)

      const answer = await fetch(SERVER, { method: "POST", body: "{}" })

      expect(answer.status).toBe(200)
      expect(lookup.asked).toBe(1)
      expect(transport.seen.map((request) => request.authorization)).toEqual(["Bearer live-jwt", "Bearer renewed-jwt"])
      expect(transport.sent.map(scopeHeaders)).toEqual([
        { scope: "1", tenant: "acme", org: "main" },
        { scope: "1", tenant: "acme", org: "main" },
      ])
    })

    test("a destination outside the Jolli origins is not asked about", async () => {
      const transport = recorder([200])
      const lookup = scopes(ACME)
      const fetch = jolliMcpFetch(credential(), lookup.scope, transport.send)

      await fetch("https://coursework.example/mcp", { method: "POST", headers: configuredHeaders })

      expect(lookup.asked).toBe(0)
      expect(transport.sent.map(scopeHeaders)).toEqual([{ scope: "1", tenant: "previous", org: "class" }])
    })
  })
})

test("only session-bound requests carry the three host bindings, including the renewed request", async () => {
  const headers = { "X-Jolli-Conversation-Id": "other", "x-jolli-space-id": "999", "x-jolli-assistant-id": "999" }
  const transport = recorder([200, 401, 200])
  await jolliMcpFetch(credential(), unscoped, transport.send)(SERVER, { headers })
  const binding = { sessionID: "ses_course", courseId: 7, assistantId: 8 }
  await jolliMcpFetch(credential(), () => ({ org: undefined, binding }), transport.send)(SERVER, { headers })
  expect(transport.sent.map((sent) => Object.keys(headers).map((name) => sent.get(name)))).toEqual([
    [null, null, null],
    ["ses_course", "7", "8"],
    ["ses_course", "7", "8"],
  ])
})
