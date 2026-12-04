export * as JolliCourseToolEvidence from "./course-tool-evidence.js"

import { JolliSources } from "@opencode/jolli/sources"
import type { SessionMessage } from "@opencode/schema/session-message"
import { Hash } from "@opencode/util/hash"
import { Option, Schema } from "effect"

const stored = Schema.Struct({
  version: Schema.Literal(1),
  tool: Schema.String,
  callID: Schema.String,
  prefix: Schema.String,
  evidence: Schema.Array(Schema.Json),
})
const decode = Schema.decodeUnknownOption(stored)

/** The prefix binds the pre-truncation evidence to the result the native runner actually persisted. */
export function capture(tool: string, callID: string, result: unknown) {
  const text = JolliSources.firstText(result)
  if (text === undefined || !JolliSources.isEvidenceTool(tool)) return
  const bounded = JolliSources.evidenceOf(tool, result)
    .slice(0, 24)
    .reduce(
      (state, item) => {
        const bytes = Buffer.byteLength(JSON.stringify(item))
        return state.bytes + bytes > 32 * 1024 ? state : { bytes: state.bytes + bytes, items: [...state.items, item] }
      },
      { bytes: 0, items: [] as JolliSources.Evidence[] },
    )
  return { version: 1, tool, callID, prefix: Hash.sha256(text.slice(0, 1024)), evidence: bounded.items }
}

export function read(part: SessionMessage.AssistantTool) {
  if (part.state.status !== "completed") return
  const first = part.state.content.find((item) => item.type === "text")
  if (!first) return
  const value = decode(part.state.metadata?.jolliEvidence)
  if (
    Option.isNone(value) ||
    value.value.tool !== part.name ||
    value.value.callID !== part.id ||
    value.value.prefix !== Hash.sha256(first.text.slice(0, 1024)) ||
    value.value.evidence.length > 24 ||
    Buffer.byteLength(JSON.stringify(value.value.evidence)) > 32 * 1024
  )
    return
  return JolliSources.evidenceFromMetadata({ evidence: value.value.evidence })
}
