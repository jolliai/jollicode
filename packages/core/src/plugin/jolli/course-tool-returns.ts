import type { SessionRequestEnvelope } from "@opencode/plugin/effect/session"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { Tool } from "@opencode/schema/tool"
import { Hash } from "@opencode/util/hash"
import { Context } from "effect"
import { JolliCourseOwner } from "./course-owner.js"
import type { AccountIdentity } from "./gateway-auth.js"
export * as JolliCourseToolReturns from "./course-tool-returns.js"

export interface Span {
  readonly childSessionID: Session.ID
  readonly inputID: SessionMessage.ID
  readonly answerID: SessionMessage.ID
}

export interface Call {
  readonly messageID: SessionMessage.ID
  readonly id: Tool.CallID
  readonly hash: string
}

interface Capture {
  readonly note: (span: Span, value: unknown) => void
  readonly finish: (value: unknown, body: string) => void
}

/** A private sink scoped to one foreground execute call, outside the program's sandbox. */
export const Current = Context.Reference<Capture | undefined>("@opencode/JolliCourseToolReturns", {
  defaultValue: (): Capture | undefined => undefined,
})

const completed = new Map<
  string,
  { readonly owner: string; readonly generation: string; readonly hash: string; readonly spans: ReadonlyArray<Span> }
>()
const key = (sessionID: Session.ID, messageID: SessionMessage.ID, id: Tool.CallID) =>
  JSON.stringify([sessionID, messageID, id])
const maxBytes = 32 * 1024
const maxCalls = 512
const maxSpans = 8

export function capture(
  envelope: SessionRequestEnvelope,
  id: Tool.CallID,
  account: AccountIdentity,
): Capture | undefined {
  if (!envelope.assistantMessageID) return
  const index = key(envelope.session.id, envelope.assistantMessageID, id)
  const candidates: Array<{ readonly hash: string; readonly span: Span }> = []
  return {
    note(span, value) {
      if (candidates.length >= maxSpans || value === "" || value == null) return
      const text = JSON.stringify(value)
      if (text && Buffer.byteLength(text) <= maxBytes) candidates.push({ hash: Hash.sha256(text), span })
    },
    finish(value, body) {
      if (candidates.length === 0 || Buffer.byteLength(body) > maxBytes) return
      const matched = new Set<string>()
      const pending = [value]
      for (let remaining = 256; remaining > 0 && pending.length > 0; remaining--) {
        const item = pending.pop()
        const text = JSON.stringify(item)
        if (text && Buffer.byteLength(text) <= maxBytes) matched.add(Hash.sha256(text))
        if (item && typeof item === "object") pending.push(...Object.values(item).slice(0, remaining))
      }
      const spans = candidates.flatMap((candidate) => (matched.has(candidate.hash) ? [candidate.span] : []))
      if (spans.length === 0) return
      completed.delete(index)
      completed.set(index, {
        owner: JolliCourseOwner.fingerprint(account),
        generation: account.generation,
        hash: Hash.sha256(body),
        spans,
      })
      if (completed.size > maxCalls) {
        const oldest = completed.keys().next()
        if (!oldest.done) completed.delete(oldest.value)
      }
    },
  }
}

export const find = (sessionID: Session.ID, call: Call, account: AccountIdentity) => {
  const entry = completed.get(key(sessionID, call.messageID, call.id))
  return entry &&
    entry.hash === call.hash &&
    entry.generation === account.generation &&
    entry.owner === JolliCourseOwner.fingerprint(account)
    ? entry.spans
    : []
}
