import { expect, test } from "bun:test"
import {
  jolliCodingAgentHeaders,
  jolliInputTextHeader,
  JOLLI_CODE_PARTICIPATION_HEADER,
  JOLLI_EGRESS_GUARD_HEADER,
  JOLLI_CODE_PARTICIPATION_VERSION,
  overrideHeaders,
} from "../src/coding-headers.js"
import { providerIdFor } from "../src/gateway-config.js"

const hash = (text: string) => {
  if (text === "hello") return "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
  if (text === "world") return "486ea46224d1bb4fb680f34f7c9ad96a8f24ec88be73ea8e5a6c65260e9cb8a7"
  throw new Error("unexpected hash input")
}

const turn = {
  providerID: providerIdFor("openai"),
  sessionID: "ses_test",
  turnID: "turn",
  clientAttemptID: "attempt",
  stepIndex: 0,
}
const scope = { "x-jolli-org-scope": "1", "x-tenant-slug": "acme", "x-org-slug": "main" }

test("a turn for an org-scoped course names the numeric ids and the org", () => {
  const headers = jolliCodingAgentHeaders({ ...turn, courseID: "acme:main:12", courseAssistantID: "acme:main:5" })
  expect(headers["x-jolli-space-id"]).toBe("12")
  expect(headers["x-jolli-assistant-id"]).toBe("5")
  expect(headers).toMatchObject(scope)
})

test("a turn for a bare course id sends no scope headers", () => {
  const headers = jolliCodingAgentHeaders({ ...turn, courseID: "12", courseAssistantID: "5" })
  expect(headers["x-jolli-space-id"]).toBe("12")
  expect(headers["x-jolli-assistant-id"]).toBe("5")
  for (const name of Object.keys(scope)) expect(headers).not.toHaveProperty(name)
})

/**
 * ⚠ NOT DROPPED: sent as written, the gateway refuses them and the student is told, where leaving
 * them off would run the turn as an unbound chat outside the course's rules.
 */
test("half a course binding goes as written, with no org", () => {
  expect(jolliCodingAgentHeaders({ ...turn, courseID: "acme:main:12" })).toMatchObject({
    "x-jolli-space-id": "acme:main:12",
  })
  expect(jolliCodingAgentHeaders({ ...turn, courseAssistantID: "acme:main:5" })).toMatchObject({
    "x-jolli-assistant-id": "acme:main:5",
  })
  for (const ids of [{ courseID: "acme:main:12" }, { courseAssistantID: "acme:main:5" }]) {
    const headers = jolliCodingAgentHeaders({ ...turn, ...ids })
    for (const name of Object.keys(scope)) expect(headers).not.toHaveProperty(name)
  }
})

test("ids that do not parse, or name different orgs, go as written with no scope headers", () => {
  for (const ids of [
    { courseID: "abc", courseAssistantID: "5" },
    { courseID: "acme:main:12", courseAssistantID: "x" },
    { courseID: "acme:main:12", courseAssistantID: "acme:other:5" },
    { courseID: "acme:main:12", courseAssistantID: "5" },
  ]) {
    const headers = jolliCodingAgentHeaders({ ...turn, ...ids })
    expect(headers["x-jolli-space-id"]).toBe(ids.courseID)
    expect(headers["x-jolli-assistant-id"]).toBe(ids.courseAssistantID)
    for (const name of Object.keys(scope)) expect(headers).not.toHaveProperty(name)
  }
})

test("a compaction of an org-scoped session carries the scope", () => {
  const headers = jolliCodingAgentHeaders({
    providerID: turn.providerID,
    sessionID: "ses_test",
    requestKind: "compaction",
    courseID: "acme:main:12",
    courseAssistantID: "acme:main:5",
  })
  expect(headers).toEqual({ "x-jolli-conversation-id": "ses_test", "x-jolli-request-kind": "compaction", ...scope })
  expect(headers).not.toHaveProperty("x-jolli-space-id")
})

test("a compaction without an org-scoped course binding carries no scope", () => {
  for (const ids of [
    {},
    { courseID: "12", courseAssistantID: "5" },
    { courseID: "abc", courseAssistantID: "5" },
    { courseID: "acme:main:12" },
    { courseID: "acme:main:12", courseAssistantID: "acme:other:5" },
  ])
    expect(
      jolliCodingAgentHeaders({
        providerID: turn.providerID,
        sessionID: "ses_test",
        requestKind: "compaction",
        ...ids,
      }),
    ).toEqual({ "x-jolli-conversation-id": "ses_test", "x-jolli-request-kind": "compaction" })
})

for (const kind of ["title", "course_sources"] as const) {
  test(`a ${kind} request of an org-scoped session names the session, the kind and the org, nothing of a turn`, () => {
    const headers = jolliCodingAgentHeaders({
      providerID: turn.providerID,
      sessionID: "ses_test",
      requestKind: kind,
      courseID: "acme:main:12",
      courseAssistantID: "acme:main:5",
    })
    expect(headers).toEqual({ "x-jolli-conversation-id": "ses_test", "x-jolli-request-kind": kind, ...scope })
    expect(headers).not.toHaveProperty(JOLLI_CODE_PARTICIPATION_HEADER)
    expect(headers).not.toHaveProperty("x-jolli-turn-id")
    expect(headers).not.toHaveProperty("x-jolli-step-index")
  })

  test(`a ${kind} request without an org-scoped course binding carries no scope`, () => {
    for (const ids of [{}, { courseID: "12", courseAssistantID: "5" }, { courseID: "acme:main:12" }])
      expect(
        jolliCodingAgentHeaders({ providerID: turn.providerID, sessionID: "ses_test", requestKind: kind, ...ids }),
      ).toEqual({ "x-jolli-conversation-id": "ses_test", "x-jolli-request-kind": kind })
  })

  test(`a ${kind} request to a non-Jolli provider gets no headers`, () => {
    expect(
      jolliCodingAgentHeaders({
        providerID: "anthropic",
        sessionID: "ses_test",
        requestKind: kind,
        courseID: "acme:main:12",
        courseAssistantID: "acme:main:5",
      }),
    ).toEqual({})
  })
}

test("a request kind cannot be given beside a turn's ids", () => {
  // @ts-expect-error A request that names a kind is no step of a turn and takes none of a turn's ids.
  const headers = jolliCodingAgentHeaders({ ...turn, requestKind: "title" })
  expect(headers).not.toHaveProperty("x-jolli-turn-id")
})

test("a non-Jolli provider gets no headers", () => {
  expect(jolliCodingAgentHeaders({ ...turn, providerID: "anthropic", courseID: "acme:main:12" })).toEqual({})
})

test("request headers replace static ones whatever their case", () => {
  expect(overrideHeaders({ "X-Tenant-Slug": "home", "x-other": "keep" }, { "x-tenant-slug": "acme" })).toEqual({
    "x-other": "keep",
    "x-tenant-slug": "acme",
  })
})

test("turn requests declare the additive participation UX capability, compactions do not", () => {
  expect(jolliCodingAgentHeaders(turn)[JOLLI_CODE_PARTICIPATION_HEADER]).toBe(JOLLI_CODE_PARTICIPATION_VERSION)
  expect(
    jolliCodingAgentHeaders({ providerID: turn.providerID, sessionID: "ses_test", requestKind: "compaction" }),
  ).not.toHaveProperty(JOLLI_CODE_PARTICIPATION_HEADER)
  expect(jolliCodingAgentHeaders({ ...turn, providerID: "openai" })).not.toHaveProperty(JOLLI_CODE_PARTICIPATION_HEADER)
})

test("declares only nonblank root student text without putting its contents in a header", () => {
  expect(jolliInputTextHeader(["hello"], hash)).toBe("2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824")
  expect(jolliInputTextHeader([], hash)).toBe("none")
  expect(jolliInputTextHeader([""], hash)).toBe("none")
  expect(jolliInputTextHeader(["  "], hash)).toBe("none")
  expect(jolliInputTextHeader(["hello", "", "  ", "hello", "world"], hash)).toBe(
    "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824,486ea46224d1bb4fb680f34f7c9ad96a8f24ec88be73ea8e5a6c65260e9cb8a7",
  )
})

const egressGuard = { engine: 1, schema: 1, rules: "0123456789abcdef" }

test("adds x-jolli-egress-guard to a step when the guard is ready", () => {
  const value = jolliCodingAgentHeaders({ ...turn, egressGuard })[JOLLI_EGRESS_GUARD_HEADER]
  expect(JOLLI_EGRESS_GUARD_HEADER).toBe("x-jolli-egress-guard")
  expect(value).toBe("engine=1; schema=1; rules=0123456789abcdef")
  // The gateway voids a value past 256 characters, or a field it cannot read.
  expect(value.length).toBeLessThanOrEqual(256)
  expect(value).toMatch(/^engine=\d{1,9}; schema=\d{1,9}; rules=[A-Za-z0-9._-]{1,64}$/)
})

test("names the data rule device set the guard holds, from engine 10", () => {
  const held = jolliCodingAgentHeaders({ ...turn, egressGuard: { ...egressGuard, org: "fedcba9876543210" } })
  expect(held[JOLLI_EGRESS_GUARD_HEADER]).toBe("engine=1; schema=1; rules=0123456789abcdef; org=fedcba9876543210")
  const none = jolliCodingAgentHeaders({ ...turn, egressGuard: { ...egressGuard, org: "none" } })
  expect(none[JOLLI_EGRESS_GUARD_HEADER]).toBe("engine=1; schema=1; rules=0123456789abcdef; org=none")
})

test("never adds x-jolli-egress-guard to a helper request", () => {
  for (const requestKind of ["compaction", "title", "course_sources"] as const)
    expect(
      // @ts-expect-error A request that names a kind is no step of a turn and declares no guard.
      jolliCodingAgentHeaders({ providerID: turn.providerID, sessionID: "ses_test", requestKind, egressGuard }),
    ).not.toHaveProperty(JOLLI_EGRESS_GUARD_HEADER)
})

test("omits x-jolli-egress-guard when the guard is not ready", () => {
  expect(jolliCodingAgentHeaders(turn)).not.toHaveProperty(JOLLI_EGRESS_GUARD_HEADER)
  expect(jolliCodingAgentHeaders({ ...turn, providerID: "anthropic", egressGuard })).toEqual({})
})

test("reports failed call IDs and measured durations for tool results", () => {
  expect(jolliCodingAgentHeaders({ ...turn, toolErrors: ["call-1", "call-2", "a,b"] })).toMatchObject({
    "x-jolli-tool-errors": "call-1,call-2,a%2Cb",
    "x-jolli-tool-errors-complete": "1",
  })
  expect(jolliCodingAgentHeaders({ ...turn, toolDurations: [["a,b=c", 15]] })["x-jolli-tool-durations"]).toBe(
    "a%2Cb%3Dc=15",
  )
  expect(jolliCodingAgentHeaders(turn)["x-jolli-tool-durations"]).toBeUndefined()
  expect(jolliCodingAgentHeaders({ ...turn, toolErrors: [] })["x-jolli-tool-errors"]).toBe("none")
  expect(jolliCodingAgentHeaders(turn)["x-jolli-tool-errors"]).toBeUndefined()
  expect(jolliCodingAgentHeaders(turn)["x-jolli-tool-errors-complete"]).toBeUndefined()
})

test("bounds encoded tool error bytes and marks omitted entries incomplete", () => {
  const recent = "近".repeat(80)
  const headers = jolliCodingAgentHeaders({ ...turn, toolErrors: ["旧".repeat(200), recent, "recent"] })
  expect(headers["x-jolli-tool-errors-partial"]).toBe(`${encodeURIComponent(recent)},recent`)
  expect(headers["x-jolli-tool-errors"]).toBeUndefined()
  expect(headers["x-jolli-tool-errors-complete"]).toBeUndefined()
  expect(jolliCodingAgentHeaders({ ...turn, toolErrors: ["none"] })["x-jolli-tool-errors"]).toBe("%6Eone")
  const boundary = jolliCodingAgentHeaders({ ...turn, toolErrors: ["字".repeat(200), "字".repeat(27) + "1234"] })
  expect(Buffer.byteLength(boundary["x-jolli-tool-errors"])).toBe(2_048)
  expect(boundary["x-jolli-tool-errors-complete"]).toBe("1")
  const malformed = jolliCodingAgentHeaders({ ...turn, toolErrors: ["a".repeat(201), "\t", "valid"] })
  expect(malformed["x-jolli-tool-errors-partial"]).toBe("valid")
  expect(malformed["x-jolli-tool-errors"]).toBeUndefined()
})

test("marks exactly 32 complete errors differently from a truncated report", () => {
  const ids = Array.from({ length: 33 }, (_, index) => `call-${index}`)
  const exact = jolliCodingAgentHeaders({ ...turn, toolErrors: ids.slice(1) })
  const truncated = jolliCodingAgentHeaders({ ...turn, toolErrors: ids })
  expect(exact["x-jolli-tool-errors-complete"]).toBe("1")
  expect(truncated["x-jolli-tool-errors-partial"]).toBe(ids.slice(1).join(","))
  expect(truncated["x-jolli-tool-errors"]).toBeUndefined()
  expect(truncated["x-jolli-tool-errors-complete"]).toBeUndefined()
})

test("a partial report sends known successes and never the original header", () => {
  const headers = jolliCodingAgentHeaders({
    ...turn,
    toolErrors: ["failed"],
    toolSuccesses: ["read", "none"],
    toolErrorsComplete: false,
  })
  expect(headers).toMatchObject({
    "x-jolli-tool-errors-partial": "failed",
    "x-jolli-tool-successes-partial": "read,%6Eone",
  })
  expect(headers["x-jolli-tool-errors"]).toBeUndefined()
  expect(headers["x-jolli-tool-errors-complete"]).toBeUndefined()
  const unknown = jolliCodingAgentHeaders({ ...turn, toolErrors: [], toolErrorsComplete: false })
  expect(Object.keys(unknown).filter((name) => name.startsWith("x-jolli-tool-"))).toEqual([])
})

test("keeps whole elapsed-time entries under the encoded byte limit", () => {
  const headers = jolliCodingAgentHeaders({
    ...turn,
    toolDurations: [
      ["慢".repeat(200), 25],
      ["fast", 0],
      ["近".repeat(100), 4],
    ],
  })
  expect(headers["x-jolli-tool-durations"]).toBe(`fast=0,${encodeURIComponent("近".repeat(100))}=4`)
})

test("keeps the newest 32 elapsed-time entries", () => {
  const toolDurations = Array.from({ length: 33 }, (_, index) => [`call-${index}`, index] as const)
  expect(jolliCodingAgentHeaders({ ...turn, toolDurations })["x-jolli-tool-durations"]).toBe(
    toolDurations
      .slice(1)
      .map((entry) => entry.join("="))
      .join(","),
  )
})

test("tool reports never reach a helper request", () => {
  expect(
    // @ts-expect-error A request that names a kind is no step of a turn and reports no tool results.
    jolliCodingAgentHeaders({
      providerID: turn.providerID,
      sessionID: "ses_test",
      requestKind: "title",
      toolErrors: [],
    }),
  ).not.toHaveProperty("x-jolli-tool-errors")
})
