import { createHash } from "node:crypto"
import { isJolliProviderId } from "./gateway-config"
import { orgScopeHeaders, parseCourseBinding } from "./org-scoped-id"
import { JOLLI_REVERT_QUEUE_HEADER, type RevertRequest } from "./reverted-from"

export { JOLLI_REVERT_APPLIED_HEADER, JOLLI_REVERT_QUEUE_HEADER, JOLLI_REVERT_RESULTS_HEADER } from "./reverted-from"

/**
 * What this client knows of assignment tasks, sent on a task session's start, preview, hand-in and model calls. Each
 * version adds to the one before: "1" knows participation tasks, "2" knows group tasks too. Older gateways ignore it; a
 * gateway refuses a group task's session to a client that declares less than "2".
 */
export const JOLLI_CODE_PARTICIPATION_HEADER = "x-jolli-assignment-participation"
export const JOLLI_CODE_PARTICIPATION_VERSION = "2"

/** Names the student's own words in a request by their SHA-256, never the text; one encoding for v1 and v2. */
export const JOLLI_INPUT_TEXT_HEADER = "x-jolli-input-text"
/** The header's value for a request carrying nothing the student wrote that no request has carried yet. */
export const JOLLI_INPUT_TEXT_NONE = "none"

/**
 * Names the device's egress guard on a step, once it is ready: its engine, the rule table schema it reads and
 * the revision it has loaded. An org that enforces refuses a step without it, or with an engine too old.
 */
export const JOLLI_EGRESS_GUARD_HEADER = "x-jolli-egress-guard"

/**
 * Identifies the user text blocks of a step's history the agent wrote — a subagent's task prompt, a
 * background task's result — so the gateway reads them as sources rather than as the student's words.
 */
export const JOLLI_AGENT_TEXT_HEADER = "x-jolli-agent-text"

/**
 * Where the conversation the gateway holds now ends, sent on the first step after an undo: everything
 * from `<messageId>`, or from the tool call `<messageId>:<toolCallId>` within it, is undone. A message
 * id is a user message's turn id or an assistant message's id as earlier steps sent them; the call id
 * is percent-encoded. See `REVERTED_FROM_KEY` for how long it is sent.
 */
export const JOLLI_REVERTED_FROM_HEADER = "x-jolli-reverted-from"
/** The tool's zero-based position in its reply, for providers whose gateway call IDs differ. */
export const JOLLI_REVERT_TOOL_INDEX_HEADER = "x-jolli-revert-tool-index"

export function jolliInputTextHash(text: string) {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

/** Root user text is preserved byte-for-byte by the V2 provider adapters. Synthetic context is omitted. */
export function jolliInputTextHeader(texts: readonly string[]): string {
  const hashes = [...new Set(texts.filter((text) => text.trim() !== "").map(jolliInputTextHash))]
  return hashes.length === 0 ? JOLLI_INPUT_TEXT_NONE : hashes.join(",")
}

export const CODING_CONTINUATION =
  "Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed."

/**
 * Merges request headers over a provider's static ones. Header names are case-insensitive, so a static
 * `X-Tenant-Slug` must go when the request names `x-tenant-slug`; left in, a plain object holds both
 * and the transport joins them into "home, target".
 */
export function overrideHeaders(
  base: Record<string, string>,
  override: Record<string, string>,
): Record<string, string> {
  const names = new Set(Object.keys(override).map((name) => name.toLowerCase()))
  return {
    ...Object.fromEntries(Object.entries(base).filter(([name]) => !names.has(name.toLowerCase()))),
    ...override,
  }
}

/**
 * What a request that is no step of a turn is for: a compaction's summary, a session's title, or the
 * selection of the sources a course answer rests on.
 */
export type JolliRequestKind = "compaction" | "title" | "course_sources"

/** What a step declares of the device's ready egress guard; see {@link JOLLI_EGRESS_GUARD_HEADER}. */
export type JolliEgressGuard = {
  readonly engine: number
  readonly schema: number
  readonly rules: string
  /** The data rule device set the guard holds for the session's org, or `none`; sent from engine 10. */
  readonly org?: string
}

type JolliTurnFields = {
  readonly parentSessionID?: string
  readonly turnID?: string
  readonly clientAttemptID?: string
  readonly stepIndex?: number
  readonly assistantMessageID?: string
  /** The catalogue id of the model this request runs on; the body carries only its name. */
  readonly modelID?: string
  readonly continuesTurn?: boolean
  readonly command?: string
  /** Connected server names for tools exposed in this request. */
  readonly mcpServers?: ReadonlyArray<string>
  /** Explicit MCP ownership exceptions. An empty server identifies a local tool. */
  readonly mcpToolOverrides?: ReadonlyArray<readonly [tool: string, server: string]>
  /** Failed provider call IDs from the latest tool-calling reply. */
  readonly toolErrors?: ReadonlyArray<string>
  /** Known-success IDs that can be sent when the report is partial. */
  readonly toolSuccesses?: ReadonlyArray<string>
  /** Whether unlisted IDs can be inferred to have succeeded if the entire failure list fits. */
  readonly toolErrorsComplete?: boolean
  /** Elapsed tool-call time in milliseconds, including any approval or input wait. */
  readonly toolDurations?: ReadonlyArray<readonly [callID: string, elapsedMs: number]>
  readonly skillMessageIds?: ReadonlyArray<number>
  /** The device's egress guard, given only while it is ready; see {@link JOLLI_EGRESS_GUARD_HEADER}. */
  readonly egressGuard?: JolliEgressGuard
  /** Where an undo cut the conversation, until the gateway confirms it; see {@link JOLLI_REVERTED_FROM_HEADER}. */
  readonly revert?: RevertRequest
}

type JolliRequestTarget = {
  readonly providerID: string
  readonly sessionID: string
  readonly courseID?: string
  readonly courseAssistantID?: string
}

/** A request that is no step of a turn: its kind, and none of a turn's fields. */
export type JolliHelperRequest = JolliRequestTarget & {
  readonly requestKind: JolliRequestKind
} & { readonly [K in keyof JolliTurnFields]?: never }

/** A step of a turn. */
export type JolliTurnRequest = JolliRequestTarget & JolliTurnFields & { readonly requestKind?: undefined }

/**
 * ⚠ A REQUEST THAT IS NO STEP OF A TURN NAMES ITS SESSION, ITS KIND AND THE ORG IT LIVES IN, NOTHING
 * ELSE. It carries none of a turn's headers. The gateway admits it only for a session the student
 * owns, and a compaction's session is also where it finds the placeholders the history it summarises
 * is rewritten with. That session lives in the org its course binding names, so the scope goes with
 * it — without it an org's session is not found; an unbound or bare session names none.
 *
 * A request is one or the other, never both: a kind names no turn, so the type refuses a turn's ids
 * beside it rather than letting them be dropped without a word.
 */
export function jolliCodingAgentHeaders(input: JolliHelperRequest | JolliTurnRequest): Record<string, string> {
  if (!isJolliProviderId(input.providerID)) return {}
  // The course and assistant are one binding, read whole: half of one, or a pair naming two orgs,
  // names no course and no org, since half a scope would address the right number in the wrong org.
  const scope =
    input.courseID !== undefined && input.courseAssistantID !== undefined
      ? parseCourseBinding({ courseId: input.courseID, assistantId: input.courseAssistantID })
      : undefined
  if (input.requestKind !== undefined)
    return {
      "x-jolli-conversation-id": input.sessionID,
      "x-jolli-request-kind": input.requestKind,
      ...orgScopeHeaders(scope?.org),
    }
  if (input.turnID === undefined || input.clientAttemptID === undefined || input.stepIndex === undefined) return {}
  const firstAnchor = input.revert?.markers[0].anchors[0]
  const legacyAnchor = firstAnchor && /^[!-~]+$/.test(firstAnchor.from) ? firstAnchor : undefined
  return {
    [JOLLI_CODE_PARTICIPATION_HEADER]: JOLLI_CODE_PARTICIPATION_VERSION,
    "x-jolli-conversation-id": input.sessionID,
    "x-jolli-turn-id": input.turnID,
    "x-jolli-attempt-id": input.clientAttemptID,
    "x-jolli-request-id": `${input.clientAttemptID}:${input.stepIndex}`,
    "x-jolli-step-index": String(input.stepIndex),
    ...(input.assistantMessageID ? { "x-jolli-assistant-message-id": input.assistantMessageID } : {}),
    ...(input.skillMessageIds?.length ? { "x-jolli-skill-message-ids": input.skillMessageIds.join(",") } : {}),
    ...(input.revert ? { [JOLLI_REVERT_QUEUE_HEADER]: input.revert.value } : {}),
    ...(legacyAnchor ? { [JOLLI_REVERTED_FROM_HEADER]: legacyAnchor.from } : {}),
    ...(legacyAnchor?.toolIndex !== undefined
      ? { [JOLLI_REVERT_TOOL_INDEX_HEADER]: String(legacyAnchor.toolIndex) }
      : {}),
    ...(input.egressGuard
      ? {
          [JOLLI_EGRESS_GUARD_HEADER]:
            `engine=${input.egressGuard.engine}; schema=${input.egressGuard.schema}; rules=${input.egressGuard.rules}` +
            (input.egressGuard.org === undefined ? "" : `; org=${input.egressGuard.org}`),
        }
      : {}),
    ...(scope
      ? { "x-jolli-space-id": String(scope.courseId), "x-jolli-assistant-id": String(scope.assistantId) }
      : /**
         * ⚠ A BINDING THAT DOES NOT PARSE GOES AS WRITTEN, WITH NO ORG — NEVER LEFT OFF. The gateway
         * refuses ids it does not hold, which the student sees; dropping them would run the turn as an
         * unbound chat, outside the course's rules, and nobody would be told. Create and PATCH refuse
         * such a binding, so this is the backstop for one that got stored some other way.
         */
        {
          ...(input.courseID ? { "x-jolli-space-id": input.courseID } : {}),
          ...(input.courseAssistantID ? { "x-jolli-assistant-id": input.courseAssistantID } : {}),
        }),
    ...orgScopeHeaders(scope?.org),
    // The session remembers which catalogue row ran it, so the web chat's model picker opens on that
    // model. The name in the body cannot say: several rows may share one name.
    ...(input.modelID ? { "x-jolli-model-id": input.modelID } : {}),
    // The gateway decides a course-bound turn from its user message; a turn compaction opened to
    // carry on has none of the student's, so the gateway keeps the rule of the turn it continues.
    ...(input.continuesTurn ? { "x-jolli-turn-continues": "1" } : {}),
    ...(input.parentSessionID ? { "x-jolli-parent-session-id": input.parentSessionID } : {}),
    // Stats only: which slash command produced this turn's user message. Percent-encoded because
    // a command is named after a file or skill and may be non-ASCII, which fetch refuses in a
    // header value; the backend decodes it and drops anything it cannot validate. toWellFormed()
    // first, since encodeURIComponent throws on a lone surrogate.
    ...(input.command ? { "x-jolli-command": encodeURIComponent(input.command.toWellFormed()) } : {}),
    // Sanitized names are plain ASCII with no comma, so the list needs no encoding.
    ...(input.mcpServers?.length ? { "x-jolli-mcp-servers": input.mcpServers.join(",") } : {}),
    // Tool names are percent-encoded: a plugin or custom tool is named after a file and may be
    // non-ASCII or contain a comma or "=". An empty server marks a tool that is not MCP.
    ...(input.mcpToolOverrides?.length
      ? {
          "x-jolli-mcp-tool-overrides": input.mcpToolOverrides
            .map(([tool, server]) => `${encodeURIComponent(tool.toWellFormed())}=${server}`)
            .join(","),
        }
      : {}),
    ...toolOutcomeHeaders(input.toolErrors, input.toolErrorsComplete, input.toolSuccesses),
    ...toolDurationHeader(input.toolDurations),
  }
}

const MAX_TOOL_REPORT_BYTES = 2048
const MAX_TOOL_REPORT_ENTRIES = 32

/** Matches the gateway's decoded ID limits. */
export function isReportableToolCallID(id: string): boolean {
  return id.length <= 400 && id.isWellFormed() && /^\P{Cc}{1,200}$/u.test(id)
}

function encodedCallID(id: string) {
  if (!isReportableToolCallID(id)) return undefined
  // The sentinel for an empty failure list shares the header with call IDs.
  return id === "none" ? "%6Eone" : encodeURIComponent(id)
}

function boundedToolReport<T>(items: ReadonlyArray<T>, encode: (item: T) => string | undefined) {
  const bounded = items.toReversed().reduce(
    (current, item) => {
      if (current.entries.length >= MAX_TOOL_REPORT_ENTRIES) return current
      const entry = encode(item)
      if (!entry) return current
      const length = current.length + entry.length + (current.entries.length ? 1 : 0)
      if (length > MAX_TOOL_REPORT_BYTES) return current
      return { entries: [...current.entries, entry], length }
    },
    { entries: new Array<string>(), length: 0 },
  )
  return bounded.entries.reverse()
}

function toolOutcomeHeaders(
  errors: ReadonlyArray<string> | undefined,
  complete: boolean | undefined,
  successes: ReadonlyArray<string> | undefined,
): Record<string, string> {
  if (!errors) return {}
  const entries = boundedToolReport(errors, encodedCallID)
  // Legacy readers treat a missing ID in the original header as a known success.
  if (complete === false || entries.length !== errors.length) {
    const knownSuccesses = boundedToolReport(successes ?? [], encodedCallID)
    return {
      ...(entries.length ? { "x-jolli-tool-errors-partial": entries.join(",") } : {}),
      ...(knownSuccesses.length ? { "x-jolli-tool-successes-partial": knownSuccesses.join(",") } : {}),
    }
  }
  return {
    "x-jolli-tool-errors": entries.length ? entries.join(",") : "none",
    "x-jolli-tool-errors-complete": "1",
  }
}

function toolDurationHeader(durations: ReadonlyArray<readonly [string, number]> | undefined): Record<string, string> {
  const value = boundedToolReport(durations ?? [], ([id, elapsed]) => {
    const encoded = encodedCallID(id)
    return encoded ? `${encoded}=${elapsed}` : undefined
  }).join(",")
  return value ? { "x-jolli-tool-durations": value } : {}
}
