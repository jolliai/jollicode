export * as SessionModelRequest from "./model-request.js"

import { JolliCourseToolPolicy } from "../plugin/jolli/course-tool-policy.js"
import { randomUUID } from "node:crypto"
import { and, eq, inArray, sql } from "drizzle-orm"
import { isJolliProviderId } from "@opencode/jolli/gateway-config"
import {
  ai,
  AssistantMessage,
  type ContentPart,
  GENERATION_KEYS,
  type GenerationOptionsFields,
  LanguageModel,
  type LLM,
  type LLMRequest,
  type Media,
  type MediaPart,
  Message,
  SystemPart,
  ToolMessage,
  type ToolResultPart,
  UserMessage,
} from "@opencode/ai/effect"
import { RequestExecutor, type StreamOptions } from "@opencode/ai/route"
import type {
  SessionCompaction,
  SessionContext,
  SessionGenerate,
  SessionRequest,
  SessionRequestKind,
  SessionRequestMessage,
  SessionRequestEnvelope,
  SessionTitle,
} from "@opencode/plugin/effect/session"
import type { Agent } from "@opencode/schema/agent"
import type { Model } from "@opencode/schema/model"
import type { Content } from "@opencode/schema/tool"
import { Cause, Context, Effect, Layer, Result, Stream } from "effect"
import { HttpClientRequest, HttpClientResponse } from "effect/http"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Database } from "../database/database.js"
import { SessionAdmission } from "./admission.js"
import { StepFailedError } from "./error.js"
import { SessionFeedback } from "./feedback.js"
import { SessionRequestContext } from "./request-context.js"
import { App } from "../app.js"
import { Instructions } from "../instructions/index.js"
import { Permission } from "../permission.js"
import { PluginHooks } from "../plugin/hooks.js"
import { JolliSessionBinding } from "../plugin/jolli/session-binding.js"
import { JolliCourseSkillHistory } from "../plugin/jolli/course-skill-history.js"
import { JolliTransport } from "../plugin/jolli/transport.js"
import { QuestionTool } from "../tool/plugin/question.js"
import { Tool } from "../tool.js"
import { SessionAffinity } from "./affinity.js"
import { SessionModelTransport } from "./model-transport.js"
import { SessionRemovedMedia } from "./removed-media.js"
import { SessionRunnerModel } from "./runner/model.js"
import { SessionSchema } from "./schema.js"
import { SessionStore } from "./store.js"
import { SessionMessageTable } from "./sql.js"
import { SessionSystemPrompt } from "./system-prompt.js"
import { nativeCheckpointSidecar, toLLMMessages } from "./runner/to-llm-message.js"
import type { SessionMessage } from "./message.js"

const IMAGE_BYTES_TRIGGER = 25 * 1024 * 1024 // 25 MiB
const IMAGE_BYTES_TARGET = 15 * 1024 * 1024 // 15 MiB
// Used when the catalog has no output limit for the model.
const OUTPUT_TOKEN_FALLBACK = 32_000
// No reply needs more, however much the model allows.
const OUTPUT_TOKEN_MAX = 256_000
// Prompt text is estimated at about 4 characters per token, which can run low on dense text such as code.
const ESTIMATE_ERROR = 0.15
// Share of the window a turn leaves unused when its output limit is fitted to the room left. Providers count a few
// tokens more than we do (chat template, tool schemas), and strict ones reject input plus output past the window.
// Compaction sizes its summary against its own reserve instead.
const WINDOW_HEADROOM = 0.01
// Never ask for less; only reachable with automatic compaction off, since it keeps the window from filling this far.
const OUTPUT_TOKEN_MIN = 1_024

/** Tool errors, plus the user declining a permission or dismissing a question. */
export type ExecuteError = Tool.Error | Permission.DeclinedError | QuestionTool.CancelledError

export interface Prepared<Event = SessionRequest> {
  readonly event: Event
  readonly request: LLMRequest
  readonly options: StreamOptions
  /** Re-admits host rewrites and binds their actual structured request to a fresh envelope. */
  readonly optionsFor: (
    request: LLMRequest,
    compactedText?: ReadonlyArray<SessionRequestContext.CompactionText>,
  ) => Effect.Effect<StreamOptions, StepFailedError>
  readonly retry: (event: PluginHooks.Domains["session"]["retry"]) => Effect.Effect<void>
  /** Runs a tool call against the tools this request advertised. */
  readonly executeTool: (
    input: Parameters<Tool.Snapshot["execute"]>[0],
  ) => Effect.Effect<Tool.NormalizedResult, ExecuteError>
}

export interface Input {
  readonly session: SessionSchema.Info
  readonly execution?: SessionRequestContext.Execution
  readonly checkpoint?: SessionRequestContext.Checkpoint
  readonly courseSkillReferences?: SessionRequestContext.Snapshot["courseSkillReferences"]
  readonly courseSkillForkSourceIDs?: SessionRequestContext.Snapshot["courseSkillForkSourceIDs"]
  readonly step?: number
  readonly attempt?: number
  readonly assistantMessageID?: SessionMessage.ID
  readonly agent: Agent.ID
  readonly model: SessionRunnerModel.Resolved
  readonly tools?: Tool.Snapshot
  readonly system: Array<SystemPart>
  readonly messages: Array<SessionRequestMessage>
  readonly toolChoice?: LLM.LLMRequestInput["toolChoice"]
  /** Only the durable runner may use a stateful WebSocket. */
  readonly webSocket?: "session"
  /** Prompt size, measured by the provider or estimated. The default output limit leaves room for it. */
  readonly inputTokens?: { readonly measured: number; readonly estimated: number }
}

/** The default output limit: the catalog limit, fitted to the room the prompt leaves in the context window. */
export const outputLimit = (limit: Model.Info["limit"], inputTokens?: Input["inputTokens"], headroom = 0) => {
  const requested = Math.min(limit.output > 0 ? limit.output : OUTPUT_TOKEN_FALLBACK, OUTPUT_TOKEN_MAX)
  if (inputTokens === undefined || limit.context <= 0) return requested
  const room =
    Math.floor(limit.context * (1 - headroom)) -
    inputTokens.measured -
    Math.ceil(inputTokens.estimated * (1 + ESTIMATE_ERROR))
  return Math.min(requested, Math.max(OUTPUT_TOKEN_MIN, room))
}

export const baseTranscript = (input: {
  readonly agent: Agent.Info
  readonly model: SessionRunnerModel.Resolved
  readonly tools: Tool.Snapshot
  readonly initial: ReadonlyArray<Instructions.Rendered>
  readonly messages: ReadonlyArray<SessionMessage.Info>
}) => {
  const providerMetadataKey = input.model.model.route.providerMetadataKey ?? input.model.model.provider
  const first = input.messages[0]
  const messages = input.messages.flatMap((message) =>
    toLLMMessages([message], input.model.ref, providerMetadataKey).map(
      (item): SessionRequestMessage =>
        message.metadata === undefined || item.id !== message.id ? item : { ...item, metadata: message.metadata },
    ),
  )
  const checkpoint =
    isJolliProviderId(input.model.ref.providerID) && first?.type === "compaction" && first.status === "completed"
      ? first
      : undefined
  const checkpointText = checkpoint?.native?.messages === undefined ? messages[0] : nativeCheckpointSidecar(checkpoint)
  return {
    providerMetadataKey,
    checkpoint: checkpoint
      ? {
          id: checkpoint.id,
          summaryTexts:
            checkpointText?.id === checkpoint.id && checkpointText.role === "user"
              ? checkpointText.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
              : undefined,
        }
      : undefined,
    courseSkillReferences: isJolliProviderId(input.model.ref.providerID)
      ? JolliCourseSkillHistory.read(input.messages)
      : undefined,
    system: [
      SystemPart.make(
        input.agent.system
          ? input.agent.system
          : SessionSystemPrompt.make(input.tools.definitions.map((tool) => tool.name)),
      ),
      {
        ...SystemPart.make(Instructions.join(input.initial)),
        metadata: { experimental: { instructions: input.initial } },
      },
    ].filter((part) => part.text.length > 0),
    // Hooks read each stored message's metadata on the messages built from it; `prepare` strips it before the request.
    messages,
  }
}

const mimeToModality = (mime: string) => {
  if (mime.startsWith("image/")) return "image"
  if (mime.startsWith("audio/")) return "audio"
  if (mime.startsWith("video/")) return "video"
  if (mime === "application/pdf") return "pdf"
}

// xAI rejects any other image type (e.g. GIF) with invalid_image, and the stored image would fail every later turn.
const XAI_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp"])

const unsupportedMedia = (
  mime: string,
  name: string | undefined,
  capabilities: Model.Capabilities,
  provider: string | undefined,
) => {
  const modality = mimeToModality(mime)
  if (!modality) return
  const unsupported = !capabilities.input.some((item) => item.startsWith(modality))
    ? modality
    : provider === "xai" && modality === "image" && !XAI_IMAGE_MIMES.has(mime.toLowerCase())
      ? mime
      : undefined
  if (!unsupported) return
  return SessionRemovedMedia.unsupported(name ? `"${name}"` : modality, unsupported)
}

// The inline budget counts base64 characters, which are ASCII, so a string's length is its size without scanning it.
// Remote and provider-referenced media carry no local payload and never count toward the inline budget.
const mediaBytes = (media: Media.Asset) => {
  if (media.source.type === "base64") return media.source.data.length
  if (media.source.type === "bytes") return Math.ceil(media.source.data.byteLength / 3) * 4
  return 0
}

/** Replaces media with the returned text; messages without replacements are returned unchanged. */
const replaceMedia = (
  messages: LLMRequest["messages"],
  replace: (media: { mime: string; name: string | undefined; bytes: () => number }) => string | undefined,
) => {
  const media = (part: MediaPart) => {
    const text = replace({ mime: part.media.mediaType, name: part.filename, bytes: () => mediaBytes(part.media) })
    return text === undefined ? part : Message.text(text)
  }
  const toolResult = (part: ToolResultPart) => {
    if (part.result.type !== "content") return part
    const result = part.result
    const value = result.value.map((item): Content => {
      if (item.type !== "file") return item
      const text = replace({ mime: item.mime, name: item.name, bytes: () => item.uri.length })
      return text === undefined ? item : { type: "text", text }
    })
    return value.every((item, index) => item === result.value[index]) ? part : { ...part, result: { ...result, value } }
  }
  return messages.map((message) => {
    switch (message.role) {
      case "system":
        return message
      case "user": {
        const content = message.content.map((part) => (part.type === "media" ? media(part) : part))
        return sameParts(content, message.content) ? message : new UserMessage({ ...message, content })
      }
      case "assistant": {
        const content = message.content.map((part) => {
          if (part.type === "media") return media(part)
          return part.type === "tool-result" ? toolResult(part) : part
        })
        return sameParts(content, message.content) ? message : new AssistantMessage({ ...message, content })
      }
      case "tool": {
        const content = message.content.map(toolResult)
        return sameParts(content, message.content) ? message : new ToolMessage({ ...message, content })
      }
    }
  })
}

const sameParts = (next: ReadonlyArray<ContentPart>, previous: ReadonlyArray<ContentPart>) =>
  next.every((part, index) => part === previous[index])

export const unsupportedParts = (
  messages: LLMRequest["messages"],
  capabilities: Model.Capabilities,
  provider?: string,
) => replaceMedia(messages, (media) => unsupportedMedia(media.mime, media.name, capabilities, provider))

export const boundImages = (messages: LLMRequest["messages"]) => {
  const isImage = (mime: string) => mime.toLowerCase().startsWith("image/")
  const sizes = messages.flatMap((message) =>
    message.content.flatMap((part) => {
      if (part.type === "media") return isImage(part.media.mediaType) ? [mediaBytes(part.media)] : []
      if (part.type !== "tool-result" || part.result.type !== "content") return []
      return part.result.value.flatMap((item: Content) =>
        item.type === "file" && isImage(item.mime) ? [item.uri.length] : [],
      )
    }),
  )
  // Replay the images in order, dropping the oldest down to the target whenever the kept payload passes the trigger.
  // A new image then moves the cut only every (trigger - target) bytes instead of on every request, so the replaced
  // prefix, and with it the provider's prompt cache, stays the same between cuts.
  let cut = 0
  let kept = 0
  for (const size of sizes) {
    kept += size
    if (kept <= IMAGE_BYTES_TRIGGER) continue
    while (kept > IMAGE_BYTES_TARGET) kept -= sizes[cut++]!
  }
  if (cut === 0) return messages

  let index = 0
  return replaceMedia(messages, (media) => {
    if (!isImage(media.mime)) return
    return index++ < cut ? SessionRemovedMedia.IMAGE_REMOVED : undefined
  })
}

type Definitions = PluginHooks.Domains["session"]["context"]["tools"]

/** Builds the model request for each session flow. Each entry runs its own plugin hook. */
export interface Interface {
  readonly primary: (input: Input) => Effect.Effect<Prepared<SessionContext>, StepFailedError>
  readonly compaction: (input: Input) => Effect.Effect<Prepared<SessionCompaction>, StepFailedError>
  readonly generate: (input: Input) => Effect.Effect<Prepared<SessionGenerate>, StepFailedError>
  readonly title: (input: Input) => Effect.Effect<Prepared<SessionTitle>, StepFailedError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionModelRequest") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const database = yield* Database.Service
    const store = yield* SessionStore.Service
    const hooks = yield* PluginHooks.Service
    const transport = yield* SessionModelTransport.Service
    const app = yield* App.Service
    const prepare = Effect.fn("SessionModelRequest.prepare")(function* <
      S extends SessionRequest & { tools?: Definitions },
    >(kind: SessionRequestKind, input: Input, shape: (draft: SessionRequest, tools: Definitions) => Effect.Effect<S>) {
      const session = input.session
      const model = input.model
      const jolliProvider = isJolliProviderId(model.ref.providerID)
      const courseTransport = jolliProvider && model.transport === "http" && JolliTransport.hasCoursePolicy(model.http)
      // This guard is independent of async plugin activation. A bound session can only
      // reach the model through the built-in transport, which checks its live course grant.
      const needsEnvelope =
        courseTransport ||
        model.http !== undefined ||
        (yield* hooks.needsSessionEnvelope(
          [
            kind === "primary" ? "context" : kind,
            "model.request",
            "http.request",
            "http.response",
            "experimental.request.admit",
            "retry",
            ...(input.webSocket === "session" && model.transport === "websocket"
              ? (["experimental.ws.handshake", "experimental.ws.send", "experimental.ws.receive"] as const)
              : []),
          ],
          model.ref.providerID,
        ))
      const sourceIDs = () =>
        input.messages.flatMap((message) =>
          (message.role === "user" || message.role === "system") && message.id !== undefined ? [message.id] : [],
        )
      const messageIDs = needsEnvelope ? sourceIDs() : []
      const courseOrigins = courseTransport
        ? yield* SessionAdmission.courseSnapshot(database.db, session, messageIDs)
        : undefined
      const origins = courseOrigins
        ? { admissions: courseOrigins.admissions, transportRequired: false }
        : messageIDs.length > 0
          ? yield* SessionAdmission.snapshotWithTransportGuard(database.db, session.id, messageIDs)
          : { admissions: [], transportRequired: yield* JolliSessionBinding.isProtected(database.db, session.id) }
      if (!courseTransport && (JolliSessionBinding.marked(session.metadata) || origins.transportRequired))
        return yield* new StepFailedError({
          error: { type: "jolli_course_transport_required", message: "A course session needs a Jolli course model." },
        })
      const normalizeMedia = (messages: LLMRequest["messages"]) =>
        boundImages(unsupportedParts(messages, model.capabilities, model.model.provider))
      // Quarantine old unsigned entries before a hook can read the course transcript, without altering storage.
      const eligible = courseOrigins?.omitted.size
        ? input.messages.filter(
            (message) =>
              message.id === undefined ||
              (message.role !== "user" && message.role !== "system") ||
              !courseOrigins.omitted.has(message.id),
          )
        : input.messages
      // The course proof must include host replacement text before a hook can edit the history.
      const history = courseTransport
        ? normalizeMedia(eligible).map((message, index): SessionRequestMessage => {
            const original = eligible[index]
            return message === original || original.metadata === undefined
              ? message
              : { ...message, metadata: original.metadata }
          })
        : input.messages
      const lostAttachment =
        courseOrigins &&
        history.some(
          (message) => message.role === "user" && message.id !== undefined && courseOrigins.missingText.has(message.id),
        )
      const commandInputs = new Map(
        origins.admissions.flatMap((item) =>
          "command" in item ? [[String(item.messageID), item.command] as const] : [],
        ),
      )
      const promptIDs = courseTransport
        ? origins.admissions
            .filter((source) => source.origin === "interactive" || source.origin === "agent")
            .map((source) => source.messageID)
        : []
      // Read only the selected prompts' text positions, without loading attachment bytes. Native windows preserve IDs.
      const prompts = new Map(
        (promptIDs.length === 0
          ? []
          : yield* database.db
              .select({
                id: SessionMessageTable.id,
                text: sql<string>`json_extract(${SessionMessageTable.data}, '$.text')`,
                index: sql<number>`(select count(*) from json_each(${SessionMessageTable.data}, '$.skills') where json_type(value, '$.text') = 'text')`,
              })
              .from(SessionMessageTable)
              .where(
                and(
                  eq(SessionMessageTable.session_id, session.id),
                  eq(SessionMessageTable.type, "user"),
                  inArray(SessionMessageTable.id, promptIDs),
                ),
              )
              .all()
              .pipe(Effect.orDie)
        ).map((row) => [String(row.id), row.text === "" ? undefined : row.index] as const),
      )
      const describeEnvelope = (admissions: typeof origins.admissions): SessionRequestEnvelope => {
        const provenance = new Map(admissions.map((item) => [String(item.messageID), item]))
        return Object.freeze({
          requestID: randomUUID(),
          kind,
          step: input.step ?? 0,
          attempt: input.attempt ?? 1,
          assistantMessageID: input.assistantMessageID,
          session: Object.freeze({
            id: session.id,
            parentID: session.parentID,
            location: Object.freeze({ ...session.location }),
            metadata: session.metadata === undefined ? undefined : freezeJson(structuredClone(session.metadata)),
          }),
          sources: Object.freeze(
            history.map((message) => {
              const source = message.id === undefined ? undefined : provenance.get(message.id)
              return Object.freeze({
                messageID: message.id,
                role: message.role,
                texts: Object.freeze(message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))),
                origin: source?.origin ?? "unknown",
                sequence: source?.sequence,
              })
            }),
          ),
        })
      }
      const envelope = needsEnvelope ? describeEnvelope(origins.admissions) : undefined
      // A plugin can register after preparation. First use captures the original messages, before any hook rewrote them.
      const lateEnvelope = yield* Effect.cached(
        Effect.suspend(() => SessionAdmission.snapshot(session.id, sourceIDs())).pipe(
          Effect.provideService(Database.Service, database),
          Effect.map(describeEnvelope),
        ),
      )
      const envelopeFor = (
        identity: SessionRequestEnvelope | undefined,
        names: ReadonlyArray<keyof PluginHooks.Domains["session"]>,
      ) =>
        identity
          ? Effect.succeed(identity)
          : Effect.flatMap(hooks.needsSessionEnvelope(names, model.ref.providerID), (needed) =>
              needed ? lateEnvelope : Effect.succeed(undefined),
            )
      const inputTexts = new Map(
        (courseTransport ? (envelope?.sources ?? []) : []).map((source) => {
          const prompt =
            source.messageID !== undefined && prompts.has(source.messageID)
              ? prompts.get(source.messageID)
              : source.texts.length === 1
                ? 0
                : undefined
          const command = source.messageID === undefined ? undefined : commandInputs.get(source.messageID)
          return [
            source,
            {
              prompt,
              blocks: source.texts.map(
                (text, index): SessionRequestContext.CompactionText => ({
                  text,
                  student:
                    source.origin === "interactive" && index === prompt
                      ? command
                        ? (SessionAdmission.commandRanges(command, text) ?? [])
                        : [[0, text.length]]
                      : [],
                }),
              ),
            },
          ] as const
        }),
      )
      const feedback =
        courseTransport && (kind === "primary" || kind === "compaction")
          ? yield* SessionFeedback.read(database.db, session.id)
          : []
      if (courseTransport && envelope) {
        SessionRequestContext.bindFeedback(envelope, feedback)
        SessionRequestContext.bindCommands(envelope, commandInputs)
      }
      const scope = { sessionID: session.id, agent: input.agent, model: model.ref, kind }
      if (envelope) JolliCourseToolPolicy.inherit(input.tools, envelope)
      const tools = input.tools ?? {
        definitions: [],
        execute: () => new Tool.Error({ message: "Tools are not available for this request" }),
      }
      // Remember which tool each definition object came from. Hooks rename a tool by moving
      // its definition to a new key, so after the hook we find the tool by object identity.
      // Definitions are shared across steps and sessions, and hooks may edit schemas in place,
      // so each hook gets a deep copy.
      const given = new Map(
        tools.definitions.map(
          (t) => [{ description: t.description, input: JSON.parse(JSON.stringify(t.inputSchema)) }, t] as const,
        ),
      )
      // Hooks see the default output limit and may change or remove it. Titles and generate keep the provider default,
      // because their reasoning is hard to budget.
      const shaped = yield* shape(
        {
          sessionID: session.id,
          experimental: envelope ? { envelope } : undefined,
          model: model.ref,
          system: input.system,
          messages: envelope ? history : [...history],
          options:
            kind === "primary"
              ? { maxTokens: outputLimit(model.limit, input.inputTokens, WINDOW_HEADROOM) }
              : kind === "compaction"
                ? { maxTokens: outputLimit(model.limit, input.inputTokens) }
                : {},
        },
        Object.fromEntries(Array.from(given, ([d, t]) => [t.name, d])),
      )
      const hostSources = courseTransport
        ? shaped.messages.flatMap((message, index) => {
            const texts = SessionRequestContext.hostTexts(message)
            return texts === undefined
              ? []
              : [{ index, source: Object.freeze({ role: message.role, texts, origin: "automation" as const }) }]
          })
        : []
      for (const host of hostSources) {
        inputTexts.set(host.source, {
          blocks: host.source.texts.map((text) => ({ text, student: [] })),
          prompt: undefined,
        })
      }
      if (courseTransport && envelope) {
        SessionRequestContext.bindHosts(envelope, hostSources)
        SessionRequestContext.bindTexts(envelope, inputTexts)
      }
      // Match by identity first, then by key. Entries matching neither were invented by a
      // hook and are dropped. `t.name` stays the real name so execution can map renames back.
      const byName = new Map(tools.definitions.map((t) => [t.name, t]))
      const hooked = new Map(
        Object.entries(shaped.tools ?? {}).flatMap(([name, d]) => {
          const t = given.get(d) ?? byName.get(name)
          return t ? [[name, { ...t, description: d.description, inputSchema: d.input }] as const] : []
        }),
      )
      const entries = Object.entries(shaped.options)
      const generation = Object.fromEntries(entries.filter(([k]) => GENERATION_KEYS.has(k))) as GenerationOptionsFields
      const providerOptions = Object.fromEntries(entries.filter(([k]) => !GENERATION_KEYS.has(k)))
      const affinity = SessionAffinity.get(session)
      const base = ai.request({
        model: model.model,
        headers: {
          "x-opencode-session-id": session.id,
          ...(session.parentID ? { "x-opencode-parent-session-id": session.parentID } : {}),
          "x-session-affinity": affinity,
          "X-Session-Id": affinity,
          ...(session.parentID ? { "x-parent-session-id": session.parentID } : {}),
          "User-Agent": App.useragent(app),
          "x-opencode-project": session.projectID,
          "x-opencode-session": affinity,
          "x-opencode-client": app.name,
        },
        // TODO: Persist cache lineage so nested forks reuse the root session's cache key.
        promptCacheKey: /^ses_[0-9a-f]{64}$/.test(affinity) ? affinity.slice(4) : affinity,
        cache: model.cache?.ttl === undefined ? undefined : { ttl: model.cache.ttl },
        system: shaped.system,
        // Strip the stored metadata hooks could read, so it never reaches the provider.
        messages: normalizeMedia(
          shaped.messages.map((message) => {
            const { metadata, ...rest } = message
            return metadata === undefined ? message : Message.make(rest)
          }),
        ),
        tools: Array.from(hooked, ([name, t]) => ({ ...t, name })),
        toolChoice: input.toolChoice,
        ...generation,
        providerOptions: Object.keys(providerOptions).length === 0 ? undefined : providerOptions,
      })

      const baseURL = base.model.route.endpoint.baseURL
      const modelHook = yield* hooks.trigger("session", "model.request", {
        ...scope,
        experimental: { envelope: yield* envelopeFor(envelope, ["model.request"]) },
        baseURL,
        headers: { ...base.headers },
      })
      const route =
        modelHook.baseURL !== undefined && modelHook.baseURL !== baseURL
          ? base.model.route.with({ endpoint: { baseURL: modelHook.baseURL } })
          : base.model.route
      const request = {
        ...base,
        model: route === base.model.route ? base.model : LanguageModel.update(base.model, { route }),
        headers: Object.keys(modelHook.headers).length === 0 ? undefined : modelHook.headers,
      }
      const admit = (actual: LLMRequest, identity: SessionRequestEnvelope) =>
        hooks
          .trigger("session", "experimental.request.admit", {
            ...scope,
            envelope: identity,
            system: actual.system,
            messages: actual.messages,
          })
          .pipe(
            Effect.provideService(SessionRequestContext.Admission, {
              execution: input.execution,
              checkpoint: input.checkpoint,
            }),
            Effect.mapError((error) => new StepFailedError({ error: { type: error.type, message: error.message } })),
          )
      if (!("result" in shaped) || shaped.result === undefined) {
        const identity = yield* envelopeFor(envelope, ["experimental.request.admit"])
        if (identity) yield* admit(request, identity)
      }
      const hasHttpHooks =
        (yield* hooks.has("session", "http.request", model.ref.providerID)) ||
        (yield* hooks.has("session", "http.response", model.ref.providerID))
      const bind = (
        requestSnapshot: LLMRequest,
        identity: SessionRequestEnvelope | undefined,
        compactedText?: ReadonlyArray<SessionRequestContext.CompactionText>,
        deferredRequestID?: string,
      ): StreamOptions => {
        let deferredIdentity: SessionRequestEnvelope | undefined
        const boundEnvelope = (names: ReadonlyArray<keyof PluginHooks.Domains["session"]>) =>
          Effect.map(envelopeFor(identity, names), (current) => {
            if (!current || !deferredRequestID) return current
            return (deferredIdentity ??= Object.freeze({ ...current, requestID: deferredRequestID }))
          })
        const http: StreamOptions["http"] =
          hasHttpHooks || model.http
            ? (req, handler) =>
                Effect.gen(function* () {
                  const requestIdentity = yield* boundEnvelope(["http.request", "http.response"])
                  const request = (yield* hooks.has("session", "http.request", model.ref.providerID))
                    ? yield* HttpClientRequest.toWeb(req)
                    : undefined
                  const before =
                    request &&
                    (yield* hooks.trigger("session", "http.request", {
                      ...scope,
                      experimental: { envelope: requestIdentity },
                      request,
                    }))
                  const replaced = before !== undefined && before.request !== request
                  if (replaced && JolliTransport.hasCoursePolicy(model.http)) {
                    const binding = yield* JolliSessionBinding.read(store, session.id)
                    if (
                      JolliSessionBinding.marked(session.metadata) ||
                      binding.type === "course" ||
                      binding.type === "unavailable"
                    )
                      return yield* Effect.fail(
                        new Error("Could not verify a course request that an HTTP hook replaced."),
                      )
                  }
                  // A hook that kept the request object cannot have replaced its body, so the original body is sent as is.
                  // Reading it back would hold a second full copy of the request, screenshots included, for the whole call.
                  const sent =
                    before === undefined
                      ? req
                      : !replaced
                        ? HttpClientRequest.setBody(HttpClientRequest.fromWeb(before.request), req.body)
                        : before.request.body
                          ? HttpClientRequest.bodyUint8Array(
                              HttpClientRequest.fromWeb(before.request),
                              new Uint8Array(yield* Effect.promise(() => before.request.clone().arrayBuffer())),
                              before.request.headers.get("content-type") ?? undefined,
                            )
                          : HttpClientRequest.fromWeb(before.request)
                  const handled = handler(sent)
                  const res = yield* requestIdentity
                    ? handled.pipe(
                        Effect.provideService(SessionRequestContext.Current, {
                          envelope: requestIdentity,
                          model: model.ref,
                          execution: input.execution,
                          checkpoint: input.checkpoint,
                          courseSkillReferences: input.courseSkillReferences,
                          courseSkillForkSourceIDs: input.courseSkillForkSourceIDs,
                          lostAttachment,
                          compactedText,
                          request: requestSnapshot,
                          bodyReplaced: replaced,
                        }),
                      )
                    : handled
                  if (!(yield* hooks.has("session", "http.response", model.ref.providerID))) return res
                  const after = yield* hooks.trigger("session", "http.response", {
                    ...scope,
                    experimental: { envelope: requestIdentity ?? (yield* boundEnvelope(["http.response"])) },
                    request: before?.request ?? (yield* HttpClientRequest.toWeb(req)),
                    response: new Response(
                      [204, 205, 304].includes(res.status) ? null : yield* Stream.toReadableStreamEffect(res.stream),
                      { status: res.status, headers: res.headers },
                    ),
                  })
                  return HttpClientResponse.fromWeb(sent, after.response)
                })
            : undefined
        // HTTP hooks wrap every HTTP request, including the WebSocket fallback path. The route decides
        // which transport actually carries the request, so both hook families are always offered.
        const webSocket =
          input.webSocket === "session" && model.transport === "websocket"
            ? transport.bind(
                session.id,
                {
                  handshake: (connect) =>
                    Effect.gen(function* () {
                      const envelope = yield* boundEnvelope(["experimental.ws.handshake"])
                      const event = yield* hooks.trigger("session", "experimental.ws.handshake", {
                        ...scope,
                        envelope,
                        url: connect.url,
                        headers: connect.headers,
                      })
                      return { url: event.url, headers: event.headers }
                    }),
                  send: (frame) =>
                    Effect.gen(function* () {
                      const envelope = yield* boundEnvelope(["experimental.ws.send"])
                      const event = yield* hooks.trigger("session", "experimental.ws.send", {
                        ...scope,
                        envelope,
                        frame,
                      })
                      return event.frame
                    }),
                  receive: (frame) =>
                    Effect.gen(function* () {
                      const envelope = yield* boundEnvelope(["experimental.ws.receive"])
                      const event = yield* hooks.trigger("session", "experimental.ws.receive", {
                        ...scope,
                        envelope,
                        frame,
                      })
                      return event.frame
                    }),
                },
                model.chunkTimeout,
              )
            : undefined

        return {
          ...(http || model.http ? { http: RequestExecutor.composeMiddleware(http, model.http) } : {}),
          ...(webSocket ? { webSocket } : {}),
        }
      }
      const options = bind(request, envelope)

      return {
        event: shaped,
        request,
        options,
        optionsFor: (actual: LLMRequest, compactedText?: ReadonlyArray<SessionRequestContext.CompactionText>) =>
          actual === request
            ? Effect.succeed(options)
            : Effect.gen(function* () {
                if (actual.model !== request.model)
                  return yield* new StepFailedError({
                    error: {
                      type: "request.model-changed",
                      message: "A changed model must be resolved and prepared again",
                    },
                  })
                const original = yield* envelopeFor(envelope, ["experimental.request.admit"])
                if (!original) return bind(actual, undefined, undefined, randomUUID())
                const identity = Object.freeze({ ...original, requestID: randomUUID() })
                if (courseTransport) {
                  SessionRequestContext.bindFeedback(identity, feedback)
                  SessionRequestContext.bindCommands(identity, commandInputs)
                  JolliCourseToolPolicy.inherit(input.tools, identity)
                  SessionRequestContext.bindTexts(identity, inputTexts)
                  SessionRequestContext.bindHosts(identity, hostSources)
                }
                yield* admit(actual, identity)
                return bind(actual, identity, kind === "compaction" ? compactedText : undefined)
              }),
        retry: (event: Parameters<Prepared["retry"]>[0]) =>
          Effect.gen(function* () {
            const identity = yield* envelopeFor(envelope, ["retry"])
            const result = yield* hooks.trigger("session", "retry", {
              ...event,
              experimental: { ...event.experimental, envelope: identity },
            })
            event.decision = result.decision
          }),
        // Permission.assert and the question tool throw declines as defects so tools cannot
        // catch them and turn a "no" into model-visible output. Recover them here as failures,
        // including declines a tool rethrew and its wrapper attached to a Tool.Error, as Promise
        // plugin tools do.
        executeTool: (call: Parameters<Prepared["executeTool"]>[0]) =>
          tools.execute({ ...call, definitions: hooked }).pipe(
            Effect.provideService(SessionRequestContext.ToolOrigin, envelope),
            Effect.catchCauseFilter(
              (cause) => {
                const decline = cause.reasons
                  .map((r) => (Cause.isDieReason(r) ? r.defect : Cause.isFailReason(r) ? r.error.error : undefined))
                  .find(
                    (value): value is Permission.DeclinedError | QuestionTool.CancelledError =>
                      value instanceof Permission.DeclinedError || value instanceof QuestionTool.CancelledError,
                  )
                return decline ? Result.succeed(decline) : Result.fail(cause)
              },
              (decline) => Effect.fail(decline),
            ),
          ),
      }
    })

    const agentHook =
      (name: "context" | "compaction" | "generate", agent: Agent.ID) => (draft: SessionRequest, tools: Definitions) =>
        hooks.trigger("session", name, { ...draft, agent, tools })

    return Service.of({
      primary: (input) => prepare("primary", input, agentHook("context", input.agent)),
      compaction: (input) => prepare("compaction", input, agentHook("compaction", input.agent)),
      generate: (input) => prepare("generate", input, agentHook("generate", input.agent)),
      title: (input) => prepare("title", input, (draft) => hooks.trigger("session", "title", draft)),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [PluginHooks.node, SessionModelTransport.node, App.node, Database.node, SessionStore.node],
})

/** Session metadata is JSON; freeze the detached snapshot without touching projected state. */
const freezeJson = <T>(value: T): T => {
  if (typeof value !== "object" || value === null) return value
  Object.values(value).forEach(freezeJson)
  return Object.freeze(value)
}
