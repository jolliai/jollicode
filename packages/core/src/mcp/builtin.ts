export * as McpBuiltin from "./builtin.js"

import type { Session } from "@opencode/schema/session"
import { Context, Effect } from "effect"

/** Host capabilities never enter the public plugin or client MCP APIs. */
export const jolliedu = Object.freeze({})

/** Private to one host tool invocation; the SDK transport never needs to inherit this context. */
export const Invocation = Context.Reference<
  | {
      readonly server: string
      readonly action: string
      readonly sessionID: Session.ID
      readonly valid: Effect.Effect<boolean>
      readonly directory?: string
    }
  | undefined
>("@opencode/McpBuiltin.Invocation", { defaultValue: () => undefined })

/** Reservations exist before any Location or plugin starts accepting clients. */
export function reserved(name: string) {
  const normalized = name.replace(/[^a-zA-Z0-9_-]/g, "_")
  return normalized === "jolliedu" || normalized.startsWith("jolliedu_") ? jolliedu : undefined
}

// The SDK fetch runs outside the Effect context. Correlate only the lifetime of this authorized call,
// so concurrent steps of the same session cannot borrow each other's connector directory.
const calls = new Map<string, { readonly action: string; readonly directory: string }>()

export function withConnector<A, E>(action: string, directory: string, send: (id: string) => Effect.Effect<A, E>) {
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      const id = crypto.randomUUID()
      calls.set(id, { action, directory })
      return id
    }),
    send,
    (id) => Effect.sync(() => calls.delete(id)),
  )
}

export function permits(id: unknown, action: string, directory: string) {
  const call = typeof id === "string" ? calls.get(id) : undefined
  return call?.action === action && call.directory === directory
}
