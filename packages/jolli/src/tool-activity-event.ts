/**
 * ONE TOOL CALL AS THE SCHOOL'S ACTIVITY REPORT SEES IT: metadata only. No arguments, outputs, file paths or command
 * text, not even a redacted summary.
 *
 * ⚠ AN EXECUTION ID IS ITS OWN. It is minted for the record as it opens (Core generates a random UUID), never derived
 * from a message, call or request ID: a model-switch retry reuses the assistant message and its call IDs, and two
 * identical parallel calls can share them. This is not the provider call ID the step's tool report pairs results by.
 *
 * ⚠ THE BROWSER APP IMPORTS THIS FILE. Keep it to schemas and plain values: nothing here may reach a host service or a
 * Node builtin.
 */
export * as JolliToolActivityEvent from "./tool-activity-event.js"

import { Schema } from "effect"
import type { OrgScope } from "./org-scoped-id.js"

/** What the student is told before reporting starts. Changing the words means raising the version. */
export const TOOL_ACTIVITY_NOTICE =
  "Jolli Code sends your school an activity report for your course sessions. The report includes tool names, times and outcomes. It excludes code, command text, file contents and messages."
export const TOOL_ACTIVITY_NOTICE_VERSION = 1
/**
 * The same disclosure where it is always on show — the account menu, the sign-out dialog — for students whose school
 * may not have reporting on. Conditional, because those places cannot say which it is; the notice above is shown only
 * once reporting is on, and states it.
 */
export const TOOL_ACTIVITY_ACCOUNT_NOTE =
  "If your school turns it on, Jolli Code sends your school an activity report for your course sessions. The report includes tool names, times and outcomes. It excludes code, command text, file contents and messages."

/** The queue's name for an org scope: `tenant:org`, or empty for none. */
export function scopeKey(org: OrgScope | undefined) {
  return org ? `${org.tenantSlug}:${org.orgSlug}` : ""
}

export const Kind = Schema.Literals(["builtin", "skill", "subagent", "mcp"])
export type Kind = typeof Kind.Type
export const Initiator = Schema.Literals(["agent", "user"])
export type Initiator = typeof Initiator.Type
export const Status = Schema.Literals(["completed", "failed", "denied", "interrupted"])
export type Status = typeof Status.Type
export const Permission = Schema.Literals(["none", "granted", "rejected", "unanswered"])
export type Permission = typeof Permission.Type
export const DeniedBy = Schema.Literals(["guard", "rule", "permission", "question"])
export type DeniedBy = typeof DeniedBy.Type
export const Guard = Schema.Literals([
  "refused",
  "allowed",
  "shadow",
  "not_outlet",
  "off",
  "not_applicable",
  "incomplete",
])
export type Guard = typeof Guard.Type
export const GuardRefusal = Schema.Literals(["refused", "closed", "unchecked"])
export type GuardRefusal = typeof GuardRefusal.Type
export const Surface = Schema.Literals(["desktop", "managed_cli", "cli"])
export type Surface = typeof Surface.Type

/** The event's JSON is the upload's element and the queue's payload, so its keys are the wire's. */
export const ToolEvent = Schema.Struct({
  sessionId: Schema.String,
  executionId: Schema.String,
  /** The code-mode call a child ran under; its own ID is `${parent}/${index}`, see {@link childExecutionID}. */
  parentExecutionId: Schema.NullOr(Schema.String),
  /** The gateway request of the step that made the call; a code-mode child never pairs with one. */
  requestId: Schema.NullOr(Schema.String),
  /** The call's per-name ordinal in its gateway step, given only with `requestId`. */
  toolIndex: Schema.NullOr(Schema.Int),
  tool: Schema.String,
  kind: Kind,
  ref: Schema.NullOr(Schema.String),
  mcpServer: Schema.NullOr(Schema.String),
  initiator: Initiator,
  status: Status,
  executed: Schema.Boolean,
  permission: Permission,
  deniedBy: Schema.NullOr(DeniedBy),
  guard: Guard,
  guardRefusal: Schema.NullOr(GuardRefusal),
  /** ISO-8601 instants. */
  startedAt: Schema.String,
  endedAt: Schema.String,
  providerId: Schema.NullOr(Schema.String),
  modelId: Schema.NullOr(Schema.String),
  surface: Surface,
  clientVersion: Schema.String,
  /** The settings `since` the event was captured under. */
  since: Schema.String,
})
export type ToolEvent = typeof ToolEvent.Type

/** Reads a queued payload back; `None` for one this version cannot send. */
export const decode = Schema.decodeUnknownOption(Schema.fromJsonString(ToolEvent))

/**
 * A code-mode child's execution ID: the parent's and the interpreter's 0-based call index. An index names one record,
 * so a child asked for twice is the same child.
 */
export function childExecutionID(parent: string, index: number) {
  return `${parent}/${index}`
}

/** How a call ended, as Core reads it from the tool's exit; a guard refusal is the guard's own verdict. */
export type End =
  | { readonly type: "completed" }
  | { readonly type: "failed" }
  | { readonly type: "interrupted" }
  | { readonly type: "denied"; readonly by: Exclude<DeniedBy, "guard"> }

/** The call's status: a guard refusal first, whatever the tool did after; then the call's own end. */
export function outcome(guard: Guard, end: End): { readonly status: Status; readonly deniedBy: DeniedBy | null } {
  if (guard === "refused") return { status: "denied", deniedBy: "guard" }
  if (end.type === "denied") return { status: "denied", deniedBy: end.by }
  return { status: end.type, deniedBy: null }
}

/**
 * What the call's permission prompts came to. A rejection outweighs a grant, and a prompt left open (an interrupt or a
 * shutdown ended it) is unanswered; a deny rule refuses before any prompt, so it is `none`.
 */
export function permission(asks: {
  readonly open: number
  readonly granted: number
  readonly rejected: number
}): Permission {
  if (asks.rejected > 0) return "rejected"
  if (asks.open > 0) return "unanswered"
  if (asks.granted > 0) return "granted"
  return "none"
}

const MAX_TOOL = 128
const MAX_REF = 100
const MAX_SERVER = 64

/**
 * The tool's kind and what it names. An MCP tool names its server and its name there; a skill or subagent names `ref`
 * only when the caller has checked it against what this client has loaded — never the model's text as such.
 */
export function catalog(tool: string, mcpServer: string | undefined, known: string | null) {
  const of = (kind: Kind, ref: string | null) => ({
    tool: tool.slice(0, MAX_TOOL),
    kind,
    ref: ref === null ? null : ref.slice(0, MAX_REF),
    mcpServer: mcpServer === undefined ? null : mcpServer.slice(0, MAX_SERVER),
  })
  if (mcpServer !== undefined) return of("mcp", tool.slice(mcpServer.length + 1))
  if (tool === "skill") return of("skill", known)
  if (tool === "subagent") return of("subagent", known)
  return of("builtin", tool)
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
 * ⚠ ONE NAME OUT OF LINE REFUSES THE WHOLE BATCH, and a refused batch is never sent again — up to 99 unrelated calls
 * would go with it. So a name the upload's pattern cannot carry is checked here, before the event is queued: an
 * optional one (a nested subagent's `nested/child`, a model's) is sent as `null`, and an event whose tool name cannot be
 * carried is not queued. The patterns are the upload's own.
 */
export function wireSafe(event: ToolEvent): ToolEvent | undefined {
  if (fits(event.tool, WIRE_NAME, MAX_TOOL) === null) return undefined
  return {
    ...event,
    ref: fits(event.ref, WIRE_NAME, MAX_REF),
    mcpServer: fits(event.mcpServer, WIRE_NAME, MAX_SERVER),
    providerId: fits(event.providerId, WIRE_MODEL, 100),
    modelId: fits(event.modelId, WIRE_MODEL, 100),
    clientVersion: WIRE_VERSION.test(event.clientVersion) ? event.clientVersion : "unknown",
  }
}

/** The queued payload of an event the upload accepts, with its UTF-8 size for the queue's byte budget. */
export function encode(event: ToolEvent) {
  const safe = wireSafe(event)
  if (!safe) return undefined
  const payload = JSON.stringify(safe)
  return { event: safe, payload, bytes: new TextEncoder().encode(payload).byteLength }
}
