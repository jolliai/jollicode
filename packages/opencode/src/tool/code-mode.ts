import { courseBindingOf } from "@opencode-ai/core/jolli/binding"
import { JolliSession } from "@opencode-ai/core/jolli/session"
import { JolliCourseGuardrails } from "@opencode-ai/core/jolli/course-guardrails"
import { Config } from "@/config/config"
import { JolliMcpCall, type McpCall } from "@/mcp/jolli-call"
import { courseToolRules, inStoredTaskSession, listMcpTools } from "@/plugin/jolli-mcp-tools"
import * as Tool from "./tool"
import { CallToolResultSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import { Cause, Clock, Effect, Option, Schema } from "effect"
import { ToolActivity } from "@/jolli/tool-activity"
import { CodeMode, Tool as SandboxTool, toolError } from "@opencode-ai/codemode"
import { MCP } from "@/mcp"
import { McpCatalog } from "@/mcp/catalog"
import { Agent } from "@/agent/agent"
import { Session } from "@/session/session"
import { Permission } from "@/permission"
import { Plugin } from "@/plugin"

export const CODE_MODE_TOOL = "execute"

const DESCRIPTION = "Run a confined orchestration script with access to connected MCP tools."

export const Parameters = Schema.Struct({
  code: Schema.String.annotate({
    description: "Script body executed by the confined interpreter.",
  }),
})

type CallEntry = { tool: string; status: "running" | "completed" | "error"; input?: Record<string, unknown> }

type Metadata = {
  toolCalls: CallEntry[]
  error?: boolean
}

type Attachment = NonNullable<Tool.ExecuteResult["attachments"]>[number]

type CatalogEntry = {
  path: string
  key: string
  server: string
  local: string
  tool: MCP.McpTool
}

/** The activity report's names for a catalog entry's call: its own server's, and the tool's name under it. */
export function activityRef(entry: Pick<CatalogEntry, "key" | "tool">) {
  const server = McpCatalog.sanitize(entry.tool.server)
  return { key: entry.key, server, local: McpCatalog.sanitize(entry.tool.def.name) }
}

function groupByServer(mcpTools: Record<string, MCP.McpTool>, servers: readonly string[]): Map<string, CatalogEntry[]> {
  const byLongest = [...servers].sort((a, b) => b.length - a.length)
  const groups = new Map<string, CatalogEntry[]>()
  for (const key of Object.keys(mcpTools).sort((a, b) => a.localeCompare(b))) {
    const server =
      byLongest.find((name) => key.startsWith(name + "_")) ?? (key.includes("_") ? key.slice(0, key.indexOf("_")) : key)
    const local = server && key.startsWith(server + "_") ? key.slice(server.length + 1) : key
    const entry: CatalogEntry = {
      path: `${server}.${local}`,
      key,
      server,
      local,
      tool: mcpTools[key]!,
    }
    groups.set(server, [...(groups.get(server) ?? []), entry])
  }
  return groups
}

export function describeCatalog(
  mcpTools: Record<string, MCP.McpTool>,
  servers: readonly string[],
  definitions?: ReadonlyMap<string, ToolDefinition>,
): string {
  return CodeMode.make({
    tools: toolTree(
      [...groupByServer(mcpTools, servers).values()].flat(),
      () => () => Effect.fail(toolError("Tool preview is not executable.")),
      definitions,
    ),
  }).instructions()
}

type ToolDefinition = { description: string; parameters: unknown }

/**
 * Each MCP tool's definition after the `tool.definition` hook — the projection the ordinary MCP
 * catalog applies — so a plugin that reshapes a tool reshapes it in code mode too.
 *
 * ⚠ THE HOOK GETS A COPY OF THE SCHEMA. `def` is the MCP layer's shared cached definition, so a
 * plugin editing the parameters in place would otherwise rewrite the cache, and every later turn
 * would project an already-projected schema.
 */
export const defineTools = Effect.fn("CodeMode.defineTools")(function* (
  plugin: Plugin.Interface,
  mcpTools: Record<string, MCP.McpTool>,
  /**
   * The session the definitions are for: a hook may describe a tool for the session's asker. Not optional, so a
   * catalog that leaves it out says so: without it, such a tool is described to the model as no session sees it.
   */
  sessionID: string | undefined,
  turnID?: string,
  stepID?: string,
) {
  const defined = yield* Effect.forEach(Object.entries(mcpTools), ([key, tool]) =>
    plugin
      .trigger(
        "tool.definition",
        {
          toolID: key,
          ...(sessionID === undefined ? {} : { sessionID }),
          ...(turnID === undefined ? {} : { turnID }),
          ...(stepID === undefined ? {} : { stepID }),
        },
        { description: tool.def.description ?? "", parameters: structuredClone(tool.def.inputSchema) as unknown },
      )
      .pipe(Effect.map((definition): [string, ToolDefinition] => [key, definition])),
  )
  return new Map(defined)
})

const lastSegment = (uri: string) => {
  const trimmed = uri.split(/[?#]/, 1)[0]!.replace(/\/+$/, "")
  const segment = trimmed.slice(trimmed.lastIndexOf("/") + 1)
  return segment.length > 0 ? segment : undefined
}

const dataUrl = (mime: string, base64: string) => `data:${mime};base64,${base64}`

function projectMcpResult(result: CallToolResult, collect: (attachment: Attachment) => void): unknown {
  const text: string[] = []
  let files = 0
  let images = 0
  const push = (attachment: Attachment) => {
    files += 1
    if (attachment.mime.startsWith("image/")) images += 1
    collect(attachment)
  }
  for (const block of result.content) {
    switch (block.type) {
      case "text":
        text.push(block.text)
        break
      case "image":
      case "audio":
        push({ type: "file", mime: block.mimeType, url: dataUrl(block.mimeType, block.data) })
        break
      case "resource": {
        if ("text" in block.resource) {
          text.push(block.resource.text)
          break
        }
        const mime = block.resource.mimeType ?? "application/octet-stream"
        push({ type: "file", mime, url: dataUrl(mime, block.resource.blob), filename: lastSegment(block.resource.uri) })
        break
      }
      case "resource_link":
        // A link is a reference, not fetchable media; hand it to the program instead of the attachment channel.
        text.push(`${block.name}: ${block.uri}`)
        break
    }
  }

  if (result.structuredContent !== undefined && result.structuredContent !== null) return result.structuredContent
  if (text.length > 0) return text.join("\n")
  if (files > 0) {
    const noun = files === images ? "image" : "file"
    return `[${files} ${noun}${files === 1 ? "" : "s"} attached to the result]`
  }
  return null
}

type Run = (input: unknown, call: { readonly index: number }) => Effect.Effect<unknown, unknown>

function toolTree(
  catalog: readonly CatalogEntry[],
  run: (entry: CatalogEntry) => Run,
  definitions?: ReadonlyMap<string, ToolDefinition>,
) {
  const tree: Record<string, Record<string, SandboxTool.Definition>> = {}
  for (const entry of catalog) {
    const namespace = (tree[entry.server] ??= {})
    const definition = definitions?.get(entry.key)
    namespace[entry.local] = SandboxTool.make({
      description: definition?.description ?? entry.tool.def.description ?? "",
      input: (definition?.parameters ?? entry.tool.def.inputSchema) as SandboxTool.JsonSchema,
      output: entry.tool.def.outputSchema as SandboxTool.JsonSchema | undefined,
      run: run(entry),
    })
  }
  return tree
}

const invokeChildTool = Effect.fn("CodeMode.invokeChildTool")(function* (input: {
  plugin: Plugin.Interface
  entry: CatalogEntry
  args: Record<string, unknown>
  callID: string
  ctx: Tool.Context
  /** The org and course binding for this child call. */
  scope: McpCall
  /** The child's activity record, if its parent's is open. */
  execution: ToolActivity.Execution | undefined
}) {
  yield* input.plugin.trigger(
    "tool.execute.before",
    {
      tool: input.entry.key,
      sessionID: input.ctx.sessionID,
      callID: input.callID,
      parameters: input.entry.tool.def.inputSchema,
    },
    { args: input.args },
  )
  const result: CallToolResult = yield* Effect.gen(function* () {
    yield* input.ctx.ask({
      permission: input.entry.key,
      metadata: {},
      patterns: ["*"],
      always: ["*"],
      // Books the prompt on the child, not on the `execute` call that carries it.
      ...(input.execution ? { [Permission.CodeModeChild]: input.execution.executionId } : {}),
    })
    if (input.entry.tool.check) yield* input.entry.tool.check
    input.execution?.executedNow()
    // Deliberately mirrors McpCatalog.convertTool's transport call so the MCP service stays free of tool-loop concerns.
    return yield* Effect.promise(async () => {
      const raw = await JolliMcpCall.run(input.scope, () =>
        input.entry.tool.client.callTool(
          { name: input.entry.tool.def.name, arguments: input.args },
          CallToolResultSchema,
          {
            resetTimeoutOnProgress: true,
            signal: input.ctx.abort,
            timeout: input.entry.tool.timeout,
            // The MCP SDK only sends a progress token when this hook is present, enabling timeout resets.
            onprogress: () => {},
          },
        ),
      )
      if (raw.isError)
        throw new Error(
          raw.content
            .flatMap((item) => (item.type === "text" ? [item.text] : []))
            .filter((text) => text.trim())
            .join("\n\n") || "MCP tool returned an error",
        )
      return raw
    })
  }).pipe(
    Effect.withSpan("Tool.execute", {
      attributes: {
        "tool.name": input.entry.key,
        "tool.call_id": input.callID,
        "session.id": input.ctx.sessionID,
        "message.id": input.ctx.messageID,
      },
    }),
  )
  yield* input.plugin.trigger(
    "tool.execute.after",
    { tool: input.entry.key, sessionID: input.ctx.sessionID, callID: input.callID, args: input.args },
    result,
  )
  return result
})

export const CodeModeTool = Tool.define(
  CODE_MODE_TOOL,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const mcp = yield* MCP.Service
    const agents = yield* Agent.Service
    const sessions = yield* Session.Service
    const plugin = yield* Plugin.Service
    const jolli = yield* Effect.serviceOption(JolliSession.Service)

    const init: Tool.DefWithoutID<typeof Parameters, Metadata> = {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: Effect.fn("CodeMode.execute")(function* (params, ctx) {
        if (ctx.abort.aborted) {
          return {
            title: CODE_MODE_TOOL,
            metadata: { toolCalls: [], error: true },
            output: "Execution cancelled.",
          } satisfies Tool.ExecuteResult<Metadata>
        }
        const rules = yield* agents.rules(yield* agents.get(ctx.agent))
        const session = yield* sessions.get(ctx.sessionID).pipe(Effect.orDie)
        const binding = courseBindingOf(session)
        const includeAssignments =
          binding && Option.isSome(jolli)
            ? yield* JolliCourseGuardrails.assignmentsIncluded(binding).pipe(
                Effect.provideService(JolliSession.Service, jolli.value),
              )
            : false
        const taskSession = binding ? yield* inStoredTaskSession(sessions, session) : false
        const courseRules = courseToolRules(session, includeAssignments, taskSession)
        const ruleset = Permission.merge(rules, session.permission ?? [], courseRules)
        const mcpCall = JolliMcpCall.forSession(session, ctx.sessionID)
        const mcpTools = Permission.visibleTools(
          yield* listMcpTools(mcp, new Set(courseRules.map((rule) => rule.permission)), {
            ...mcpCall,
            stepID: ctx.messageID,
          }),
          ruleset,
          Permission.restrictions(yield* config.get()),
        )
        const servers = Object.keys(yield* mcp.clients()).map(McpCatalog.sanitize)
        const catalog = [...groupByServer(mcpTools, servers).values()].flat()

        const calls: CallEntry[] = []
        const attachments: Attachment[] = []
        const publish = () =>
          ctx.metadata({ title: CODE_MODE_TOOL, metadata: { toolCalls: calls.map((c) => ({ ...c })) } })

        const parent = ToolActivity.fromExtra(ctx.extra)
        let childCalls = 0
        /**
         * One MCP call of the program, reported as a child of the `execute` call at the interpreter's index.
         *
         * ⚠ NO GAP BETWEEN OPENING THE CHILD AND ITS SETTLE, as in `ToolActivity.track`: a child opened after its
         * parent settled reports only when it is settled. The settle reads the exit before `catchCause` turns it into
         * the program's error, so a refused prompt still ends the child denied.
         */
        const callTool =
          (entry: CatalogEntry): Run =>
          (input, call) =>
            Effect.uninterruptibleMask((restore) =>
              Clock.currentTimeMillis.pipe(
                Effect.flatMap((startedAt) => {
                  // ⚠ THE SERVER THE TOOL CAME FROM, NOT THE ONE ITS NAME'S LONGEST PREFIX SUGGESTS: with `git` and
                  // `git_lab` both connected, `git_lab_search` is git's `lab_search` or git_lab's `search`, and only
                  // the tool itself knows which client this call runs on.
                  const ref = activityRef(entry)
                  const execution = parent?.child(call.index, ref, startedAt)
                  return restore(
                    Effect.gen(function* () {
                      childCalls += 1
                      const result = yield* invokeChildTool({
                        plugin,
                        entry,
                        args: (input ?? {}) as Record<string, unknown>,
                        callID: `${ctx.callID ?? entry.key}/${childCalls}`,
                        ctx,
                        scope: mcpCall,
                        execution,
                      })
                      return projectMcpResult(result, (attachment: Attachment) => void attachments.push(attachment))
                    }),
                  ).pipe(
                    Effect.onExit((exit) =>
                      execution ? execution.settle(ToolActivity.endOf(exit, ctx.abort)) : Effect.void,
                    ),
                  )
                }),
              ),
            ).pipe(
              Effect.catchCause((cause) => {
                if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt
                const error = Cause.squash(cause)
                return Effect.fail(toolError(error instanceof Error ? error.message : String(error), error))
              }),
            )

        const runtime = CodeMode.make({
          tools: toolTree(
            catalog,
            callTool,
            yield* defineTools(
              plugin,
              mcpTools,
              ctx.sessionID,
              ctx.messages.findLast((m) => m.info.role === "user")?.info.id,
              ctx.messageID,
            ),
          ),
          onToolCallStart: ({ index, name, input }) =>
            Effect.suspend(() => {
              const shown = (() => {
                if (input === null || input === undefined) return
                if (typeof input === "object" && !Array.isArray(input)) {
                  const value = input as Record<string, unknown>
                  return Object.keys(value).length > 0 ? value : undefined
                }
                return { input }
              })()
              calls[index] = { tool: name, status: "running", ...(shown ? { input: shown } : {}) }
              return publish()
            }),
          onToolCallEnd: ({ index, outcome }) =>
            Effect.suspend(() => {
              const current = calls[index]
              if (current) calls[index] = { ...current, status: outcome === "success" ? "completed" : "error" }
              return publish()
            }),
        })

        const abort = Effect.callback<void>((resume) => {
          if (ctx.abort.aborted) return resume(Effect.void)
          const handler = () => resume(Effect.void)
          ctx.abort.addEventListener("abort", handler, { once: true })
          return Effect.sync(() => ctx.abort.removeEventListener("abort", handler))
        })
        const cancelled = (): CodeMode.Result => ({
          ok: false,
          error: { kind: "ExecutionFailure", message: "Execution cancelled." },
          toolCalls: calls.map((call) => ({ name: call.tool })),
        })

        const result = yield* Effect.raceFirst(runtime.execute(params.code), abort.pipe(Effect.map(cancelled)))
        const logs = result.logs ?? []
        const withLogs = (text: string) => {
          if (logs.length === 0) return text
          return text.length > 0 ? `${text}\n\nLogs:\n${logs.join("\n")}` : `Logs:\n${logs.join("\n")}`
        }

        if (!result.ok) {
          if (ctx.abort.aborted) {
            return {
              title: CODE_MODE_TOOL,
              metadata: { toolCalls: calls, error: true },
              output: "Execution cancelled.",
            } satisfies Tool.ExecuteResult<Metadata>
          }
          const hints = (result.error.suggestions ?? []).filter((hint) => !result.error.message.includes(hint))
          return yield* Effect.fail(new Error(withLogs([result.error.message, ...hints].join("\n"))))
        }

        // The interpreter validates returned values as plain JSON, so stringify cannot throw;
        // it yields undefined only for a program that returns undefined.
        const output =
          typeof result.value === "string"
            ? result.value
            : (JSON.stringify(result.value, null, 2) ?? String(result.value))

        return {
          title: CODE_MODE_TOOL,
          metadata: { toolCalls: calls },
          output: withLogs(output),
          ...(attachments.length > 0 ? { attachments } : {}),
        } satisfies Tool.ExecuteResult<Metadata>
      }, Effect.orDie),
    }
    return init
  }),
)
