import { Option, Schema } from "effect"
import { LLM } from "@opencode/schema/llm"
import { SessionLegacy } from "@opencode/schema/session-legacy"
import { SessionMessage } from "../session/message.js"

type Row = {
  readonly id: string
  readonly type: string
  readonly time_created: number
  readonly data: string
}

type Data = Record<string, unknown>

const decodeRecord = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))
const decodeMessage = Schema.decodeUnknownOption(SessionMessage.Info)
const decodeFinish = Schema.decodeUnknownOption(LLM.FinishReason)
const legacyTypes = new Set([
  "agent-switched",
  "model-switched",
  "user",
  "synthetic",
  "system",
  "shell",
  "assistant",
  "compaction",
])

export function normalizeV1ProjectedMessage(row: Row): SessionMessage.Info | undefined {
  const value = Option.getOrUndefined(decodeRecord(row.data))
  if (!value) return
  const data = SessionLegacy.message(row.type, value)
  const time = { created: row.time_created, ...record(data.time) }
  const current = { ...data, id: row.id, type: row.type, time }
  const adapted = adapt(row, current)
  const decoded =
    Option.getOrUndefined(decodeMessage(adapted)) ??
    (adapted === current ? undefined : Option.getOrUndefined(decodeMessage(current)))
  if (decoded || !legacyTypes.has(row.type)) return decoded
  // Keep readable history without giving legacy transcript text a new instruction role.
  const text = [`[Legacy ${row.type} message]`, ...visibleText(data)].join("\n\n")
  const base = { id: row.id, time: { created: row.time_created } }
  if (row.type === "assistant")
    return Option.getOrUndefined(
      decodeMessage({
        ...base,
        type: "assistant",
        agent: data.agent,
        model: data.model,
        content: [{ type: "text", text }],
      }),
    )
  const type = row.type === "user" || row.type === "system" ? row.type : "synthetic"
  return Option.getOrUndefined(decodeMessage({ ...base, type, text }))
}

function adapt(row: Row, data: Data): Data {
  if (row.type === "user") return adaptUser(data)
  if (row.type === "assistant")
    return {
      ...data,
      ...(Array.isArray(data.content) ? { content: data.content.map(adaptPart) } : {}),
      ...(typeof data.finish === "string" && Option.isNone(decodeFinish(data.finish))
        ? { finish: "unknown", rawFinish: data.rawFinish ?? data.finish }
        : {}),
    }
  if (row.type === "compaction" && data.status === undefined) return { ...data, status: "completed" }
  if (row.type !== "shell" || typeof data.callID !== "string" || typeof data.output !== "string") return data
  const size = Buffer.byteLength(data.output)
  return {
    ...data,
    shellID: row.id.replace(/^msg_/, "sh_"),
    status: record(data.time)?.completed === undefined ? "killed" : "exited",
    output: { output: data.output, size, cursor: size, truncated: false },
  }
}

function adaptUser(data: Data): Data {
  const agents = Array.isArray(data.agents)
    ? data.agents.map((value: unknown) => {
        const agent = record(value)
        return agent?.source === undefined ? value : { ...agent, mention: agent.mention ?? agent.source }
      })
    : data.agents
  const withAgents = agents === undefined ? data : { ...data, agents }
  if (!Array.isArray(data.files)) return withAgents

  const missing: string[] = []
  const files = data.files.flatMap((value: unknown) => {
    const file = record(value)
    if (!file || typeof file.uri !== "string" || file.data !== undefined || file.uri.startsWith("media:"))
      return [value]
    const content = inlineData(file.uri)
    if (content !== undefined) {
      const mention = file.mention ?? file.source
      return [{ ...file, data: content, source: { type: "inline" }, ...(mention === undefined ? {} : { mention }) }]
    }
    missing.push(`[Attachment unavailable after migration: ${typeof file.name === "string" ? file.name : "file"}]`)
    return []
  })
  const text =
    missing.length > 0 ? [typeof data.text === "string" ? data.text : "", ...missing].join("\n\n") : data.text
  return { ...withAgents, text, files }
}

function inlineData(uri: string) {
  if (!uri.startsWith("data:")) return
  const comma = uri.indexOf(",")
  if (comma === -1) return
  const body = uri.slice(comma + 1)
  if (uri.slice(0, comma).endsWith(";base64")) return Buffer.from(body, "base64").toString("base64")
  try {
    return Buffer.from(decodeURIComponent(body)).toString("base64")
  } catch {
    return
  }
}

function adaptPart(value: unknown) {
  const part = record(value)
  if (!part) return value
  if (part.type === "reasoning" && part.native === undefined && record(part.providerMetadata))
    return { ...part, native: part.providerMetadata }
  if (part.type !== "tool") return part

  const state = record(part.state)
  if (!state) return part
  const provider = record(part.provider)
  if (!provider && state.status !== "pending" && !("structured" in state) && !("attachments" in state)) return part

  const rawInput = typeof state.input === "string" ? state.input : undefined
  const input =
    rawInput === undefined ? (record(state.input) ?? {}) : (Option.getOrUndefined(decodeRecord(rawInput)) ?? {})
  const attachments = Array.isArray(state.attachments)
    ? state.attachments.flatMap((value: unknown) => {
        const file = record(value)
        return file ? [{ ...file, type: "file" }] : []
      })
    : []
  const content = [...(Array.isArray(state.content) ? state.content : []), ...attachments]
  const metadata = {
    ...record(state.metadata),
    ...(state.structured === undefined ? {} : { structured: state.structured }),
    ...(state.result === undefined ? {} : { result: state.result }),
    ...(state.outputPaths === undefined ? {} : { outputPaths: state.outputPaths }),
    ...(rawInput === undefined ? {} : { inputText: rawInput }),
  }
  const executed = part.executed ?? provider?.executed
  const native = part.native ?? { ...record(provider?.metadata), ...record(provider?.resultMetadata) }
  const common = { ...part, native, ...(executed === undefined ? {} : { executed }) }
  if (state.status === "completed")
    return {
      ...common,
      state: {
        status: "completed",
        input,
        content: content.length > 0 ? content : [{ type: "text", text: "" }],
        metadata,
      },
    }
  if (state.status === "error" || state.status === "pending" || state.status === "running")
    return {
      ...common,
      state: {
        status: "error",
        input,
        error:
          state.status === "error"
            ? state.error
            : { type: "tool.interrupted", message: "Tool execution was interrupted before V2 migration" },
        ...(content.length > 0 ? { content } : {}),
        metadata,
      },
    }
  return part
}

function visibleText(data: Data): string[] {
  const parts = Array.isArray(data.content)
    ? data.content.flatMap((part: unknown) => {
        const value = record(part)
        if (!value) return []
        const state = record(value.state)
        return [
          value.text,
          value.name,
          record(state?.error)?.message,
          ...(Array.isArray(state?.content) ? state.content.map((entry: unknown) => record(entry)?.text) : []),
        ]
      })
    : []
  return [data.text, data.summary, data.command, data.output, data.agent, ...parts].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  )
}

function record(value: unknown): Data | undefined {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Data
}
