/** Private authorization for the native MCP permission request, scoped to one actual tool execution. */
export * as JolliCourseToolPolicy from "./course-tool-policy.js"

import type { Session } from "@opencode/schema/session"
import { Context, type Effect } from "effect"

export const Current = Context.Reference<
  { readonly sessionID: Session.ID; readonly action: string; readonly valid: Effect.Effect<boolean> } | undefined
>("@opencode/JolliCourseToolPolicy", { defaultValue: () => undefined })

// Bind the placement to its exact snapshot and request. A concurrent refresh may prepare another
// snapshot for the same session before an earlier tool call finishes.
export interface Step {
  readonly allowed: ReadonlySet<string>
  readonly key?: string
  readonly connectors: ReadonlySet<string>
}

const steps = new WeakMap<object, Step>()

export function remember(owner: object, step: Step) {
  steps.set(owner, step)
}

export function inherit(owner: object | undefined, next: object) {
  const step = owner && steps.get(owner)
  if (step) steps.set(next, step)
}

export function of(owner: object | undefined) {
  return owner && steps.get(owner)
}
