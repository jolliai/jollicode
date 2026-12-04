/** Private authorization for the native MCP permission request, scoped to one actual tool execution. */
export * as JolliCourseToolPolicy from "./course-tool-policy.js"

import type { Session } from "@opencode/schema/session"
import { Context, type Effect } from "effect"

export const Current = Context.Reference<
  { readonly sessionID: Session.ID; readonly action: string; readonly valid: Effect.Effect<boolean> } | undefined
>("@opencode/JolliCourseToolPolicy", { defaultValue: () => undefined })
