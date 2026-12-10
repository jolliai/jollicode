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
      org: "none",
    })
    expect(parseEgressHeader(`key=${encoded};mode=shadow;rules=rev-8`)).toEqual({
      mode: "shadow",
      rules: "rev-8",
      key,
      org: "none",
    })
    expect(parseEgressHeader("mode=off; rules=rev-9")).toEqual({
      mode: "off",
      rules: "rev-9",
      key: undefined,
      org: "none",
    })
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
      org: "none",
    })
    for (const bad of ["", "not base64!", `${encoded}=`, "A", "a+b/"])
      expect(parseEgressHeader(`mode=unknown; rules=rev-7; key=${bad}`)).toEqual({
        mode: "unknown",
        rules: "rev-7",
        key: undefined,
        org: "none",
      })
    expect(parseEgressHeader("mode=enforce; key=@@")).toEqual({
      mode: "enforce",
      rules: "",
      key: undefined,
      org: "none",
    })
  })
})

describe("bindingOf", () => {
  test("a missing or malformed step policy is unchecked without trusted off or shadow confirmation", () => {
    expect(bindingOf(undefined, "attempt:0")).toEqual({
      mode: "unknown",
      rules: "",
      key: undefined,
      org: "none",
      requestId: "attempt:0",
    })
    const confirmed = Effect.succeed("off" as const)
    expect(Effect.runSync(EgressSteps.mode(bindingOf(undefined, "attempt:0", confirmed)))).toBe("off")
    expect(bindingOf("mode=block", "attempt:1", confirmed)).toEqual({
      mode: "unknown",
      rules: "",
      key: undefined,
      org: "unknown",
      requestId: "attempt:1",
    })
    expect(bindingOf(`mode=enforce; rules=rev-7; key=${encoded}`, "attempt:2")).toEqual({
      mode: "enforce",
      rules: "rev-7",
      key,
      org: "none",
      requestId: "attempt:2",
    })
  })

  test("binds the data rule device set a step names, with its grant and the session the grant is for", () => {
    const session = { session: "ses_parent", space: 4, agent: 9 }
    expect(
      bindingOf(
        `mode=off; rules=rev-7; key=${encoded}; org=0123456789abcdef; org_grant=v1.1.abc`,
        "attempt:3",
        undefined,
        {
          session,
        },
      ),
    ).toEqual({
      mode: "off",
      rules: "rev-7",
      key,
      org: { revision: "0123456789abcdef", grant: "v1.1.abc" },
      orgSession: session,
      requestId: "attempt:3",
    })
    expect(parseEgressHeader("mode=off; org=0123456789abcdef")?.org).toEqual({
      revision: "0123456789abcdef",
      grant: undefined,
    })
    expect(parseEgressHeader("mode=off; org=none; org_grant=v1.1.abc")?.org).toBe("none")
    expect(parseEgressHeader("mode=off; org=../etc")?.org).toBe("unknown")
  })

  test("a step without its header reads its device set from the session lookup, and no binding names none it could use", () => {
    const readOrg = Effect.succeed({ revision: "0123456789abcdef", grant: "v1.1.abc" })
    const headerless = bindingOf(undefined, "attempt:4", Effect.succeed("off" as const), {
      session: undefined,
      readOrg,
    })
    expect(Effect.runSync(EgressSteps.org(headerless))).toEqual({ revision: "0123456789abcdef", grant: "v1.1.abc" })
    expect(Effect.runSync(EgressSteps.org(bindingOf(undefined, "attempt:5")))).toBe("none")
    expect(Effect.runSync(EgressSteps.org(undefined))).toBe("unknown")
  })
})

describe("EgressSteps", () => {
  const binding = (requestId: string, mode: "off" | "shadow" | "enforce" | "unknown" = "enforce") => ({
    mode,
    rules: "rev-1",
    key,
    org: "none" as const,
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
