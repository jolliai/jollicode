import { createHmac } from "node:crypto"
import type { EgressMode } from "@opencode/jolli/egress-step"

export interface ChildReceipt {
  readonly conversationId: string
  readonly requestId: string
  readonly parentCallId: string
  readonly toolName: "fetch" | "shell"
  readonly toolIndex: number
  readonly mode: EgressMode
  readonly kind: "allowed" | "shadow_match" | "refused" | "closed" | "unchecked"
  readonly engine: number
  readonly rules: string
}

export function childReceiptTag(key: Uint8Array, receipt: ChildReceipt) {
  return createHmac("sha256", key)
    .update(
      JSON.stringify([
        "jolli:codemode-egress-receipt:v1",
        receipt.conversationId,
        receipt.requestId,
        receipt.parentCallId,
        receipt.toolName,
        receipt.toolIndex,
        receipt.mode,
        receipt.kind,
        receipt.engine,
        receipt.rules,
      ]),
    )
    .digest("base64url")
}
