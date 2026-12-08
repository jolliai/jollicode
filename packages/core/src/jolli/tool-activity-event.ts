/**
 * ONE TOOL CALL AS THE SCHOOL'S ACTIVITY REPORT SEES IT: metadata only. No arguments, outputs, file paths
 * or command text, not even a redacted summary.
 *
 * ⚠ THE BROWSER APP IMPORTS THIS FILE. Keep it to types and plain values: nothing here may reach `Flag` or a
 * Node builtin.
 */
export * as JolliToolActivityEvent from "./tool-activity-event"

import type { OrgScope } from "./org-scoped-id"

/** What the student is told before reporting starts. Changing the words means raising the version. */
export const TOOL_ACTIVITY_NOTICE =
  "Jolli Code sends your school an activity report for your course sessions. The report includes tool names, times and outcomes. It excludes code, command text, file contents and messages."
export const TOOL_ACTIVITY_NOTICE_VERSION = 1
/**
 * The same disclosure where it is always on show — the account menu, the sign-out dialog — for students whose
 * school may not have reporting on. Conditional, because those places cannot say which it is; the notice above
 * is shown only once reporting is on, and states it.
 */
export const TOOL_ACTIVITY_ACCOUNT_NOTE =
  "If your school turns it on, Jolli Code sends your school an activity report for your course sessions. The report includes tool names, times and outcomes. It excludes code, command text, file contents and messages."

/** The queue's name for an org scope: `tenant:org`, or empty for none. */
export function scopeKey(org: OrgScope | undefined): string {
  return org ? `${org.tenantSlug}:${org.orgSlug}` : ""
}

export type Kind = "builtin" | "skill" | "subagent" | "mcp"
export type Initiator = "agent" | "user"
export type Status = "completed" | "failed" | "denied" | "interrupted"
export type Permission = "none" | "granted" | "rejected" | "unanswered"
export type DeniedBy = "guard" | "rule" | "permission" | "question"
export type Guard = "refused" | "allowed" | "shadow" | "not_outlet" | "off" | "not_applicable" | "incomplete"
export type GuardRefusal = "refused" | "closed" | "unchecked"
export type Surface = "desktop" | "managed_cli" | "cli"

export interface ToolEvent {
  readonly sessionId: string
  readonly executionId: string
  readonly parentExecutionId: string | null
  readonly requestId: string | null
  readonly toolIndex: number | null
  readonly tool: string
  readonly kind: Kind
  readonly ref: string | null
  readonly mcpServer: string | null
  readonly initiator: Initiator
  readonly status: Status
  readonly executed: boolean
  readonly permission: Permission
  readonly deniedBy: DeniedBy | null
  readonly guard: Guard
  readonly guardRefusal: GuardRefusal | null
  /** ISO-8601 instants. */
  readonly startedAt: string
  readonly endedAt: string
  readonly providerId: string | null
  readonly modelId: string | null
  readonly surface: Surface
  readonly clientVersion: string
  /** The settings `since` the event was captured under. */
  readonly since: string
}

/** A tool, skill, subagent or MCP server name as the upload accepts it: no spaces, and no `/` or `@`. */
const WIRE_NAME = /^[A-Za-z0-9_.:-]+$/
/** A provider or model name as the upload accepts it; `/` and `@` belong to model names. */
const WIRE_MODEL = /^[A-Za-z0-9_.:@/-]+$/
const WIRE_VERSION = /^[0-9A-Za-z.+-]{1,40}$/

function fits(value: string | null, pattern: RegExp, max: number) {
  return value !== null && value.length <= max && pattern.test(value) ? value : null
}

/**
 * The event as the upload will accept it, or `undefined` when it cannot be sent at all.
 *
 * ⚠ ONE NAME OUT OF LINE REFUSES THE WHOLE BATCH, and a refused batch is never sent again — up to 99 unrelated
 * calls would go with it. So a name the upload's pattern cannot carry is checked here, before the event is
 * queued: an optional one (a nested subagent's `nested/child`, a model's) is sent as `null`, and an event
 * whose tool name cannot be carried is not queued. The patterns are the upload's own.
 */
export function wireSafe(event: ToolEvent): ToolEvent | undefined {
  if (fits(event.tool, WIRE_NAME, 128) === null) return undefined
  return {
    ...event,
    ref: fits(event.ref, WIRE_NAME, 100),
    mcpServer: fits(event.mcpServer, WIRE_NAME, 64),
    providerId: fits(event.providerId, WIRE_MODEL, 100),
    modelId: fits(event.modelId, WIRE_MODEL, 100),
    clientVersion: WIRE_VERSION.test(event.clientVersion) ? event.clientVersion : "unknown",
  }
}
