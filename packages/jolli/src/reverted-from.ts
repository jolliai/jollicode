import { Option, Result, Schema } from "effect"
import { isJolliProviderId } from "./gateway-config.js"

/**
 * Committed local undo positions, in order, until the gateway settles each one. A response can be
 * lost after the gateway applied a cut; replacing that cut with a later one, or coalescing cuts by
 * position, could leave rows from either cut visible in the gateway transcript.
 */
export const JOLLI_REVERT_QUEUE_HEADER = "x-jolli-revert-queue"
/** The revisions the gateway applied, or found nothing to apply for, from the queue it received. */
export const JOLLI_REVERT_RESULTS_HEADER = "x-jolli-revert-results"
/** An older gateway's acknowledgement of the first queued position only. */
export const JOLLI_REVERT_APPLIED_HEADER = "x-jolli-revert-applied"
/** An older gateway's single cut: everything from this message id is undone. */
export const JOLLI_REVERTED_FROM_HEADER = "x-jolli-reverted-from"
/** The tool's zero-based position in its reply, for providers whose gateway call IDs differ. */
export const JOLLI_REVERT_TOOL_INDEX_HEADER = "x-jolli-revert-tool-index"

const MAX_BATCH_LENGTH = 6144
const MAX_BATCH_MARKERS = 8
const MAX_ANCHORS = 8
const REVISION = /^[A-Za-z0-9_:-]{1,100}$/

/** A whole message, or a message and percent-encoded tool call id. */
export interface RevertAnchor {
  readonly from: string
  readonly toolIndex?: number
  /** Identifies the owning turn when the gateway has not persisted the assistant reply yet. */
  readonly sourceTurnId?: string
}

export interface RevertMarker {
  readonly revision: string
  readonly anchors: ReadonlyArray<RevertAnchor>
}

/** The exact markers one request carries, and their encoded header value. */
export interface RevertBatch {
  readonly value: string
  readonly markers: ReadonlyArray<RevertMarker>
}

/** What anchor selection reads of one stored transcript message. */
export interface TranscriptMessage {
  readonly id: string
  readonly type: string
  readonly providerID: string | null
  readonly finish: string | null
  readonly failed: boolean
}

interface Candidate {
  readonly id: string
  possible: boolean
  answered: boolean
  sourceTurnId?: string
}

const decodeResults = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ revision: Schema.String, status: Schema.Literals(["applied", "missing"]) })),
  ),
)

/**
 * The gateway anchors an undo removes, read in stored order while the messages still exist. The boundary message is
 * removed with everything after it, so it is a candidate too. Only Jolli turns can anchor a cut; a user message can
 * once a Jolli request ran for it, as the turn id that request named.
 */
export function removedAnchors(
  history: ReadonlyArray<TranscriptMessage>,
  boundaryID: string,
  forkPrefix?: string,
): ReadonlyArray<RevertAnchor> {
  const boundary = history.findIndex((message) => message.id === boundaryID)
  if (boundary < 0) return []
  const turn: { user?: Candidate } = {}
  const candidates = history.map((message) => {
    const possible =
      message.type === "assistant" && message.providerID !== null && isJolliProviderId(message.providerID)
    const answered = possible && message.finish !== null && message.finish !== "error" && !message.failed
    const candidate: Candidate = { id: message.id, possible, answered }
    if (message.type === "user") turn.user = candidate
    if (possible && turn.user) {
      // The request's turn id names the last promoted user, including a batch of steers.
      candidate.sourceTurnId = turn.user.id
      turn.user.possible = true
      turn.user.answered ||= answered
    }
    return candidate
  })
  const possible = candidates.slice(boundary).filter((candidate) => candidate.possible)
  // A fork assigns fresh local IDs to inherited history. Prefer anchors actually sent by this fork
  // before applying the cap, retaining the original fallback for cuts consisting only of copies.
  const native = forkPrefix ? possible.filter((candidate) => !candidate.id.startsWith(forkPrefix)) : possible
  const removed = native.length ? native : possible
  // Reserve some space for answered turns, so failed calls cannot crowd every likely anchor out.
  const answered = removed.filter((candidate) => candidate.answered).slice(0, Math.floor(MAX_ANCHORS / 2))
  const picked = new Set([
    ...answered,
    ...removed.filter((candidate) => !answered.includes(candidate)).slice(0, MAX_ANCHORS - answered.length),
  ])
  return removed
    .filter((candidate) => picked.has(candidate))
    .map((candidate) => ({
      from: candidate.id,
      ...(candidate.sourceTurnId === undefined ? {} : { sourceTurnId: candidate.sourceTurnId }),
    }))
}

/** One committed undo, keeping only the anchors that fit a request on their own. */
export function revertMarker(revision: string, anchors: ReadonlyArray<RevertAnchor>): RevertMarker | undefined {
  if (!REVISION.test(revision)) return undefined
  const bounded = anchors
    .slice(0, MAX_ANCHORS)
    .reduce<
      ReadonlyArray<RevertAnchor>
    >((kept, anchor) => (encode([{ revision, anchors: [...kept, anchor] }]).length <= MAX_BATCH_LENGTH ? [...kept, anchor] : kept), [])
  return bounded.length === 0 ? undefined : { revision, anchors: bounded }
}

/** The exact batch one request carries, in queue order; anything past the limits stays queued for later. */
export function revertBatch(queue: ReadonlyArray<RevertMarker>): RevertBatch | undefined {
  const markers: Array<RevertMarker> = []
  for (const marker of queue.slice(0, MAX_BATCH_MARKERS)) {
    if (encode([...markers, marker]).length > MAX_BATCH_LENGTH) break
    markers.push(marker)
  }
  return markers.length === 0 ? undefined : { value: encode(markers), markers }
}

/** The queue header, and an older gateway's single cut when its first anchor can travel as a plain header. */
export function revertHeaders(batch: RevertBatch | undefined): Record<string, string> {
  if (!batch) return {}
  const first = batch.markers[0].anchors[0]
  const legacy = /^[!-~]+$/.test(first.from) ? first : undefined
  return {
    [JOLLI_REVERT_QUEUE_HEADER]: batch.value,
    ...(legacy ? { [JOLLI_REVERTED_FROM_HEADER]: legacy.from } : {}),
    ...(legacy?.toolIndex !== undefined ? { [JOLLI_REVERT_TOOL_INDEX_HEADER]: String(legacy.toolIndex) } : {}),
  }
}

/**
 * The revisions a reply settles: only ones this request carried, applied or missing alike. An absent or unreadable
 * result leaves every position queued. The legacy acknowledgement settles only the first marker, and only when the
 * caller trusts it (a successful status).
 */
export function settledRevisions(
  sent: RevertBatch,
  headers: Readonly<Record<string, string | undefined>>,
  allowLegacy: boolean,
): ReadonlySet<string> {
  const results = headers[JOLLI_REVERT_RESULTS_HEADER]
  if (results === undefined)
    return new Set(allowLegacy && headers[JOLLI_REVERT_APPLIED_HEADER] === "1" ? [sent.markers[0].revision] : [])
  if (results.length > MAX_BATCH_LENGTH) return new Set()
  const decoded = decodeComponent(results)
  if (decoded === undefined) return new Set()
  const carried = new Set(sent.markers.map((marker) => marker.revision))
  return new Set(
    Option.getOrElse(decodeResults(decoded), () => [])
      .map((result) => result.revision)
      .filter((revision) => carried.has(revision)),
  )
}

function encode(markers: ReadonlyArray<RevertMarker>) {
  return encodeURIComponent(JSON.stringify(markers))
}

function decodeComponent(value: string) {
  return Result.getOrUndefined(Result.try(() => decodeURIComponent(value)))
}
