import { describe, expect, test } from "bun:test"
import { MARKER_PREFIX, refusalTag, refusalText } from "../../../src/plugin/jolli/egress-marker.js"

const key = new Uint8Array(32).fill(1)

describe("jolli.egress-marker", () => {
  test("refusalTag matches the backend's fixed vector", () => {
    expect(refusalTag(key, { requestId: "req-1:0", toolName: "webfetch", toolIndex: 0 })).toBe("8nIumsMTkP0Z5Y8ZjMAWGw")
  })

  test("refusalTag names one call of one step under one key", () => {
    const call = { requestId: "req-1:0", toolName: "webfetch", toolIndex: 0 }
    const tag = refusalTag(key, call)
    expect(tag).toMatch(/^[A-Za-z0-9_-]{22}$/)
    expect(refusalTag(key, { ...call, toolName: "bash" })).not.toBe(tag)
    expect(refusalTag(key, { ...call, toolIndex: 1 })).not.toBe(tag)
    expect(refusalTag(key, { ...call, requestId: "req-1:1" })).not.toBe(tag)
    expect(refusalTag(new Uint8Array(32).fill(2), call)).not.toBe(tag)
  })

  test("refusalText writes the marker, a space and the body", () => {
    expect(MARKER_PREFIX).toBe("[jolli-egress-guard:")
    expect(refusalText("refused", "8nIumsMTkP0Z5Y8ZjMAWGw", "Not sent.")).toBe(
      "[jolli-egress-guard:refused:8nIumsMTkP0Z5Y8ZjMAWGw] Not sent.",
    )
    expect(refusalText("closed", "8nIumsMTkP0Z5Y8ZjMAWGw", "Closed.")).toBe(
      "[jolli-egress-guard:closed:8nIumsMTkP0Z5Y8ZjMAWGw] Closed.",
    )
  })

  test("refusalText writes the tag - when there is no key", () => {
    expect(refusalText("unchecked", undefined, "Not checked.")).toBe("[jolli-egress-guard:unchecked:-] Not checked.")
  })
})
