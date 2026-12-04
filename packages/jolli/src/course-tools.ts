/** Rules shared by the course tool hooks and their model-facing definitions. */
export * as JolliCourseToolRules from "./course-tools.js"

import type { SessionMessage } from "@opencode/schema/session-message"
import { Option, Schema, type JsonSchema } from "effect"
import { JolliSources } from "./sources.js"

export const COURSE_TOOL_IDS = new Set<string>(JolliSources.COURSE_TOOLS)
export const ACCOUNT_TOOLS = [`${JolliSources.COURSE_TOOL_PREFIX}list_user_attachments`] as const
export const ACCOUNT_TOOL_IDS = new Set<string>(ACCOUNT_TOOLS)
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

/** Aborts and denied permissions are not failures of the MCP server. */
export function toolErrors(message: Pick<SessionMessage.Assistant, "content"> | undefined) {
  const calls = message?.content.filter((part) => part.type === "tool") ?? []
  if (calls.length === 0) return undefined
  return calls
    .filter(
      (part) =>
        part.state.status === "error" &&
        part.state.error.type !== "aborted" &&
        part.state.error.type !== "permission.rejected" &&
        part.state.error.type !== "permission.denied" &&
        part.state.metadata?.interrupted !== true &&
        part.state.metadata?.rejected !== true,
    )
    .map((part) => part.name)
    .slice(-32)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
