export * as JolliCourseToolEvidence from "./course-tool-evidence.js"

import { JolliSources } from "@opencode/jolli/sources"
import type { SessionMessage } from "@opencode/schema/session-message"
import { Hash } from "@opencode/util/hash"
import { Clock, Effect, Option, Schema } from "effect"

const proof = Schema.Struct({
  version: Schema.Literal(1),
  tool: Schema.String,
  callID: Schema.String,
  prefix: Schema.String,
})
const decodeProof = Schema.decodeUnknownOption(proof)
const decodeEvidence = Schema.decodeUnknownOption(Schema.Array(Schema.Json))

/** The prefix binds the pre-truncation evidence to the result the native runner actually persisted. */
export function capture(tool: string, callID: string, result: unknown) {
  const text = JolliSources.firstText(result)
  if (text === undefined || !JolliSources.isEvidenceTool(tool)) return
  // Match read()'s serialized array budget, including brackets and separators.
  const bounded = JolliSources.evidenceOf(tool, result)
    .slice(0, 24)
    .reduce(
      (state, item) => {
        const bytes = Buffer.byteLength(JSON.stringify(item)) + (state.items.length > 0 ? 1 : 0)
        return state.bytes + bytes > 32 * 1024 ? state : { bytes: state.bytes + bytes, items: [...state.items, item] }
      },
      { bytes: 2, items: [] as JolliSources.Evidence[] },
    )
  return {
    evidence: bounded.items,
    jolliEvidenceProof: { version: 1, tool, callID, prefix: Hash.sha256(text.slice(0, 1024)) },
  }
}

export function read(part: SessionMessage.AssistantTool) {
  if (part.state.status !== "completed") return
  const first = part.state.content.find((item) => item.type === "text")
  if (!first) return
  const metadata = part.state.metadata
  if (!metadata) return
  if ("jolliEvidenceProof" in metadata) {
    const value = decodeProof(metadata.jolliEvidenceProof)
    if (
      Option.isNone(value) ||
      value.value.tool !== part.name ||
      value.value.callID !== part.id ||
      value.value.prefix !== Hash.sha256(first.text.slice(0, 1024))
    )
      // A new part with a broken binding must not be accepted as unbound v1 history.
      return []
  }
  if (!("evidence" in metadata)) return
  if (!Array.isArray(metadata.evidence) || metadata.evidence.length > 24) return []
  const evidence = decodeEvidence(metadata.evidence)
  if (Option.isNone(evidence) || Buffer.byteLength(JSON.stringify(evidence.value)) > 32 * 1024) return []
  return JolliSources.evidenceFromMetadata({ evidence: evidence.value })
}

/** A slow catalogue read runs beside the tool; an unknown switch preserves v1's capture behavior. */
export const citationSwitch = Effect.fn("JolliCourseToolEvidence.citationSwitch")(function* () {
  const scope = yield* Effect.scope
  const readings = new Map<string, { included?: boolean; checkedAt?: number; pending: boolean }>()
  const fresh = (entry: { included?: boolean; checkedAt?: number }, now: number) =>
    entry.checkedAt !== undefined && now - entry.checkedAt < (entry.included === undefined ? 10_000 : 60_000)
  return {
    prefetch: Effect.fn("JolliCourseToolEvidence.prefetch")(function* (
      key: string,
      read: Effect.Effect<boolean | undefined>,
    ) {
      const now = yield* Clock.currentTimeMillis
      const previous = readings.get(key)
      if (previous && (previous.pending || fresh(previous, now))) return
      const entry: { included?: boolean; checkedAt?: number; pending: boolean } = { pending: true }
      readings.delete(key)
      readings.set(key, entry)
      const oldest = readings.keys().next().value
      if (readings.size > 128 && oldest !== undefined) readings.delete(oldest)
      yield* read.pipe(
        Effect.catchCause(() => Effect.succeed(undefined)),
        Effect.flatMap((included) =>
          Effect.gen(function* () {
            entry.included = included
            entry.checkedAt = yield* Clock.currentTimeMillis
            entry.pending = false
          }),
        ),
        Effect.forkIn(scope, { startImmediately: true }),
      )
    }),
    read: Effect.fn("JolliCourseToolEvidence.readSwitch")(function* (key: string) {
      const entry = readings.get(key)
      if (!entry || !fresh(entry, yield* Clock.currentTimeMillis)) return
      return entry.included
    }),
  }
})
