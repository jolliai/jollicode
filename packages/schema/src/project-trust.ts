export * as ProjectTrustSchema from "./project-trust.js"

import { Schema } from "effect"

export const Kind = Schema.Literals([
  "plugin",
  "tool",
  "mcp",
  "lsp",
  "formatter",
  "tui_plugin",
  "command",
  "agent",
  "skill",
  "setting",
  "variable",
  "dependencies",
])
export type Kind = typeof Kind.Type

export const Item = Schema.Struct({
  kind: Kind,
  path: Schema.String,
  /** The full command, address, package or field name. Untrusted text: pass it through `ProjectTrustText.printable` before showing it. */
  detail: Schema.optional(Schema.String),
})
export type Item = typeof Item.Type

export const State = Schema.Literals(["plain", "restricted", "trusted"])
export type State = typeof State.Type

export const Report = Schema.Struct({
  available: Schema.Boolean,
  active: State,
  state: State,
  declined: Schema.Boolean,
  fingerprint: Schema.optional(Schema.String),
  items: Schema.Array(Item),
  problem: Schema.optional(
    Schema.Struct({
      reason: Schema.Literals(["too_large", "unreadable", "database"]),
      /** Where the check stopped. Untrusted text, like `Item.detail`. */
      path: Schema.optional(Schema.String),
    }),
  ),
}).annotate({ identifier: "ProjectTrustReport" })
export type Report = typeof Report.Type
