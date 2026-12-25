import { courseBindingOf } from "@opencode-ai/core/jolli/binding"
import { JolliCourseGuardrails } from "@opencode-ai/core/jolli/course-guardrails"
import { Agent } from "@/agent/agent"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Provider } from "@/provider/provider"
import { ProviderTransform } from "@/provider/transform"
import { MCP } from "@/mcp"
import { McpCatalog } from "@/mcp/catalog"
import { Permission } from "@/permission"
import { Tool } from "@/tool/tool"
import { ToolJsonSchema } from "@/tool/json-schema"
import { ToolRegistry } from "@/tool/registry"
import { Truncate } from "@/tool/truncate"

import { Plugin } from "@/plugin"
import type { TaskPromptOps } from "@/tool/task"
import { type Tool as AITool, tool, jsonSchema, asSchema } from "ai"
import { Effect } from "effect"
import { Session } from "./session"
import { SessionProcessor } from "./processor"
import { PartID } from "./schema"
import { EffectBridge } from "@/effect/bridge"
import { ModelV2 } from "@opencode-ai/core/model"
import { isRecord } from "@/util/record"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { courseToolRules, inStoredTaskSession, listMcpTools } from "@/plugin/jolli-mcp-tools"
import {
  HAND_IN_CHAT_PERMISSION,
  HAND_IN_PERMISSIONS,
  SUBMIT_TASK_PERMISSION,
  taskBindingOf,
} from "@opencode-ai/core/jolli/assignment"
import { JolliTaskMode } from "@opencode-ai/core/jolli/task-mode"
import { JolliMcpCall } from "@/mcp/jolli-call"
import { JolliEgressRuleStore } from "@opencode-ai/core/jolli/egress-rule-store"
import type { IndexedToolOptions } from "./llm/tool-call-ordinals"
import { EgressGuard } from "@/jolli/egress-guard"
import { ToolActivity } from "@/jolli/tool-activity"
import { isJolliProviderId } from "@opencode-ai/core/jolli/gateway-config"
import { win32 } from "node:path"

const MCP_RESOURCE_TOOLS = {
  list: "list_mcp_resources",
  listTemplates: "list_mcp_resource_templates",
  read: "read_mcp_resource",
} as const
/**
 * THE HAND-IN PERMISSIONS ARE ALWAYS ASKED, WHATEVER ELSE SAYS.
 *
 * ⚠ LAST, SO NOTHING BEFORE IT CAN ANSWER FOR THE STUDENT. `Permission.evaluate` takes the last rule
 * that matches, so a config that allows every permission, a project's `permission: "allow"`, or a
 * session's own rules would otherwise approve a hand-in nobody saw. "Allow always" still applies on
 * top — it remembers one task, which no later request's lines match (see `taskApprovalKey`).
 */
const HAND_IN_ASKED = [...HAND_IN_PERMISSIONS].map((permission) => ({
  permission,
  pattern: "*",
  action: "ask" as const,
}))

const MAX_MCP_RESOURCE_BLOB_BYTES = 10 * 1024 * 1024
const SUPPORTED_MCP_RESOURCE_ATTACHMENT_MIMES = new Set([
  "application/pdf",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
])

/**
 * Whether a tool that runs commands in `shell` runs them under cmd, which the egress guard reads more strictly. The
 * name is read as Windows reads a path, whatever machine this runs on, as `Shell.name` does on Windows.
 */
export function runsUnderCmd(shell: string | undefined, platform: NodeJS.Platform = process.platform) {
  return platform === "win32" && shell !== undefined && win32.parse(shell).name.toLowerCase() === "cmd"
}

export const resolve = Effect.fn("SessionTools.resolve")(function* (input: {
  agent: Agent.Info
  model: Provider.Model
  session: Session.Info
  processor: Pick<SessionProcessor.Handle, "message" | "updateToolCall" | "completeToolCall">
  bypassAgentCheck: boolean
  messages: SessionV1.WithParts[]
  promptOps: TaskPromptOps
}) {
  const tools: Record<string, AITool> = {}
  // Each MCP tool's key -> the sanitized name of the server offering it, i.e. the key's `<server>_` prefix.
  const mcpToolServers = new Map<string, string>()
  const run = yield* EffectBridge.make()
  const agents = yield* Agent.Service
  const plugin = yield* Plugin.Service
  const permission = yield* Permission.Service
  const registry = yield* ToolRegistry.Service
  const mcp = yield* MCP.Service
  const truncate = yield* Truncate.Service
  const flags = yield* RuntimeFlags.Service
  const sessions = yield* Session.Service
  const egressRules = yield* JolliEgressRuleStore.Service
  // The org this session's course lives in: every MCP call it makes — tools and resources alike —
  // is made there, so a course server answers about this course and not the home org's namesake.
  const mcpCall = JolliMcpCall.forSession(input.session, input.session.id)
  const listing = { ...mcpCall, stepID: input.processor.message.id }
  const { org } = mcpCall
  const turnID = input.messages.findLast((m) => m.info.role === "user")?.info.id
  // Only a Jolli step is checked or admitted, so another provider skips the admission reads.
  const studentAdmission = isJolliProviderId(input.model.providerID)
    ? yield* EgressGuard.admissionsForStep(input.session.id, input.messages)
    : { visible: 0, closureFloor: 0, ancestors: undefined }
  const onEgressAdmitted = () =>
    sessions.admissions.pipe(
      Effect.flatMap((admissions) => admissions.markSeen(input.session.id, studentAdmission.visible)),
      Effect.catchCause(() => Effect.void),
    )

  /**
   * ⚠ JUDGED AFTER EVERY PLUGIN REWROTE THE ARGUMENTS, ON THE OBJECT THE TOOL IS ABOUT TO RUN WITH, and before
   * the tool asks for any permission. A refusal is a plain error: the model reads its message, marker first,
   * as the call's result, and the loop carries on.
   */
  const guardEgress = Effect.fnUntraced(function* (
    tool: string,
    args: unknown,
    sessionID: string,
    options: IndexedToolOptions,
    execution: ToolActivity.Execution | undefined,
    shell: string | undefined,
  ) {
    // Before the check, so a check that fails, dies or is interrupted leaves the call's guard `incomplete`.
    execution?.guardStarted()
    const verdict = yield* EgressGuard.check({
      sessionID,
      assistantMessageID: input.processor.message.id,
      studentAdmission,
      tool,
      args,
      // The ordinal the context hands the tool as `codingToolIndex`, counted as the gateway counts it.
      toolIndex: options.codingToolIndex,
      messages: input.messages,
      org,
      providerID: input.model.providerID,
      // The shell the tool itself runs commands in, never one read again here: cmd is read more strictly.
      cmd: runsUnderCmd(shell),
    }).pipe(
      Effect.provideService(JolliEgressRuleStore.Service, egressRules),
      Effect.provideService(Session.Service, sessions),
    )
    // Recorded before a refusal dies, so the record says who refused the call.
    execution?.guardResult(verdict)
    if (verdict.guard === "refused") return yield* Effect.die(new Error(verdict.refuse))
    return verdict
  })

  /** What a model's call of `tool` opens its activity record with. */
  const callOf = (
    tool: string,
    args: unknown,
    options: IndexedToolOptions,
    mcpServer?: string,
  ): ToolActivity.OpenInput => ({
    session: input.session,
    tool,
    args,
    ...(mcpServer === undefined ? {} : { mcpServer }),
    initiator: "agent",
    guard: "not_outlet",
    call: { messageID: input.processor.message.id, callID: options.toolCallId },
    toolIndex: options.codingToolIndex,
    providerId: input.processor.message.providerID,
    modelId: input.processor.message.modelID,
  })

  /**
   * A tool the caller registers after this resolve — `StructuredOutput` — wrapped in the same activity record every
   * other call gets. A structured-output turn can end with that call alone, and it is still a call the student's
   * session made.
   */
  const tracked = (name: string, item: AITool): AITool => {
    const execute = item.execute
    if (!execute) return item
    return {
      ...item,
      execute: (args: unknown, options: IndexedToolOptions) =>
        run.promise(
          ToolActivity.track(callOf(name, args, options), options.abortSignal, (execution) =>
            Effect.suspend(() => {
              execution?.executedNow()
              return Effect.promise(async () => execute(args, options))
            }),
          ),
        ),
    } as AITool
  }

  /**
   * `execution` is the call's activity record, if one is open: its permission prompts are booked on it, and it rides
   * in `extra.toolActivity` for code mode to open its children under.
   */
  const context = (
    args: Record<string, unknown>,
    options: IndexedToolOptions,
    execution?: ToolActivity.Execution,
  ): Tool.Context => ({
    sessionID: input.session.id,
    abort: options.abortSignal!,
    messageID: input.processor.message.id,
    callID: options.toolCallId,
    extra: {
      model: input.model,
      bypassAgentCheck: input.bypassAgentCheck,
      promptOps: input.promptOps,
      codingToolIndex: options.codingToolIndex,
      toolActivity: execution,
    },
    agent: input.agent.name,
    messages: input.messages,
    metadata: (val) =>
      input.processor.updateToolCall(options.toolCallId, (match) => {
        if (!["running", "pending"].includes(match.state.status)) return match
        return {
          ...match,
          state: {
            title: val.title,
            metadata: val.metadata,
            status: "running",
            input: args,
            time: match.state.status === "running" ? match.state.time : { start: Date.now() },
          },
        }
      }),
    ask: (req) =>
      ToolActivity.bookAsk(
        execution,
        {
          ...req,
          sessionID: input.session.id,
          tool: { messageID: input.processor.message.id, callID: options.toolCallId },
          [Permission.AskStopped]: options.abortSignal,
          ruleset: Effect.map(agents.rules(input.agent), (rules) =>
            Permission.merge(rules, input.session.permission ?? [], HAND_IN_ASKED),
          ),
        },
        permission.ask,
      ).pipe(Effect.orDie),
  })

  // A session with no course binding is not offered the course tools at all: every call would be
  // refused for the missing binding. The rules reach the code-mode catalog through the ruleset it
  // already filters by; the ordinary MCP tools below skip the same names.
  //
  // ⚠ COMPUTED BEFORE THE CODE-MODE RETURN BELOW, AND NEEDED THERE TOO. `registry.tools` filters the
  // catalog the code-mode tool describes to the model by these rules (`describeCodeMode`); the code-mode
  // tool derives them again when a script runs, for the tools that script may call.
  const binding = courseBindingOf(input.session)
  const includeAssignments = binding ? yield* JolliCourseGuardrails.assignmentsIncluded(binding) : false
  const taskSession = binding ? yield* inStoredTaskSession(sessions, input.session) : false
  const withheldCourseTools = courseToolRules(input.session, includeAssignments, taskSession)
  const withheld = new Set(withheldCourseTools.map((rule) => rule.permission))
  /**
   * ⚠ THE HAND-IN TOOLS EXIST ONLY IN A TASK'S OWN SESSION. A plain chat, a fork and a child session —
   * a subagent the task's session started — have no task the gateway bound to them, so every call
   * would be refused; offered there, the model would try.
   */
  const task = taskBindingOf(input.session)
  const handsIn = task !== undefined
  const mode = task && binding ? yield* JolliTaskMode.read(binding, task) : undefined

  for (const item of yield* registry.tools({
    modelID: ModelV2.ID.make(input.model.api.id),
    providerID: input.model.providerID,
    agent: input.agent,
    permission: [...(input.session.permission ?? []), ...withheldCourseTools],
    sessionID: input.session.id,
    mcpCall: listing,
    turnID,
  })) {
    if (HAND_IN_PERMISSIONS.has(item.id) && !handsIn) continue
    // A participation task is submitted by its first message: it has no chat to hand in and nothing to submit.
    if ((item.id === SUBMIT_TASK_PERMISSION || item.id === HAND_IN_CHAT_PERMISSION) && mode?.explicit === false)
      continue
    // One that takes a single chat is handed in by submitting it. The gateway says so too, unless it is an older one.
    if (item.id === HAND_IN_CHAT_PERMISSION && mode?.several === false) continue
    const schema = ProviderTransform.schema(input.model, ToolJsonSchema.fromTool(item))
    tools[item.id] = tool({
      description: item.description,
      inputSchema: jsonSchema(schema),
      execute(args, options) {
        return run.promise(
          ToolActivity.track(callOf(item.id, args, options), options.abortSignal, (execution) =>
            Effect.gen(function* () {
              const ctx = context(args, options, execution)
              yield* plugin.trigger(
                "tool.execute.before",
                { tool: item.id, sessionID: ctx.sessionID, callID: ctx.callID },
                { args },
              )
              yield* guardEgress(item.id, args, ctx.sessionID, options, execution, item.shell)
              execution?.executedNow()
              const result = yield* item.execute(args, ctx)
              const output = {
                ...result,
                attachments: result.attachments?.map((attachment) => ({
                  ...attachment,
                  id: PartID.ascending(),
                  sessionID: ctx.sessionID,
                  messageID: input.processor.message.id,
                })),
              }
              yield* plugin.trigger(
                "tool.execute.after",
                { tool: item.id, sessionID: ctx.sessionID, callID: ctx.callID, args },
                output,
              )
              if (options.abortSignal?.aborted) {
                yield* input.processor.completeToolCall(options.toolCallId, output)
              }
              return output
            }),
          ),
        )
      },
    })
  }

  const hasMcpResourceServer = Object.values(yield* mcp.clients()).some(
    (client) => !!client.getServerCapabilities()?.resources,
  )
  if (hasMcpResourceServer) {
    tools[MCP_RESOURCE_TOOLS.list] = tool({
      description:
        "Lists resources provided by connected MCP servers. Resources provide context such as files, database schemas, or application-specific information.",
      inputSchema: jsonSchema(
        ProviderTransform.schema(input.model, {
          type: "object",
          properties: {
            server: {
              type: "string",
              description: "Optional MCP server name. When omitted, lists resources from every connected server.",
            },
          },
          additionalProperties: false,
        }),
      ),
      execute(args, opts) {
        return run.promise(
          ToolActivity.track(callOf(MCP_RESOURCE_TOOLS.list, args, opts), opts.abortSignal, (execution) =>
            Effect.gen(function* () {
              const parsed = parseListMcpResourcesArgs(args)
              const ctx = context(toRecord(args), opts, execution)
              const clients = yield* mcp.clients()
              const resourceServers = Object.entries(clients)
                .filter((entry) => !!entry[1].getServerCapabilities()?.resources)
                .map((entry) => entry[0])
                .sort((a, b) => a.localeCompare(b))
              if (parsed.server && !resourceServers.includes(parsed.server)) {
                throw new Error(
                  resourceServers.length === 0
                    ? `MCP server "${parsed.server}" does not support resources`
                    : `MCP server "${parsed.server}" does not support resources. Available resource servers: ${resourceServers.join(", ")}`,
                )
              }
              const permissionPatterns = parsed.server
                ? [`mcp:${parsed.server}:*`]
                : resourceServers.map((server) => `mcp:${server}:*`)
              yield* plugin.trigger(
                "tool.execute.before",
                { tool: MCP_RESOURCE_TOOLS.list, sessionID: ctx.sessionID, callID: opts.toolCallId },
                { args },
              )
              yield* ctx.ask({
                permission: "read",
                metadata: parsed.server ? { server: parsed.server } : {},
                patterns: permissionPatterns,
                always: permissionPatterns,
              })
              // After the read prompt, as an MCP tool's call: a refused prompt ran nothing.
              execution?.executedNow()

              const resources = Object.values(yield* mcp.resources(parsed.server, mcpCall))
              const filtered = resources
                .filter((resource) => !parsed.server || resource.client === parsed.server)
                .toSorted((a, b) =>
                  (a.client + "\u0000" + a.name + "\u0000" + a.uri).localeCompare(
                    b.client + "\u0000" + b.name + "\u0000" + b.uri,
                  ),
                )
              const content = JSON.stringify({ resources: filtered.map(formatMcpResource) }, null, 2)
              const truncated = yield* truncate.output(content, {}, input.agent)
              const output = {
                title: parsed.server ? `MCP resources: ${parsed.server}` : "MCP resources",
                metadata: {
                  count: filtered.length,
                  servers: resourceServers,
                  ...(parsed.server ? { server: parsed.server } : {}),
                  truncated: truncated.truncated,
                  ...(truncated.truncated && { outputPath: truncated.outputPath }),
                },
                output: truncated.content,
              }
              yield* plugin.trigger(
                "tool.execute.after",
                { tool: MCP_RESOURCE_TOOLS.list, sessionID: ctx.sessionID, callID: opts.toolCallId, args },
                output,
              )
              if (opts.abortSignal?.aborted) {
                yield* input.processor.completeToolCall(opts.toolCallId, output)
              }
              return output
            }),
          ),
        )
      },
    })

    tools[MCP_RESOURCE_TOOLS.listTemplates] = tool({
      description:
        "Lists resource templates provided by connected MCP servers. Resource templates are parameterized resources that can be read after filling in their URI template.",
      inputSchema: jsonSchema(
        ProviderTransform.schema(input.model, {
          type: "object",
          properties: {
            server: {
              type: "string",
              description:
                "Optional MCP server name. When omitted, lists resource templates from every connected server.",
            },
          },
          additionalProperties: false,
        }),
      ),
      execute(args, opts) {
        return run.promise(
          ToolActivity.track(callOf(MCP_RESOURCE_TOOLS.listTemplates, args, opts), opts.abortSignal, (execution) =>
            Effect.gen(function* () {
              const parsed = parseListMcpResourcesArgs(args)
              const ctx = context(toRecord(args), opts, execution)
              const clients = yield* mcp.clients()
              const resourceServers = Object.entries(clients)
                .filter((entry) => !!entry[1].getServerCapabilities()?.resources)
                .map((entry) => entry[0])
                .sort((a, b) => a.localeCompare(b))
              if (parsed.server && !resourceServers.includes(parsed.server)) {
                throw new Error(
                  resourceServers.length === 0
                    ? `MCP server "${parsed.server}" does not support resources`
                    : `MCP server "${parsed.server}" does not support resources. Available resource servers: ${resourceServers.join(", ")}`,
                )
              }
              const permissionPatterns = parsed.server
                ? [`mcp:${parsed.server}:*`]
                : resourceServers.map((server) => `mcp:${server}:*`)
              yield* plugin.trigger(
                "tool.execute.before",
                { tool: MCP_RESOURCE_TOOLS.listTemplates, sessionID: ctx.sessionID, callID: opts.toolCallId },
                { args },
              )
              yield* ctx.ask({
                permission: "read",
                metadata: parsed.server ? { server: parsed.server } : {},
                patterns: permissionPatterns,
                always: permissionPatterns,
              })
              execution?.executedNow()

              const templates = Object.values(yield* mcp.resourceTemplates(parsed.server, mcpCall))
              const filtered = templates
                .filter((template) => !parsed.server || template.client === parsed.server)
                .toSorted((a, b) =>
                  (a.client + "\u0000" + a.name + "\u0000" + a.uriTemplate).localeCompare(
                    b.client + "\u0000" + b.name + "\u0000" + b.uriTemplate,
                  ),
                )
              const content = JSON.stringify({ resourceTemplates: filtered.map(formatMcpResourceTemplate) }, null, 2)
              const truncated = yield* truncate.output(content, {}, input.agent)
              const output = {
                title: parsed.server ? `MCP resource templates: ${parsed.server}` : "MCP resource templates",
                metadata: {
                  count: filtered.length,
                  servers: resourceServers,
                  ...(parsed.server ? { server: parsed.server } : {}),
                  truncated: truncated.truncated,
                  ...(truncated.truncated && { outputPath: truncated.outputPath }),
                },
                output: truncated.content,
              }
              yield* plugin.trigger(
                "tool.execute.after",
                { tool: MCP_RESOURCE_TOOLS.listTemplates, sessionID: ctx.sessionID, callID: opts.toolCallId, args },
                output,
              )
              if (opts.abortSignal?.aborted) {
                yield* input.processor.completeToolCall(opts.toolCallId, output)
              }
              return output
            }),
          ),
        )
      },
    })

    tools[MCP_RESOURCE_TOOLS.read] = tool({
      description:
        "Read a specific resource from an MCP server using the server name and resource URI. The URI is an MCP identifier and does not need to be a file URL.",
      inputSchema: jsonSchema(
        ProviderTransform.schema(input.model, {
          type: "object",
          properties: {
            server: {
              type: "string",
              description: "MCP server name exactly as returned by list_mcp_resources.",
            },
            uri: {
              type: "string",
              description: "Resource URI to read. Use the exact URI string returned by list_mcp_resources.",
            },
          },
          required: ["server", "uri"],
          additionalProperties: false,
        }),
      ),
      execute(args, opts) {
        return run.promise(
          ToolActivity.track(callOf(MCP_RESOURCE_TOOLS.read, args, opts), opts.abortSignal, (execution) =>
            Effect.gen(function* () {
              const parsed = parseReadMcpResourceArgs(args)
              const ctx = context(toRecord(args), opts, execution)
              const clients = yield* mcp.clients()
              const client = clients[parsed.server]
              if (!client) {
                throw new Error(`MCP server "${parsed.server}" is not connected`)
              }
              if (!client.getServerCapabilities()?.resources) {
                throw new Error(`MCP server "${parsed.server}" does not support resources`)
              }
              yield* plugin.trigger(
                "tool.execute.before",
                { tool: MCP_RESOURCE_TOOLS.read, sessionID: ctx.sessionID, callID: opts.toolCallId },
                { args },
              )
              yield* ctx.ask({
                permission: "read",
                metadata: { server: parsed.server, uri: parsed.uri },
                patterns: [`mcp:${parsed.server}:${parsed.uri}`],
                always: [`mcp:${parsed.server}:*`],
              })
              execution?.executedNow()

              const content = yield* mcp.readResource(parsed.server, parsed.uri, mcpCall)
              if (!content) throw new Error(`Failed to read MCP resource: ${parsed.server}/${parsed.uri}`)

              const formatted = formatMcpResourceContent(parsed.server, parsed.uri, content)
              const truncated = yield* truncate.output(formatted.text, {}, input.agent)
              const output = {
                title: `MCP resource: ${parsed.uri}`,
                metadata: {
                  server: parsed.server,
                  uri: parsed.uri,
                  contents: formatted.contents,
                  attachments: formatted.attachments.length,
                  truncated: truncated.truncated,
                  ...(truncated.truncated && { outputPath: truncated.outputPath }),
                },
                output: truncated.content,
                attachments: formatted.attachments.map((attachment) => ({
                  ...attachment,
                  id: PartID.ascending(),
                  sessionID: ctx.sessionID,
                  messageID: input.processor.message.id,
                })),
              }
              yield* plugin.trigger(
                "tool.execute.after",
                { tool: MCP_RESOURCE_TOOLS.read, sessionID: ctx.sessionID, callID: opts.toolCallId, args },
                output,
              )
              if (opts.abortSignal?.aborted) {
                yield* input.processor.completeToolCall(opts.toolCallId, output)
              }
              return output
            }),
          ),
        )
      },
    })
  }

  // Bound code mode already read this step's course list when describing the catalog.
  // Unbound sessions still check whether the shared manifest needs a background refresh.
  if (flags.experimentalCodeMode && mcpCall.binding) return { tools, mcpToolServers, onEgressAdmitted, tracked }
  const mcpTools = yield* listMcpTools(mcp, withheld, listing)
  if (flags.experimentalCodeMode) return { tools, mcpToolServers, onEgressAdmitted, tracked }

  const visible = Permission.visibleTools(
    mcpTools,
    Permission.merge(input.agent.permission, input.session.permission ?? [], withheldCourseTools),
  )
  for (const [key, entry] of Object.entries(visible)) {
    const item = McpCatalog.convertTool(entry.def, entry.client, entry.timeout)
    const execute = item.execute
    if (!execute) continue

    const schema = yield* Effect.promise(() => Promise.resolve(asSchema(item.inputSchema).jsonSchema))
    const definition = {
      description: item.description ?? "",
      parameters: structuredClone({ ...schema, properties: schema.properties ?? {} }),
    }
    yield* plugin.trigger(
      "tool.definition",
      { toolID: key, sessionID: input.session.id, stepID: listing.stepID, ...(turnID === undefined ? {} : { turnID }) },
      definition,
    )
    item.description = definition.description
    const transformed = ProviderTransform.schema(input.model, definition.parameters)
    item.inputSchema = jsonSchema(transformed)
    const server = McpCatalog.sanitize(entry.server)
    item.execute = (args, opts) =>
      run.promise(
        ToolActivity.track(callOf(key, args, opts, server), opts.abortSignal, (execution) =>
          Effect.gen(function* () {
            const ctx = context(args, opts, execution)
            yield* plugin.trigger(
              "tool.execute.before",
              { tool: key, sessionID: ctx.sessionID, callID: opts.toolCallId, parameters: entry.def.inputSchema },
              { args },
            )
            // Only bash, webfetch and websearch are supported outlet kinds; MCP calls pass through here.
            yield* guardEgress(key, args, ctx.sessionID, opts, execution, undefined)
            const result: Awaited<ReturnType<NonNullable<typeof execute>>> = yield* Effect.gen(function* () {
              yield* ctx.ask({ permission: key, metadata: {}, patterns: ["*"], always: ["*"] })
              if (entry.check) yield* entry.check
              execution?.executedNow()
              return yield* Effect.promise(() => JolliMcpCall.run(mcpCall, () => execute(args, opts)))
            }).pipe(
              Effect.withSpan("Tool.execute", {
                attributes: {
                  "tool.name": key,
                  "tool.call_id": opts.toolCallId,
                  "session.id": ctx.sessionID,
                  "message.id": input.processor.message.id,
                },
              }),
            )
            yield* plugin.trigger(
              "tool.execute.after",
              { tool: key, sessionID: ctx.sessionID, callID: opts.toolCallId, args },
              result,
            )

            const textParts: string[] = []
            const attachments: Omit<SessionV1.FilePart, "id" | "sessionID" | "messageID">[] = []
            for (const contentItem of result.content) {
              if (contentItem.type === "text") textParts.push(contentItem.text)
              else if (contentItem.type === "image") {
                attachments.push({
                  type: "file",
                  mime: contentItem.mimeType,
                  url: `data:${contentItem.mimeType};base64,${contentItem.data}`,
                })
              } else if (contentItem.type === "resource") {
                const { resource } = contentItem
                if (resource.text) textParts.push(resource.text)
                if (resource.blob) {
                  const mime = resource.mimeType ?? "application/octet-stream"
                  const size = base64Size(resource.blob)
                  if (!SUPPORTED_MCP_RESOURCE_ATTACHMENT_MIMES.has(mime)) {
                    textParts.push(
                      `[Binary MCP resource omitted: ${resource.uri} (${mime}, ${formatBytes(size)}) is not a supported attachment type]`,
                    )
                    continue
                  }
                  if (size > MAX_MCP_RESOURCE_BLOB_BYTES) {
                    textParts.push(
                      `[Binary MCP resource omitted: ${resource.uri} (${mime}, ${formatBytes(size)}) exceeds ${formatBytes(MAX_MCP_RESOURCE_BLOB_BYTES)}]`,
                    )
                    continue
                  }
                  attachments.push({
                    type: "file",
                    mime,
                    url: `data:${mime};base64,${resource.blob}`,
                    filename: resource.uri,
                  })
                }
              }
            }

            const truncated = yield* truncate.output(textParts.join("\n\n"), {}, input.agent)
            const metadata = {
              ...result.metadata,
              truncated: truncated.truncated,
              ...(truncated.truncated && { outputPath: truncated.outputPath }),
            }

            const output = {
              title: "",
              metadata,
              output: truncated.content,
              attachments: attachments.map((attachment) => ({
                ...attachment,
                id: PartID.ascending(),
                sessionID: ctx.sessionID,
                messageID: input.processor.message.id,
              })),
              content: result.content,
            }
            if (opts.abortSignal?.aborted) {
              yield* input.processor.completeToolCall(opts.toolCallId, output)
            }
            return output
          }),
        ),
      )
    tools[key] = item
    mcpToolServers.set(key, server)
  }

  return { tools, mcpToolServers, onEgressAdmitted, tracked }
})

function toRecord(value: unknown) {
  if (isRecord(value)) return value
  return {}
}

function parseListMcpResourcesArgs(value: unknown) {
  const args = toRecord(value)
  return { server: optionalString(args, "server") }
}

function parseReadMcpResourceArgs(value: unknown) {
  const args = toRecord(value)
  return { server: requiredString(args, "server"), uri: requiredString(args, "uri") }
}

function optionalString(args: Record<string, unknown>, key: string) {
  const value = args[key]
  if (value === undefined || value === null || value === "") return undefined
  if (typeof value !== "string") throw new Error(`${key} must be a string`)
  return value
}

function requiredString(args: Record<string, unknown>, key: string) {
  const value = optionalString(args, key)
  if (value) return value
  throw new Error(`${key} is required`)
}

function formatMcpResource(resource: MCP.Resource) {
  const result = Object.fromEntries(Object.entries(resource).filter((entry) => entry[0] !== "client"))
  return { ...result, server: resource.client }
}

function formatMcpResourceTemplate(template: Record<string, unknown> & { client: string }) {
  const result = Object.fromEntries(Object.entries(template).filter((entry) => entry[0] !== "client"))
  return { ...result, server: template.client }
}

function formatMcpResourceContent(server: string, uri: string, content: { contents: unknown }) {
  const items = (Array.isArray(content.contents) ? content.contents : [content.contents]).filter(isRecord)
  const text: string[] = []
  const attachments: Omit<SessionV1.FilePart, "id" | "sessionID" | "messageID">[] = []

  for (const item of items) {
    const itemUri = typeof item.uri === "string" ? item.uri : uri
    const mime = typeof item.mimeType === "string" ? item.mimeType : "application/octet-stream"
    if (typeof item.text === "string") {
      text.push(`Resource: ${itemUri}\nMIME: ${mime}\n${item.text}`)
      continue
    }
    if (typeof item.blob === "string") {
      const size = base64Size(item.blob)
      if (!SUPPORTED_MCP_RESOURCE_ATTACHMENT_MIMES.has(mime)) {
        text.push(
          `[Binary MCP resource omitted: ${itemUri} (${mime}, ${formatBytes(size)}) is not a supported attachment type]`,
        )
        continue
      }
      if (size > MAX_MCP_RESOURCE_BLOB_BYTES) {
        text.push(
          `[Binary MCP resource omitted: ${itemUri} (${mime}, ${formatBytes(size)}) exceeds ${formatBytes(MAX_MCP_RESOURCE_BLOB_BYTES)}]`,
        )
        continue
      }
      text.push(`[Binary MCP resource attached: ${itemUri} (${mime})]`)
      attachments.push({
        type: "file",
        mime,
        url: `data:${mime};base64,${item.blob}`,
        filename: itemUri,
      })
      continue
    }
    text.push(`[MCP resource content without text or blob: ${itemUri}]`)
  }

  return {
    contents: items.length,
    attachments,
    text: text.join("\n\n") || `MCP resource ${uri} from ${server} returned no contents.`,
  }
}

function base64Size(value: string) {
  const trimmed = value.replace(/\s/g, "")
  const padding = trimmed.endsWith("==") ? 2 : trimmed.endsWith("=") ? 1 : 0
  return Math.max(0, Math.floor((trimmed.length * 3) / 4) - padding)
}

function formatBytes(value: number) {
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${Math.ceil(value / 1024)} KB`
  return `${Math.ceil(value / (1024 * 1024))} MB`
}

export * as SessionTools from "./tools"
