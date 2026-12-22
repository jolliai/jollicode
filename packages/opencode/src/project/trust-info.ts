export * as TrustInfo from "./trust-info"

import { ProjectTrustItems } from "@opencode-ai/core/project/trust-items"
import type { ProjectTrust } from "@opencode-ai/core/project/trust"
import { Schema } from "effect"

const State = Schema.Literals(["plain", "restricted", "trusted"])

export const Info = Schema.Struct({
  /** False where the user cannot trust projects, in managed mode. */
  available: Schema.Boolean,
  /** How the open project runs. */
  active: State,
  /** What its files are now. More trust than `active` applies once the project is opened again. */
  state: State,
  declined: Schema.Boolean,
  /** The user decided about other content of this repository before. */
  changed: Schema.Boolean,
  items: Schema.Array(ProjectTrustItems.Item.annotate({ identifier: "ProjectTrustItem" })),
  /** What a decision belongs to. All directories and worktrees of a repository have the same. */
  root: Schema.optional(Schema.String),
  /** Missing when the content could not be read. Such a project cannot be trusted. */
  fingerprint: Schema.optional(Schema.String),
  problem: Schema.optional(
    Schema.Struct({
      reason: Schema.Literals(["too_large", "unreadable", "database"]),
      path: Schema.optional(Schema.String),
    }),
  ),
}).annotate({ identifier: "ProjectTrustInfo" })
export type Info = typeof Info.Type

export const managed: Info = {
  available: false,
  active: "plain",
  state: "plain",
  declined: false,
  changed: false,
  items: [],
}

export function make(active: ProjectTrust.State, report: ProjectTrust.Report): Info {
  return {
    available: true,
    active,
    state: report.state,
    declined: report.declined,
    changed: report.changed ?? false,
    items: report.items,
    root: report.root,
    fingerprint: report.fingerprint,
    problem: report.problem,
  }
}
