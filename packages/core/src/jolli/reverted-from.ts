import { createHash, randomUUID } from "node:crypto"
import { Option, Schema } from "effect"
import type { SessionV1 } from "../v1/session"
import { isJolliProviderId } from "./gateway-config"

/**
 * Committed local undo positions, in order, until the gateway acknowledges each one.
 * A response can be lost after the gateway applied a cut. Replacing that cut with a later one, or
 * coalescing them by position, could leave rows from either cut visible.
 *
 * Server-owned metadata, scoped to the session that wrote it so a fork does not inherit its queue.
 */
export const REVERTED_FROM_KEY = "jolliRevertedFrom"

export const JOLLI_REVERT_QUEUE_HEADER = "x-jolli-revert-queue"
export const JOLLI_REVERT_RESULTS_HEADER = "x-jolli-revert-results"
export const JOLLI_REVERT_APPLIED_HEADER = "x-jolli-revert-applied"
const MAX_BATCH_LENGTH = 6144
const MAX_BATCH_MARKERS = 8
const MAX_ANCHORS = 8

/** A whole message, or a message and percent-encoded tool call id. */
const Anchor = Schema.Struct({
  from: Schema.NonEmptyString,
  toolIndex: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  /** Identifies the owning turn when the gateway has not persisted the assistant reply yet. */
  sourceTurnId: Schema.optional(Schema.NonEmptyString),
})
type Anchor = typeof Anchor.Type

const Marker = Schema.Struct({
  revision: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_:-]{1,100}$/)),
  anchors: Schema.Array(Anchor).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_ANCHORS)),
})
type Marker = typeof Marker.Type

type SessionLike = { id: string; metadata?: Record<string, unknown> | undefined }
type Candidate = { id: string; possible: boolean; answered: boolean; sourceTurnId?: string }

export interface RevertRequest {
  readonly value: string
  readonly markers: ReadonlyArray<Marker>
}

const decodeQueue = Schema.decodeUnknownOption(Schema.Array(Marker))
const decodeAnchor = Schema.decodeUnknownOption(Anchor)
const decodeResults = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ revision: Marker.fields.revision, status: Schema.Literals(["applied", "missing"]) })),
  ),
)

export function revertedFromQueueOf(session: SessionLike | undefined): ReadonlyArray<Marker> {
  const raw = session?.metadata?.[REVERTED_FROM_KEY]
  if (!session || !raw || typeof raw !== "object" || !("sessionID" in raw) || raw.sessionID !== session.id) return []
  if ("queue" in raw) return Option.getOrElse(decodeQueue(raw.queue), () => [])
  const anchor = Option.getOrUndefined(decodeAnchor(raw))
  if (!anchor) return []
  const legacyRevision = "revision" in raw ? raw.revision : undefined
  const revision =
    typeof legacyRevision === "string" && /^[A-Za-z0-9_:-]{1,100}$/.test(legacyRevision)
      ? legacyRevision
      : `legacy:${createHash("sha256")
          .update(JSON.stringify([session.id, anchor]))
          .digest("hex")}`
  const marker = { revision, anchors: [anchor] }
  return encodeQueue([marker]).length <= MAX_BATCH_LENGTH ? [marker] : []
}

function encodeQueue(markers: ReadonlyArray<Marker>): string {
  return encodeURIComponent(JSON.stringify(markers))
}

/** Builds the exact batch carried by one request, leaving any excess queued for later. */
export function revertRequestOf(session: SessionLike | undefined): RevertRequest | undefined {
  const markers: Array<Marker> = []
  let value = ""
  for (const marker of revertedFromQueueOf(session).slice(0, MAX_BATCH_MARKERS)) {
    const encoded = encodeQueue([...markers, marker])
    if (encoded.length > MAX_BATCH_LENGTH) break
    markers.push(marker)
    value = encoded
  }
  return markers.length === 0 ? undefined : { value, markers }
}

/** A reply can settle only positions this request carried. An absent result leaves the position queued. */
export function acknowledgedRevertRevisions(
  sent: RevertRequest,
  headers: Readonly<Record<string, string>> | undefined,
  allowLegacy = true,
): ReadonlySet<string> {
  const results = headers?.[JOLLI_REVERT_RESULTS_HEADER]
  if (results === undefined) {
    return new Set(allowLegacy && headers?.[JOLLI_REVERT_APPLIED_HEADER] === "1" ? [sent.markers[0].revision] : [])
  }
  if (results.length > MAX_BATCH_LENGTH) return new Set()
  let decoded: string
  try {
    decoded = decodeURIComponent(results)
  } catch {
    return new Set()
  }
  const settled = Option.getOrElse(decodeResults(decoded), () => [])
  const revisions = new Set(sent.markers.map((marker) => marker.revision))
  return new Set(settled.map((result) => result.revision).filter((revision) => revisions.has(revision)))
}

export function withoutAcknowledgedReverts(session: SessionLike, revisions: ReadonlySet<string>) {
  if (revisions.size === 0) return undefined
  const queue = revertedFromQueueOf(session)
  const remaining = queue.filter((marker) => !revisions.has(marker.revision))
  if (!session.metadata || remaining.length === queue.length) return undefined
  if (remaining.length > 0)
    return { ...session.metadata, [REVERTED_FROM_KEY]: { sessionID: session.id, queue: remaining } }
  return Object.fromEntries(Object.entries(session.metadata).filter(([key]) => key !== REVERTED_FROM_KEY))
}

/** Candidate anchors are read in stored order before the local suffix is removed. */
export function revertedFromAfterUndo(input: {
  readonly sessionID: string
  readonly metadata: Record<string, unknown> | undefined
  readonly messages: ReadonlyArray<SessionV1.WithParts>
  readonly revert: { readonly messageID: string; readonly partID?: string }
}): Record<string, unknown> | undefined {
  const index = input.messages.findIndex((message) => message.info.id === input.revert.messageID)
  if (index < 0) return undefined
  const shellTurns = new Set(
    input.messages.flatMap(({ info, parts }) =>
      info.role === "user" &&
      parts.some(
        (part) => part.type === "text" && part.synthetic && part.text === "The following tool was executed by the user",
      )
        ? [info.id]
        : [],
    ),
  )
  const users = new Map<string, Candidate>()
  const messages = input.messages.map(({ info }) => {
    const candidate: Candidate = { id: info.id, possible: false, answered: false }
    if (info.role === "user") users.set(info.id, candidate)
    if (
      info.role === "assistant" &&
      !info.summary &&
      !shellTurns.has(info.parentID) &&
      isJolliProviderId(info.providerID)
    ) {
      candidate.possible = true
      candidate.answered = info.error === undefined && info.finish !== undefined
      candidate.sourceTurnId = info.parentID
      const user = users.get(info.parentID)
      if (user) {
        // Even a failed provider call can have opened the user's turn at the gateway.
        user.possible = true
        user.answered ||= candidate.answered
      }
    }
    return candidate
  })
  const target = input.messages[index]
  const partID = input.revert.partID
  const cut = partID && messages[index].possible ? target.parts.findIndex((part) => part.id === partID) : -1
  const call = (cut < 0 ? [] : target.parts.slice(cut)).find((part) => part.type === "tool")
  // A partial assistant message is retained. Only a tool call or a later message may anchor its cut.
  const exact =
    call && /^\P{Cc}{1,200}$/u.test(call.callID)
      ? {
          from: `${target.info.id}:${encodeURIComponent(call.callID.toWellFormed())}`,
          toolIndex: target.parts.filter((part) => part.type === "tool").indexOf(call),
          ...(target.info.role === "assistant" && { sourceTurnId: target.info.parentID }),
        }
      : undefined
  return appendPosition(
    { id: input.sessionID, metadata: input.metadata },
    anchorsOf(messages.slice(partID ? index + 1 : index), exact),
  )
}

/** V2 retains the boundary message and removes the suffix after it. */
export function revertedFromAfterV2Commit(
  session: SessionLike,
  history: ReadonlyArray<{
    readonly id: string
    readonly type: string
    readonly providerID: string | null
    readonly finish: string | null
  }>,
  boundaryID: string,
  revision: string,
): Record<string, unknown> | undefined {
  const boundary = history.findIndex((message) => message.id === boundaryID)
  if (boundary < 0) return undefined
  let user: Candidate | undefined
  const messages = history.map((message) => {
    const possible =
      message.type === "assistant" && message.providerID !== null && isJolliProviderId(message.providerID)
    const answered = possible && message.finish !== null && message.finish !== "error"
    const candidate: Candidate = { id: message.id, possible, answered }
    if (message.type === "user") user = candidate
    if (possible && user) {
      // The request's turn id names the last promoted user, including a batch of steers.
      candidate.sourceTurnId = user.id
      user.possible = true
      user.answered ||= answered
    }
    return candidate
  })
  return appendPosition(session, anchorsOf(messages.slice(boundary + 1)), revision)
}

function anchorsOf(removed: ReadonlyArray<Candidate>, exact?: Anchor): ReadonlyArray<Anchor> {
  const candidates = removed.filter((message) => message.possible)
  const limit = MAX_ANCHORS - (exact ? 1 : 0)
  // Reserve some space for later answered turns, so failed calls cannot crowd every likely anchor out.
  const answered = candidates.filter((message) => message.answered).slice(0, Math.floor(limit / 2))
  const picked = new Set([
    ...answered,
    ...candidates.filter((message) => !answered.includes(message)).slice(0, limit - answered.length),
  ])
  return [
    ...(exact ? [exact] : []),
    ...candidates
      .filter((message) => picked.has(message))
      .map((message) => ({
        from: message.id,
        ...(message.sourceTurnId === undefined ? {} : { sourceTurnId: message.sourceTurnId }),
      })),
  ]
}

function appendPosition(session: SessionLike, anchors: ReadonlyArray<Anchor>, revision: string = randomUUID()) {
  const bounded: Array<Anchor> = []
  for (const anchor of anchors) {
    if (encodeQueue([{ revision, anchors: [...bounded, anchor] }]).length <= MAX_BATCH_LENGTH) bounded.push(anchor)
  }
  if (bounded.length === 0) return undefined
  const queue = revertedFromQueueOf(session)
  if (queue.some((marker) => marker.revision === revision)) return undefined
  const marker = { revision, anchors: bounded }
  return { ...session.metadata, [REVERTED_FROM_KEY]: { sessionID: session.id, queue: [...queue, marker] } }
}
