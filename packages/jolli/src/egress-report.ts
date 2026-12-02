import { ENGINE_VERSION } from "./egress-rules.js"
import type { MatchResult } from "./egress-secrets.js"

export type RefusalKind = "refused" | "closed" | "unchecked"

const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:\d{1,6}$/
const NAME = /^[A-Za-z0-9_.:-]+$/
const MAX_TOOL_NAME = 128
const MAX_SERVICE_NAME = 64
const MAX_CONVERSATION_ID = 200
const MAX_TOOL_INDEX = 1000
const MAX_MATCHES = 256
const MAX_SOURCES = 64

interface ReportSource {
  readonly id: string
  readonly toolName: string
  readonly thisTurn: boolean
}

/** Project only the gateway's metadata fields. Matched values and outbound text stay local. */
export function reportOf(input: {
  readonly kind: RefusalKind
  readonly conversationId: string
  readonly requestId?: string
  readonly toolName: string
  readonly toolIndex?: number
  readonly revision?: string
  readonly outboundLength?: number
  readonly match?: MatchResult
  readonly sources?: readonly ReportSource[]
}) {
  if (!input.requestId || input.toolIndex === undefined || !input.revision) return undefined
  if (!REQUEST_ID.test(input.requestId) || !isName(input.toolName, MAX_TOOL_NAME)) return undefined
  if (input.conversationId.length > MAX_CONVERSATION_ID || input.toolIndex < 0 || input.toolIndex > MAX_TOOL_INDEX)
    return undefined
  const match = input.match
  const read =
    input.kind !== "closed" && match
      ? input.sources?.filter((source) => match.sourceIds.includes(source.id))
      : undefined
  return {
    kind: input.kind,
    conversationId: input.conversationId,
    requestId: input.requestId,
    toolName: input.toolName,
    toolIndex: input.toolIndex,
    ...(read && match
      ? {
          matches: match.spans.slice(0, MAX_MATCHES).map((span) => ({ kind: "secret" as const, size: span.size })),
          sources: summary(read),
          carriedFrom: read.some((source) => source.thisTurn) ? ("this_turn" as const) : ("earlier_turn" as const),
        }
      : {}),
    ...(input.outboundLength === undefined ? {} : { outboundLength: input.outboundLength }),
    engine: ENGINE_VERSION,
    rules: input.revision,
  }
}

function summary(sources: readonly ReportSource[]) {
  const calls = new Map<string, number>()
  for (const source of sources) calls.set(source.toolName, (calls.get(source.toolName) ?? 0) + 1)
  return [...calls]
    .filter(([service]) => isName(service, MAX_SERVICE_NAME))
    .slice(0, MAX_SOURCES)
    .map(([service, count]) => ({ service, calls: count }))
}

function isName(name: string, max: number) {
  return name.length <= max && NAME.test(name)
}
