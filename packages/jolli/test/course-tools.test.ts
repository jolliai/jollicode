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

  test("reports native tool failures once and excludes refusals and interruptions", () => {
    const call = (id: string, type: string): SessionMessage.AssistantTool => ({
      type: "tool",
      id,
      name: id,
      time: { created: DateTime.makeUnsafe(0) },
      state: { status: "error", input: {}, error: { type, message: type } },
    })
    expect(JolliCourseToolRules.toolErrors(undefined)).toBeUndefined()
    expect(JolliCourseToolRules.toolErrors({ content: [] })).toBeUndefined()
    expect(
      JolliCourseToolRules.toolErrors({
        content: [{ type: "text", text: "No tools in this assistant message." }],
      }),
    ).toBeUndefined()
    expect(
      JolliCourseToolRules.toolErrors({
        content: [
          {
            ...call("success", "unknown"),
            state: { status: "completed", input: {}, content: [{ type: "text", text: "done" }] },
          },
        ],
      }),
    ).toEqual([])
    expect(
      JolliCourseToolRules.toolErrors({ content: [call("abort", "aborted"), call("refused", "permission.rejected")] }),
    ).toEqual([])
    expect(
      JolliCourseToolRules.toolErrors({ content: [call("error", "unknown"), call("refused", "permission.denied")] }),
    ).toEqual(["error"])
    expect(
      JolliCourseToolRules.toolErrors({
        content: Array.from({ length: 40 }, (_, index) => call(String(index), "unknown")),
      }),
    ).toHaveLength(32)
  })
})
