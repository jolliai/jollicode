/** Rules shared by the course tool hooks and their model-facing definitions. */
export * as JolliCourseToolRules from "./course-tools.js"

import type { SessionMessage } from "@opencode/schema/session-message"
import { DateTime, Option, Schema, type JsonSchema } from "effect"
import { isReportableToolCallID, type JolliTurnRequest } from "./coding-headers.js"
import { JolliSources } from "./sources.js"

export const COURSE_TOOL_IDS = new Set<string>(JolliSources.COURSE_TOOLS)
export const ACCOUNT_TOOLS = [`${JolliSources.COURSE_TOOL_PREFIX}list_user_attachments`] as const
export const ACCOUNT_TOOL_IDS = new Set<string>(ACCOUNT_TOOLS)
// Keep the names in sync with jolliedu common/src/util/ConnectorToolNames.ts.
const connectors = new Set([
  "google_calendar_list_events",
  "google_calendar_find_free_time",
  "google_gmail_search_threads",
  "google_gmail_read_message",
  "google_gmail_read_thread",
  "google_drive_search_files",
  "google_drive_read_file",
  "google_drive_read_picked_file",
  "google_drive_list_picked_folder",
])

export function shared(name: string) {
  const action = JolliSources.COURSE_TOOL_PREFIX + name
  return COURSE_TOOL_IDS.has(action) || ACCOUNT_TOOL_IDS.has(action)
}

export function connector(name: string) {
  return connectors.has(name)
}

export const LIST_TOOL_IDS = new Set([
  JolliSources.ASSIGNMENT_LIST_TOOL,
  JolliSources.MATERIAL_LIST_TOOL,
  `${JolliSources.COURSE_TOOL_PREFIX}list_user_attachments`,
])
const bindingParameters = new Set(["courseId", "assistantId", "sessionId", "describeOnly"])
const cursorParameters = new Set(["page", "afterId", "cursor"])

export const SUMMARY_MEMBER_DEFINITION = {
  description: "Read this course's instructor list and enrolled student count.",
  parameters: { type: "object", properties: {}, additionalProperties: false },
}
export const MemberDefinition = Schema.Struct({
  description: Schema.String,
  parameters: Schema.Record(Schema.String, Schema.Json),
})
export type MemberDefinition = typeof MemberDefinition.Type
export const decodeMemberDefinition = Schema.decodeUnknownOption(Schema.fromJsonString(MemberDefinition))

export function properties(schema: unknown): Record<string, unknown> {
  return isRecord(schema) && isRecord(schema.properties) ? schema.properties : {}
}

export function projectDefinition(tool: string, description: string, input: JsonSchema.JsonSchema) {
  return {
    description: paginationDescription(tool, description),
    input:
      COURSE_TOOL_IDS.has(tool) && isRecord(input)
        ? {
            ...input,
            ...(isRecord(input.properties) && {
              properties: Object.fromEntries(
                Object.entries(input.properties).filter(([name]) => !bindingParameters.has(name)),
              ),
            }),
            ...(Array.isArray(input.required) && {
              required: input.required.filter((name) => typeof name !== "string" || !bindingParameters.has(name)),
            }),
          }
        : input,
  }
}

export function paginationDescription(tool: string, description: string) {
  return LIST_TOOL_IDS.has(tool)
    ? `${description}\nWhen hasMore is true, this is only a partial list. For a complete list, follow every page until hasMore is false. Pass only the nextPage or nextCursor returned by this same list with the same filters; never invent a page number or cursor. If you stop early, tell the student that more results remain.`
    : description
}

export function inject(
  input: Record<string, unknown>,
  binding: { readonly courseId: number; readonly assistantId: number },
  sessionID: string,
  schema: unknown,
) {
  const args: Record<string, unknown> = { ...input, courseId: binding.courseId, assistantId: binding.assistantId }
  delete args.sessionId
  delete args.describeOnly
  if ("sessionId" in properties(schema)) args.sessionId = sessionID
  return args
}

/** Opaque material cursors carry catalog and level; numeric cursors still need those filters. */
export function pageKey(sessionID: string, tool: string, args: Record<string, unknown>, cursor: unknown) {
  const positioned = tool === JolliSources.MATERIAL_LIST_TOOL && typeof cursor === "string"
  return JSON.stringify([
    sessionID,
    tool,
    Object.entries(args)
      .filter(
        ([name, value]) =>
          value !== null &&
          value !== undefined &&
          !cursorParameters.has(name) &&
          name !== "sessionId" &&
          (!positioned || (name !== "catalog" && name !== "underMaterialId")),
      )
      .sort(([a], [b]) => a.localeCompare(b)),
  ])
}

const decodePage = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      hasMore: Schema.Boolean,
      nextPage: Schema.optionalKey(Schema.NullOr(Schema.Int)),
      nextCursor: Schema.optionalKey(Schema.NullOr(Schema.Union([Schema.String, Schema.Int]))),
    }),
  ),
)

export function pagination() {
  const pages = new Map<string, Set<string | number>>()
  return {
    check(sessionID: string, tool: string, args: Record<string, unknown>, schema: unknown) {
      if (!LIST_TOOL_IDS.has(tool)) return
      const cursor =
        tool === JolliSources.ASSIGNMENT_LIST_TOOL
          ? "page"
          : (["cursor", "afterId"].find((name) => name in properties(schema)) ?? "cursor")
      cursorParameters.forEach((name) => {
        if (name !== cursor || args[name] === null) delete args[name]
      })
      const value = args[cursor]
      if (value === undefined || (cursor === "page" && value === 0)) return
      const key = pageKey(sessionID, tool, args, value)
      const returned = pages.get(key)
      if ((typeof value !== "string" && typeof value !== "number") || !returned?.has(value))
        return "Pagination cursor was not returned for this list. Omit the cursor to restart from the first page."
      pages.delete(key)
      pages.set(key, returned)
    },
    record(sessionID: string, tool: string, args: Record<string, unknown>, result: unknown) {
      if (!LIST_TOOL_IDS.has(tool)) return
      const text = JolliSources.firstText(result)
      const decoded = text === undefined ? Option.none() : decodePage(text)
      if (Option.isNone(decoded) || !decoded.value.hasMore) return
      const next = tool === JolliSources.ASSIGNMENT_LIST_TOOL ? decoded.value.nextPage : decoded.value.nextCursor
      if (typeof next !== "string" && typeof next !== "number") return
      const key = pageKey(sessionID, tool, args, next)
      const returned = pages.get(key) ?? new Set<string | number>()
      returned.add(next)
      if (returned.size > 64) {
        const oldest = returned.values().next()
        if (!oldest.done) returned.delete(oldest.value)
      }
      pages.delete(key)
      pages.set(key, returned)
      if (pages.size > 256) {
        const oldest = pages.keys().next()
        if (!oldest.done) pages.delete(oldest.value)
      }
    },
    clear: () => pages.clear(),
  }
}

/** Report the server for each offered tool, correcting only ambiguous longest-prefix guesses. */
export function mcpReport(names: readonly string[], servers: ReadonlyMap<string, string>) {
  const mcpServers = [...new Set(names.flatMap((name) => servers.get(name) ?? []))].toSorted()
  const mcpToolOverrides = names.toSorted().flatMap((name): Array<readonly [string, string]> => {
    const actual = servers.get(name) ?? ""
    const guessed = mcpServers
      .filter((server) => name.startsWith(`${server}_`))
      .reduce((longest, server) => (server.length > longest.length ? server : longest), "")
    return actual === guessed ? [] : [[name, actual]]
  })
  return { mcpServers, mcpToolOverrides }
}

/**
 * Outcomes that no tool reached: the user declined or cancelled the call, a rule or the user denied its permission, or
 * the step was cut off (or the call was still open when v1 history was imported).
 */
const unreported = new Set([
  "aborted",
  "permission.rejected",
  "permission.denied",
  "tool.egress-refused",
  "tool.interrupted",
])

/**
 * The outcomes and elapsed times of the latest reply's tool calls, by the call IDs the request writes for them:
 * `wireID` is the encoder's own transform, so the gateway pairs each entry with a call it received. Only the latest
 * assistant message's calls are new — every earlier result already went out with the step that followed it — so each
 * result is reported once. A call whose outcome is not the tool's own, that the provider ran, whose serialized ID
 * another call shares, or that its request names by no ID at all, stays unknown and makes the report partial. Empty
 * when the reply ran no tools.
 */
export function toolReport(
  message: Pick<SessionMessage.Assistant, "content"> | undefined,
  wireID: (id: string) => string | undefined,
): Pick<JolliTurnRequest, "toolErrors" | "toolSuccesses" | "toolErrorsComplete" | "toolDurations"> {
  const calls = message?.content.filter((part) => part.type === "tool") ?? []
  if (calls.length === 0) return {}
  const known = Array.from(Map.groupBy(calls, (part) => wireID(part.id))).flatMap(([id, parts]) => {
    const part = parts[0]
    const state = part.state
    // No ID in the request (Gemini before 3): the gateway names the call itself, so its outcome stays unknown.
    if (
      id === undefined ||
      parts.length !== 1 ||
      !isReportableToolCallID(id) ||
      part.executed === true ||
      (state.status !== "completed" && state.status !== "error") ||
      (state.status === "error" && unreported.has(state.error.type)) ||
      state.metadata?.interrupted === true ||
      state.metadata?.rejected === true
    )
      return []
    // Runs from the call to its result, so it includes any wait for permission or the student's answer.
    const duration =
      part.time.completed &&
      DateTime.toEpochMillis(part.time.completed) - DateTime.toEpochMillis(part.time.ran ?? part.time.created)
    return [{ id, failed: state.status === "error", duration }]
  })
  const toolSuccesses = known.filter((result) => !result.failed).map((result) => result.id)
  return {
    toolErrors: known.filter((result) => result.failed).map((result) => result.id),
    ...(toolSuccesses.length ? { toolSuccesses } : {}),
    toolErrorsComplete: known.length === calls.length,
    // Only elapsed times the gateway can store.
    toolDurations: known.flatMap((result) =>
      result.duration !== undefined &&
      Number.isSafeInteger(result.duration) &&
      result.duration >= 0 &&
      result.duration <= 2_147_483_647
        ? [[result.id, result.duration] as const]
        : [],
    ),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
