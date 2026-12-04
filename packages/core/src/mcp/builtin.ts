export * as McpBuiltin from "./builtin.js"

import type { Session } from "@opencode/schema/session"
import { Context, type Effect } from "effect"

/** Host capabilities never enter the public plugin or client MCP APIs. */
export const jolliedu = Object.freeze({})

/** Private to one host tool invocation; the SDK transport never needs to inherit this context. */
export const Invocation = Context.Reference<
  | {
      readonly server: string
      readonly action: string
      readonly sessionID: Session.ID
      readonly valid: Effect.Effect<boolean>
    }
  | undefined
>("@opencode/McpBuiltin.Invocation", { defaultValue: () => undefined })

/** Reservations exist before any Location or plugin starts accepting clients. */
export function reserved(name: string) {
  const normalized = name.replace(/[^a-zA-Z0-9_-]/g, "_")
  return normalized === "jolliedu" || normalized.startsWith("jolliedu_") ? jolliedu : undefined
}
