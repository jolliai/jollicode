import { describe, expect, test } from "bun:test"
import { JolliCourseToolRules } from "../src/course-tools.js"
import { JolliSources } from "../src/sources.js"
import { SessionMessage } from "@opencode/schema/session-message"
import { DateTime } from "effect"

describe("course tool rules", () => {
  test("projects every binding field without changing the server schema", () => {
    const schema = {
      type: "object",
      additionalProperties: false,
      properties: { courseId: {}, assistantId: {}, sessionId: {}, describeOnly: {}, query: { type: "string" } },
      required: ["courseId", "assistantId", "query"],
    }
    const projected = JolliCourseToolRules.projectDefinition(JolliSources.MEMBERS_TOOL, "Members", schema)
    expect(projected.input).toEqual({
      type: "object",
      additionalProperties: false,
      properties: { query: { type: "string" } },
      required: ["query"],
    })
    expect(schema.required).toEqual(["courseId", "assistantId", "query"])
    expect(schema.properties).toHaveProperty("describeOnly")
    expect(JolliCourseToolRules.projectDefinition("other", "Other", schema).input).toBe(schema)
  })

  test("only supplies sessionId for the calling tool's captured schema", () => {
    const args = { courseId: 999, assistantId: 999, sessionId: "foreign", describeOnly: true, number: 1 }
    expect(
      JolliCourseToolRules.inject(args, { courseId: 7, assistantId: 8 }, "child", { properties: { sessionId: {} } }),
    ).toEqual({ courseId: 7, assistantId: 8, sessionId: "child", number: 1 })
    expect(JolliCourseToolRules.inject(args, { courseId: 7, assistantId: 8 }, "old", { properties: {} })).toEqual({
      courseId: 7,
      assistantId: 8,
      number: 1,
    })
    expect(args.sessionId).toBe("foreign")
  })

  test("requires returned assignment page numbers, with page zero always allowed", () => {
    const pages = JolliCourseToolRules.pagination()
    const tool = JolliSources.ASSIGNMENT_LIST_TOOL
    const schema = { properties: { page: {} } }
    expect(pages.check("session", tool, { page: 0 }, schema)).toBeUndefined()
    expect(pages.check("session", tool, { page: 1 }, schema)).toContain("not returned")
    pages.record("session", tool, { page: 0 }, { content: [{ type: "text", text: '{"hasMore":true,"nextPage":1}' }] })
    expect(pages.check("session", tool, { page: 1 }, schema)).toBeUndefined()
    expect(pages.check("another", tool, { page: 1 }, schema)).toContain("not returned")
    expect(pages.check("session", tool, { page: 1, filter: "new" }, schema)).toContain("not returned")
    pages.clear()
    expect(pages.check("session", tool, { page: 1 }, schema)).toContain("not returned")
  })

  test("keeps opaque material cursors independent of catalog but numeric cursors depend on it", () => {
    const pages = JolliCourseToolRules.pagination()
    const tool = JolliSources.MATERIAL_LIST_TOOL
    pages.record(
      "session",
      tool,
      { catalog: "all", underMaterialId: 3 },
      { content: [{ type: "text", text: '{"hasMore":true,"nextCursor":"opaque"}' }] },
    )
    expect(pages.check("session", tool, { cursor: "opaque" }, { properties: { cursor: {} } })).toBeUndefined()
    pages.record(
      "session",
      tool,
      { catalog: "all" },
      { content: [{ type: "text", text: '{"hasMore":true,"nextCursor":12}' }] },
    )
    expect(pages.check("session", tool, { afterId: 12 }, { properties: { afterId: {} } })).toContain("not returned")
    const args: Record<string, unknown> = { catalog: "all", afterId: 12, cursor: "forged", page: 23 }
    expect(pages.check("session", tool, args, { properties: { afterId: {} } })).toBeUndefined()
    expect(args).toEqual({ catalog: "all", afterId: 12 })
  })

  test("bounds retained cursors and independent lists", () => {
    const pages = JolliCourseToolRules.pagination()
    const tool = JolliSources.ASSIGNMENT_LIST_TOOL
    const schema = { properties: { page: {} } }
    Array.from({ length: 65 }, (_, index) => index + 1).forEach((nextPage) =>
      pages.record(
        "session",
        tool,
        {},
        { content: [{ type: "text", text: JSON.stringify({ hasMore: true, nextPage }) }] },
      ),
    )
    expect(pages.check("session", tool, { page: 1 }, schema)).toContain("not returned")
    expect(pages.check("session", tool, { page: 65 }, schema)).toBeUndefined()
    Array.from({ length: 256 }, (_, index) => index).forEach((filter) =>
      pages.record("session", tool, { filter }, { content: [{ type: "text", text: '{"hasMore":true,"nextPage":1}' }] }),
    )
    expect(pages.check("session", tool, { page: 65 }, schema)).toContain("not returned")
  })

  test("decodes authorized member definitions and adds paging guidance only to lists", () => {
    expect(
      JolliCourseToolRules.decodeMemberDefinition(
        '{"description":"Roster","parameters":{"type":"object","properties":{"query":{"type":"string"}}}}',
      )._tag,
    ).toBe("Some")
    expect(JolliCourseToolRules.decodeMemberDefinition('{"description":2}')._tag).toBe("None")
    expect(JolliCourseToolRules.projectDefinition(JolliSources.MATERIAL_LIST_TOOL, "List", {}).description).toContain(
      "hasMore",
    )
    expect(JolliCourseToolRules.projectDefinition(JolliSources.MEMBERS_TOOL, "Members", {}).description).toBe("Members")
  })

  test("reports only offered MCP servers and fixes ambiguous server attribution", () => {
    expect(
      JolliCourseToolRules.mcpReport(
        ["github_enterprise_list", "github_enterprise_get", "plan_exit", "unicode,=tool"],
        new Map([
          ["github_enterprise_list", "github"],
          ["github_enterprise_get", "github_enterprise"],
          ["unused_tool", "unused"],
          ["unicode,=tool", "plan"],
        ]),
      ),
    ).toEqual({
      mcpServers: ["github", "github_enterprise", "plan"],
      mcpToolOverrides: [
        ["github_enterprise_list", "github"],
        ["plan_exit", ""],
        ["unicode,=tool", "plan"],
      ],
    })
  })
})

describe("tool report", () => {
  const time = { created: DateTime.makeUnsafe(0), ran: DateTime.makeUnsafe(1), completed: DateTime.makeUnsafe(2) }
  const ok = { status: "completed", input: {}, content: [{ type: "text", text: "done" }] } as const
  const failed = (type = "tool.execution", metadata?: Record<string, boolean>) =>
    ({ status: "error", input: {}, error: { type, message: type }, ...(metadata ? { metadata } : {}) }) as const
  const call = (
    id: string,
    state: SessionMessage.AssistantTool["state"],
    extra?: Partial<SessionMessage.AssistantTool>,
  ): SessionMessage.AssistantTool => ({ type: "tool", id, name: "tool", time, state, ...extra })
  const report = (...content: SessionMessage.AssistantTool[]) =>
    JolliCourseToolRules.toolReport({ content }, (id) => id)

  test("uses the call ID of each failed invocation, even when another invocation of the same tool succeeds", () => {
    expect(
      report(call("list-ok", ok), call("list-failed", failed()), call("bash-failed", failed()), call("search", ok)),
    ).toEqual({
      toolErrors: ["list-failed", "bash-failed"],
      toolSuccesses: ["list-ok", "search"],
      toolErrorsComplete: true,
      toolDurations: [
        ["list-ok", 1],
        ["list-failed", 1],
        ["bash-failed", 1],
        ["search", 1],
      ],
    })
  })

  test("reports exact completed and failed durations without timing refused calls", () => {
    expect(
      report(call("read", ok), call("bash", failed()), call("write", failed("permission.rejected"))).toolDurations,
    ).toEqual([
      ["read", 1],
      ["bash", 1],
    ])
  })

  test("times a call from when it ran, or from when it was created in history imported from v1", () => {
    const at = (ms: number) => DateTime.makeUnsafe(ms)
    expect(
      report(
        call("waited", ok, { time: { created: at(0), ran: at(10), completed: at(5_010) } }),
        call("imported", ok, { time: { created: at(100), completed: at(160) } }),
        call("unfinished", ok, { time: { created: at(0), ran: at(1) } }),
      ).toolDurations,
    ).toEqual([
      ["waited", 5_000],
      ["imported", 60],
    ])
  })

  test("reports only elapsed times the gateway can store", () => {
    const span = (start: number, end: number) => ({
      time: { created: DateTime.makeUnsafe(0), ran: DateTime.makeUnsafe(start), completed: DateTime.makeUnsafe(end) },
    })
    expect(
      report(
        call("zero", ok, span(1, 1)),
        call("maximum", ok, span(1, 2_147_483_648)),
        call("overflow", ok, span(0, 2_147_483_648)),
        call("negative", ok, span(1, 0)),
      ).toolDurations,
    ).toEqual([
      ["zero", 0],
      ["maximum", 2_147_483_647],
    ])
  })

  test("does not count a declined, refused, aborted, interrupted or unfinished call as a failure", () => {
    expect(
      report(
        call("declined", failed("aborted")),
        call("rule", failed("permission.rejected")),
        call("legacy-denied", failed("permission.denied")),
        call("outlet", failed("tool.egress-refused")),
        call("imported-open", failed("tool.interrupted")),
        call("v1-rejected", failed("tool.execution", { rejected: true })),
        call("v1-interrupted", failed("tool.execution", { interrupted: true })),
        call("running", { status: "running", input: {}, metadata: {} }),
        call("streaming", { status: "streaming", input: "" }),
      ),
    ).toEqual({ toolErrors: [], toolErrorsComplete: false, toolDurations: [] })
  })

  test("leaves provider-executed tools and invalid IDs out of the result report", () => {
    expect(
      report(
        call("remote", ok, { executed: true }),
        call("", ok),
        call("invalid\u0000id", ok),
        call("a".repeat(201), ok),
        call("read", ok),
      ),
    ).toEqual({ toolErrors: [], toolSuccesses: ["read"], toolErrorsComplete: false, toolDurations: [["read", 1]] })
  })

  test("says none failed apart from carrying no tool result at all", () => {
    expect(report(call("bash", ok))).toMatchObject({ toolErrors: [], toolErrorsComplete: true })
    expect(JolliCourseToolRules.toolReport(undefined, (id) => id)).toEqual({})
    expect(JolliCourseToolRules.toolReport({ content: [] }, (id) => id)).toEqual({})
    expect(
      JolliCourseToolRules.toolReport({ content: [{ type: "text", text: "No tools in this reply." }] }, (id) => id),
    ).toEqual({})
  })

  test("names each result by its serialized ID and leaves results whose serialized IDs collide unknown", () => {
    const nine = (id: string) =>
      id
        .replace(/[^a-zA-Z0-9]/g, "")
        .slice(0, 9)
        .padEnd(9, "0")
    expect(
      JolliCourseToolRules.toolReport(
        { content: [call("long-id-abc-1", failed()), call("longidabc2", ok), call("otherid", failed())] },
        nine,
      ),
    ).toEqual({ toolErrors: ["otherid00"], toolErrorsComplete: false, toolDurations: [["otherid00", 1]] })
  })

  test("leaves a result its request names by no ID unknown, so the gateway never reads a failure as a success", () => {
    // Gemini before 3: the request carries no call ID, and the gateway names the call itself.
    expect(
      JolliCourseToolRules.toolReport({ content: [call("tool_a", failed()), call("tool_b", ok)] }, () => undefined),
    ).toEqual({ toolErrors: [], toolErrorsComplete: false, toolDurations: [] })
  })

  test("keeps every result of a long reply so the header can mark what it drops as partial", () => {
    const calls = Array.from({ length: 40 }, (_, index) => call(`call-${index}`, failed()))
    const result = JolliCourseToolRules.toolReport({ content: calls }, (id) => id)
    expect(result.toolErrors).toHaveLength(40)
    expect(result.toolErrorsComplete).toBe(true)
  })
})
