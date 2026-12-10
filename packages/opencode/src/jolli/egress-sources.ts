/**
 * THE SECRETS A JOLLI CODE SESSION HAS READ, BY WHERE THE MODEL READ THEM: what the egress guard looks for in a
 * call that would send something off the student's machine.
 *
 * ⚠ IT MUST READ THE HISTORY AS THE GATEWAY READS THE STEP'S REQUEST, or shadow mode's answers would not predict
 * enforce's. So a source is what the model was sent: a tool's output cut as `MessageV2` cuts it, a tool's error text
 * (it reaches the model as the result), and each text block of a user message the agent wrote (a subagent's task
 * prompt, a background task's result), read as a result of the `task` tool. A tool's stored output is read even once
 * compaction cleared it from the request: the guard may be stricter than the gateway there, never laxer.
 *
 * ⚠ WHO WROTE A USER MESSAGE IS RECORDED ON ADMISSION, NEVER INFERRED FROM ITS SESSION. Legacy student text
 * stamps remain usable when no origin was recorded. A student's attachments belong to their submission too;
 * an unidentified old message stays a possible agent source.
 *
 * ⚠ A SUBAGENT INHERITS WHAT ITS PARENTS READ. A secret a parent session's tool returned reaches a child only through
 * text the agent wrote, where it may have lost the shape it was found by; such text is also checked for every secret
 * the sessions above it read, less the ones the student wrote there. A value the student wrote in any session above is
 * theirs to send, so such text never makes it a secret by its shape either.
 * A task result can likewise return a value without the context that first identified it. Only values present
 * in its visible result are transferred from that task's verified child, as of the return.
 *
 * ⚠ TWO KNOWN DIFFERENCES FROM THE GATEWAY MOVE ONLY A SOURCE'S LABEL, NEVER ITS SECRETS. The gateway sees the
 * "Attached media from tool result:" message `MessageV2` adds for a provider that takes no media in tool results, and
 * an Anthropic request merges adjacent user messages; either can move where the gateway's turn starts, and so only
 * `thisTurn` (the event's `carriedFrom`). And the gateway excludes only the student's text it recorded of a parent
 * session, one message a turn, where this excludes every stamped message of the parents.
 *
 * ⚠ THE VALUES ARE SECRETS. They are kept in this process's memory only, never written anywhere, never logged.
 */
export * as JolliEgressSources from "./egress-sources"

import { createHash } from "node:crypto"
import { Cache, Effect, Option, Schema } from "effect"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import type { CurrentRules } from "@opencode-ai/core/jolli/egress-rule-store"
import { scanSecretSource } from "@opencode-ai/core/jolli/egress-secrets"
import { JolliInput } from "@/session/jolli-input"
import { MessageV2 } from "@/session/message-v2"
import { Session } from "@/session/session"
import { SessionID } from "@/session/schema"

class IncompleteTaskProvenance extends Schema.TaggedErrorClass<IncompleteTaskProvenance>()(
  "Jolli.IncompleteTaskProvenance",
  {},
) {}

/** One source the guard checks a call against: a tool result, or text the agent wrote. */
export interface Source {
  readonly id: string
  readonly values: ReadonlySet<string>
  /** An additional candidate could not be retained. Absence of a match cannot authorize a call. */
  readonly incomplete?: boolean
  readonly toolName: string
  /** Whether it follows the latest user message that holds text. */
  readonly thisTurn: boolean
}

/** What text the agent wrote is read as: the result of the task tool, as the gateway names it. */
const TASK_TOOL = "task"

/** How many sessions above a subagent are read, as many as a chain of subagents may reach. */
const MAX_ANCESTORS = 8

/** How many readings each cache keeps; the least recently read goes first. */
const MAX_CACHED = 64

/** How deep a tool result's JSON is read for its string values. */
const MAX_STRING_VALUE_DEPTH = 8

/** The text a user message sends the model in place of a compaction part and a subtask part. */
const COMPACTION_TEXT = "What did we do so far?"
const SUBTASK_TEXT = "The following tool was executed by the user"

/** Each session's sources, by {@link sourcesKey}. */
const sourcesCache = new Map<string, ReadonlyArray<Source>>()

/** The secrets each chain of parent sessions read, by the chain, the rules and what each session holds. */
const inheritedCache = new Map<string, { values: ReadonlySet<string>; incomplete: boolean }>()

type ReadInput = {
  sessionID: string
  messages: ReadonlyArray<SessionV1.WithParts>
  rules: CurrentRules
  toolOutputMaxChars: number | undefined
}

type Reading = { key: string; sources: ReadonlyArray<Source> }

type Lookups = {
  get: Session.Interface["get"]
  messages: (id: SessionID) => ReturnType<Session.Interface["messages"]>
}

/**
 * What the student wrote in a session's model-visible history, the gateway's asker texts: a data rule excuses a value
 * the student typed themselves unless it counts typed text.
 */
export function askerTextsOf(messages: ReadonlyArray<SessionV1.WithParts>): ReadonlyArray<string> {
  return historyOf(messages, undefined, Infinity).askerTexts
}

/** All known or incomplete sources in the model-visible history, including values returned by its tasks. */
export const sourcesOf = Effect.fn("JolliEgressSources.sourcesOf")(function* (input: ReadInput) {
  const sessions = yield* Session.Service
  // Resumed tasks and sibling tasks may share history. Read each session once for this decision.
  const info = yield* Cache.make({ capacity: Infinity, lookup: sessions.get })
  const history = yield* Cache.make({
    capacity: Infinity,
    lookup: (id: SessionID) => sessions.messages({ sessionID: id }),
  })
  return yield* read(
    input,
    { get: (id) => Cache.get(info, id), messages: (id) => Cache.get(history, id) },
    [],
    Infinity,
    true,
  )
})

const read: (
  input: ReadInput,
  sessions: Lookups,
  parents: readonly string[],
  before: number,
  includeAncestors: boolean,
) => Effect.Effect<Reading, unknown> = Effect.fnUntraced(
  function* (input, sessions, parents, before, includeAncestors) {
    const history = historyOf(input.messages, input.toolOutputMaxChars, before)
    // The gateway reads what the parents read only for a request that carries text the agent wrote.
    const inherited =
      includeAncestors && history.results.some((result) => result.agentText)
        ? yield* inheritedOf(sessions, SessionID.make(input.sessionID), input.rules, input.toolOutputMaxChars, before)
        : undefined
    const tasks = history.results.flatMap((result, index) =>
      result.content && result.child && Schema.is(SessionID)(result.child)
        ? [{ result, index, child: result.child }]
        : [],
    )
    const returns = new Map<number, Reading>()
    // Results whose named child is gone. What it returned cannot be verified, so only that result is incomplete.
    const lost = new Set<number>()
    yield* Effect.forEach(
      tasks,
      ({ result, index, child }) =>
        Effect.gen(function* () {
          if (
            result.agentText &&
            !launched(input.messages, child, result.at) &&
            // Compaction can leave the launch only in the persisted history.
            !launched(yield* sessions.messages(SessionID.make(input.sessionID)), child, result.at)
          )
            return
          const session = yield* sessions.get(child).pipe(Effect.catchTag("NotFoundError", () => Effect.void))
          if (session === undefined) {
            lost.add(index)
            return
          }
          if (session.parentID !== input.sessionID) return
          if (parents.includes(child) || child === input.sessionID || parents.length >= MAX_ANCESTORS)
            return yield* new IncompleteTaskProvenance({})
          const messages = yield* sessions.messages(child).pipe(Effect.catchTag("NotFoundError", () => Effect.void))
          if (messages === undefined) {
            lost.add(index)
            return
          }
          const reading = yield* read(
            { ...input, sessionID: child, messages },
            sessions,
            [...parents, input.sessionID],
            result.at,
            includeAncestors,
          )
          returns.set(index, reading)
        }),
      { discard: true },
    )
    // Sources depend on nothing but the texts the model was sent, so those texts are the key: a part added anywhere,
    // a result filled in later and a text edited in place all change it, and ids and counts would miss the last.
    const key = [
      input.sessionID,
      input.rules.revision,
      digestOf([
        String(history.askerTexts.length),
        ...history.askerTexts,
        ...history.results.flatMap((result) => [result.toolName, result.content, String(result.thisTurn)]),
      ]),
      inherited?.key ?? "",
      digestOf([...returns].flatMap(([index, child]) => [String(index), child.key])),
      // The history alone does not show that a child was deleted since the last reading.
      [...lost].join(","),
    ].join("\n")
    const cached = sourcesCache.get(key)
    if (cached) {
      remember(sourcesCache, key, cached)
      return { key, sources: cached }
    }
    const sources = history.results.flatMap((result, index): Array<Source> => {
      const child = returns.get(index)?.sources
      const candidates = child
        ? [...(inherited?.values ?? []), ...child.flatMap((source) => [...source.values])]
        : result.toolName === TASK_TOOL
          ? inherited?.values
          : undefined
      // A source read against the parents' secrets reached this session from them, so what the student wrote there
      // is theirs here too: a key they pasted to the parent and the agent passed on is not a secret of the child's.
      const scan = scanSecretSource(
        result.content,
        candidates !== undefined && inherited ? [...history.askerTexts, ...inherited.askerTexts] : history.askerTexts,
        input.rules,
        candidates,
      )
      const incomplete =
        scan.incomplete ||
        lost.has(index) ||
        child?.some((source) => source.incomplete) ||
        (candidates !== undefined && inherited?.incomplete === true)
      if (scan.values.size === 0 && !incomplete) return []
      return [
        {
          id: String(index),
          values: scan.values,
          toolName: result.toolName,
          thisTurn: result.thisTurn,
          ...(incomplete ? { incomplete } : {}),
        },
      ]
    })
    remember(sourcesCache, key, sources)
    return { key, sources }
  },
)

/** A runtime completion names the child in text. Require its background launch in this parent's tool history. */
function launched(messages: ReadonlyArray<SessionV1.WithParts>, child: string, at: number) {
  return messages.some(
    (message) =>
      message.info.role === "assistant" &&
      message.parts.some(
        (part) =>
          part.type === "tool" &&
          part.tool === TASK_TOOL &&
          part.state.status !== "pending" &&
          part.state.time.start <= at &&
          part.state.metadata?.background === true &&
          part.state.metadata.sessionId === child,
      ),
  )
}

/**
 * What the model was sent of a history: each tool result and each text block the agent wrote, in order, and the
 * text of each user message the student wrote. A result follows the turn's start when its message comes after the
 * latest user message that holds text; a block the agent wrote, when its message is that one or a later one.
 */
function historyOf(messages: ReadonlyArray<SessionV1.WithParts>, maxChars: number | undefined, before: number) {
  const replayed = messages.filter((message) => message.info.time.created <= before && MessageV2.replayed(message))
  const turnStart = replayed.findLastIndex(
    (message) => message.info.role === "user" && modelTexts(message).some((block) => block.text.length > 0),
  )
  const askerTexts: Array<string> = []
  const results: Array<{
    toolName: string
    content: string
    thisTurn: boolean
    agentText: boolean
    child?: string
    at: number
  }> = []
  for (const [index, message] of replayed.entries()) {
    if (message.info.role === "user") {
      const agent = JolliInput.agentWrote(message)
      const blocks = modelTexts(message)
      const asker = blocks.filter((block) => !agent || !block.part).map((block) => block.text)
      if (asker.join("").length > 0) askerTexts.push(asker.join(""))
      if (agent)
        results.push(
          ...blocks
            .filter((block) => block.part)
            .map((block) => ({
              toolName: TASK_TOOL,
              content: block.text,
              thisTurn: index >= turnStart,
              agentText: true,
              at: message.info.time.created,
              child: block.synthetic
                ? /^<task id="([^"\n]+)" state="(?:completed|error)">\n/.exec(block.text)?.[1]
                : undefined,
            })),
        )
      continue
    }
    results.push(
      ...message.parts.flatMap((part) => {
        const content = seenResult(part, maxChars)
        if (
          part.type !== "tool" ||
          content === undefined ||
          (part.state.status !== "completed" && part.state.status !== "error") ||
          part.state.time.end > before
        )
          return []
        const child =
          part.tool === TASK_TOOL && part.state.metadata?.background !== true
            ? part.state.metadata?.sessionId
            : undefined
        return [
          {
            toolName: part.tool,
            content,
            thisTurn: index > turnStart,
            agentText: false,
            at: part.state.time.end,
            child: typeof child === "string" ? child : undefined,
          },
        ]
      }),
    )
  }
  return { askerTexts, results }
}

/**
 * Secrets from tool results and agent-written messages in the ancestor chain, excluding values the student
 * supplied, and the texts the student wrote there. Stored tool results may also carry protocol JSON. A session with
 * no parent has no inherited values.
 */
const inheritedOf = Effect.fnUntraced(function* (
  sessions: Lookups,
  sessionID: SessionID,
  rules: CurrentRules,
  maxChars: number | undefined,
  before: number,
) {
  const notFound = () => Effect.void
  const ids: Array<SessionID> = []
  let parentID = (yield* sessions.get(sessionID).pipe(Effect.catchTag("NotFoundError", notFound)))?.parentID
  while (parentID !== undefined && ids.length < MAX_ANCESTORS && parentID !== sessionID && !ids.includes(parentID)) {
    ids.push(parentID)
    parentID = (yield* sessions.get(parentID).pipe(Effect.catchTag("NotFoundError", notFound)))?.parentID
  }
  if (ids.length === 0) return undefined
  const chain = yield* Effect.forEach(ids, (id) =>
    sessions.messages(id).pipe(Effect.catchTag("NotFoundError", () => Effect.succeed([]))),
  )
  const histories = chain.map((messages) => historyOf(messages, maxChars, before))
  const results = histories.flatMap((history) => history.results)
  const askerTexts = histories.flatMap((history) => history.askerTexts)
  // An ancestor may itself have learned a bare value from a completed task. Follow its verified
  // returns downward only. This walk already covers every ancestor and must not walk up again.
  const tasks = histories.flatMap((history, index) => (history.results.some((result) => result.child) ? [index] : []))
  const returned = yield* Effect.forEach(tasks, (index) =>
    read(
      { sessionID: ids[index], messages: chain[index], rules, toolOutputMaxChars: maxChars },
      sessions,
      [],
      before,
      false,
    ),
  )
  const key = [
    rules.revision,
    digestOf([
      String(results.length),
      ...results.flatMap((result) => [String(result.agentText), result.content]),
      ...askerTexts,
      ...returned.map((entry) => entry.key),
    ]),
  ].join("\n")
  const cached = inheritedCache.get(key)
  if (cached) {
    remember(inheritedCache, key, cached)
    return { key, askerTexts, ...cached }
  }
  const taskSources = returned.flatMap((entry) => entry.sources.filter((source) => source.toolName === TASK_TOOL))
  // An oversized ancestor result marks only the sources that read these values, as a direct one marks its own.
  const scans = results.map((result) =>
    result.agentText
      ? scanSecretSource(result.content, askerTexts, rules)
      : persistedSecretScan(result.content, rules, askerTexts),
  )
  const found = new Set([
    ...scans.flatMap((scan) => [...scan.values]),
    ...taskSources.flatMap((source) => [...source.values]),
  ])
  const inherited = {
    values: new Set([...found].filter((value) => !askerTexts.some((text) => text.includes(value)))),
    incomplete: scans.some((scan) => scan.incomplete) || taskSources.some((source) => source.incomplete === true),
  }
  remember(inheritedCache, key, inherited)
  return { key, askerTexts, ...inherited }
})

/**
 * The text blocks a user message sends the model, in order: each text part it does not ignore, and the text a
 * compaction or subtask part stands for, which no part of the message holds.
 */
function modelTexts(message: SessionV1.WithParts) {
  return message.parts.flatMap((part) => {
    if (part.type === "text")
      return !part.ignored && part.text !== ""
        ? [{ text: part.text, part: true, synthetic: part.synthetic === true }]
        : []
    if (part.type === "compaction") return [{ text: COMPACTION_TEXT, part: false, synthetic: false }]
    if (part.type === "subtask") return [{ text: SUBTASK_TEXT, part: false, synthetic: false }]
    return []
  })
}

/**
 * The text a tool part sent the model as its result: its output, cut as `MessageV2` cuts it, or its error, or the
 * output an interrupted call had produced. Undefined for a call with no result yet.
 */
function seenResult(part: SessionV1.Part, maxChars: number | undefined) {
  if (part.type !== "tool") return undefined
  if (part.state.status === "completed") return MessageV2.truncateToolOutput(part.state.output, maxChars)
  if (part.state.status !== "error") return undefined
  const interrupted = part.state.metadata?.interrupted === true ? part.state.metadata.output : undefined
  return typeof interrupted === "string" ? interrupted : part.state.error
}

/**
 * The SHA-256 of a list of texts, each prefixed by its length so no two lists read alike. It names what a cache
 * entry was read from without keeping the texts, which may hold secrets.
 */
function digestOf(texts: ReadonlyArray<string>) {
  const hash = createHash("sha256")
  for (const text of texts) hash.update(`${text.length}:`).update(text)
  return hash.digest("base64url")
}

/**
 * The secrets of a parent's tool result, read as the gateway reads one it recorded: which protocol carried it is not
 * known, so one that parses as a JSON object is read both as it is and as its string values.
 */
function persistedSecretScan(content: string, rules: CurrentRules, askerTexts: ReadonlyArray<string>) {
  const raw = scanSecretSource(content, askerTexts, rules)
  const unwrapped = objectStringValues(content)
  if (unwrapped === undefined) return raw
  const inner = scanSecretSource(unwrapped, askerTexts, rules)
  return { values: new Set([...raw.values, ...inner.values]), incomplete: raw.incomplete || inner.incomplete }
}

/** The string values of `content` when it is a JSON object, one per line; undefined for anything else. */
function objectStringValues(content: string) {
  if (!content.trimStart().startsWith("{")) return undefined
  const parsed = Schema.decodeUnknownOption(Schema.UnknownFromJsonString)(content)
  return Option.isNone(parsed) ? undefined : stringValuesOf(parsed.value)
}

/** Every string a value holds, at any depth up to a bound, one per line in document order. Keys are left out. */
function stringValuesOf(value: unknown): string {
  const strings: Array<string> = []
  const collect = (item: unknown, depth: number) => {
    if (typeof item === "string") return void strings.push(item)
    if (depth >= MAX_STRING_VALUE_DEPTH || typeof item !== "object" || item === null) return
    for (const child of Array.isArray(item) ? item : Object.values(item)) collect(child, depth + 1)
  }
  collect(value, 0)
  return strings.join("\n")
}

/** Keeps a reading as the most recently read, dropping the least recently read past the cache's size. */
function remember<T>(cache: Map<string, T>, key: string, value: T) {
  cache.delete(key)
  cache.set(key, value)
  for (const oldest of cache.keys()) {
    if (cache.size <= MAX_CACHED) break
    cache.delete(oldest)
  }
}
