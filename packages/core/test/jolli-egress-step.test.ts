import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { bindingOf, EgressSteps, parseEgressHeader } from "../src/jolli/egress-step"

const key = new Uint8Array(32).fill(1)
const encoded = Buffer.from(key).toString("base64url")

describe("parseEgressHeader", () => {
  test("parses mode, rules and key", () => {
    expect(parseEgressHeader(`mode=enforce; rules=rev-7; key=${encoded}`)).toEqual({
      mode: "enforce",
      rules: "rev-7",
      key,
    })
    expect(parseEgressHeader(`key=${encoded};mode=shadow;rules=rev-8`)).toEqual({ mode: "shadow", rules: "rev-8", key })
    expect(parseEgressHeader("mode=off; rules=rev-9")).toEqual({ mode: "off", rules: "rev-9", key: undefined })
  })

  test("a missing header provides no mode", () => {
    expect(parseEgressHeader(undefined)).toBeUndefined()
  })

  test("a header with no mode it knows is malformed", () => {
    expect(parseEgressHeader("")).toBeUndefined()
    expect(parseEgressHeader(`rules=rev-7; key=${encoded}`)).toBeUndefined()
    expect(parseEgressHeader(`mode=block; rules=rev-7; key=${encoded}`)).toBeUndefined()
    expect(parseEgressHeader("nonsense")).toBeUndefined()
  })

  test("an unknown mode keeps the key it carries, and a malformed key reads as none", () => {
    expect(parseEgressHeader(`mode=unknown; rules=rev-7; key=${encoded}`)).toEqual({
      mode: "unknown",
      rules: "rev-7",
      key,
    })
    for (const bad of ["", "not base64!", `${encoded}=`, "A", "a+b/"])
      expect(parseEgressHeader(`mode=unknown; rules=rev-7; key=${bad}`)).toEqual({
        mode: "unknown",
        rules: "rev-7",
        key: undefined,
      })
    expect(parseEgressHeader("mode=enforce; key=@@")).toEqual({ mode: "enforce", rules: "", key: undefined })
  })
})

describe("bindingOf", () => {
  test("a missing or malformed step policy is unchecked without trusted off or shadow confirmation", () => {
    expect(bindingOf(undefined, "attempt:0")).toEqual({
      mode: "unknown",
      rules: "",
      key: undefined,
      requestId: "attempt:0",
    })
    const confirmed = Effect.succeed("off" as const)
    expect(Effect.runSync(EgressSteps.mode(bindingOf(undefined, "attempt:0", confirmed)))).toBe("off")
    expect(bindingOf("mode=block", "attempt:1", confirmed)).toEqual({
      mode: "unknown",
      rules: "",
      key: undefined,
      requestId: "attempt:1",
    })
    expect(bindingOf(`mode=enforce; rules=rev-7; key=${encoded}`, "attempt:2")).toEqual({
      mode: "enforce",
      rules: "rev-7",
      key,
      requestId: "attempt:2",
    })
  })
})

describe("EgressSteps", () => {
  const binding = (requestId: string, mode: "off" | "shadow" | "enforce" | "unknown" = "enforce") => ({
    mode,
    rules: "rev-1",
    key,
    requestId,
  })

  test("binds a step by session and assistant message", () => {
    EgressSteps.bind("ses_bind", "msg_a", binding("attempt:0"))
    expect(EgressSteps.of("ses_bind", "msg_a")).toEqual(binding("attempt:0"))
    expect(EgressSteps.of("ses_bind", "msg_b")).toBeUndefined()
    expect(EgressSteps.of("ses_other", "msg_a")).toBeUndefined()
  })

  test("a retry overwrites the binding", () => {
    EgressSteps.bind("ses_retry", "msg_a", binding("attempt:0", "shadow"))
    EgressSteps.bind("ses_retry", "msg_a", binding("attempt:1", "enforce"))
    expect(EgressSteps.of("ses_retry", "msg_a")).toEqual(binding("attempt:1", "enforce"))
  })

  test("keeps the 512 most recently used steps", () => {
    // 512 steps fill the store, pushing out whatever earlier tests left in it.
    Array.from({ length: 512 }, (_, index) => EgressSteps.bind("ses_lru", `msg_${index}`, binding(`r${index}`)))
    expect(EgressSteps.of("ses_lru", "msg_0")?.requestId).toBe("r0")
    // Reading msg_0 made it the most recent, so the next step pushes out msg_1 instead.
    EgressSteps.bind("ses_lru", "msg_new", binding("new"))
    expect(EgressSteps.of("ses_lru", "msg_0")?.requestId).toBe("r0")
    expect(EgressSteps.of("ses_lru", "msg_1")).toBeUndefined()
    expect(EgressSteps.of("ses_lru", "msg_2")?.requestId).toBe("r2")
    expect(EgressSteps.of("ses_lru", "msg_new")?.requestId).toBe("new")
  })
})
