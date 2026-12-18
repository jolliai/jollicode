import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { JolliToolActivityEvent } from "../src/tool-activity-event.js"

const event: JolliToolActivityEvent.ToolEvent = {
  sessionId: "ses_1",
  executionId: "9b2f7c1e-0000-4000-8000-000000000001",
  parentExecutionId: null,
  requestId: "attempt:1",
  toolIndex: 0,
  tool: "read",
  kind: "builtin",
  ref: "read",
  mcpServer: null,
  initiator: "agent",
  status: "completed",
  executed: true,
  permission: "none",
  deniedBy: null,
  guard: "not_outlet",
  guardRefusal: null,
  startedAt: "2026-12-16T00:00:00.000Z",
  endedAt: "2026-12-16T00:00:01.000Z",
  providerId: "jolli-anthropic",
  modelId: "claude-sonnet",
  surface: "cli",
  clientVersion: "2.4.3",
  since: "2026-12-01T00:00:00.000Z",
}

describe("tool activity event", () => {
  test("the notice keeps v1's words and version, which students have acknowledged", () => {
    expect(JolliToolActivityEvent.TOOL_ACTIVITY_NOTICE_VERSION).toBe(1)
    expect(JolliToolActivityEvent.TOOL_ACTIVITY_NOTICE).toBe(
      "Jolli Code sends your school an activity report for your course sessions. The report includes tool names, times and outcomes. It excludes code, command text, file contents and messages.",
    )
    expect(JolliToolActivityEvent.TOOL_ACTIVITY_ACCOUNT_NOTE).toBe(
      `If your school turns it on, ${JolliToolActivityEvent.TOOL_ACTIVITY_NOTICE}`,
    )
  })

  test("names an org scope tenant:org, and no org as empty", () => {
    expect(JolliToolActivityEvent.scopeKey({ tenantSlug: "acme", orgSlug: "math" })).toBe("acme:math")
    expect(JolliToolActivityEvent.scopeKey(undefined)).toBe("")
  })

  test("a child execution ID is the parent's and the interpreter's call index", () => {
    expect(JolliToolActivityEvent.childExecutionID(event.executionId, 0)).toBe(`${event.executionId}/0`)
    expect(JolliToolActivityEvent.childExecutionID(`${event.executionId}/0`, 3)).toBe(`${event.executionId}/0/3`)
  })

  test("a guard refusal is denied by the guard, whatever the call ended with", () => {
    for (const end of [
      { type: "completed" },
      { type: "failed" },
      { type: "interrupted" },
      { type: "denied", by: "rule" },
    ] as const)
      expect(JolliToolActivityEvent.outcome("refused", end)).toEqual({ status: "denied", deniedBy: "guard" })
  })

  test("otherwise the call's own end decides, and only a denial names who denied it", () => {
    expect(JolliToolActivityEvent.outcome("allowed", { type: "completed" })).toEqual({
      status: "completed",
      deniedBy: null,
    })
    expect(JolliToolActivityEvent.outcome("incomplete", { type: "interrupted" })).toEqual({
      status: "interrupted",
      deniedBy: null,
    })
    expect(JolliToolActivityEvent.outcome("not_outlet", { type: "failed" })).toEqual({
      status: "failed",
      deniedBy: null,
    })
    for (const by of ["rule", "permission", "question"] as const)
      expect(JolliToolActivityEvent.outcome("shadow", { type: "denied", by })).toEqual({
        status: "denied",
        deniedBy: by,
      })
  })

  test("permission is rejected, unanswered, granted or none per the rule", () => {
    expect(JolliToolActivityEvent.permission({ open: 1, granted: 1, rejected: 1 })).toBe("rejected")
    expect(JolliToolActivityEvent.permission({ open: 1, granted: 1, rejected: 0 })).toBe("unanswered")
    expect(JolliToolActivityEvent.permission({ open: 0, granted: 2, rejected: 0 })).toBe("granted")
    expect(JolliToolActivityEvent.permission({ open: 0, granted: 0, rejected: 0 })).toBe("none")
  })

  test("kind and ref per catalog rule", () => {
    expect(JolliToolActivityEvent.catalog("github_list_issues", "github", null)).toEqual({
      tool: "github_list_issues",
      kind: "mcp",
      ref: "list_issues",
      mcpServer: "github",
    })
    expect(JolliToolActivityEvent.catalog("skill", undefined, "review")).toMatchObject({ kind: "skill", ref: "review" })
    expect(JolliToolActivityEvent.catalog("skill", undefined, null)).toMatchObject({ kind: "skill", ref: null })
    expect(JolliToolActivityEvent.catalog("subagent", undefined, "explore")).toMatchObject({
      kind: "subagent",
      ref: "explore",
    })
    expect(JolliToolActivityEvent.catalog("bash", undefined, "ignored")).toEqual({
      tool: "bash",
      kind: "builtin",
      ref: "bash",
      mcpServer: null,
    })
    const long = JolliToolActivityEvent.catalog("x".repeat(200), "s".repeat(80), null)
    expect([long.tool.length, long.ref?.length, long.mcpServer?.length]).toEqual([128, 100, 64])
  })

  test("a name the upload cannot carry goes as null, so it never refuses its batch", () => {
    expect(
      JolliToolActivityEvent.wireSafe({
        ...event,
        kind: "subagent",
        tool: "subagent",
        ref: "nested/child",
        mcpServer: "bad server",
        providerId: "vendor/provider",
        modelId: "vendor/model:free@2",
        clientVersion: "2.4.3 (dev)",
      }),
    ).toMatchObject({
      ref: null,
      mcpServer: null,
      providerId: "vendor/provider",
      modelId: "vendor/model:free@2",
      clientVersion: "unknown",
    })
    expect(JolliToolActivityEvent.wireSafe({ ...event, modelId: "m".repeat(101) })?.modelId).toBeNull()
  })

  test("an event whose tool name the upload cannot carry is not sent at all", () => {
    expect(JolliToolActivityEvent.wireSafe({ ...event, tool: "my tool" })).toBeUndefined()
    expect(JolliToolActivityEvent.wireSafe({ ...event, tool: "t".repeat(129) })).toBeUndefined()
    expect(JolliToolActivityEvent.encode({ ...event, tool: "my tool" })).toBeUndefined()
  })

  test("encodes the upload's element with its UTF-8 size, and reads it back", () => {
    const encoded = JolliToolActivityEvent.encode({ ...event, sessionId: "ses_学生", modelId: "模型" })
    if (!encoded) throw new Error("Expected an encodable event")
    expect(encoded.event.modelId).toBeNull()
    expect(encoded.bytes).toBe(Buffer.byteLength(encoded.payload))
    expect(encoded.bytes).toBeGreaterThan(encoded.payload.length)
    expect(Option.getOrUndefined(JolliToolActivityEvent.decode(encoded.payload))).toEqual(encoded.event)
    expect(Option.isNone(JolliToolActivityEvent.decode(JSON.stringify({ ...event, status: "unknown" })))).toBe(true)
  })

  test("the event has metadata fields only, never a call's arguments, output or text", () => {
    expect(Object.keys(JolliToolActivityEvent.ToolEvent.fields).toSorted()).toEqual(Object.keys(event).toSorted())
    const encoded = JolliToolActivityEvent.encode(event)
    expect(Object.keys(JSON.parse(encoded?.payload ?? "{}"))).toEqual(Object.keys(event))
  })
})
