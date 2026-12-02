import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { bindingOf, parseEgressHeader } from "@opencode/jolli/egress-step"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { egressMode, JolliEgressSteps } from "../../../src/plugin/jolli/egress-step.js"
import { it, testEffect } from "../../lib/effect.js"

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
    expect(Effect.runSync(egressMode(undefined))).toBe("unknown")
    expect(bindingOf(undefined, "attempt:0")).toEqual({
      mode: "unknown",
      rules: "",
      key: undefined,
      requestId: "attempt:0",
    })
    const confirmed = Effect.succeed("off" as const)
    expect(Effect.runSync(egressMode(bindingOf(undefined, "attempt:0", confirmed)))).toBe("off")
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
  const layer = LayerNode.compile(JolliEgressSteps.node)
  const host = testEffect(layer)
  const binding = (requestId: string, mode: "off" | "shadow" | "enforce" | "unknown" = "enforce") => ({
    mode,
    rules: "rev-1",
    key,
    requestId,
  })

  host.effect("binds a step by session and assistant message", () =>
    Effect.gen(function* () {
      const steps = yield* JolliEgressSteps.Service
      steps.bind("ses_bind", "msg_a", binding("attempt:0"))
      expect(steps.of("ses_bind", "msg_a")).toEqual(binding("attempt:0"))
      expect(steps.of("ses_bind", "msg_b")).toBeUndefined()
      expect(steps.of("ses_other", "msg_a")).toBeUndefined()
    }),
  )

  host.effect("a retry overwrites the binding", () =>
    Effect.gen(function* () {
      const steps = yield* JolliEgressSteps.Service
      steps.bind("ses_retry", "msg_a", binding("attempt:0", "shadow"))
      steps.bind("ses_retry", "msg_a", binding("attempt:1", "enforce"))
      expect(steps.of("ses_retry", "msg_a")).toEqual(binding("attempt:1", "enforce"))
    }),
  )

  host.effect("keeps the 512 most recently used steps", () =>
    Effect.gen(function* () {
      const steps = yield* JolliEgressSteps.Service
      Array.from({ length: 512 }, (_, index) => steps.bind("ses_lru", `msg_${index}`, binding(`r${index}`)))
      expect(steps.of("ses_lru", "msg_0")?.requestId).toBe("r0")
      // Reading msg_0 made it the most recent, so the next step pushes out msg_1 instead.
      steps.bind("ses_lru", "msg_new", binding("new"))
      expect(steps.of("ses_lru", "msg_0")?.requestId).toBe("r0")
      expect(steps.of("ses_lru", "msg_1")).toBeUndefined()
      expect(steps.of("ses_lru", "msg_2")?.requestId).toBe("r2")
      expect(steps.of("ses_lru", "msg_new")?.requestId).toBe("new")
    }),
  )

  it.effect("isolates independently owned hosts and clears bindings when the owner closes", () =>
    Effect.gen(function* () {
      const closed = yield* Effect.gen(function* () {
        const writer = yield* JolliEgressSteps.Service
        writer.bind("session", "message", binding("attempt:0"))
        const reader = yield* JolliEgressSteps.Service
        expect(reader.of("session", "message")).toEqual(binding("attempt:0"))

        const separate = yield* JolliEgressSteps.Service.pipe(Effect.provide(layer, { local: true }))
        expect(separate.of("session", "message")).toBeUndefined()
        return writer
      }).pipe(Effect.provide(layer, { local: true }))
      expect(closed.of("session", "message")).toBeUndefined()
    }),
  )
})
