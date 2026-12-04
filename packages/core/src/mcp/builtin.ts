export * as McpBuiltin from "./builtin.js"

/** Host capabilities never enter the public plugin or client MCP APIs. */
export const jolliedu = Object.freeze({})

/** Reservations exist before any Location or plugin starts accepting clients. */
export function reserved(name: string) {
  const normalized = name.replace(/[^a-zA-Z0-9_-]/g, "_")
  return normalized === "jolliedu" || normalized.startsWith("jolliedu_") ? jolliedu : undefined
}
