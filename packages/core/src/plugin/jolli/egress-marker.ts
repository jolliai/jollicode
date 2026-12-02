/**
 * THE MARKER A JOLLI CODE REFUSAL OPENS WITH: `[jolli-egress-guard:<kind>:<tag>] <body>`.
 *
 * ⚠ THE PREFIX AND THE FORMAT ARE PERMANENT, AND THE GATEWAY HOLDS THE SAME CONSTANTS. They are never in
 * the rule table: a client that falls back to its bundled table, or runs an older engine, would otherwise
 * write a marker the gateway does not read. Only the body after the marker may come from the table.
 *
 * ⚠ THE TAG PROVES THE REFUSAL WAS WRITTEN HERE. It is the first 16 bytes, in base64url, of the HMAC-SHA256
 * of the call's identity under the key the gateway gave its step, which the agent never sees. Without a
 * key the tag is `-`, which the gateway reads as no refusal at all.
 */
export * as JolliEgressMarker from "./egress-marker.js"

import { createHmac } from "node:crypto"

export const MARKER_PREFIX = "[jolli-egress-guard:"

import type { RefusalKind } from "@opencode/jolli/egress-report"
export type { RefusalKind } from "@opencode/jolli/egress-report"

/** One call of one step: the step's request id, the tool's name and its ordinal among that tool's calls. */
export interface CallIdentity {
  readonly requestId: string
  readonly toolName: string
  readonly toolIndex: number
}

/** How many bytes of the HMAC a tag keeps: 16 bytes, 22 base64url characters. */
const TAG_BYTES = 16

/** The tag of a refusal of one call, under its step's key. */
export function refusalTag(key: Uint8Array, id: CallIdentity): string {
  return createHmac("sha256", key)
    .update(`${id.requestId}\n${id.toolName}\n${id.toolIndex}`)
    .digest()
    .subarray(0, TAG_BYTES)
    .toString("base64url")
}

/** The text a refused call answers the model with; `-` stands for the tag when there is none. */
export function refusalText(kind: RefusalKind, tag: string | undefined, body: string): string {
  return `${MARKER_PREFIX}${kind}:${tag ?? "-"}] ${body}`
}
