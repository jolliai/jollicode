import { expect, test } from "bun:test"
import { reportOf } from "../src/egress-report.js"
import { ENGINE_VERSION } from "../src/egress-rules.js"

const call = {
  kind: "refused",
  conversationId: "ses_fixture",
  requestId: "01234567-abcd-abcd-abcd-0123456789ab:3",
  toolName: "webfetch",
  toolIndex: 2,
  revision: "gateway-revision",
  outboundLength: 10,
  match: {
    matched: true,
    sourceIds: ["used", "invalid", "another"],
    spans: [{ kind: "secret", start: 1, end: 5, sourceId: "used", size: 4 }],
  },
  sources: [
    { id: "used", toolName: "read", thisTurn: true },
    { id: "another", toolName: "read", thisTurn: false },
    { id: "unused", toolName: "bash", thisTurn: false },
    { id: "invalid", toolName: "input with spaces", thisTurn: false },
  ],
} as const

test("reports sizes and matched tool counts without source identities or outbound text", () => {
  expect(reportOf(call)).toEqual({
    kind: "refused",
    conversationId: call.conversationId,
    requestId: call.requestId,
    toolName: call.toolName,
    toolIndex: call.toolIndex,
    outboundLength: call.outboundLength,
    engine: ENGINE_VERSION,
    rules: call.revision,
    matches: [{ kind: "secret", size: 4 }],
    sources: [{ service: "read", calls: 2 }],
    carriedFrom: "this_turn",
  })
})

test("omits matches for a closed call and refuses to report an invalid step identity", () => {
  expect(reportOf({ ...call, kind: "closed" })).not.toHaveProperty("matches")
  expect(reportOf({ ...call, requestId: "unknown" })).toBeUndefined()
  expect(reportOf({ ...call, toolIndex: 1001 })).toBeUndefined()
})
