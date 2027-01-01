export * as SessionRequestContext from "./request-context.js"

import { Hash } from "@opencode/util/hash"
import type { LLMRequest, Message, ToolResultPart } from "@opencode/ai/effect"
import type { SessionRequestEnvelope } from "@opencode/plugin/effect/session"
import type { Model } from "@opencode/schema/model"
import type { Jolli } from "@opencode/schema/jolli"
import type { SessionMessage } from "@opencode/schema/session-message"
import { Context, type Effect } from "effect"
import { SessionFeedback } from "./feedback.js"
import type { SessionAdmission } from "./admission.js"

export interface Checkpoint {
  readonly id: SessionMessage.ID
  /** Text rendered by the host for a local summary or a native checkpoint's task list, before hooks run. */
  readonly summaryTexts?: ReadonlyArray<string>
}

export interface Provenance {
  readonly execution?: Execution
  readonly checkpoint?: Checkpoint
}

export interface CompactionText {
  readonly text: string
  readonly student: ReadonlyArray<readonly [start: number, end: number]>
}

const hostMessages = new WeakMap<Message, ReadonlyArray<string>>()

/** A built-in hook may add host context, but cannot acquire student origin. */
export function hostMessage(message: Message) {
  hostMessages.set(
    message,
    message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])),
  )
  return message
}

export const hostTexts = (message: Message) => hostMessages.get(message)

type Source = SessionRequestEnvelope["sources"][number]
export interface InputText {
  readonly prompt?: number
  readonly blocks: ReadonlyArray<CompactionText>
}
const inputTexts = new WeakMap<SessionRequestEnvelope, ReadonlyMap<Source, InputText>>()

export const bindTexts = (envelope: SessionRequestEnvelope, texts: ReadonlyMap<Source, InputText>) =>
  inputTexts.set(envelope, texts)

export const texts = (envelope: SessionRequestEnvelope, source: Source) => inputTexts.get(envelope)?.get(source)?.blocks

export const prompt = (envelope: SessionRequestEnvelope, source: Source) => {
  const index = inputTexts.get(envelope)?.get(source)?.prompt
  return index === undefined ? undefined : source.texts[index]
}

export interface HostSource {
  readonly index: number
  readonly source: Source
}
const addedSources = new WeakMap<SessionRequestEnvelope, ReadonlyArray<HostSource>>()
export const bindHosts = (envelope: SessionRequestEnvelope, hosts: ReadonlyArray<HostSource>) =>
  addedSources.set(envelope, hosts)

/** Public envelopes stay immutable pre-hook projections; only private host capabilities add context. */
export function sources(envelope: SessionRequestEnvelope) {
  const hosts = addedSources.get(envelope)
  if (!hosts?.length) return envelope.sources
  const sources = [...envelope.sources]
  for (const host of hosts) sources.splice(host.index, 0, host.source)
  return sources
}

const commandInputs = new WeakMap<SessionRequestEnvelope, ReadonlyMap<string, SessionAdmission.CommandText>>()

export function bindCommands(
  envelope: SessionRequestEnvelope,
  commands: ReadonlyMap<string, SessionAdmission.CommandText>,
) {
  if (commands.size > 0) commandInputs.set(envelope, commands)
}

export const command = (envelope: SessionRequestEnvelope, messageID: string | undefined) =>
  messageID === undefined ? undefined : commandInputs.get(envelope)?.get(messageID)

const feedbackInputs = new WeakMap<SessionRequestEnvelope, ReadonlyMap<string, SessionFeedback.Proof>>()

export function bindFeedback(
  envelope: SessionRequestEnvelope,
  rows: Effect.Success<ReturnType<typeof SessionFeedback.read>>,
) {
  const proofs = new Map(rows.map((row) => [JSON.stringify([row.messageID, row.callID]), row.proof] as const))
  if (proofs.size) feedbackInputs.set(envelope, proofs)
}

/** Results follow the assistant that called them. A reused provider call ID has no authority on its own. */
export function feedback(envelope: SessionRequestEnvelope, messages: LLMRequest["messages"]) {
  const proofs = feedbackInputs.get(envelope)
  const results = new Map<ToolResultPart, CompactionText>()
  if (!proofs) return results
  let assistantID: string | undefined
  for (const message of messages) {
    if (message.role !== "tool") {
      assistantID = message.role === "assistant" ? message.id : undefined
      continue
    }
    if (assistantID === undefined) continue
    for (const part of message.content) {
      const proof = proofs.get(JSON.stringify([assistantID, part.id]))
      if (!proof) continue
      const text = SessionFeedback.resultText(part)
      if (text === undefined || Hash.sha256(text) !== proof.digest) return
      results.set(part, { text, student: proof.ranges })
    }
  }
  return results
}

export interface Snapshot extends Provenance {
  readonly envelope: SessionRequestEnvelope
  readonly model: Model.Ref
  readonly courseSkillReferences?: ReadonlyArray<Jolli.CourseSkillReference>
  readonly courseSkillForkSourceIDs?: ReadonlyArray<number>
  readonly lostAttachment?: boolean
  readonly compactedText?: ReadonlyArray<CompactionText>
  readonly request: LLMRequest
  /** A public HTTP hook supplied a different Request, so its body has no structural provenance. */
  readonly bodyReplaced: boolean
}

/** Identity shared by requests within one local drain, and released with the drain. */
export interface Execution {
  readonly id: string
}

/** Host-only context for request admission, before serialization and HTTP. */
export const Admission = Context.Reference<Provenance | undefined>("@opencode/SessionRequestContext/Admission", {
  defaultValue: (): Provenance | undefined => undefined,
})

/** Fiber-local correlation, bound around the actual HTTP middleware invocation, including token refresh. */
export const Current = Context.Reference<Snapshot | undefined>("@opencode/SessionRequestContext", {
  defaultValue: (): Snapshot | undefined => undefined,
})

/** The native model invocation that actually produced a local tool call. */
export const ToolOrigin = Context.Reference<SessionRequestEnvelope | undefined>(
  "@opencode/SessionRequestContext/Tool",
  {
    defaultValue: (): SessionRequestEnvelope | undefined => undefined,
  },
)
