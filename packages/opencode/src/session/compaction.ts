import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { Session } from "./session"
import { SessionID, MessageID, PartID } from "./schema"
import { Provider } from "@/provider/provider"
import { MessageV2 } from "./message-v2"
import { JolliInput } from "./jolli-input"
import { TypedText } from "./typed-text"
import { isJolliProviderId } from "@opencode-ai/core/jolli/gateway-config"
import { Token } from "@/util/token"
import { SessionProcessor } from "./processor"
import { Agent } from "@/agent/agent"
import { Plugin } from "@/plugin"
import { Config } from "@/config/config"
import { NotFoundError } from "@/storage/storage"

import { Effect, Layer, Context } from "effect"
import { InstanceState } from "@/effect/instance-state"
import { isOverflow as overflow, usable } from "./overflow"
import { serviceUse } from "@opencode-ai/core/effect/service-use"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EventV2Bridge } from "@/event-v2-bridge"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { buildPrompt, CONVERSATION_OPEN } from "@opencode-ai/core/session/compaction"
import { SessionCompactionEvent } from "@opencode-ai/schema/session-compaction-event"
import { courseBindingOf } from "@opencode-ai/core/jolli/binding"
import { CourseSkillHistory } from "@opencode-ai/core/jolli/skill-history"
import { CODING_CONTINUATION } from "@opencode-ai/core/jolli/coding-headers"

export const Event = SessionCompactionEvent

export function courseSkillReferences(messages: readonly SessionV1.WithParts[], includeTools = false) {
  return CourseSkillHistory.merge(
    messages.flatMap((message) =>
      message.parts.map((part) => {
        if (part.type === "compaction") return part.courseSkillReferences ?? []
        if (includeTools && part.type === "tool" && part.tool === "skill" && part.state.status === "completed")
          return CourseSkillHistory.parse(part.state.output)
        return []
      }),
    ),
  )
}

export const PRUNE_MINIMUM = 20_000
export const PRUNE_PROTECT = 40_000
const TOOL_OUTPUT_MAX_CHARS = 2_000
const PRUNE_PROTECTED_TOOLS = ["skill"]
const MIN_PRESERVE_RECENT_TOKENS = 2_000
const MAX_PRESERVE_RECENT_TOKENS = 15_000
type Turn = {
  start: number
  end: number
  id: MessageID
}

type Tail = {
  start: number
  id: MessageID
}

type CompletedCompaction = {
  userIndex: number
  assistantIndex: number
  summary: string | undefined
}

/** A tool's output cut to the length the compaction prompt quotes, the ranges of it kept to what is left. */
const truncate = (value: TypedText.Info) =>
  value.text.length <= TOOL_OUTPUT_MAX_CHARS
    ? value
    : TypedText.join([TypedText.slice(value, 0, TOOL_OUTPUT_MAX_CHARS), "\n[truncated]"])

/** What of a message the compaction declares as the student's: nothing, its tool results, or every stamp. */
type Declares = "none" | "results" | "all"

/**
 * A tool call as the compaction prompt quotes it, its arguments as JSON: an argument the student wrote is
 * declared where its encoded form lands in that JSON. The JSON is written key by key as `JSON.stringify`
 * writes an object, so where each argument lands is counted rather than searched for.
 */
function quotedCall(part: SessionV1.ToolPart, declares: Declares): TypedText.Info {
  const stamped = new Set(declares === "all" ? JolliInput.stampedArguments(part) : [])
  // Where the first `offset` characters of a string end once it is encoded, past its opening quote.
  const encodedEnd = (value: string, offset: number) => JSON.stringify(value.slice(0, offset)).length - 1
  const entries = Object.entries(part.state.input).flatMap(([name, value]) => {
    const encoded = JSON.stringify(value)
    if (encoded === undefined) return []
    const ranges =
      stamped.has(name) && typeof value === "string"
        ? JolliInput.callSpans(part, name).map(
            ([start, end]) => [encodedEnd(value, start), encodedEnd(value, end)] as const,
          )
        : []
    return [TypedText.join([`${JSON.stringify(name)}:`, { text: encoded, ranges }])]
  })
  return TypedText.join([`[Assistant tool call]: ${part.tool}({`, TypedText.join(entries, ","), "})"])
}

/**
 * A message as the compaction prompt quotes it, with the ranges of what the student wrote that no request has
 * carried yet: what `declares` says of it.
 */
function serialize(message: SessionV1.WithParts, declares: Declares): TypedText.Info {
  if (message.info.role === "user") {
    const text = TypedText.join(
      message.parts
        .filter((part): part is SessionV1.TextPart => part.type === "text" && !part.ignored)
        .map((part) => ({
          text: part.text,
          ranges: declares === "all" ? JolliInput.spans(part.text, part.metadata) : [],
        })),
      "\n",
    )
    const files = message.parts.flatMap((part) =>
      part.type === "file" ? [`[Attached ${part.mime}: ${part.filename ?? "file"}]`] : [],
    )
    return TypedText.join([text.text ? TypedText.join(["[User]: ", text]) : "", ...files], "\n")
  }
  return TypedText.join(
    message.parts.flatMap((part): Array<string | TypedText.Info> => {
      if (part.type === "text") return part.text ? [`[Assistant]: ${part.text}`] : []
      if (part.type === "reasoning") return part.text ? [`[Assistant reasoning]: ${part.text}`] : []
      if (part.type !== "tool") return []
      const call = quotedCall(part, declares)
      if (part.state.status === "completed") {
        if (part.state.time.compacted) return [call, "[Tool result]: [Old tool result content cleared]"]
        const attachments = (part.state.attachments ?? []).map(
          (item) => `[Attached ${item.mime}: ${item.filename ?? "file"}]`,
        )
        const output = truncate({
          text: [part.state.output, ...attachments].join("\n"),
          ranges: declares !== "none" ? JolliInput.spans(part.state.output, part.state.metadata) : [],
        })
        return [call, TypedText.join(["[Tool result]: ", output])]
      }
      if (part.state.status === "error") {
        const ranges = declares !== "none" ? JolliInput.spans(part.state.error, part.state.metadata) : []
        return [call, TypedText.join(["[Tool error]: ", { text: part.state.error, ranges }])]
      }
      return [call]
    }),
    "\n",
  )
}

function summaryText(message: SessionV1.WithParts) {
  const text = message.parts
    .filter((part): part is SessionV1.TextPart => part.type === "text")
    .map((part) => part.text.trim())
    .filter(Boolean)
    .join("\n\n")
    .trim()
  return text || undefined
}

function completedCompactions(messages: SessionV1.WithParts[]) {
  const users = new Map<MessageID, number>()
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (msg.info.role !== "user") continue
    if (!msg.parts.some((part) => part.type === "compaction")) continue
    users.set(msg.info.id, i)
  }

  return messages.flatMap((msg, assistantIndex): CompletedCompaction[] => {
    if (msg.info.role !== "assistant") return []
    if (!msg.info.summary || !msg.info.finish || msg.info.error) return []
    const userIndex = users.get(msg.info.parentID)
    if (userIndex === undefined) return []
    return [{ userIndex, assistantIndex, summary: summaryText(msg) }]
  })
}

function preserveRecentBudget(input: { cfg: ConfigV1.Info; model: Provider.Model }) {
  return (
    input.cfg.compaction?.preserve_recent_tokens ??
    Math.min(MAX_PRESERVE_RECENT_TOKENS, Math.max(MIN_PRESERVE_RECENT_TOKENS, Math.floor(usable(input) * 0.25)))
  )
}

function turns(messages: SessionV1.WithParts[]) {
  const result: Turn[] = []
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (msg.info.role !== "user") continue
    if (msg.parts.some((part) => part.type === "compaction")) continue
    result.push({
      start: i,
      end: messages.length,
      id: msg.info.id,
    })
  }
  for (let i = 0; i < result.length - 1; i++) {
    result[i].end = result[i + 1].start
  }
  return result
}

function splitTurn(input: {
  messages: SessionV1.WithParts[]
  turn: Turn
  model: Provider.Model
  budget: number
  estimate: (input: { messages: SessionV1.WithParts[]; model: Provider.Model }) => Effect.Effect<number>
}) {
  return Effect.gen(function* () {
    if (input.budget <= 0) return undefined
    if (input.turn.end - input.turn.start <= 1) return undefined
    for (let start = input.turn.start + 1; start < input.turn.end; start++) {
      const size = yield* input.estimate({
        messages: input.messages.slice(start, input.turn.end),
        model: input.model,
      })
      if (size > input.budget) continue
      return {
        start,
        id: input.messages[start]!.info.id,
      } satisfies Tail
    }
    return undefined
  })
}

export interface Interface {
  readonly isOverflow: (input: {
    tokens: SessionV1.Assistant["tokens"]
    model: Provider.Model
  }) => Effect.Effect<boolean>
  readonly prune: (input: { sessionID: SessionID }) => Effect.Effect<void>
  readonly process: (input: {
    parentID: MessageID
    messages: SessionV1.WithParts[]
    sessionID: SessionID
    auto: boolean
    overflow?: boolean
  }) => Effect.Effect<"continue" | "stop">
  readonly create: (input: {
    sessionID: SessionID
    agent: string
    model: { providerID: ProviderV2.ID; modelID: ModelV2.ID }
    auto: boolean
    overflow?: boolean
  }) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionCompaction") {}

export const use = serviceUse(Service)

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const session = yield* Session.Service
    const agents = yield* Agent.Service
    const plugin = yield* Plugin.Service
    const processors = yield* SessionProcessor.Service
    const provider = yield* Provider.Service
    const events = yield* EventV2Bridge.Service
    const flags = yield* RuntimeFlags.Service

    const isOverflow = Effect.fn("SessionCompaction.isOverflow")(function* (input: {
      tokens: SessionV1.Assistant["tokens"]
      model: Provider.Model
    }) {
      return overflow({
        cfg: yield* config.get(),
        tokens: input.tokens,
        model: input.model,
        outputTokenMax: flags.outputTokenMax,
      })
    })

    const estimate = Effect.fn("SessionCompaction.estimate")(function* (input: {
      messages: SessionV1.WithParts[]
      model: Provider.Model
    }) {
      const msgs = yield* MessageV2.toModelMessagesEffect(input.messages, input.model)
      // The Jolli gateway reads its declaration of what the student typed off the request; the model never sees it.
      return Token.estimate(JSON.stringify(msgs, (key, value) => (key === JolliInput.OPTIONS_KEY ? undefined : value)))
    })

    const select = Effect.fn("SessionCompaction.select")(function* (input: {
      messages: SessionV1.WithParts[]
      cfg: ConfigV1.Info
      model: Provider.Model
    }) {
      const limit = input.cfg.compaction?.tail_turns
      if (limit !== undefined && limit <= 0) return { head: input.messages, tail_start_id: undefined }
      const budget = preserveRecentBudget({ cfg: input.cfg, model: input.model })
      const all = turns(input.messages)
      if (!all.length) return { head: input.messages, tail_start_id: undefined }
      const recent = limit === undefined ? all : all.slice(-limit)

      let total = 0
      let keep: Tail | undefined
      for (let i = recent.length - 1; i >= 0; i--) {
        const turn = recent[i]!
        // estimate lazily so cost stays proportional to the retained tail, not the whole session
        const size = yield* estimate({
          messages: input.messages.slice(turn.start, turn.end),
          model: input.model,
        })
        if (total + size <= budget) {
          total += size
          keep = { start: turn.start, id: turn.id }
          continue
        }
        const remaining = budget - total
        const split = yield* splitTurn({
          messages: input.messages,
          turn,
          model: input.model,
          budget: remaining,
          estimate,
        })
        if (split) keep = split
        else if (!keep) {
          yield* Effect.logInfo("tail fallback", { budget, size, total })
        }
        break
      }

      if (!keep || keep.start === 0) return { head: input.messages, tail_start_id: undefined }
      return {
        head: input.messages.slice(0, keep.start),
        tail_start_id: keep.id,
      }
    })

    // goes backwards through parts until there are PRUNE_PROTECT tokens worth of tool
    // calls, then erases output of older tool calls to free context space
    const prune = Effect.fn("SessionCompaction.prune")(function* (input: { sessionID: SessionID }) {
      const cfg = yield* config.get()
      if (!cfg.compaction?.prune) return
      yield* Effect.logInfo("pruning")

      const msgs = yield* session
        .messages({ sessionID: input.sessionID })
        .pipe(Effect.catchIf(NotFoundError.isInstance, () => Effect.succeed(undefined)))
      if (!msgs) return

      let total = 0
      let pruned = 0
      const toPrune: SessionV1.ToolPart[] = []
      let turns = 0

      loop: for (let msgIndex = msgs.length - 1; msgIndex >= 0; msgIndex--) {
        const msg = msgs[msgIndex]
        if (msg.info.role === "user") turns++
        if (turns < 2) continue
        if (msg.info.role === "assistant" && msg.info.summary) break loop
        for (let partIndex = msg.parts.length - 1; partIndex >= 0; partIndex--) {
          const part = msg.parts[partIndex]
          if (part.type !== "tool") continue
          if (part.state.status !== "completed") continue
          if (PRUNE_PROTECTED_TOOLS.includes(part.tool)) continue
          if (part.state.time.compacted) break loop
          const estimate = Token.estimate(part.state.output)
          total += estimate
          if (total <= PRUNE_PROTECT) continue
          pruned += estimate
          toPrune.push(part)
        }
      }

      yield* Effect.logInfo("found", { pruned, total })
      if (pruned > PRUNE_MINIMUM) {
        for (const part of toPrune) {
          if (part.state.status === "completed") {
            part.state.time.compacted = Date.now()
            yield* session.updatePart(part)
          }
        }
        yield* Effect.logInfo("pruned", { count: toPrune.length })
      }
    })

    const processCompaction = Effect.fn("SessionCompaction.process")(function* (input: {
      parentID: MessageID
      messages: SessionV1.WithParts[]
      sessionID: SessionID
      auto: boolean
      overflow?: boolean
    }) {
      const parent = input.messages.findLast((m) => m.info.id === input.parentID)
      if (!parent || parent.info.role !== "user") {
        throw new Error(`Compaction parent must be a user message: ${input.parentID}`)
      }
      const userMessage = parent.info
      const compactionPart = parent.parts.find((part): part is SessionV1.CompactionPart => part.type === "compaction")

      let messages = input.messages
      let replay:
        | {
            info: SessionV1.User
            parts: SessionV1.Part[]
          }
        | undefined
      if (input.overflow) {
        const idx = input.messages.findIndex((m) => m.info.id === input.parentID)
        for (let i = idx - 1; i >= 0; i--) {
          const msg = input.messages[i]
          if (msg.info.role === "user" && !msg.parts.some((p) => p.type === "compaction")) {
            replay = { info: msg.info, parts: msg.parts }
            messages = input.messages.slice(0, i)
            break
          }
        }
        const hasContent =
          replay && messages.some((m) => m.info.role === "user" && !m.parts.some((p) => p.type === "compaction"))
        if (!hasContent) {
          replay = undefined
          messages = input.messages
        }
      }

      // Only for the org the summary is asked in; a session deleted mid-compaction has no binding to
      // name one, and that is no reason to fail a compaction that did not need the session before.
      const courseBinding = courseBindingOf(
        yield* session.get(input.sessionID).pipe(Effect.catch(() => Effect.succeed(undefined))),
      )
      const agent = yield* agents.get("compaction")
      const model = agent.model
        ? yield* provider.getModel(agent.model.providerID, agent.model.modelID).pipe(Effect.orDie)
        : yield* provider.getModel(userMessage.model.providerID, userMessage.model.modelID).pipe(Effect.orDie)
      const cfg = yield* config.get()
      const history = compactionPart && messages.at(-1)?.info.id === input.parentID ? messages.slice(0, -1) : messages
      const retainedSkills = courseSkillReferences(history, true)
      if (compactionPart) {
        // Commit references before publishing a summary that can hide their original tool results.
        yield* session.updatePart({
          ...compactionPart,
          courseSkillReferences: retainedSkills,
        })
      }
      const prior = completedCompactions(history)
      const hidden = new Set(prior.flatMap((item) => [item.userIndex, item.assistantIndex]))
      const previousSummary = prior.at(-1)?.summary
      const selected = yield* select({
        messages: history.filter((_, index) => !hidden.has(index)),
        cfg,
        model,
      })
      // Allow plugins to inject context or replace compaction prompt.
      const compacting = yield* plugin.trigger(
        "experimental.session.compacting",
        { sessionID: input.sessionID },
        { context: [], prompt: undefined },
      )
      const msgs = structuredClone(selected.head)
      yield* plugin.trigger("experimental.chat.messages.transform", {}, { messages: msgs })
      // What the student wrote that no request has carried yet: everything after the model's last turn — a
      // message they sent that compaction runs ahead of, a command they ran — and that turn's tool results.
      // A turn that failed with nothing to show for it is never replayed, so it is no turn of the model's
      // here either: the message it failed on may never have been checked.
      const lastModel = history.findLastIndex(
        (message) =>
          message.info.role === "assistant" && MessageV2.replayed(message) && !JolliInput.recordedForStudent(message),
      )
      const declares = new Map(
        history.map((message, index) => [
          message.info.id,
          index > lastModel ? ("all" as const) : index === lastModel ? ("results" as const) : ("none" as const),
        ]),
      )
      const conversation = TypedText.join(
        msgs.map((message) => serialize(message, declares.get(message.info.id) ?? "none")),
        "\n\n",
      )
      const nextPrompt =
        compacting.prompt ??
        [
          buildPrompt({
            previousSummary,
            context: [conversation.text],
          }),
          ...compacting.context,
        ]
          .filter(Boolean)
          .join("\n\n")
      const text = [
        nextPrompt,
        ...(compacting.prompt ? ["The following is the conversation history:", conversation.text] : []),
      ]
        .filter(Boolean)
        .join("\n\n")
      // Where the conversation lands in the prompt, counted from what is joined before it: straight after the
      // opening of the prompt `buildPrompt` builds, which comes first, or at the end of a plugin's own prompt,
      // whose text leaves it out when the prompt is empty.
      const at = !conversation.text
        ? -1
        : compacting.prompt === undefined
          ? CONVERSATION_OPEN.length
          : compacting.prompt
            ? text.length - conversation.text.length
            : -1
      const ctx = yield* InstanceState.context
      const msg: SessionV1.Assistant = {
        id: MessageID.ascending(),
        role: "assistant",
        parentID: input.parentID,
        sessionID: input.sessionID,
        mode: "compaction",
        agent: "compaction",
        variant: userMessage.model.variant,
        summary: true,
        path: {
          cwd: ctx.directory,
          root: ctx.worktree,
        },
        cost: 0,
        tokens: {
          output: 0,
          input: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
        modelID: model.id,
        providerID: model.providerID,
        time: {
          created: Date.now(),
        },
      }
      yield* session.updateMessage(msg)
      const processor = yield* processors.create({
        assistantMessage: msg,
        sessionID: input.sessionID,
        model,
      })
      const result = yield* processor.process({
        user: userMessage,
        agent,
        sessionID: input.sessionID,
        requestKind: "compaction",
        courseID: courseBinding?.courseId,
        courseAssistantID: courseBinding?.assistantId,
        tools: {},
        system: [],
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text,
                // Declared to the Jolli gateway, which checks the student's words for personal data and
                // reads none of the rest of a compaction.
                ...(isJolliProviderId(model.providerID)
                  ? {
                      providerOptions: {
                        [JolliInput.OPTIONS_KEY]: {
                          input: true,
                          ranges: at === -1 ? [] : conversation.ranges.map(([start, end]) => [start + at, end + at]),
                        },
                      },
                    }
                  : {}),
              },
            ],
          },
        ],
        model,
      })

      if (result === "compact") {
        processor.message.error = new SessionV1.ContextOverflowError({
          message: replay
            ? "Conversation history too large to compact - exceeds model context limit"
            : "Session too large to compact - context exceeds model limit even after stripping media",
        }).toObject()
        processor.message.finish = "error"
        yield* session.updateMessage(processor.message)
        return "stop"
      }

      if (compactionPart && selected.tail_start_id && compactionPart.tail_start_id !== selected.tail_start_id) {
        yield* session.updatePart({
          ...compactionPart,
          tail_start_id: selected.tail_start_id,
          courseSkillReferences: retainedSkills,
        })
      }

      if (result === "continue" && input.auto) {
        if (replay) {
          const source = replay
          const replayID = MessageID.ascending()
          yield* events.batch(
            Effect.gen(function* () {
              yield* session.updateMessage({
                // Replays never count as a new admission, even when a legacy message has only part stamps.
                origin: source.info.origin,
                id: replayID,
                role: "user",
                sessionID: input.sessionID,
                time: { created: Date.now() },
                agent: source.info.agent,
                model: source.info.model,
                format: source.info.format,
                tools: source.info.tools,
                system: source.info.system,
              })
              for (const part of source.parts) {
                if (part.type === "compaction") continue
                const replayPart =
                  part.type === "file" && MessageV2.isMedia(part.mime)
                    ? { type: "text" as const, text: `[Attached ${part.mime}: ${part.filename ?? "file"}]` }
                    : part
                yield* session.updatePart({
                  ...replayPart,
                  id: PartID.ascending(),
                  messageID: replayID,
                  sessionID: input.sessionID,
                })
              }
              const admissions = yield* session.admissions
              yield* admissions.replay(source.info, replayID)
            }),
          )
        }

        if (!replay) {
          const info = yield* provider.getProvider(userMessage.model.providerID)
          if (
            (yield* plugin.trigger(
              "experimental.compaction.autocontinue",
              {
                sessionID: input.sessionID,
                agent: userMessage.agent,
                model: yield* provider
                  .getModel(userMessage.model.providerID, userMessage.model.modelID)
                  .pipe(Effect.orDie),
                provider: {
                  source: info.source,
                  info,
                  options: info.options,
                },
                message: userMessage,
                overflow: input.overflow === true,
              },
              { enabled: true },
            )).enabled
          ) {
            const continueMsg = yield* session.updateMessage({
              origin: { type: "agent" },
              id: MessageID.ascending(),
              role: "user",
              sessionID: input.sessionID,
              time: { created: Date.now() },
              agent: userMessage.agent,
              model: userMessage.model,
            })
            const text =
              (input.overflow
                ? "The previous request exceeded the provider's size limit due to large media attachments. The conversation was compacted and media files were removed from context. If the user was asking about attached images or files, explain that the attachments were too large to process and suggest they try again with smaller or fewer files.\n\n"
                : "") + CODING_CONTINUATION
            yield* session.updatePart({
              id: PartID.ascending(),
              messageID: continueMsg.id,
              sessionID: input.sessionID,
              type: "text",
              // Internal marker for auto-compaction followups so provider plugins
              // can distinguish them from manual post-compaction user prompts.
              // This is not a stable plugin contract and may change or disappear.
              metadata: { compaction_continue: true },
              synthetic: true,
              text,
              time: {
                start: Date.now(),
                end: Date.now(),
              },
            })
          }
        }
      }

      if (processor.message.error) return "stop"
      if (result === "continue") {
        yield* events.publish(Event.Compacted, { sessionID: input.sessionID })
      }
      return result
    })

    const create = Effect.fn("SessionCompaction.create")(function* (input: {
      sessionID: SessionID
      agent: string
      model: { providerID: ProviderV2.ID; modelID: ModelV2.ID }
      auto: boolean
      overflow?: boolean
    }) {
      const msg = yield* session.updateMessage({
        origin: { type: "agent" },
        id: MessageID.ascending(),
        role: "user",
        model: input.model,
        sessionID: input.sessionID,
        agent: input.agent,
        time: { created: Date.now() },
      })
      yield* session.updatePart({
        id: PartID.ascending(),
        messageID: msg.id,
        sessionID: msg.sessionID,
        type: "compaction",
        auto: input.auto,
        overflow: input.overflow,
      })
    })

    return Service.of({
      isOverflow,
      prune,
      process: processCompaction,
      create,
    })
  }),
)

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [
    Config.node,
    Session.node,
    Agent.node,
    Plugin.node,
    SessionProcessor.node,
    Provider.node,
    EventV2Bridge.node,
    RuntimeFlags.node,
  ],
})

export * as SessionCompaction from "./compaction"
