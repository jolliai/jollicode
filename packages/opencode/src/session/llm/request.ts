import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import type { Config } from "@/config/config"
import type { Auth } from "@/auth"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import type { RuntimeFlags } from "@/effect/runtime-flags"
import { InstanceState } from "@/effect/instance-state"
import { Permission } from "@/permission"
import type { Agent } from "@/agent/agent"
import type { Provider } from "@/provider/provider"
import { ProviderTransform } from "@/provider/transform"
import { SystemPrompt } from "../system"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import {
  isReportableToolCallID,
  jolliCodingAgentHeaders,
  overrideHeaders,
  type JolliEgressGuard,
  type JolliRequestKind,
  type JolliTurnRequest,
} from "@opencode-ai/core/jolli/coding-headers"
import type { RevertRequest } from "@opencode-ai/core/jolli/reverted-from"
import { Effect, Record } from "effect"
import { jsonSchema, tool as aiTool, type ModelMessage, type Tool } from "ai"
import type { Plugin } from "@/plugin"
import { mergeDeep } from "remeda"

const USER_AGENT = `opencode/${InstallationVersion}`

type PrepareInput = {
  readonly user: SessionV1.User
  readonly sessionID: string
  readonly parentSessionID?: string
  readonly turnID?: string
  readonly clientAttemptID?: string
  readonly stepIndex?: number
  readonly assistantMessageID?: string
  readonly courseID?: string
  readonly courseAssistantID?: string
  /** The turn only carries on with the previous one, after compaction. */
  readonly continuesTurn?: boolean
  /** What a request that is no step of a turn is for; see {@link jolliCodingAgentHeaders}. */
  readonly requestKind?: JolliRequestKind
  /** The device's egress guard while it is ready; a step declares it, a helper request never does. */
  readonly egressGuard?: JolliEgressGuard
  /** Each MCP tool's key -> the sanitized name of its server, from the same resolve that built `tools`. */
  readonly mcpToolServers?: ReadonlyMap<string, string>
  /** The tool calls from the most recent assistant reply, before provider-specific serialization. */
  readonly toolResults?: ReadonlyArray<SessionV1.ToolPart>
  readonly skillMessageIds?: ReadonlyArray<number>
  /** A step can carry committed undo positions. Helper requests carry none. */
  readonly revert?: RevertRequest
  readonly model: Provider.Model
  readonly agent: Agent.Info
  readonly permission?: PermissionV1.Ruleset
  readonly system: string[]
  readonly messages: ModelMessage[]
  readonly small?: boolean
  readonly tools: Record<string, Tool>
  readonly provider: Provider.Info
  readonly auth: Auth.Info | undefined
  readonly plugin: Plugin.Interface
  readonly flags: RuntimeFlags.Info
  readonly cfg: Pick<Config.Info, "project_permission">
  readonly isWorkflow: boolean
}

export type Prepared = {
  readonly system: string[]
  readonly messages: ModelMessage[]
  readonly tools: Record<string, Tool>
  readonly params: {
    readonly temperature?: number
    readonly topP?: number
    readonly topK?: number
    readonly maxOutputTokens?: number
    readonly options: Record<string, any>
  }
  readonly messageTransformOptions: Record<string, any>
  readonly headers: Record<string, string>
}

export { jolliCodingAgentHeaders } from "@opencode-ai/core/jolli/coding-headers"

export function latestToolCalls(history: ReadonlyArray<SessionV1.WithParts>) {
  return (history.findLast((msg) => msg.info.role === "assistant")?.parts ?? []).filter((part) => part.type === "tool")
}

/**
 * Report outcomes only for the latest reply. The gateway can associate them using the same call
 * IDs written into provider messages. If normalization makes two results indistinguishable or the
 * client never observed an outcome, leave that result unknown.
 */
export function jolliToolReport(
  calls: ReadonlyArray<SessionV1.ToolPart> | undefined,
  model: Provider.Model,
): Pick<JolliTurnRequest, "toolErrors" | "toolSuccesses" | "toolErrorsComplete" | "toolDurations"> {
  if (!calls?.length) return {}
  const toolCallId = ProviderTransform.toolCallIdTransform(model)
  const byId = Map.groupBy(calls, (part) => toolCallId?.(part.callID) ?? part.callID)
  const known = Array.from(byId).flatMap(([id, parts]) => {
    const part = parts[0]
    const state = part.state
    if (
      parts.length !== 1 ||
      !isReportableToolCallID(id) ||
      part.metadata?.providerExecuted === true ||
      (state.status !== "completed" && state.status !== "error") ||
      state.metadata?.interrupted === true ||
      state.metadata?.rejected === true
    ) {
      return []
    }
    // The elapsed interval can include time waiting for permission or user input.
    const duration = state.time.end - state.time.start
    return [{ id, failed: state.status === "error", duration }]
  })
  const toolSuccesses = known.filter((result) => !result.failed).map((result) => result.id)
  return {
    toolErrors: known.filter((result) => result.failed).map((result) => result.id),
    ...(toolSuccesses.length ? { toolSuccesses } : {}),
    toolErrorsComplete: known.length === calls.length,
    toolDurations: known.flatMap(({ id, duration }) =>
      Number.isSafeInteger(duration) && duration >= 0 && duration <= 2_147_483_647 ? [[id, duration] as const] : [],
    ),
  }
}

/**
 * What a Jolli request reports about MCP, read off the tools it actually sends: the servers with a
 * tool among them (so a permission-hidden server is not reported), and the tools the backend's
 * longest-`<server>_`-prefix rule would attribute wrongly, each paired with its real server or "" when
 * it is not MCP — `github_enterprise_list` from server "github" beside a server "github_enterprise",
 * or the built-in plan_exit beside a server named "plan". Only exceptions are listed, so the header
 * stays short however many MCP tools a request carries.
 */
export function jolliMcpReport(input: {
  readonly toolNames: ReadonlyArray<string>
  readonly mcpToolServers?: ReadonlyMap<string, string>
}): {
  readonly mcpServers: ReadonlyArray<string>
  readonly mcpToolOverrides: ReadonlyArray<readonly [tool: string, server: string]>
} {
  const mcpToolServers = input.mcpToolServers ?? new Map<string, string>()
  const mcpServers = [...new Set(input.toolNames.flatMap((name) => mcpToolServers.get(name) ?? []))].toSorted()
  const mcpToolOverrides = input.toolNames.toSorted().flatMap((name): Array<readonly [string, string]> => {
    const server = mcpToolServers.get(name) ?? ""
    const guessed = mcpServers
      .filter((candidate) => name.startsWith(`${candidate}_`))
      .reduce((longest, candidate) => (candidate.length > longest.length ? candidate : longest), "")
    return server === guessed ? [] : [[name, server]]
  })
  return { mcpServers, mcpToolOverrides }
}

const mergeOptions = (target: Record<string, any>, source: Record<string, any> | undefined): Record<string, any> =>
  mergeDeep(target, source ?? {}) as Record<string, any>

export const prepare = Effect.fn("LLMRequestPrep.prepare")(function* (input: PrepareInput) {
  const isOpenaiOauth = input.provider.id === "openai" && input.auth?.type === "oauth"
  const system = [
    [
      ...(input.agent.prompt ? [input.agent.prompt] : SystemPrompt.provider(input.model)),
      ...input.system,
      ...(input.user.system ? [input.user.system] : []),
    ]
      .filter((x) => x)
      .join("\n"),
  ]

  const header = system[0]
  yield* input.plugin.trigger(
    "experimental.chat.system.transform",
    { sessionID: input.sessionID, model: input.model },
    { system },
  )
  if (system.length > 2 && system[0] === header) {
    const rest = system.slice(1)
    system.length = 0
    system.push(header, rest.join("\n"))
  }

  const variant =
    !input.small && input.model.variants && input.user.model.variant
      ? input.model.variants[input.user.model.variant]
      : {}
  const base = input.small
    ? ProviderTransform.smallOptions(input.model)
    : ProviderTransform.options({
        model: input.model,
        sessionID: input.sessionID,
        providerOptions: input.provider.options,
      })
  const options = mergeOptions(mergeOptions(mergeOptions(base, input.model.options), input.agent.options), variant)
  if (
    input.model.api.npm === "@ai-sdk/azure" &&
    (input.provider.options.useCompletionUrls || input.model.options.useCompletionUrls || options.useCompletionUrls)
  ) {
    delete options.reasoningSummary
    delete options.include
  }
  if (isOpenaiOauth) options.instructions = system.join("\n")

  const messages =
    isOpenaiOauth || input.isWorkflow
      ? input.messages
      : [
          ...system.map(
            (x): ModelMessage => ({
              role: "system",
              content: x,
            }),
          ),
          ...input.messages,
        ]

  const params = yield* input.plugin.trigger(
    "chat.params",
    {
      sessionID: input.sessionID,
      agent: input.agent.name,
      model: input.model,
      provider: input.provider,
      message: input.user,
    },
    {
      temperature: input.model.capabilities.temperature
        ? (input.agent.temperature ?? ProviderTransform.temperature(input.model))
        : undefined,
      topP: input.agent.topP ?? ProviderTransform.topP(input.model),
      topK: ProviderTransform.topK(input.model),
      maxOutputTokens: ProviderTransform.maxOutputTokens(input.model, input.flags.outputTokenMax),
      options,
    },
  )

  const { headers } = yield* input.plugin.trigger(
    "chat.headers",
    {
      sessionID: input.sessionID,
      agent: input.agent.name,
      model: input.model,
      provider: input.provider,
      message: input.user,
    },
    {
      headers: {},
    },
  )

  const tools = resolveTools(input)
  // Codex parity: OpenAI Responses-family providers hardcode `strict: false`
  // on every function tool so MCP-sourced and dynamic schemas that don't
  // satisfy OpenAI's structured-outputs constraints still register.
  if (
    input.model.api.npm === "@ai-sdk/openai" ||
    input.model.api.npm === "@ai-sdk/azure" ||
    input.model.api.npm === "@ai-sdk/amazon-bedrock/mantle"
  ) {
    for (const key of Object.keys(tools)) tools[key] = { ...tools[key], strict: false }
  }
  if (
    input.model.providerID.includes("github-copilot") &&
    Object.keys(tools).length === 0 &&
    hasToolCalls(input.messages)
  ) {
    // Copilot needs a tools field when replaying prior tool calls, even if no tools are currently enabled.
    tools["_noop"] = aiTool({
      description: "Do not call this tool. It exists only for API compatibility and must never be invoked.",
      inputSchema: jsonSchema({
        type: "object",
        properties: {
          reason: { type: "string", description: "Unused" },
        },
      }),
      execute: async () => ({ output: "", title: "", metadata: {} }),
    })
  }

  const opencodeProjectID = input.model.providerID.startsWith("opencode")
    ? (yield* InstanceState.context).project.id
    : undefined

  return {
    system,
    messages,
    tools: Object.fromEntries(Object.entries(tools).toSorted(([a], [b]) => a.localeCompare(b))),
    params,
    messageTransformOptions: options,
    headers: overrideHeaders(
      {
        ...(input.model.providerID.startsWith("opencode")
          ? {
              ...(opencodeProjectID ? { "x-jollicode-project": opencodeProjectID } : {}),
              "x-jollicode-session": input.sessionID,
              "x-jollicode-request": input.user.id,
              "x-jollicode-client": input.flags.client,
              "User-Agent": USER_AGENT,
            }
          : {
              "x-session-affinity": input.sessionID,
              "X-Session-Id": input.sessionID,
              "User-Agent": USER_AGENT,
            }),
        ...(input.parentSessionID ? { "x-parent-session-id": input.parentSessionID } : {}),
        ...input.model.headers,
        ...headers,
      },
      jolliCodingAgentHeaders(
        // A request that names its kind is no step of a turn, so it takes none of a turn's fields.
        input.requestKind !== undefined
          ? {
              providerID: input.model.providerID,
              sessionID: input.sessionID,
              requestKind: input.requestKind,
              courseID: input.courseID,
              courseAssistantID: input.courseAssistantID,
            }
          : {
              providerID: input.model.providerID,
              sessionID: input.sessionID,
              parentSessionID: input.parentSessionID,
              turnID: input.turnID,
              clientAttemptID: input.clientAttemptID,
              stepIndex: input.stepIndex,
              assistantMessageID: input.assistantMessageID,
              courseID: input.courseID,
              courseAssistantID: input.courseAssistantID,
              modelID: input.model.id,
              continuesTurn: input.continuesTurn,
              command: input.user.command,
              ...jolliToolReport(input.toolResults, input.model),
              skillMessageIds: input.skillMessageIds,
              egressGuard: input.egressGuard,
              revert: input.revert,
              ...jolliMcpReport({
                toolNames: Object.keys(tools),
                mcpToolServers: input.mcpToolServers,
              }),
            },
      ),
    ),
  }
})

function resolveTools(input: Pick<PrepareInput, "tools" | "agent" | "permission" | "user" | "cfg">) {
  const disabled = Permission.disabled(
    Object.keys(input.tools),
    Permission.merge(input.agent.permission, input.permission ?? []),
    Permission.restrictions(input.cfg),
  )
  return Record.filter(input.tools, (_, k) => input.user.tools?.[k] !== false && !disabled.has(k))
}

export function hasToolCalls(messages: ModelMessage[]): boolean {
  for (const msg of messages) {
    if (!Array.isArray(msg.content)) continue
    for (const part of msg.content) {
      if (part.type === "tool-call" || part.type === "tool-result") return true
    }
  }
  return false
}

export * as LLMRequestPrep from "./request"
