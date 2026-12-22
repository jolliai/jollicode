import { describe, expect, test } from "bun:test"
import { TestConfig } from "../fixture/config"
import { CODE_MODE_TOOL, CodeModeTool, Parameters, activityRef, defineTools, describeCatalog } from "@/tool/code-mode"
import type { Tool as MCPToolDef } from "@modelcontextprotocol/sdk/types.js"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { Project } from "@opencode-ai/core/project"
import { Agent } from "@/agent/agent"
import { MCP } from "@/mcp"
import { Permission } from "@/permission"
import { Plugin } from "@/plugin"
import { Session } from "@/session/session"
import { Tool } from "@/tool/tool"
import * as Truncate from "@/tool/truncate"
import { MessageID, SessionID } from "@/session/schema"
import { Cause, Effect, Exit, Fiber, Layer, Schema } from "effect"
import { JolliMcpCall } from "@/mcp/jolli-call"
import { NotFoundError } from "@/storage/storage"
import type { PluginInput } from "@opencode-ai/plugin"
import { JolliCourseChatPlugin } from "@/plugin/jolli-course-chat"
import { EffectBridge } from "@/effect/bridge"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ToolActivity } from "@/jolli/tool-activity"
import { awaitEvents, CAPTURE_COURSE, captureActivityLayer, captureLayer } from "../fixture/tool-activity-capture"
import { testEffect } from "../lib/effect"

const ctx: Tool.Context = {
  sessionID: SessionID.make("ses_code-mode"),
  messageID: MessageID.make("msg_code-mode"),
  agent: "build",
  abort: new AbortController().signal,
  callID: "call_code_mode",
  messages: [],
  metadata: () => Effect.void,
  ask: () => Effect.void,
}

function mcpTool(
  name: string,
  handler: (args: Record<string, unknown>) => unknown,
  inputSchema: Record<string, unknown> = { type: "object", properties: {} },
  outputSchema?: Record<string, unknown>,
): MCP.McpTool {
  return {
    def: { name, description: name, inputSchema, ...(outputSchema ? { outputSchema } : {}) } as MCPToolDef,
    client: {
      callTool: async (params: { arguments?: Record<string, unknown> }) => handler(params.arguments ?? {}),
    } as unknown as MCP.McpTool["client"],
    // Filled from the tool's key by `harness`, as the MCP layer does from the client it came from. Code mode's
    // catalog groups by the key's prefix; the activity report names this server.
    server: "",
  }
}

function harness(input: {
  mcpTools: Record<string, MCP.McpTool>
  servers: string[]
  permission?: PermissionV1.Rule[]
  trigger?: Plugin.Interface["trigger"]
  session?: Record<string, unknown>
  getSession?: Session.Interface["get"]
}) {
  return Layer.mergeAll(
    Layer.mock(Plugin.Service, {
      trigger: input.trigger ?? (((_name, _input, output) => Effect.succeed(output)) as Plugin.Interface["trigger"]),
    }),
    Layer.mock(Truncate.Service, {
      output: (text: string) => Effect.succeed({ content: text, truncated: false as const }),
    }),
    Layer.mock(Agent.Service, {
      get: () => Effect.succeed({ name: "build", permission: input.permission ?? [] } as any),
      rules: (agent) => Effect.succeed(agent?.permission ?? []),
    }),
    Layer.mock(Session.Service, {
      get:
        input.getSession ??
        (() =>
          Effect.succeed({
            id: ctx.sessionID,
            slug: "code-mode",
            projectID: Project.ID.global,
            directory: "/project",
            title: "Code mode",
            version: "test",
            time: { created: 0, updated: 0 },
            permission: [],
            ...input.session,
          })),
    }),
    TestConfig.layer(),
    Layer.mock(MCP.Service, {
      tools: () => Effect.succeed(withServers(input.mcpTools)),
      relist: () => Effect.void,
      clients: () => Effect.succeed(Object.fromEntries(input.servers.map((name) => [name, {} as any]))),
    }),
  )
}

/** Each tool's `server`, when the test left it empty: the key with the tool's own name taken off its end. */
function withServers(mcpTools: Record<string, MCP.McpTool>): Record<string, MCP.McpTool> {
  return Object.fromEntries(
    Object.entries(mcpTools).map(([key, tool]) => [
      key,
      tool.server || !key.endsWith(`_${tool.def.name}`)
        ? tool
        : { ...tool, server: key.slice(0, -tool.def.name.length - 1) },
    ]),
  )
}

function serverNames(mcpTools: Record<string, MCP.McpTool>, servers?: string[]) {
  return servers ?? [...new Set(Object.keys(mcpTools).map((key) => key.split("_")[0]!))]
}

function build(
  mcpTools: Record<string, MCP.McpTool>,
  servers?: string[],
  permission?: PermissionV1.Rule[],
  trigger?: Plugin.Interface["trigger"],
  session?: Record<string, unknown>,
) {
  const names = serverNames(mcpTools, servers)
  return Effect.runPromise(
    CodeModeTool.pipe(
      Effect.flatMap(Tool.init),
      Effect.provide(harness({ mcpTools, servers: names, permission, trigger, session })),
    ),
  )
}

function describeFor(mcpTools: Record<string, MCP.McpTool>, servers?: string[], permission: PermissionV1.Rule[] = []) {
  return describeCatalog(Permission.visibleTools(mcpTools, permission), serverNames(mcpTools, servers))
}

// Program failures die at the tool boundary; recover the defect for message assertions.
async function failure(effect: Effect.Effect<unknown>) {
  const exit = await Effect.runPromise(effect.pipe(Effect.exit))
  if (Exit.isSuccess(exit)) throw new Error("expected the tool to fail")
  return Cause.squash(exit.cause) as Error
}

describe("code mode execute", () => {
  test("defines execute input with an Effect schema", async () => {
    const decode = Schema.decodeUnknownEffect(Parameters)
    await expect(Effect.runPromise(decode({ code: "return 1" }))).resolves.toEqual({ code: "return 1" })
    await expect(Effect.runPromise(decode({}))).rejects.toThrow()
    expect(Schema.toJsonSchemaDocument(Parameters).schema).toMatchObject({
      properties: {
        code: {
          description: "Script body executed by the confined interpreter.",
        },
      },
    })
  })

  test("groups multi-underscore server names by longest matching prefix", () => {
    const description = describeFor({ my_server_do_thing: mcpTool("do_thing", () => "") }, ["my_server"])
    expect(description).toContain("- my_server (1 tool)")
    expect(description).toContain("tools.my_server.do_thing(")
  })

  test("groupByServer uses the whole key as the server name when it has no underscore", () => {
    const description = describeFor({ standalone: mcpTool("standalone", () => "") }, [])
    expect(description).toContain("- standalone (1 tool)")
    expect(description).toContain("tools.standalone.standalone(")
  })

  test("describeCatalog carries the raw MCP schemas for rendering", () => {
    const description = describeFor(
      {
        weather_current: mcpTool(
          "current",
          () => "",
          { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
          { type: "object", properties: { tempC: { type: "number" } }, required: ["tempC"] },
        ),
      },
      ["weather"],
    )
    expect(description).toContain(
      "tools.weather.current(input: {\n  city: string,\n}): Promise<{\n  tempC: number,\n}>",
    )
  })

  test("describeCatalog renders the definitions plugin tool.definition hooks projected", async () => {
    const tools = {
      weather_current: mcpTool("current", () => "", {
        type: "object",
        properties: { city: { type: "string" }, courseId: { type: "number" } },
        required: ["city", "courseId"],
      }),
    }
    const trigger = ((name: unknown, input: any, output: any) =>
      Effect.sync(() => {
        if (name === "tool.definition" && input.toolID === "weather_current") {
          output.description = "Current weather for a city."
          output.parameters = { type: "object", properties: { city: { type: "string" } }, required: ["city"] }
        }
        return output
      })) as Plugin.Interface["trigger"]

    const definitions = await Effect.runPromise(defineTools({ trigger } as Plugin.Interface, tools, undefined))
    const description = describeCatalog(tools, ["weather"], definitions)

    expect(description).toContain("Current weather for a city.")
    expect(description).toContain("tools.weather.current(input: {\n  city: string,\n})")
    expect(description).not.toContain("courseId")
  })

  test("passes the session and user turn into role-specific definitions in code mode", async () => {
    let seen: unknown
    const tools = { course_members: mcpTool("members", () => "", { type: "object" }) }
    const trigger = ((_name: unknown, input: unknown, output: unknown) =>
      Effect.sync(() => {
        seen = input
        return output
      })) as Plugin.Interface["trigger"]
    await Effect.runPromise(defineTools({ trigger } as Plugin.Interface, tools, "ses_members", "turn_1"))
    expect(seen).toEqual({ toolID: "course_members", sessionID: "ses_members", turnID: "turn_1" })
  })

  test("shares the member schema between the shown catalog and repeated script executions in a user turn", async () => {
    let reads = 0
    const tools = {
      jolliedu_get_course_members: mcpTool("get_course_members", (args) => ({
        content: [{ type: "text", text: String(args.query) }],
      })),
    }
    const session = { metadata: { jolli: { courseId: "7", assistantId: "12" } } }
    const bridge = await Effect.runPromise(
      EffectBridge.make().pipe(Effect.provide(harness({ mcpTools: tools, servers: ["jolliedu"], session }))),
    )
    const hooks = await JolliCourseChatPlugin({} as PluginInput, {
      bridge,
      account: async () => ({ ok: true, id: "teacher" }),
      memberDefinition: async () => {
        reads += 1
        if (reads > 1) throw new Error("offline")
        return {
          description: "Search enrolled students",
          parameters: { type: "object", properties: { query: { type: "string" } }, additionalProperties: false },
        }
      },
    })
    const trigger = ((name, input, output) =>
      Effect.promise(async () => {
        if (name === "tool.definition") await hooks[name]?.(input as never, output as never)
        return output
      })) as Plugin.Interface["trigger"]
    const messages: Tool.Context["messages"] = [
      {
        info: {
          id: MessageID.make("msg_user_turn"),
          sessionID: ctx.sessionID,
          role: "user",
          agent: "build",
          model: { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test") },
          time: { created: 1 },
        },
        parts: [],
      },
    ]
    const definitions = await Effect.runPromise(
      defineTools({ trigger } as Plugin.Interface, tools, ctx.sessionID, messages[0]!.info.id),
    )
    expect(describeCatalog(tools, ["jolliedu"], definitions)).toContain("query?: string")
    const tool = await build(tools, ["jolliedu"], [], trigger, session)
    for (const query of ["Smith", "Jones"]) {
      const result = await Effect.runPromise(
        tool.execute(
          { code: `return await tools.jolliedu.get_course_members({ query: "${query}" })` },
          { ...ctx, messages },
        ),
      )
      expect(result.output).toBe(query)
    }
    expect(reads).toBe(1)
  })

  test("defineTools hands the hook a copy, so an in-place edit cannot rewrite the shared MCP cache", async () => {
    const inputSchema = {
      type: "object",
      properties: { city: { type: "string" }, courseId: { type: "number" } },
    }
    const tools = { weather_current: mcpTool("current", () => "", inputSchema) }
    const trigger = ((name: unknown, _input: unknown, output: any) =>
      Effect.sync(() => {
        if (name === "tool.definition") delete output.parameters.properties.courseId
        return output
      })) as Plugin.Interface["trigger"]

    const definitions = await Effect.runPromise(defineTools({ trigger } as Plugin.Interface, tools, undefined))

    expect(definitions.get("weather_current")?.parameters).toEqual({
      type: "object",
      properties: { city: { type: "string" } },
    })
    expect(inputSchema.properties).toHaveProperty("courseId")
  })

  test("the static base description carries no catalog; the registry appends it", async () => {
    const tool = await build({ github_list_issues: mcpTool("list_issues", () => "") })
    expect(tool.id).toBe(CODE_MODE_TOOL)
    expect(tool.description).toBe("Run a confined orchestration script with access to connected MCP tools.")
    expect(tool.description).not.toContain("Available tools")
    expect(tool.description).not.toContain("list_issues")
  })

  test("small catalogs inline every full signature in the appended catalog", () => {
    const description = describeFor({
      github_create_issue: mcpTool("create_issue", () => "", {
        type: "object",
        properties: { title: { type: "string" }, body: { type: "string" } },
        required: ["title"],
      }),
      github_list_issues: mcpTool("list_issues", () => ""),
      linear_search: mcpTool("search", () => ""),
    })

    expect(description).toContain("Available tools (COMPLETE list")
    expect(description).toContain("- github (2 tools)")
    expect(description).toContain("- linear (1 tool)")
    expect(description).toContain(
      "tools.github.create_issue(input: {\n  title: string,\n  body?: string,\n}): Promise<unknown>",
    )
    expect(description).toContain("tools.github.list_issues(")
    expect(description).toContain("tools.linear.search(")
    expect(description).toContain("tools.linear.search(input: {}): Promise<unknown>")
    expect(description).not.toContain("$codemode")
    expect(description).not.toContain("Browse one namespace")
    expect(description).toContain("## Workflow")
    expect(description).toContain("1. Pick a tool from the list under `## Available tools`")
    expect(description).not.toContain("JSON.parse(res)")
    expect(description).toContain("check that it is a non-null object and not an array")
    expect(description).toContain("Return only the fields you need")
    expect(description).not.toContain("total_count")
  })

  test("signatures render the declared outputSchema as the return type", () => {
    const description = describeFor({
      weather_current: mcpTool(
        "current",
        () => "",
        { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
        {
          type: "object",
          properties: { tempC: { type: "number" }, summary: { type: "string" } },
          required: ["tempC"],
        },
      ),
    })
    expect(description).toContain(
      "tools.weather.current(input: {\n  city: string,\n}): Promise<{\n  tempC: number,\n  summary?: string,\n}>",
    )
  })

  test("large catalogs inline a budgeted PARTIAL list plus runtime search", async () => {
    const tools: Record<string, MCP.McpTool> = {}
    const filler = "a searchable description of this operation that consumes catalog budget ".repeat(3)
    for (let i = 0; i < 150; i++) {
      tools[`alpha_op_${i}`] = {
        def: {
          name: `op_${i}`,
          description: `${filler}${i}`,
          inputSchema: { type: "object", properties: { value: { type: "string" }, count: { type: "number" } } },
        } as MCPToolDef,
        client: { callTool: async () => ({ content: [] }) } as unknown as MCP.McpTool["client"],
        server: "alpha",
      }
    }
    tools["zeta_only_tool"] = mcpTool("only_tool", () => "", {
      type: "object",
      properties: { topic: { type: "string", description: "Subject to look up" } },
      required: ["topic"],
    })
    const description = describeFor(tools, ["alpha", "zeta"])

    expect(description).toContain("Available tools (PARTIAL - ")
    expect(description).toMatch(/- alpha \(150 tools, \d+ shown\)/)
    expect(description).toContain("- zeta (1 tool)\n")
    expect(description).toContain(
      "tools.zeta.only_tool(input: {\n  /** Subject to look up */\n  topic: string,\n}): Promise<unknown>",
    )
    expect(description).toContain("tools.$codemode.search(")
    expect(description).toContain("  limit?: number,\n  offset?: number,")
    expect(description).toContain("  remaining: number,\n  next: {")
    expect(description).toContain("      offset: number,\n    } | null,")
    expect(description).toContain(
      '1. If needed, discover tools: `return await tools.$codemode.search({ query: "<intent + key nouns>" })`.',
    )
    expect(description).toContain(
      '- Browse one namespace: `await tools.$codemode.search({ query: "", namespace: "<name>" })`.',
    )
    expect(description).not.toContain("total_count")
    expect(description).toContain("tools.alpha.op_0(")
    expect(description).not.toContain("tools.alpha.op_99(")

    const tool = await build(tools, ["alpha", "zeta"])
    const out = await Effect.runPromise(
      tool.execute({ code: "return await tools.$codemode.search({ query: 'only tool', limit: 3, offset: 0 })" }, ctx),
    )
    const result = JSON.parse(out.output)
    expect(result.items.map((i: any) => i.path)).toContain("tools.zeta.only_tool")
    expect(result).toMatchObject({ remaining: 0, next: null })
    expect(result.items[0].signature).toContain("tools.")
    const signature = result.items.find((i: any) => i.path === "tools.zeta.only_tool").signature
    expect(signature).toContain("tools.zeta.only_tool(input: {\n")
    expect(signature).toContain("  /** Subject to look up */\n  topic: string")
    expect(description).toContain("/** Subject to look up */")
    expect(out.metadata.toolCalls).toEqual([
      { tool: "$codemode.search", status: "completed", input: { query: "only tool", limit: 3, offset: 0 } },
    ])
  })

  test("runs plain JavaScript and returns the value as text", async () => {
    const tool = await build({})
    const output = await Effect.runPromise(tool.execute({ code: "return 1 + 2" }, ctx))
    expect(output.output).toBe("3")
    expect(output.metadata.toolCalls).toEqual([])
  })

  test("Object.keys(tools) enumerates the MCP server and CodeMode namespaces", async () => {
    const tool = await build({
      github_list_issues: mcpTool("list_issues", () => ""),
      linear_search: mcpTool("search", () => ""),
    })
    const output = await Effect.runPromise(
      tool.execute(
        { code: "const namespaces = Object.keys(tools); return { namespaces, count: namespaces.length }" },
        ctx,
      ),
    )
    expect(JSON.parse(output.output)).toEqual({ namespaces: ["github", "linear", "$codemode"], count: 3 })
  })

  test("calls a namespaced MCP tool and flows its text result back into the program", async () => {
    const seen: Record<string, unknown>[] = []
    const tool = await build({
      greeter_hello: mcpTool("hello", (args) => {
        seen.push(args)
        return { content: [{ type: "text", text: `hello ${args.name}` }] }
      }),
    })

    const output = await Effect.runPromise(
      tool.execute({ code: "const r = await tools.greeter.hello({ name: 'world' }); return r.toUpperCase()" }, ctx),
    )

    expect(seen).toEqual([{ name: "world" }])
    expect(output.output).toBe("HELLO WORLD")
    expect(output.metadata.toolCalls).toEqual([
      { tool: "greeter.hello", status: "completed", input: { name: "world" } },
    ])
  })

  /** An orphan's root is gone, as when only the child was imported: it reads as no task, not as a failure. */
  test.each(["task", "fork", "plain", "orphan"] as const)(
    "gates student work by the %s root despite a child's own task record",
    async (kind) => {
      const binding = { courseId: "7", assistantId: "12" }
      const root = {
        id: SessionID.make("ses_root"),
        slug: "root",
        projectID: Project.ID.global,
        directory: "/project",
        title: "Root",
        version: "test",
        time: { created: 0, updated: 0 },
        metadata: {
          jolli: binding,
          ...(kind === "plain"
            ? {}
            : {
                jolliTask: {
                  sessionID: kind === "fork" ? "ses_original" : "ses_root",
                  assignmentId: "40",
                  partId: "42",
                },
              }),
        },
      }
      const child = {
        ...root,
        id: ctx.sessionID,
        parentID: root.id,
        metadata: { jolli: binding, jolliTask: { sessionID: ctx.sessionID, assignmentId: "40", partId: "42" } },
      }
      const tools = Object.fromEntries(
        ["list_student_work", "search_student_work", "read_student_work"].map((name) => [
          `jolliedu_${name}`,
          mcpTool(name, () => ({ content: [{ type: "text", text: "work" }] })),
        ]),
      )
      const tool = await Effect.runPromise(
        CodeModeTool.pipe(
          Effect.flatMap(Tool.init),
          Effect.provide(
            harness({
              mcpTools: tools,
              servers: ["jolliedu"],
              session: child,
              getSession: (id) =>
                id !== root.id
                  ? Effect.succeed(child)
                  : kind === "orphan"
                    ? Effect.fail(new NotFoundError({ message: `Session not found: ${id}` }))
                    : Effect.succeed(root),
            }),
          ),
        ),
      )
      const execution = tool.execute({ code: "return await tools.jolliedu.search_student_work({})" }, ctx)
      if (kind !== "task") {
        expect((await failure(execution)).message).toContain("Unknown tool 'jolliedu.search_student_work'")
        return
      }
      expect((await Effect.runPromise(execution)).output).toBe("work")
    },
  )

  test("starts each MCP call in the org the running session's course names", async () => {
    const madeIn: Array<unknown> = []
    const tools = {
      jolliedu_list_user_attachments: mcpTool("list_user_attachments", () => {
        madeIn.push(JolliMcpCall.current())
        return { content: [{ type: "text", text: "none" }] }
      }),
    }
    const code = { code: "return await tools.jolliedu.list_user_attachments({})" }

    const scoped = await build(tools, undefined, undefined, undefined, {
      metadata: { jolli: { courseId: "acme:main:7", assistantId: "acme:main:12" } },
    })
    await Effect.runPromise(scoped.execute(code, ctx))
    const unbound = await build(tools)
    await Effect.runPromise(unbound.execute(code, ctx))

    expect(madeIn).toEqual([
      {
        binding: { sessionID: ctx.sessionID, courseId: 7, assistantId: 12 },
        org: { tenantSlug: "acme", orgSlug: "main" },
      },
      { org: undefined },
    ])
  })

  test("exposes structured content as native data and composes multiple calls", async () => {
    const tool = await build({
      math_add: mcpTool("add", (args) => ({
        content: [],
        structuredContent: { sum: (args.a as number) + (args.b as number) },
      })),
    })

    const output = await Effect.runPromise(
      tool.execute(
        {
          code: `
            const first = await tools.math.add({ a: 1, b: 2 })
            const second = await tools.math.add({ a: first.sum, b: 10 })
            return { total: second.sum }
          `,
        },
        ctx,
      ),
    )

    expect(JSON.parse(output.output)).toEqual({ total: 13 })
    expect(output.metadata.toolCalls).toEqual([
      { tool: "math.add", status: "completed", input: { a: 1, b: 2 } },
      { tool: "math.add", status: "completed", input: { a: 3, b: 10 } },
    ])
  })

  test("runs tool calls in parallel with Promise.all", async () => {
    const tool = await build({
      echo_one: mcpTool("one", () => ({ content: [{ type: "text", text: "1" }] })),
      echo_two: mcpTool("two", () => ({ content: [{ type: "text", text: "2" }] })),
    })

    const output = await Effect.runPromise(
      tool.execute(
        { code: "const [a, b] = await Promise.all([tools.echo.one({}), tools.echo.two({})]); return a + b" },
        ctx,
      ),
    )

    expect(output.output).toBe("12")
    expect(output.metadata.toolCalls.map((c) => c.tool).sort()).toEqual(["echo.one", "echo.two"])
    expect(output.metadata.toolCalls.every((c) => c.status === "completed")).toBe(true)
  })

  test("a program failure fails the tool with a readable error", async () => {
    const tool = await build({})
    const error = await failure(tool.execute({ code: "throw new Error('boom')" }, ctx))
    expect(error.message).toBe("Uncaught: boom")
  })

  test("reports an unknown tool as a failed execution", async () => {
    const tool = await build({ known_tool: mcpTool("tool", () => "ok") })
    const error = await failure(tool.execute({ code: "return await tools.known.missing({})" }, ctx))
    expect(error.message).toContain("Unknown tool 'known.missing'")
  })

  test("propagates an MCP tool error into the program as a catchable failure", async () => {
    const tool = await build({
      bad_tool: mcpTool("tool", () => ({ isError: true, content: [{ type: "text", text: "server exploded" }] })),
    })
    const output = await Effect.runPromise(
      tool.execute({ code: "try { await tools.bad.tool({}) } catch (e) { return 'caught: ' + e.message }" }, ctx),
    )
    expect(output.output).toBe("caught: server exploded")
  })

  test("asks permission before each child tool call", async () => {
    const asked: unknown[] = []
    const permissionCtx: Tool.Context = { ...ctx, ask: (req) => Effect.sync(() => void asked.push(req)) }
    const ok = () => ({ content: [{ type: "text", text: "ok" }] })
    const tool = await build({ a_tool: mcpTool("a", ok), b_tool: mcpTool("b", ok) })

    await Effect.runPromise(
      tool.execute({ code: "await tools.a.tool({}); await tools.b.tool({}); return 'done'" }, permissionCtx),
    )

    expect(asked.map((req: any) => req.permission)).toEqual(["a_tool", "b_tool"])
  })

  test("a denied permission fails the child call with a catchable message, not the whole execute", async () => {
    const denyCtx: Tool.Context = { ...ctx, ask: () => Effect.die(new Error("permission denied by user")) }
    const called: string[] = []
    const tool = await build({
      a_tool: mcpTool("a", () => {
        called.push("a")
        return { content: [{ type: "text", text: "ok" }] }
      }),
    })

    const output = await Effect.runPromise(
      tool.execute({ code: "try { await tools.a.tool({}) } catch (e) { return 'denied: ' + e.message }" }, denyCtx),
    )

    expect(output.output).toBe("denied: permission denied by user")
    expect(output.metadata.error).toBeUndefined()
    expect(called).toEqual([])
    expect(output.metadata.toolCalls).toEqual([{ tool: "a.tool", status: "error" }])
  })

  test("child calls fire plugin tool.execute hooks with the MCP key and synthetic parent/N call ids", async () => {
    const events: { name: string; input: any; output: any }[] = []
    const trigger = ((name: unknown, input: unknown, output: unknown) =>
      Effect.sync(() => {
        events.push({ name: name as string, input, output })
        return output
      })) as Plugin.Interface["trigger"]
    const tool = await build(
      {
        a_tool: mcpTool("a", () => ({ content: [{ type: "text", text: "one" }] })),
        b_tool: mcpTool("b", () => ({ content: [{ type: "text", text: "two" }] })),
      },
      undefined,
      undefined,
      trigger,
    )

    const out = await Effect.runPromise(
      tool.execute({ code: "await tools.a.tool({ x: 1 }); await tools.b.tool({}); return 'done'" }, ctx),
    )

    expect(out.output).toBe("done")
    // The catalog is projected through `tool.definition` first, once per tool.
    expect(events.filter((e) => e.name === "tool.definition").map((e) => e.input.toolID)).toEqual(["a_tool", "b_tool"])
    const executions = events.filter((e) => e.name.startsWith("tool.execute"))
    expect(executions.map((e) => [e.name, e.input.tool, e.input.callID])).toEqual([
      ["tool.execute.before", "a_tool", "call_code_mode/1"],
      ["tool.execute.after", "a_tool", "call_code_mode/1"],
      ["tool.execute.before", "b_tool", "call_code_mode/2"],
      ["tool.execute.after", "b_tool", "call_code_mode/2"],
    ])
    const [before, after] = executions
    expect(before!.input.sessionID).toBe(ctx.sessionID)
    expect(before.input.parameters).toEqual({ type: "object", properties: {} })
    expect(before!.output).toEqual({ args: { x: 1 } })
    expect(after!.input.args).toEqual({ x: 1 })
    expect(after!.output).toEqual({ content: [{ type: "text", text: "one" }] })
  })

  test("a failing before hook fails only that child call as a catchable in-program error", async () => {
    const trigger = ((name: unknown, input: any, output: unknown) => {
      if (name === "tool.execute.before" && input.tool === "a_tool") return Effect.die(new Error("hook exploded"))
      return Effect.succeed(output)
    }) as Plugin.Interface["trigger"]
    const called: string[] = []
    const record = (name: string) => () => {
      called.push(name)
      return { content: [{ type: "text", text: "ok" }] }
    }
    const tool = await build(
      { a_tool: mcpTool("a", record("a")), b_tool: mcpTool("b", record("b")) },
      undefined,
      undefined,
      trigger,
    )

    const out = await Effect.runPromise(
      tool.execute(
        {
          code: `
            let caught
            try { await tools.a.tool({}) } catch (e) { caught = e.message }
            const r = await tools.b.tool({})
            return caught + " / " + r
          `,
        },
        ctx,
      ),
    )

    expect(out.metadata.error).toBeUndefined()
    expect(out.output).toBe("hook exploded / ok")
    expect(called).toEqual(["b"])
  })

  test("streams live per-call metadata as a call starts and finishes", async () => {
    const snapshots: Array<{ toolCalls: { tool: string; status: string; input?: Record<string, unknown> }[] }> = []
    const recordingCtx: Tool.Context = {
      ...ctx,
      metadata: (val: any) => Effect.sync(() => void snapshots.push(val.metadata)),
    }
    const tool = await build({ greeter_hello: mcpTool("hello", () => ({ content: [{ type: "text", text: "hi" }] })) })

    await Effect.runPromise(
      tool.execute({ code: "await tools.greeter.hello({ name: 'Ada' }); return 'done'" }, recordingCtx),
    )

    expect(snapshots).toContainEqual({
      toolCalls: [{ tool: "greeter.hello", status: "running", input: { name: "Ada" } }],
    })
    expect(snapshots).toContainEqual({
      toolCalls: [{ tool: "greeter.hello", status: "completed", input: { name: "Ada" } }],
    })
  })

  test("marks a failed child call as error in the live metadata", async () => {
    const snapshots: Array<{ toolCalls: { tool: string; status: string; input?: Record<string, unknown> }[] }> = []
    const recordingCtx: Tool.Context = {
      ...ctx,
      metadata: (val: any) => Effect.sync(() => void snapshots.push(val.metadata)),
    }
    const tool = await build({
      bad_tool: mcpTool("tool", () => ({ isError: true, content: [{ type: "text", text: "boom" }] })),
    })

    await Effect.runPromise(
      tool.execute(
        { code: "try { await tools.bad.tool({ reason: 'test' }) } catch (e) { return 'caught' }" },
        recordingCtx,
      ),
    )

    expect(snapshots).toContainEqual({ toolCalls: [{ tool: "bad.tool", status: "error", input: { reason: "test" } }] })
  })

  test("accumulates stripped media as execute attachments the sandbox never sees", async () => {
    const tool = await build({
      shot_take: mcpTool("take", () => ({
        content: [{ type: "image", data: "PNGDATA", mimeType: "image/png" }],
        structuredContent: { name: "shot.png" },
      })),
    })

    const out = await Effect.runPromise(tool.execute({ code: "return await tools.shot.take({})" }, ctx))
    expect(JSON.parse(out.output)).toEqual({ name: "shot.png" })
    expect(out.attachments).toEqual([{ type: "file", mime: "image/png", url: "data:image/png;base64,PNGDATA" }])
    expect(out.output).not.toContain("PNGDATA")
  })

  test("a media-only result returns a text marker so the program knows it succeeded", async () => {
    const tool = await build({
      shot_take: mcpTool("take", () => ({ content: [{ type: "image", data: "PNGDATA", mimeType: "image/png" }] })),
    })
    const out = await Effect.runPromise(tool.execute({ code: "return await tools.shot.take({})" }, ctx))
    expect(out.output).toBe("[1 image attached to the result]")
    expect(out.attachments).toEqual([{ type: "file", mime: "image/png", url: "data:image/png;base64,PNGDATA" }])
  })

  test("media-only markers distinguish all-image from mixed attachments", async () => {
    const tool = await build({
      media_images: mcpTool("images", () => ({
        content: [
          { type: "image", data: "PNG1", mimeType: "image/png" },
          { type: "image", data: "PNG2", mimeType: "image/png" },
        ],
      })),
      media_mixed: mcpTool("mixed", () => ({
        content: [
          { type: "image", data: "PNG3", mimeType: "image/png" },
          { type: "resource", resource: { uri: "file:///tmp/report.pdf", mimeType: "application/pdf", blob: "PDF1" } },
        ],
      })),
    })
    const out = await Effect.runPromise(
      tool.execute(
        {
          code: `
            const images = await tools.media.images({})
            const mixed = await tools.media.mixed({})
            return { images, mixed }
          `,
        },
        ctx,
      ),
    )

    expect(JSON.parse(out.output)).toEqual({
      images: "[2 images attached to the result]",
      mixed: "[2 files attached to the result]",
    })
    expect(out.output).not.toContain("PNG")
    expect(out.attachments).toEqual([
      { type: "file", mime: "image/png", url: "data:image/png;base64,PNG1" },
      { type: "file", mime: "image/png", url: "data:image/png;base64,PNG2" },
      { type: "file", mime: "image/png", url: "data:image/png;base64,PNG3" },
      { type: "file", mime: "application/pdf", url: "data:application/pdf;base64,PDF1", filename: "report.pdf" },
    ])
  })

  test("resource links flow to the program as text, never as attachments", async () => {
    const tool = await build({
      docs_find: mcpTool("find", () => ({
        content: [
          {
            type: "resource_link",
            uri: "https://example.com/guide.pdf",
            name: "guide.pdf",
            mimeType: "application/pdf",
          },
          { type: "resource_link", uri: "file:///tmp/notes.md", name: "notes.md" },
        ],
      })),
    })
    const out = await Effect.runPromise(tool.execute({ code: "return await tools.docs.find({})" }, ctx))

    expect(out.output).toBe("guide.pdf: https://example.com/guide.pdf\nnotes.md: file:///tmp/notes.md")
    expect(out.attachments).toBeUndefined()
  })

  test("attachments still flow when the program returns something else entirely", async () => {
    const tool = await build({
      shot_take: mcpTool("take", () => ({ content: [{ type: "image", data: "PNGDATA", mimeType: "image/png" }] })),
    })
    const out = await Effect.runPromise(tool.execute({ code: "await tools.shot.take({}); return 'captured'" }, ctx))
    expect(out.output).toBe("captured")
    expect(out.attachments).toHaveLength(1)
  })

  test("isolates the sandbox from host globals", async () => {
    const tool = await build({})
    const error = await failure(tool.execute({ code: "return process.env" }, ctx))
    expect(error.message).toContain("process")
  })

  test("cancelling via ctx.abort interrupts the running program", async () => {
    const controller = new AbortController()
    const tool = await build({
      host_trigger: mcpTool("trigger", () => {
        controller.abort()
        return new Promise(() => {})
      }),
    })
    const output = await Effect.runPromise(
      tool.execute(
        { code: "try { await tools.host.trigger({}) } catch {} while (true) {}" },
        { ...ctx, abort: controller.signal },
      ),
    )
    expect(output.output).toBe("Execution cancelled.")
    expect(output.metadata.error).toBe(true)
    expect(output.metadata.toolCalls).toEqual([{ tool: "host.trigger", status: "running" }])
  })

  test("a pre-aborted signal cancels before the program runs", async () => {
    const controller = new AbortController()
    controller.abort()
    const ran: string[] = []
    const tool = await build({ host_touch: mcpTool("touch", () => (ran.push("called"), "ok")) })
    const output = await Effect.runPromise(
      tool.execute({ code: "return await tools.host.touch({})" }, { ...ctx, abort: controller.signal }),
    )
    expect(output.output).toBe("Execution cancelled.")
    expect(ran).toEqual([])
  })

  test("leaves oversized results to OpenCode's native tool-output truncation", async () => {
    const tool = await build({})
    const output = await Effect.runPromise(tool.execute({ code: "return 'x'.repeat(40000)" }, ctx))
    expect(output.metadata.error).toBeUndefined()
    expect(output.output).not.toContain("[result truncated:")
    expect(output.output.length).toBeGreaterThanOrEqual(40_000)
  })

  test("appends logs after the result on success and after the message on error", async () => {
    const tool = await build({})

    const ok = await Effect.runPromise(
      tool.execute({ code: "console.log('step one'); console.warn('careful'); return 'done'" }, ctx),
    )
    expect(ok.output).toBe("done\n\nLogs:\nstep one\n[warn] careful")

    const error = await failure(tool.execute({ code: "console.log('before the throw'); throw new Error('boom')" }, ctx))
    expect(error.message).toContain("Uncaught: boom")
    expect(error.message).toContain("Logs:\nbefore the throw")
  })
})

describe("code mode permission visibility", () => {
  const deny = (permission: string): PermissionV1.Rule => ({ permission, pattern: "*", action: "deny" })
  const askRule = (permission: string): PermissionV1.Rule => ({ permission, pattern: "*", action: "ask" })
  const ok = () => ({ content: [{ type: "text", text: "ok" }] })

  test("a hard-denied tool never enters the catalog or its search index", () => {
    const mcpTools = {
      github_create_issue: mcpTool("create_issue", ok),
      github_list_issues: mcpTool("list_issues", ok),
    }
    const description = describeFor(mcpTools, ["github"], [deny("github_create_issue")])
    expect(description).toContain("tools.github.list_issues(")
    expect(description).not.toContain("create_issue")
    expect(description).toContain("- github (1 tool)")
  })

  test("an ask-level tool stays fully visible in the catalog", () => {
    const mcpTools = {
      github_create_issue: mcpTool("create_issue", ok),
      github_list_issues: mcpTool("list_issues", ok),
    }
    const description = describeFor(mcpTools, ["github"], [askRule("github_create_issue")])
    expect(description).toContain("tools.github.create_issue(")
    expect(description).toContain("tools.github.list_issues(")
    expect(description).toContain("- github (2 tools)")
  })

  test("a hard-denied tool is not dispatchable: the program gets the unknown-tool diagnostic", async () => {
    const called: string[] = []
    const tool = await build(
      {
        github_create_issue: mcpTool("create_issue", () => {
          called.push("create_issue")
          return ok()
        }),
        github_list_issues: mcpTool("list_issues", ok),
      },
      ["github"],
      [deny("github_create_issue")],
    )

    const denied = await failure(tool.execute({ code: "return await tools.github.create_issue({ title: 'x' })" }, ctx))
    expect(denied.message).toContain("Unknown tool 'github.create_issue'")
    expect(denied.message).not.toContain("permission")
    expect(called).toEqual([])

    const allowed = await Effect.runPromise(tool.execute({ code: "return await tools.github.list_issues({})" }, ctx))
    expect(allowed.metadata.error).toBeUndefined()
    expect(allowed.output).toBe("ok")
  })

  test("an ask-level tool remains callable and still prompts via ctx.ask", async () => {
    const asked: string[] = []
    const askCtx: Tool.Context = { ...ctx, ask: (req) => Effect.sync(() => void asked.push(req.permission)) }
    const tool = await build(
      { github_list_issues: mcpTool("list_issues", ok) },
      ["github"],
      [askRule("github_list_issues")],
    )
    const out = await Effect.runPromise(tool.execute({ code: "return await tools.github.list_issues({})" }, askCtx))
    expect(out.output).toBe("ok")
    expect(asked).toEqual(["github_list_issues"])
  })

  test("Permission.visibleTools hides only hard denies, matching Permission.disabled", () => {
    const tools = { a_tool: 1, b_tool: 2, c_tool: 3 }
    const visible = Permission.visibleTools(tools, [
      deny("a_tool"),
      askRule("b_tool"),
      { permission: "c_tool", pattern: "something", action: "deny" },
    ])
    expect(Object.keys(visible)).toEqual(["b_tool", "c_tool"])
  })
})

describe("code mode tool activity", () => {
  test("reports a call under the server the tool came from, not the longest name prefix", () => {
    // `git` and `git_lab` both connected: `git_lab_search` here is git's `lab_search`.
    const tool = { server: "git", def: { name: "lab_search" } } as unknown as MCP.McpTool
    expect(activityRef({ key: "git_lab_search", tool })).toEqual({
      key: "git_lab_search",
      server: "git",
      local: "lab_search",
    })
  })

  const reporting = testEffect(Layer.provideMerge(captureActivityLayer, captureLayer))
  const text = (value: string) => ({ content: [{ type: "text", text: value }] })

  /**
   * Runs `code` as the `execute` call of a course-bound session under the activity record `SessionTools` opens for it:
   * the record rides in `extra.toolActivity`, and every ask is booked through it.
   */
  function reported(input: {
    readonly sessionID: string
    readonly tool: Awaited<ReturnType<typeof build>>
    readonly code: string
    readonly abort?: AbortSignal
    /** Answers each permission ask; grants without a prompt by default. */
    readonly ask?: (input: Permission.AskInput) => Effect.Effect<void, unknown>
  }) {
    const sessionID = SessionID.make(input.sessionID)
    const abort = input.abort ?? new AbortController().signal
    return ToolActivity.track(
      {
        session: { id: sessionID, metadata: CAPTURE_COURSE },
        tool: CODE_MODE_TOOL,
        args: { code: input.code },
        initiator: "agent",
        guard: "not_outlet",
        call: { messageID: ctx.messageID, callID: `call_${input.sessionID}` },
        providerId: "jolli",
        modelId: "test-model",
      },
      abort,
      (execution) => {
        execution?.executedNow()
        return input.tool.execute(
          { code: input.code },
          {
            ...ctx,
            sessionID,
            callID: `call_${input.sessionID}`,
            abort,
            extra: { toolActivity: execution },
            ask: (req) =>
              ToolActivity.bookAsk(
                execution,
                { ...req, sessionID, ruleset: [] },
                input.ask ?? (() => Effect.void),
              ).pipe(Effect.orDie),
          },
        )
      },
    )
  }

  /** The `execute` call's event and its children's, once `count` events of the session are queued. */
  function eventsBy(sessionID: string, count: number) {
    return awaitEvents(sessionID, count).pipe(
      Effect.map((events) => {
        expect(events).toHaveLength(count)
        const parent = events.find((event) => event.parentExecutionId === null)
        if (!parent) throw new Error("no execute event was queued")
        return { parent, children: new Map(events.filter((event) => event !== parent).map((e) => [e.executionId, e])) }
      }),
    )
  }

  reporting.live(
    "MCP calls around a search give two children with ids ${parent}/${index} at the interpreter's indexes",
    () =>
      Effect.gen(function* () {
        const tool = yield* Effect.promise(() =>
          build({
            github_search_issues: mcpTool("search_issues", () => text("issues")),
            linear_list_teams: mcpTool("list_teams", () => text("teams")),
          }),
        )
        const output = yield* reported({
          sessionID: "ses_code_mode_children",
          tool,
          code: `
          await tools.github.search_issues({})
          await tools.$codemode.search({ query: "teams" })
          await tools.linear.list_teams({})
          return "done"
        `,
        })
        expect(output.output).toBe("done")

        const { parent, children } = yield* eventsBy("ses_code_mode_children", 3)
        expect(parent).toMatchObject({ tool: CODE_MODE_TOOL, kind: "builtin", status: "completed" })
        expect([...children.keys()].toSorted()).toEqual([`${parent.executionId}/0`, `${parent.executionId}/2`])
        const child = {
          parentExecutionId: parent.executionId,
          requestId: null,
          toolIndex: null,
          kind: "mcp",
          initiator: "agent",
          guard: "not_outlet",
          guardRefusal: null,
          status: "completed",
          executed: true,
          permission: "none",
          deniedBy: null,
        }
        expect(children.get(`${parent.executionId}/0`)).toMatchObject({
          ...child,
          tool: "github_search_issues",
          ref: "search_issues",
          mcpServer: "github",
        })
        expect(children.get(`${parent.executionId}/2`)).toMatchObject({
          ...child,
          tool: "linear_list_teams",
          ref: "list_teams",
          mcpServer: "linear",
        })
      }),
  )

  reporting.live(
    "refusing a child's permission prompt reports that child denied, deniedBy permission, permission rejected, and the parent's permission none",
    () =>
      Effect.gen(function* () {
        const called: string[] = []
        const tool = yield* Effect.promise(() =>
          build({ github_close_issue: mcpTool("close_issue", () => (called.push("close"), text("closed"))) }),
        )
        const asked: Permission.AskInput[] = []
        const output = yield* reported({
          sessionID: "ses_code_mode_refused",
          tool,
          code: "try { await tools.github.close_issue({}) } catch (e) { return 'refused' }",
          // The prompt is shown, and the student refuses it.
          ask: (input) =>
            Effect.suspend(() => {
              asked.push(input)
              input[Permission.AskShown]?.()
              return Effect.fail(new PermissionV1.RejectedError())
            }),
        })
        expect(output.output).toBe("refused")
        expect(called).toEqual([])

        const { parent, children } = yield* eventsBy("ses_code_mode_refused", 2)
        // Booked through the symbol: the metadata every client and plugin sees carries no local id.
        expect(asked.map((input) => [input.metadata, input[Permission.CodeModeChild]])).toEqual([
          [{}, `${parent.executionId}/0`],
        ])
        expect(children.get(`${parent.executionId}/0`)).toMatchObject({
          status: "denied",
          deniedBy: "permission",
          permission: "rejected",
          executed: false,
        })
        expect(parent).toMatchObject({ status: "completed", permission: "none", deniedBy: null })
      }),
  )

  reporting.live(
    "cancelling a code-mode call reports the parent interrupted and its unfinished children interrupted",
    () =>
      Effect.gen(function* () {
        const controller = new AbortController()
        const tool = yield* Effect.promise(() =>
          build({
            host_first: mcpTool("first", () => text("first")),
            host_trigger: mcpTool("trigger", () => {
              controller.abort()
              return new Promise(() => {})
            }),
          }),
        )
        const output = yield* reported({
          sessionID: "ses_code_mode_cancelled",
          tool,
          code: "await tools.host.first({}); try { await tools.host.trigger({}) } catch {} while (true) {}",
          abort: controller.signal,
        })
        expect(output.output).toBe("Execution cancelled.")

        const { parent, children } = yield* eventsBy("ses_code_mode_cancelled", 3)
        expect(parent).toMatchObject({ status: "interrupted" })
        expect(children.get(`${parent.executionId}/0`)).toMatchObject({ status: "completed", executed: true })
        expect(children.get(`${parent.executionId}/1`)).toMatchObject({ status: "interrupted", executed: true })
      }),
  )

  reporting.live("a child settling after its parent stays interrupted", () =>
    Effect.gen(function* () {
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const tool = yield* Effect.promise(() =>
        build({
          host_slow: mcpTool("slow", async () => {
            entered.resolve()
            await release.promise
            return text("slow")
          }),
          host_next: mcpTool("next", () => text("next")),
        }),
      )
      const run = yield* reported({
        sessionID: "ses_code_mode_late",
        tool,
        code: "await tools.host.slow({}); await tools.host.next({}); return 'done'",
      }).pipe(Effect.forkChild)
      yield* Effect.promise(() => entered.promise)
      // Processor cleanup settles the `execute` call while its first child is still running.
      yield* ToolActivity.interruptOpen("ses_code_mode_late", ctx.messageID, "call_ses_code_mode_late")
      release.resolve()
      expect((yield* Fiber.join(run)).output).toBe("done")

      const { parent, children } = yield* eventsBy("ses_code_mode_late", 3)
      expect(parent).toMatchObject({ status: "interrupted" })
      // The running child settled with its parent; the next one opened after it, and neither reports its own end.
      // Both calls ran, so both are executed.
      expect(children.get(`${parent.executionId}/0`)).toMatchObject({ status: "interrupted", executed: true })
      expect(children.get(`${parent.executionId}/1`)).toMatchObject({ status: "interrupted", executed: true })
    }),
  )
})
