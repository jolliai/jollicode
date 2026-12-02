import type { StudentAssignmentPart } from "./gateway-wire.js"
import { isAgentPart, requiresExplicitSubmit } from "./assignment.js"

/** An unknown or non-agent task preserves explicit submission; only an agent's known policy can disable it. */
export function explicitSubmitFor(part: StudentAssignmentPart | undefined) {
  return !part || !isAgentPart(part) || requiresExplicitSubmit(part)
}

export * as JolliTaskMode from "./task-mode.js"
