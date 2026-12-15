import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { bindingOf, egressOrg, parseEgressHeader } from "@opencode/jolli/egress-step"
import { AbsolutePath } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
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
    expect(Effect.runSync(egressMode(undefined))).toBe("unknown")
    expect(bindingOf(undefined, "attempt:0")).toEqual({
      mode: "unknown",
      rules: "",
      key: undefined,
      org: "none",
      requestId: "attempt:0",
    })
    const confirmed = Effect.succeed("off" as const)
    expect(Effect.runSync(egressMode(bindingOf(undefined, "attempt:0", confirmed)))).toBe("off")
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
    expect(Effect.runSync(egressOrg(headerless))).toEqual({ revision: "0123456789abcdef", grant: "v1.1.abc" })
    expect(Effect.runSync(egressOrg(bindingOf(undefined, "attempt:5")))).toBe("none")
    expect(Effect.runSync(egressOrg(undefined))).toBe("unknown")
  })
})

describe("EgressSteps", () => {
  const layer = LayerNode.compile(JolliEgressSteps.node)
  const host = testEffect(layer)
  const step = (sessionID: string, assistantMessageID: string, requestID = assistantMessageID) => ({
    session: { id: Session.ID.make(sessionID), location: { directory: AbsolutePath.make("/courses") } },
    assistantMessageID: SessionMessage.ID.make(assistantMessageID),
    requestID,
  })
  const receipt = (requestId: string, mode: "off" | "shadow" | "enforce" | "unknown" = "enforce") => ({
    binding: { mode, rules: "rev-1", key, requestId },
    through: 1,
    ancestors: [],
    current: Effect.succeed(true),
  })

  host.effect("binds a step by session, assistant message and native request", () =>
    Effect.gen(function* () {
      const steps = yield* JolliEgressSteps.Service
      const accepted = receipt("attempt:0")
      steps.bind(step("ses_bind", "msg_a"), accepted)
      expect(steps.of(step("ses_bind", "msg_a"))).toBe(accepted)
      expect(steps.of(step("ses_bind", "msg_b"))).toBeUndefined()
      expect(steps.of(step("ses_other", "msg_a"))).toBeUndefined()
    }),
  )

  host.effect("keeps a late response distinct from a retry of the same assistant message", () =>
    Effect.gen(function* () {
      const steps = yield* JolliEgressSteps.Service
      const first = step("ses_retry", "msg_a", "first")
      const retry = step("ses_retry", "msg_a", "retry")
      const old = receipt("attempt:0", "shadow")
      const latest = receipt("attempt:1", "enforce")
      steps.bind(retry, latest)
      steps.bind(first, old)
      expect(steps.of(retry)).toBe(latest)
      expect(steps.of(first)).toBe(old)
      expect(steps.of(step("ses_retry", "msg_a", "unrelated"))).toBeUndefined()
    }),
  )

  host.effect("uses only the reports of the attempt that completed the answer", () =>
    Effect.gen(function* () {
      const steps = yield* JolliEgressSteps.Service
      const old = step("ses_report", "msg_completed", "attempt-1")
      const retry = step("ses_report", "msg_completed", "attempt-2")
      const reports = [{ id: SessionMessage.ID.make("msg_subagent_report"), sequence: 2, hash: "fixture" }]
      steps.bind(old, { ...receipt("old"), reports })
      steps.bind(retry, receipt("retry"))
      expect(steps.forAnswer(old.session.id, old.assistantMessageID)).toBeUndefined()
      steps.complete(old)
      expect(steps.forAnswer(old.session.id, old.assistantMessageID)?.reports).toEqual(reports)
      steps.bind(old, { ...receipt("late"), reports: [{ ...reports[0]!, hash: "late" }] })
      expect(steps.forAnswer(old.session.id, old.assistantMessageID)).toBeUndefined()
      steps.complete(retry)
      expect(steps.forAnswer(old.session.id, old.assistantMessageID)).toBeUndefined()
    }),
  )

  host.effect("an ended step authorizes nothing more, while its completed reports stay readable", () =>
    Effect.gen(function* () {
      const steps = yield* JolliEgressSteps.Service
      const ended = step("ses_closed", "msg_closed")
      const reports = [{ id: SessionMessage.ID.make("msg_closed_report"), sequence: 2, hash: "fixture" }]
      steps.bind(ended, { ...receipt("ended"), reports })
      steps.complete(ended)
      steps.close(ended)
      // A program the step left running in the background cannot use its evidence.
      expect(steps.of(ended)).toBeUndefined()
      expect(steps.forAnswer(ended.session.id, ended.assistantMessageID)?.reports).toEqual(reports)
      // A new attempt for the same request starts open again.
      const again = receipt("again")
      steps.bind(ended, again)
      expect(steps.of(ended)).toBe(again)
    }),
  )

  host.effect("keeps the 512 most recently used steps", () =>
    Effect.gen(function* () {
      const steps = yield* JolliEgressSteps.Service
      Array.from({ length: 512 }, (_, index) => steps.bind(step("ses_lru", `msg_${index}`), receipt(`r${index}`)))
      expect(steps.of(step("ses_lru", "msg_0"))?.binding.requestId).toBe("r0")
      // Reading msg_0 made it the most recent, so the next step pushes out msg_1 instead.
      steps.bind(step("ses_lru", "msg_new"), receipt("new"))
      expect(steps.of(step("ses_lru", "msg_0"))?.binding.requestId).toBe("r0")
      expect(steps.of(step("ses_lru", "msg_1"))).toBeUndefined()
      expect(steps.of(step("ses_lru", "msg_2"))?.binding.requestId).toBe("r2")
      expect(steps.of(step("ses_lru", "msg_new"))?.binding.requestId).toBe("new")
    }),
  )

  it.effect("isolates independently owned hosts and clears bindings when the owner closes", () =>
    Effect.gen(function* () {
      const source = step("ses_scoped", "msg_a")
      const accepted = receipt("attempt:0")
      const closed = yield* Effect.gen(function* () {
        const writer = yield* JolliEgressSteps.Service
        writer.bind(source, accepted)
        const reader = yield* JolliEgressSteps.Service
        expect(reader.of(source)).toBe(accepted)

        const separate = yield* JolliEgressSteps.Service.pipe(Effect.provide(layer, { local: true }))
        expect(separate.of(source)).toBeUndefined()
        return writer
      }).pipe(Effect.provide(layer, { local: true }))
      expect(closed.of(source)).toBeUndefined()
    }),
  )
})
