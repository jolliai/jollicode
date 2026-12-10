import { expect, test } from "bun:test"
import {
  jolliCodingAgentHeaders,
  jolliInputTextHeader,
  JOLLI_CODE_PARTICIPATION_HEADER,
  JOLLI_EGRESS_GUARD_HEADER,
  JOLLI_CODE_PARTICIPATION_VERSION,
  JOLLI_REVERTED_FROM_HEADER,
  JOLLI_REVERT_QUEUE_HEADER,
  JOLLI_REVERT_TOOL_INDEX_HEADER,
  overrideHeaders,
} from "../src/jolli/coding-headers"
import { providerIdFor } from "../src/jolli/gateway-config"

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
  expect(jolliInputTextHeader(["hello"])).toBe("2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824")
  expect(jolliInputTextHeader([])).toBe("none")
  expect(jolliInputTextHeader([""])).toBe("none")
  expect(jolliInputTextHeader(["  "])).toBe("none")
  expect(jolliInputTextHeader(["hello", "", "  ", "hello", "world"])).toBe(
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

test("a Jolli step includes the source turn only in the undo batch", () => {
  const markers = [
    {
      revision: "first",
      anchors: [{ from: "msg_a1:call_1", toolIndex: 0, sourceTurnId: "msg_u1" }, { from: "msg_u2" }],
    },
    { revision: "second", anchors: [{ from: "msg_u3" }] },
  ]
  const revert = { markers, value: encodeURIComponent(JSON.stringify(markers)) }
  const headers = jolliCodingAgentHeaders({ ...turn, revert })
  expect(Object.fromEntries(Object.entries(headers).filter(([name]) => name.startsWith("x-jolli-revert")))).toEqual({
    [JOLLI_REVERTED_FROM_HEADER]: "msg_a1:call_1",
    [JOLLI_REVERT_QUEUE_HEADER]: revert.value,
    [JOLLI_REVERT_TOOL_INDEX_HEADER]: "0",
  })
  expect(jolliCodingAgentHeaders(turn)).not.toHaveProperty(JOLLI_REVERTED_FROM_HEADER)
  expect(jolliCodingAgentHeaders({ ...turn, providerID: "anthropic", revert })).toEqual({})
})
