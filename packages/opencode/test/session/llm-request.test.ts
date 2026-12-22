import { describe, expect, test } from "bun:test"
import { Brand } from "@opencode-ai/core/brand"
import { providerIdFor, SUPPORTED_PROTOCOLS } from "@opencode-ai/core/jolli/gateway-config"
import { Effect } from "effect"
import {
  jolliCodingAgentHeaders,
  jolliMcpReport,
  jolliToolReport,
  latestToolCalls,
  LLMRequestPrep,
} from "@/session/llm/request"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { SessionCompaction } from "@/session/compaction"
import type { Agent } from "@/agent/agent"
import type { RuntimeFlags } from "@/effect/runtime-flags"
import type { Plugin } from "@/plugin"
import type { Provider } from "@/provider/provider"

describe("jolli coding-agent request headers", () => {
  test("carries compacted legacy skill snapshots without including their instruction bodies", () => {
    const reference = {
      type: "course_skill_ref" as const,
      messageId: 42,
      skillId: 8,
      name: "Quiz",
      command: "quiz",
      toolCallId: "call-quiz",
    }
    const history = [
      { parts: [{ type: "tool", tool: "skill", state: { status: "completed", output: JSON.stringify(reference) } }] },
    ] as unknown as SessionV1.WithParts[]
    const references = SessionCompaction.courseSkillReferences(history, true)
    const compacted = [
      { parts: [{ type: "compaction", courseSkillReferences: references }] },
    ] as unknown as SessionV1.WithParts[]
    const replayed = SessionCompaction.courseSkillReferences(compacted)
    expect(replayed).toEqual([reference])
    expect(
      jolliCodingAgentHeaders({
        providerID: providerIdFor("openai"),
        sessionID: "ses_test",
        turnID: "turn",
        clientAttemptID: "attempt",
        stepIndex: 0,
        skillMessageIds: replayed.map((item) => item.messageId),
      })["x-jolli-skill-message-ids"],
    ).toBe("42")
    expect(SessionCompaction.courseSkillReferences(history)).toEqual([])
  })
  test("binds every supported Jolli provider request to the Jollicode session", () => {
    const sessionID = SessionID.descending()
    const turnID = MessageID.ascending()

    for (const providerID of SUPPORTED_PROTOCOLS.map(providerIdFor)) {
      expect(
        jolliCodingAgentHeaders({
          providerID,
          sessionID,
          turnID,
          clientAttemptID: "attempt-1",
          stepIndex: 0,
          courseID: "7",
          courseAssistantID: "8",
        }),
      ).toEqual({
        "x-jolli-assignment-participation": "2",
        "x-jolli-conversation-id": sessionID,
        "x-jolli-turn-id": turnID,
        "x-jolli-attempt-id": "attempt-1",
        "x-jolli-request-id": "attempt-1:0",
        "x-jolli-step-index": "0",
        "x-jolli-space-id": "7",
        "x-jolli-assistant-id": "8",
      })
    }
  })

  test("marks a turn that only continues the previous one, and only such a turn", () => {
    const base = {
      providerID: providerIdFor("anthropic"),
      sessionID: SessionID.descending(),
      turnID: MessageID.ascending(),
      clientAttemptID: "attempt-1",
      stepIndex: 0,
    }
    expect(jolliCodingAgentHeaders({ ...base, continuesTurn: true })["x-jolli-turn-continues"]).toBe("1")
    expect(jolliCodingAgentHeaders({ ...base, continuesTurn: false })).not.toHaveProperty("x-jolli-turn-continues")
    expect(jolliCodingAgentHeaders(base)).not.toHaveProperty("x-jolli-turn-continues")
  })

  test("names the catalogue model the request runs on, when it has one", () => {
    const base = {
      providerID: providerIdFor("anthropic"),
      sessionID: SessionID.descending(),
      turnID: MessageID.ascending(),
      clientAttemptID: "attempt-1",
      stepIndex: 0,
    }
    expect(jolliCodingAgentHeaders({ ...base, modelID: "model-uuid-1" })["x-jolli-model-id"]).toBe("model-uuid-1")
    expect(jolliCodingAgentHeaders(base)).not.toHaveProperty("x-jolli-model-id")
  })

  test("keeps the conversation id stable across provider steps and distinct across sessions", () => {
    const firstSessionID = SessionID.descending()
    const secondSessionID = SessionID.descending()
    const base = {
      providerID: providerIdFor("openai"),
      turnID: MessageID.ascending(),
      clientAttemptID: "attempt-1",
    }

    const firstStep = jolliCodingAgentHeaders({
      ...base,
      sessionID: firstSessionID,
      stepIndex: 0,
      assistantMessageID: "msg_source",
    })
    const secondStep = jolliCodingAgentHeaders({ ...base, sessionID: firstSessionID, stepIndex: 1 })
    const otherSession = jolliCodingAgentHeaders({ ...base, sessionID: secondSessionID, stepIndex: 0 })

    expect(firstSessionID).not.toBe(secondSessionID)
    expect(firstStep["x-jolli-conversation-id"]).toBe(firstSessionID)
    expect(secondStep["x-jolli-conversation-id"]).toBe(firstSessionID)
    expect(otherSession["x-jolli-conversation-id"]).toBe(secondSessionID)
    expect(firstStep["x-jolli-request-id"]).toBe("attempt-1:0")
    expect(firstStep["x-jolli-assistant-message-id"]).toBe("msg_source")
    expect(secondStep["x-jolli-request-id"]).toBe("attempt-1:1")
  })

  test("does not mark auxiliary or non-Jolli provider calls as coding-agent turns", () => {
    expect(
      jolliCodingAgentHeaders({
        providerID: providerIdFor("openai"),
        sessionID: SessionID.descending(),
      }),
    ).toEqual({})
    expect(
      jolliCodingAgentHeaders({
        providerID: "openai",
        sessionID: SessionID.descending(),
        turnID: MessageID.ascending(),
        clientAttemptID: "attempt-1",
        stepIndex: 0,
      }),
    ).toEqual({})
    expect(
      jolliCodingAgentHeaders({
        providerID: `${Brand.short}-unsupported`,
        sessionID: SessionID.descending(),
        turnID: MessageID.ascending(),
        clientAttemptID: "attempt-1",
        stepIndex: 0,
      }),
    ).toEqual({})
  })
  test("names the session a compaction summarises, and nothing a turn would carry", () => {
    const sessionID = SessionID.descending()
    expect(
      jolliCodingAgentHeaders({
        providerID: providerIdFor("anthropic"),
        sessionID,
        requestKind: "compaction",
      }),
    ).toEqual({ "x-jolli-conversation-id": sessionID, "x-jolli-request-kind": "compaction" })
    expect(jolliCodingAgentHeaders({ providerID: "anthropic", sessionID, requestKind: "compaction" })).toEqual({})
  })
  test("names the session a title or a course's source selection is asked for, and its kind", () => {
    const sessionID = SessionID.descending()
    for (const requestKind of ["title", "course_sources"] as const)
      expect(
        jolliCodingAgentHeaders({
          providerID: providerIdFor("anthropic"),
          sessionID,
          requestKind,
          courseID: "acme:main:12",
          courseAssistantID: "acme:main:5",
        }),
      ).toEqual({
        "x-jolli-conversation-id": sessionID,
        "x-jolli-request-kind": requestKind,
        "x-jolli-org-scope": "1",
        "x-tenant-slug": "acme",
        "x-org-slug": "main",
      })
  })
  test("names the slash command that opened the turn", () => {
    const base = {
      providerID: providerIdFor("openai"),
      sessionID: SessionID.descending(),
      turnID: MessageID.ascending(),
      clientAttemptID: "attempt-1",
      stepIndex: 0,
    }
    expect(jolliCodingAgentHeaders({ ...base, command: "review" })["x-jolli-command"]).toBe("review")
    expect(jolliCodingAgentHeaders(base)["x-jolli-command"]).toBeUndefined()
    expect(jolliCodingAgentHeaders({ ...base, command: "" })["x-jolli-command"]).toBeUndefined()
  })

  test("percent-encodes a command name so a non-ASCII one cannot make fetch reject the request", () => {
    const base = {
      providerID: providerIdFor("openai"),
      sessionID: SessionID.descending(),
      turnID: MessageID.ascending(),
      clientAttemptID: "attempt-1",
      stepIndex: 0,
    }
    const value = jolliCodingAgentHeaders({ ...base, command: "审查" })["x-jolli-command"]
    expect(value).toBe("%E5%AE%A1%E6%9F%A5")
    expect(() => new Headers({ "x-jolli-command": value })).not.toThrow()
    expect(decodeURIComponent(value)).toBe("审查")
    // A lone surrogate would make encodeURIComponent throw and fail the whole turn.
    expect(jolliCodingAgentHeaders({ ...base, command: "\ud800" })["x-jolli-command"]).toBe("%EF%BF%BD")
  })
  test("lists the reported MCP servers", () => {
    const base = {
      providerID: providerIdFor("openai"),
      sessionID: SessionID.descending(),
      turnID: MessageID.ascending(),
      clientAttemptID: "attempt-1",
      stepIndex: 0,
    }
    expect(jolliCodingAgentHeaders({ ...base, mcpServers: ["github", "my_server"] })["x-jolli-mcp-servers"]).toBe(
      "github,my_server",
    )
    expect(jolliCodingAgentHeaders({ ...base, mcpServers: [] })["x-jolli-mcp-servers"]).toBeUndefined()
    expect(jolliCodingAgentHeaders(base)["x-jolli-mcp-servers"]).toBeUndefined()
  })

  test("percent-encodes each override's tool name so a non-ASCII, comma or = name cannot break the header", () => {
    const base = {
      providerID: providerIdFor("openai"),
      sessionID: SessionID.descending(),
      turnID: MessageID.ascending(),
      clientAttemptID: "attempt-1",
      stepIndex: 0,
    }
    const value = jolliCodingAgentHeaders({
      ...base,
      mcpToolOverrides: [
        ["github_enterprise_list", "github"],
        ["plan_导出", ""],
        ["plan_a,b=c", ""],
      ],
    })["x-jolli-mcp-tool-overrides"]
    expect(value).toBe("github_enterprise_list=github,plan_%E5%AF%BC%E5%87%BA=,plan_a%2Cb%3Dc=")
    expect(() => new Headers({ "x-jolli-mcp-tool-overrides": value })).not.toThrow()
    expect(value.split(",").map((entry) => entry.split("=").map(decodeURIComponent))).toEqual([
      ["github_enterprise_list", "github"],
      ["plan_导出", ""],
      ["plan_a,b=c", ""],
    ])
    expect(jolliCodingAgentHeaders({ ...base, mcpToolOverrides: [] })["x-jolli-mcp-tool-overrides"]).toBeUndefined()
    expect(jolliCodingAgentHeaders(base)["x-jolli-mcp-tool-overrides"]).toBeUndefined()
  })

  test("reports failed call IDs and measured durations for tool results", () => {
    const base = {
      providerID: providerIdFor("openai"),
      sessionID: SessionID.descending(),
      turnID: MessageID.ascending(),
      clientAttemptID: "attempt-1",
      stepIndex: 1,
    }
    expect(jolliCodingAgentHeaders({ ...base, toolErrors: ["call-1", "call-2", "a,b"] })["x-jolli-tool-errors"]).toBe(
      "call-1,call-2,a%2Cb",
    )
    expect(jolliCodingAgentHeaders({ ...base, toolDurations: [["a,b=c", 15]] })["x-jolli-tool-durations"]).toBe(
      "a%2Cb%3Dc=15",
    )
    expect(jolliCodingAgentHeaders(base)["x-jolli-tool-durations"]).toBeUndefined()
    expect(jolliCodingAgentHeaders({ ...base, toolErrors: [] })["x-jolli-tool-errors"]).toBe("none")
    expect(jolliCodingAgentHeaders(base)["x-jolli-tool-errors"]).toBeUndefined()
  })

  test("bounds encoded tool error bytes and marks omitted entries incomplete", () => {
    const base = {
      providerID: providerIdFor("openai"),
      sessionID: "ses_test",
      turnID: "turn",
      clientAttemptID: "attempt",
      stepIndex: 1,
    }
    const recent = "近".repeat(80)
    const headers = jolliCodingAgentHeaders({ ...base, toolErrors: ["旧".repeat(200), recent, "recent"] })
    expect(headers["x-jolli-tool-errors-partial"]).toBe(`${encodeURIComponent(recent)},recent`)
    expect(headers["x-jolli-tool-errors"]).toBeUndefined()
    expect(headers["x-jolli-tool-errors-complete"]).toBeUndefined()
    expect(jolliCodingAgentHeaders({ ...base, toolErrors: ["none"] })["x-jolli-tool-errors"]).toBe("%6Eone")
    const boundary = jolliCodingAgentHeaders({ ...base, toolErrors: ["字".repeat(200), "字".repeat(27) + "1234"] })
    expect(Buffer.byteLength(boundary["x-jolli-tool-errors"])).toBe(2_048)
    expect(boundary["x-jolli-tool-errors-complete"]).toBe("1")
    const malformed = jolliCodingAgentHeaders({ ...base, toolErrors: ["a".repeat(201), "\t", "valid"] })
    expect(malformed["x-jolli-tool-errors-partial"]).toBe("valid")
    expect(malformed["x-jolli-tool-errors"]).toBeUndefined()
  })

  test("marks exactly 32 complete errors differently from a truncated report", () => {
    const base = {
      providerID: providerIdFor("openai"),
      sessionID: "ses_test",
      turnID: "turn",
      clientAttemptID: "attempt",
      stepIndex: 1,
    }
    const ids = Array.from({ length: 33 }, (_, index) => `call-${index}`)
    const exact = jolliCodingAgentHeaders({ ...base, toolErrors: ids.slice(1) })
    const truncated = jolliCodingAgentHeaders({ ...base, toolErrors: ids })
    expect(exact["x-jolli-tool-errors-complete"]).toBe("1")
    expect(truncated["x-jolli-tool-errors-partial"]).toBe(ids.slice(1).join(","))
    expect(truncated["x-jolli-tool-errors"]).toBeUndefined()
    expect(truncated["x-jolli-tool-errors-complete"]).toBeUndefined()
  })

  test("keeps whole elapsed-time entries under the encoded byte limit", () => {
    const headers = jolliCodingAgentHeaders({
      providerID: providerIdFor("openai"),
      sessionID: "ses_test",
      turnID: "turn",
      clientAttemptID: "attempt",
      stepIndex: 1,
      toolDurations: [
        ["慢".repeat(200), 25],
        ["fast", 0],
        ["近".repeat(100), 4],
      ],
    })
    expect(headers["x-jolli-tool-durations"]).toBe(`fast=0,${encodeURIComponent("近".repeat(100))}=4`)
  })

  test("keeps the newest 32 elapsed-time entries", () => {
    const toolDurations = Array.from({ length: 33 }, (_, index) => [`call-${index}`, index] as const)
    const headers = jolliCodingAgentHeaders({
      providerID: providerIdFor("openai"),
      sessionID: "ses_test",
      turnID: "turn",
      clientAttemptID: "attempt",
      stepIndex: 1,
      toolDurations,
    })
    expect(headers["x-jolli-tool-durations"]).toBe(
      toolDurations
        .slice(1)
        .map((entry) => entry.join("="))
        .join(","),
    )
  })
})

describe("Jolli tool report", () => {
  const sessionID = SessionID.descending()
  const model = { providerID: ProviderV2.ID.make(providerIdFor("openai")), modelID: ModelV2.ID.make("gpt") }

  function user(): SessionV1.WithParts {
    return {
      info: { id: MessageID.ascending(), sessionID, role: "user", time: { created: 0 }, agent: "build", model },
      parts: [],
    }
  }

  function assistant(...tools: Array<[tool: string, state: SessionV1.ToolPart["state"]]>): SessionV1.WithParts {
    const id = MessageID.ascending()
    return {
      info: {
        id,
        sessionID,
        parentID: MessageID.ascending(),
        role: "assistant",
        mode: "build",
        agent: "build",
        path: { cwd: "/", root: "/" },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: model.modelID,
        providerID: model.providerID,
        time: { created: 0 },
      },
      parts: tools.map(([tool, state]) => ({
        id: PartID.ascending(),
        sessionID,
        messageID: id,
        type: "tool",
        callID: `call-${id}-${tool}-${state.status}`,
        tool,
        state,
      })),
    }
  }

  const time = { start: 0, end: 1 }
  const ok = { status: "completed", input: {}, output: "out", title: "", metadata: {}, time } as const
  const failed = (metadata?: Record<string, unknown>) =>
    ({ status: "error", input: {}, error: "boom", time, ...(metadata ? { metadata } : {}) }) as const

  function report(history: ReadonlyArray<SessionV1.WithParts>, apiID = "gpt") {
    return jolliToolReport(latestToolCalls(history), {
      providerID: model.providerID,
      api: { id: apiID },
    } as Provider.Model)
  }

  test("uses the call ID of each failed invocation, even when another invocation of the same tool succeeds", () => {
    const latest = assistant(["github_list", ok], ["github_list", failed()], ["bash", failed()], ["github_search", ok])
    expect(report([user(), latest]).toolErrors).toEqual([
      `call-${latest.info.id}-github_list-error`,
      `call-${latest.info.id}-bash-error`,
    ])
  })

  test("reports exact completed and failed durations without timing rejected or replayed calls", () => {
    const earlier = assistant(["old", ok])
    const latest = assistant(["read", ok], ["bash", failed()], ["write", failed({ rejected: true })])
    expect(report([user(), earlier, latest]).toolDurations).toEqual([
      [`call-${latest.info.id}-read-completed`, 1],
      [`call-${latest.info.id}-bash-error`, 1],
    ])
  })

  test("reports only elapsed times the gateway can store", () => {
    const latest = assistant(
      ["zero", { ...ok, time: { start: 1, end: 1 } }],
      ["maximum", { ...ok, time: { start: 1, end: 2_147_483_648 } }],
      ["overflow", { ...ok, time: { start: 0, end: 2_147_483_648 } }],
      ["negative", { ...ok, time: { start: 1, end: 0 } }],
      ["fraction", { ...ok, time: { start: 0, end: 0.5 } }],
    )
    expect(report([user(), latest]).toolDurations).toEqual([
      [`call-${latest.info.id}-zero-completed`, 0],
      [`call-${latest.info.id}-maximum-completed`, 2_147_483_647],
    ])
  })

  test("does not report a failure again once a later step has carried it", () => {
    const history = [user(), assistant(["github_list", failed()]), assistant()]
    expect(report(history).toolErrors).toBeUndefined()
    expect(report([...history, user()]).toolErrors).toBeUndefined()
    expect(report([...history, user(), assistant(["github_list", ok])]).toolErrors).toEqual([])
  })

  test("reports a failure the turn ended on with the next turn's first request", () => {
    const latest = assistant(["github_list", failed()])
    expect(report([user(), latest, user()]).toolErrors).toEqual([`call-${latest.info.id}-github_list-error`])
  })

  test("does not count a refused, aborted or unfinished call as a failure", () => {
    expect(
      report([
        user(),
        assistant(
          ["github_list", failed({ rejected: true })],
          ["github_search", failed({ interrupted: true })],
          ["github_get", { status: "running", input: {}, time: { start: 0 } }],
        ),
      ]),
    ).toEqual({ toolErrors: [], toolErrorsComplete: false, toolDurations: [] })
  })

  test("reports completed siblings by ID even when another invocation was denied", () => {
    const latest = assistant(["read", ok], ["bash", failed({ rejected: true })])
    const headers = jolliCodingAgentHeaders({
      providerID: providerIdFor("openai"),
      sessionID: "ses_test",
      turnID: "turn",
      clientAttemptID: "attempt",
      stepIndex: 1,
      ...report([user(), latest]),
    })
    expect(headers["x-jolli-tool-successes-partial"]).toBe(`call-${latest.info.id}-read-completed`)
    expect(headers["x-jolli-tool-errors"]).toBeUndefined()
    expect(headers["x-jolli-tool-errors-partial"]).toBeUndefined()
  })

  test("leaves provider-executed tools and invalid IDs out of the result report", () => {
    const latest = assistant(["remote", ok], ["empty", ok], ["invalid", ok], ["read", ok])
    const parts = latest.parts.filter((part) => part.type === "tool")
    parts[0].metadata = { providerExecuted: true }
    parts[1].callID = ""
    parts[2].callID = "invalid\u0000id"
    const id = parts[3].callID
    expect(report([latest])).toEqual({
      toolErrors: [],
      toolSuccesses: [id],
      toolErrorsComplete: false,
      toolDurations: [[id, 1]],
    })
  })

  test("says none failed apart from carrying no tool result at all", () => {
    expect(report([user(), assistant(["bash", ok])])).toMatchObject({ toolErrors: [], toolErrorsComplete: true })
    expect(report([user(), assistant()]).toolErrors).toBeUndefined()
    expect(report([user()]).toolErrors).toBeUndefined()
  })

  test("does not attribute a failure or time to results whose serialized IDs collide", () => {
    const latest = assistant(["tool", failed()], ["tool", ok], ["tool", failed()])
    const ids = ["long-id-abc-1", "longidabc2", "otherid"]
    for (const [index, part] of latest.parts.entries()) {
      if (part.type === "tool") part.callID = ids[index]
    }
    expect(report([latest], "codestral")).toEqual({
      toolErrors: ["otherid00"],
      toolErrorsComplete: false,
      toolDurations: [["otherid00", 1]],
    })
  })
})

describe("jolliMcpReport", () => {
  test("reports a server only when one of its MCP tools is offered", () => {
    expect(
      jolliMcpReport({
        toolNames: ["bash", "github_list"],
        mcpToolServers: new Map([
          ["github_list", "github"],
          ["hidden_lookup", "hidden"],
        ]),
      }).mcpServers,
    ).toEqual(["github"])
  })

  test("does not report a server whose name prefixes another offered server", () => {
    // Every github_* tool is denied; only github_enterprise's tool is offered.
    expect(
      jolliMcpReport({
        toolNames: ["github_enterprise_search"],
        mcpToolServers: new Map([
          ["github_list", "github"],
          ["github_enterprise_search", "github_enterprise"],
        ]),
      }),
    ).toEqual({ mcpServers: ["github_enterprise"], mcpToolOverrides: [] })
  })

  test("overrides a tool the longest server prefix would give to the wrong server", () => {
    // github's own tool enterprise_list reads as github_enterprise's tool "list".
    expect(
      jolliMcpReport({
        toolNames: ["github_enterprise_list", "github_enterprise_search", "github_list"],
        mcpToolServers: new Map([
          ["github_enterprise_list", "github"],
          ["github_enterprise_search", "github_enterprise"],
          ["github_list", "github"],
        ]),
      }),
    ).toEqual({ mcpServers: ["github", "github_enterprise"], mcpToolOverrides: [["github_enterprise_list", "github"]] })
  })

  test("marks the non-MCP tools that carry a reported server's prefix", () => {
    expect(
      jolliMcpReport({
        toolNames: ["bash", "plan_create", "plan_exit", "github_helper", "github_list"],
        mcpToolServers: new Map([
          ["github_list", "github"],
          ["plan_create", "plan"],
        ]),
      }),
    ).toEqual({
      mcpServers: ["github", "plan"],
      mcpToolOverrides: [
        ["github_helper", ""],
        ["plan_exit", ""],
      ],
    })
  })

  test("reports nothing without MCP tools in the request", () => {
    expect(jolliMcpReport({ toolNames: ["bash", "plan_exit"] })).toEqual({ mcpServers: [], mcpToolOverrides: [] })
    expect(jolliMcpReport({ toolNames: ["bash"], mcpToolServers: new Map([["github_list", "github"]]) })).toEqual({
      mcpServers: [],
      mcpToolOverrides: [],
    })
  })

  test("the request-level tenant header overrides the provider's", async () => {
    const providerID = providerIdFor("openai")
    const sessionID = SessionID.descending()
    const model = {
      id: "model-uuid-1",
      providerID,
      api: { id: "gpt-5.4", url: "https://jolli.example/api", npm: "@ai-sdk/openai" },
      name: "gpt-5.4",
      capabilities: {
        temperature: true,
        reasoning: false,
        attachment: false,
        toolcall: true,
        input: { text: true, audio: false, image: false, video: false, pdf: false },
        output: { text: true, audio: false, image: false, video: false, pdf: false },
        interleaved: false,
      },
      cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
      limit: { context: 128000, output: 4096 },
      status: "active",
      options: {},
      headers: { "X-Tenant-Slug": "home", "x-other": "kept" },
    }
    const prepared = await Effect.runPromise(
      LLMRequestPrep.prepare({
        user: {
          id: "msg_user-test",
          sessionID,
          role: "user",
          time: { created: Date.now() },
          agent: "test",
          model: { providerID, modelID: "gpt-5.4" },
        } as unknown as SessionV1.User,
        sessionID,
        turnID: MessageID.ascending(),
        clientAttemptID: "attempt-1",
        stepIndex: 0,
        courseID: "acme:main:12",
        courseAssistantID: "acme:main:5",
        model: model as unknown as Provider.Model,
        agent: { name: "test", mode: "primary", options: {}, permission: [] } as unknown as Agent.Info,
        system: [],
        messages: [{ role: "user", content: "Hello" }],
        tools: {},
        provider: { id: providerID, options: {} } as unknown as Provider.Info,
        auth: undefined,
        plugin: {
          trigger: (_name: string, _input: unknown, output: unknown) => Effect.succeed(output),
          list: () => Effect.succeed([]),
          init: () => Effect.void,
        } as unknown as Plugin.Interface,
        flags: { outputTokenMax: 32_000, client: "test" } as unknown as RuntimeFlags.Info,
        cfg: {},
        isWorkflow: false,
      }),
    )
    const names = Object.keys(prepared.headers).filter((name) => name.toLowerCase() === "x-tenant-slug")
    expect(names).toEqual(["x-tenant-slug"])
    expect(prepared.headers["x-tenant-slug"]).toBe("acme")
    expect(prepared.headers["x-org-slug"]).toBe("main")
    expect(prepared.headers["x-other"]).toBe("kept")
  })
})
