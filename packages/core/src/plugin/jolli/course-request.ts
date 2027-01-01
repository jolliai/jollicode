export * as JolliCourseRequest from "./course-request.js"

import { JolliCourseToolPolicy } from "./course-tool-policy.js"
import {
  JOLLI_AGENT_TEXT_HEADER,
  JOLLI_INPUT_TEXT_HEADER,
  jolliCodingAgentHeaders,
} from "@opencode/jolli/coding-headers"
import { isSupportedProtocol, providerIdFor, type SupportedProtocol } from "@opencode/jolli/gateway-config"
import { revertBatch, settledRevisions } from "@opencode/jolli/reverted-from"
import { today, projectCatalog, runnableModels } from "@opencode/jolli/catalog"
import { courseById, isModelAllowed, windowPhase } from "@opencode/jolli/lookup"
import { CourseSkillHistory } from "@opencode/jolli/skill-history"
import { TypedText } from "@opencode/jolli/typed-text"
import { JolliCourseToolRules } from "@opencode/jolli/course-tools"
import { isRecord } from "@opencode/util/record"
import { isDeepStrictEqual } from "node:util"
import type { Model } from "@opencode/schema/model"
import type { Session } from "@opencode/schema/session"
import type { CourseBinding } from "@opencode/jolli/binding"
import type { SessionRequestEnvelope } from "@opencode/plugin/effect/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { AIError, InvalidRequestError, type LLMRequest } from "@opencode/ai/effect"
import { ToolCallID } from "@opencode/ai/protocols/tool-call-id"
import { Cause, Clock, Effect } from "effect"
import type { HttpClientRequest } from "effect/http"
import type { Database } from "../../database/database.js"
import type { Flag } from "../../flag.js"
import { Isolation } from "../../isolation.js"
import type { Mcp } from "../../mcp/index.js"
import { SessionAdmission } from "../../session/admission.js"
import { SessionRequestContext } from "../../session/request-context.js"
import type { SessionStore } from "../../session/store.js"
import { hashedJolliInputTextHeader, jolliInputTextHash } from "./coding-hash.js"
import { delegatedInputs } from "./course-delegation.js"
import { pendingSummary, recordPrompt } from "./course-egress-prompt.js"
import { isSubagentReport, requestEvidence } from "./course-egress-evidence.js"
import { reportInputs } from "./course-egress-return.js"
import type { JolliToolActivity } from "./tool-activity.js"
import type { AccountIdentity } from "./gateway-auth.js"
import type { JolliHost } from "./host.js"
import type { JolliCourseOwner } from "./course-owner.js"
import type { JolliCourseEgress } from "./course-egress.js"
import { JolliSessionBinding } from "./session-binding.js"
import { JolliCourseTitle } from "./course-title.js"
import {
  actualModel,
  observeRefusal,
  observeSuccess,
  servedModel,
  servedModelHeader,
  servedProviderHeader,
} from "./course-model-switch.js"
import { hiddenTurn, overflowReplay, remember } from "./course-turn.js"
import { JolliSourceRequest } from "./source-request.js"
import { JolliRevertQueue } from "./revert-queue.js"
import type { JolliCodingAttempts } from "./coding-attempt-stop.js"
import { courseWireJson, courseWireTools, courseWireUserText } from "./course-wire-json.js"
import { JolliCourseRequestError } from "./transport.js"

const maxBodyBytes = 32 * 1024 * 1024
const maxDeclarationLength = 8192
const maxDeclaredBlocks = 64
/**
 * The verified text is too much to declare in one request. That is the conversation's length, not a mismatch, so it is
 * reported as a context overflow: the runner compacts once and the shorter window declares within the limits.
 */
const tooMuchToDeclare = Symbol("too much to declare")
const declarationOverflow = () =>
  new AIError({
    reason: new InvalidRequestError({
      message: "The student text in this course request is too long. The session must be compacted first.",
      classification: "context-overflow",
    }),
  })

/** Native feedback uses one string result. Read the corresponding slot in each final encoding. */
function feedbackBlocks(protocol: SupportedProtocol, body: Readonly<Record<string, unknown>>) {
  const messages = protocol === "openai" ? body.input : protocol === "google" ? body.contents : body.messages
  if (!Array.isArray(messages)) return []
  return messages.filter(isRecord).flatMap((message) => {
    if (protocol === "openai")
      return message.type === "function_call_output" && typeof message.output === "string" ? [message.output] : []
    if (protocol === "openai-compatible")
      return message.role === "tool" && typeof message.content === "string" ? [message.content] : []
    const parts = protocol === "google" ? message.parts : message.content
    if (!Array.isArray(parts)) return []
    return parts.filter(isRecord).flatMap((part) => {
      if (protocol === "anthropic")
        return part.type === "tool_result" && typeof part.content === "string" ? [part.content] : []
      const response = part.functionResponse
      return isRecord(response) && isRecord(response.response) && typeof response.response.content === "string"
        ? [response.response.content]
        : []
    })
  })
}

/**
 * The call IDs this protocol's encoder writes: the gateway pairs each tool report entry by one of them. `undefined`
 * when the request carries none for the call, which then stays unknown.
 */
function wireCallID(protocol: SupportedProtocol, model: LLMRequest["model"]): (id: string) => string | undefined {
  if (protocol === "anthropic") return ToolCallID.anthropic
  if (protocol === "openai-compatible") return ToolCallID.openAIChat(model)
  if (protocol === "google") return ToolCallID.gemini(model)
  return (id) => id
}

function pathMatches(url: string, baseURL: string, protocol: SupportedProtocol, model: string, kind: string) {
  const uri = new URL(url)
  const base = new URL(baseURL)
  if (uri.origin !== base.origin) return false
  const path = base.pathname.replace(/\/+$/, "")
  switch (protocol) {
    case "anthropic":
      return uri.pathname === `${path}/v1/messages`
    case "openai":
      return (
        uri.pathname === `${path}/v1/responses` ||
        (kind === "compaction" && uri.pathname === `${path}/v1/responses/compact`)
      )
    case "openai-compatible":
      return uri.pathname === `${path}/v1/chat/completions`
    case "google":
      return uri.pathname === `${path}/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent`
  }
}

function wireBody(
  protocol: SupportedProtocol,
  request: HttpClientRequest.HttpClientRequest,
  baseURL: string,
  current: SessionRequestContext.Snapshot,
) {
  if (
    current.bodyReplaced ||
    current.request.http?.body !== undefined ||
    request.method !== "POST" ||
    request.headers["content-encoding"] ||
    request.body._tag !== "Uint8Array" ||
    request.body.body.byteLength > maxBodyBytes ||
    !pathMatches(request.url, baseURL, protocol, current.request.model.id, current.envelope.kind)
  )
    return
  const body = courseWireJson(protocol, request.body.body)
  if (!body || (protocol !== "google" && body.model !== current.request.model.id)) return
  const userText = courseWireUserText(protocol, body)?.filter((part) => part.trim() !== "")
  if (userText) return { body, userText }
}

/** Verify original, sourced text against the encoded payload before writing any declaration. */
function declarations(
  wire: ReadonlyArray<string>,
  current: SessionRequestContext.Snapshot,
  feedback: ReadonlyArray<SessionRequestContext.CompactionText>,
  protocol: SupportedProtocol,
) {
  const blocks: SessionRequestContext.CompactionText[] = []
  const studentBlocks = new Set<string>()
  const agent: { text: string; parts?: string[] }[] = []
  const template: string[] = []
  const checkpoint = current.checkpoint
  const sources = SessionRequestContext.sources(current.envelope)
  const consumed = new Set<SessionRequestEnvelope["sources"][number]>()
  let cursor = 0
  for (const [sourceIndex, source] of sources.entries()) {
    if (consumed.has(source)) continue
    if (source.role === "tool" && protocol === "google" && sources[sourceIndex + 1]?.role !== "tool") {
      const start = sources.slice(0, sourceIndex + 1).findLastIndex((source) => source.role !== "tool") + 1
      const media = current.request.messages
        .slice(start, sourceIndex + 1)
        .some(
          (message) =>
            message.role === "tool" &&
            message.content.some(
              (part) => part.result.type === "content" && part.result.value.some((item) => item.type === "file"),
            ),
        )
      // Gemini 2.5 moves tool media into a user message with this fixed encoder-owned annotation.
      if (media && wire[cursor] === "Attached media from tool result:") {
        const text = wire[cursor++]
        blocks.push({ text, student: [] })
        agent.push({ text })
      }
      continue
    }
    if (source.role === "system") {
      // Effort and tool-change markers do not carry a chronological system instruction.
      if (source.texts.length === 0) continue
      if (source.origin !== "automation") return
      const wrapped = systemUpdate(source.texts)
      if (wire[cursor] === wrapped) {
        cursor++
        blocks.push({ text: wrapped, student: [] })
        agent.push({ text: wrapped })
      }
      continue
    }
    if (source.role !== "user") continue
    const rendered = SessionRequestContext.texts(current.envelope, source)
    const prompt = SessionRequestContext.prompt(current.envelope, source)
    const command = SessionRequestContext.command(current.envelope, source.messageID)
    const commandRanges = command && prompt !== undefined ? SessionAdmission.commandRanges(command, prompt) : undefined
    if (command && !commandRanges) return
    const summary =
      source.origin === "unknown" &&
      checkpoint?.summaryTexts !== undefined &&
      source.messageID === checkpoint.id &&
      isDeepStrictEqual(source.texts, checkpoint.summaryTexts)
    if (source.origin !== "interactive" && source.origin !== "agent" && source.origin !== "automation" && !summary)
      return
    const original = source.texts.map(
      (text, index): SessionRequestContext.CompactionText => ({
        text,
        student:
          rendered?.[index]?.student ?? (source.origin === "interactive" ? (commandRanges ?? [[0, text.length]]) : []),
      }),
    )
    const separate = original.filter((block) => block.text.trim() !== "")
    // OpenAI Chat concatenates adjacent text parts in a text-only user message. Preserve only the prompt's ranges.
    const following = sources.slice(sourceIndex + 1)
    const end = following.findIndex((source) => source.role !== "system")
    const updates = following.slice(0, end < 0 ? following.length : end).filter((source) => source.texts.length > 0)
    const instructions = updates.map((source) => systemUpdate(source.texts))
    const combined = TypedText.join(
      [TypedText.join(original.map((block) => ({ text: block.text, ranges: block.student }))), ...instructions],
      "\n",
    )
    const appended =
      updates.length > 0 && updates.every((source) => source.origin === "automation") && combined.text === wire[cursor]
    if (appended) updates.forEach((source) => consumed.add(source))
    const joined = appended
      ? combined
      : separate.length > 1 && !separate.every((block, index) => block.text === wire[cursor + index])
        ? TypedText.join(original.map((block) => ({ text: block.text, ranges: block.student })))
        : undefined
    const encoded = joined ? [{ text: joined.text, student: joined.ranges }] : separate
    for (const block of encoded) {
      if (block.text !== wire[cursor++]) return
      blocks.push(block)
      if (block.student.length > 0) {
        studentBlocks.add(block.text)
        template.push(...TypedText.untyped({ text: block.text, ranges: block.student }))
        continue
      }
      if (command && block.text === prompt) {
        template.push(block.text)
        continue
      }
      // The header signs the encoded block. Verify the native report against its original text
      // and scan each appended instruction separately, only after matching the entire wire block.
      const report =
        appended && source.origin === "agent" && source.texts.length === 1 && isSubagentReport(source.texts[0])
      agent.push({ text: block.text, parts: report ? [source.texts[0], ...instructions] : undefined })
    }
  }
  // A hash common to both populations cannot safely declare the student's text as agent text.
  if (cursor !== wire.length || agent.some((part) => studentBlocks.has(part.text))) return
  const studentHeader = inputDeclaration([...blocks, ...feedback])
  template.push(...feedback.flatMap((block) => TypedText.untyped({ text: block.text, ranges: block.student })))
  const agentHeader = hashedJolliInputTextHeader(agent.map((part) => part.text))
  if (studentHeader === tooMuchToDeclare || agentHeader.length > maxDeclarationLength) return tooMuchToDeclare
  if (!studentHeader) return
  return {
    student: [...blocks, ...feedback].flatMap((block) =>
      block.student.map(([start, end]) => block.text.slice(start, end)),
    ),
    agent: agent.flatMap((part) => part.parts ?? part.text),
    template,
    lostAttachment: current.lostAttachment,
    headers: { [JOLLI_INPUT_TEXT_HEADER]: studentHeader, [JOLLI_AGENT_TEXT_HEADER]: agentHeader },
  }
}

/** Exact fallback used when a provider lowers a chronological system update into user context. */
function systemUpdate(texts: ReadonlyArray<string>) {
  return `<system-update>\n${texts.join("\n").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}\n</system-update>`
}

/** A shortened transcript can mix student words and host annotations in one final body block. */
function compactionDeclaration(
  wire: ReadonlyArray<string>,
  expected: ReadonlyArray<SessionRequestContext.CompactionText>,
  feedback: ReadonlyArray<SessionRequestContext.CompactionText>,
) {
  const blocks = expected.filter((part) => part.text.trim() !== "")
  if (blocks.length !== wire.length || blocks.some((part, index) => part.text !== wire[index])) return
  return inputDeclaration([...blocks, ...feedback])
}

function inputDeclaration(blocks: ReadonlyArray<SessionRequestContext.CompactionText>) {
  const entries = new Map<string, string>()
  for (const block of blocks) {
    if (block.student.length > maxDeclaredBlocks) return tooMuchToDeclare
    const ranges = block.student.map(([start, end]) => `;${start}-${end}`).join("")
    const hash = jolliInputTextHash(block.text)
    const declaration =
      block.student.length === 1 && block.student[0][0] === 0 && block.student[0][1] === block.text.length
        ? hash
        : ranges
          ? hash + ranges
          : ""
    const previous = entries.get(hash)
    if (previous !== undefined && previous !== declaration) return
    entries.set(hash, declaration)
  }
  const named = [...entries.values()].filter(Boolean)
  if (named.length > maxDeclaredBlocks) return tooMuchToDeclare
  const header = named.join(",") || hashedJolliInputTextHeader([])
  return header.length <= maxDeclarationLength ? header : tooMuchToDeclare
}

interface SourceTurn {
  readonly messageID: SessionMessage.ID
  readonly sequence: number
  readonly text: string
  readonly command?: string
  readonly checkpointID?: SessionMessage.ID
  readonly overflowAfter?: number
}

const acceptedPrimary = new WeakMap<
  SessionRequestEnvelope,
  { identity: AccountIdentity; sources?: SourceTurn; watermarks?: SessionAdmission.Delegation["watermarks"] }
>()
export const watermarks = (envelope: SessionRequestEnvelope) => acceptedPrimary.get(envelope)?.watermarks
export const accepted = (envelope: SessionRequestEnvelope) => acceptedPrimary.get(envelope)?.identity
export const acceptedForSources = (envelope: SessionRequestEnvelope) => {
  const result = acceptedPrimary.get(envelope)
  if (result?.sources) return { identity: result.identity, turn: result.sources }
}

export const grant = Effect.fn("JolliCourseRequest.grant")(function* (
  binding: Extract<Effect.Success<ReturnType<typeof JolliSessionBinding.read>>, { type: "course" }>,
  ref: Model.Ref,
  options: {
    readonly host: Pick<JolliHost.Service["Service"], "load">
    readonly identity: AccountIdentity
    readonly requireCitations?: boolean
  },
) {
  const snapshot = yield* options.host.load().pipe(
    Effect.timeout("5 seconds"),
    Effect.orElseSucceed(() => undefined),
  )
  const raw = snapshot?.catalog
  if (
    !raw ||
    snapshot.identity.cacheIdentity !== options.identity.cacheIdentity ||
    snapshot.identity.generation !== options.identity.generation ||
    snapshot.identity.source !== options.identity.source ||
    snapshot.identity.tenant !== options.identity.tenant ||
    snapshot.identity.deployment !== options.identity.deployment
  )
    return yield* Effect.fail(
      new JolliCourseRequestError("Could not confirm the courses of the current account.", true),
    )
  const now = new Date(yield* Clock.currentTimeMillis)
  const catalog = projectCatalog(raw, today(now))
  const course = courseById(catalog, binding.selection.courseId)
  const assistant = catalog.assistants.find(
    (choice) => choice.id === binding.selection.assistantId && choice.courseId === binding.selection.courseId,
  )
  const model = runnableModels(raw.models).get(ref.id)
  if (
    course?.entryState !== "open" ||
    !course.assistantIds.includes(binding.selection.assistantId) ||
    assistant?.courseId !== course.id ||
    (options.requireCitations && !assistant.guardrails.showCitations) ||
    (!course.isStaff && windowPhase(assistant, now) === "after") ||
    !model ||
    !model.isActive ||
    !isSupportedProtocol(model.protocol) ||
    ref.providerID !== providerIdFor(model.protocol) ||
    !isModelAllowed(assistant.allowedModelIds, ref.providerID, ref.id)
  )
    // Final, not transient: the catalog is the account's own and loaded (one not loaded failed transient above), so
    // a retry would read the same grant.
    return yield* Effect.fail(new JolliCourseRequestError("This course or its assistant does not allow this model."))

  return { model, showCitations: assistant.guardrails.showCitations }
})

export const prepare = Effect.fn("JolliCourseRequest.prepare")(function* (
  request: HttpClientRequest.HttpClientRequest,
  baseURL: string,
  options: {
    readonly database: Database.Interface["db"]
    readonly store: Pick<SessionStore.Interface, "get" | "messageWithRefs">
    readonly flags: Pick<Flag.Interface, "enabled">
    readonly host: Pick<JolliHost.Service["Service"], "load">
    readonly identity: AccountIdentity
    readonly owners: JolliCourseOwner.Service["Service"]
    readonly mcp?: Pick<Mcp.Interface, "tools">
    /** Keeps the attempt a course step runs as, so an explicit Stop can report it. */
    readonly recordAttempt?: (attempt: JolliCodingAttempts.Attempt) => Effect.Effect<void>
    /** Told when the gateway admits a primary step, so the school activity queue may send that session's events. */
    readonly activity?: Pick<JolliToolActivity.Interface, "gatewayKnown">
    readonly egress?: {
      readonly service: Pick<JolliCourseEgress.Service["Service"], "accepted"> &
        Partial<Pick<JolliCourseEgress.Service["Service"], "declaration">>
      readonly current: Effect.Effect<boolean>
    }
    readonly title?: {
      readonly current: Effect.Effect<boolean>
      readonly confirmation?: (
        id: Session.ID,
        binding: CourseBinding,
        sequence: number,
      ) => Effect.Effect<Effect.Effect<void>>
      readonly sync: (
        session: SessionRequestEnvelope["session"],
        title: string,
        valid: Effect.Effect<boolean>,
      ) => Effect.Effect<void>
    }
  },
) {
  const current = yield* SessionRequestContext.Current
  if (!current) return
  const envelope = current.envelope
  const binding = yield* JolliSessionBinding.read(options.store, envelope.session.id)
  if (
    binding.type === "ordinary" ||
    (binding.type === "missing" && !JolliSessionBinding.marked(envelope.session.metadata))
  )
    return
  // Final, not transient: the binding is written with the session (`sessions.create` metadata), so one that is not a
  // course binding here is unreadable, looped or gone, never still being written.
  if (binding.type !== "course")
    return yield* Effect.fail(new JolliCourseRequestError("Could not confirm which course this session belongs to."))
  // Final, not transient: flags are read locally from OPENCODE_FLAGS and config, not fetched, so a retry reads the same.
  if (!(yield* options.flags.enabled("jolli_session")))
    return yield* Effect.fail(new JolliCourseRequestError("Course sessions are not available yet."))
  if (!(yield* options.flags.enabled("same_user_isolation"))) {
    yield* Isolation.requireOnRestart(options.database)
    return yield* Effect.fail(new JolliCourseRequestError(Isolation.restartMessage))
  }
  const selection = envelope.kind === "generate" ? yield* JolliSourceRequest.Current : undefined
  if (envelope.kind === "generate" && !selection)
    return yield* Effect.fail(new JolliCourseRequestError("Helper requests are not available in course sessions yet."))

  const granted = yield* grant(binding, current.model, {
    ...options,
    requireCitations: selection !== undefined,
  })
  const model = granted.model
  // Final, not transient: the request names another model than the loaded catalog grants.
  if (current.request.model.id !== model.name)
    return yield* Effect.fail(new JolliCourseRequestError("This course or its assistant does not allow this model."))

  const target = {
    providerID: current.model.providerID,
    sessionID: envelope.session.id,
    courseID: binding.selection.courseId,
    courseAssistantID: binding.selection.assistantId,
  }
  const wire = wireBody(model.protocol, request, baseURL, current)
  if (selection) {
    const expected = envelope.sources.flatMap((source) => (source.role === "user" ? source.texts : []))
    if (
      selection.sessionID !== envelope.session.id ||
      selection.identity.generation !== options.identity.generation ||
      selection.identity.cacheIdentity !== options.identity.cacheIdentity ||
      !isDeepStrictEqual(expected, wire?.userText) ||
      current.request.tools.length > 0 ||
      !(yield* selection.valid)
    )
      return yield* Effect.fail(
        new JolliCourseRequestError(
          "The answer selected for its course sources, or the permission to read them, is no longer valid.",
        ),
      )
    return { scope: binding.target.org, headers: jolliCodingAgentHeaders({ ...target, requestKind: "course_sources" }) }
  }
  if (envelope.kind === "title") {
    const admission = yield* JolliCourseTitle.Current
    const source = envelope.sources[0]
    if (
      !admission ||
      admission.session.id !== envelope.session.id ||
      !isDeepStrictEqual(admission.session.location, envelope.session.location) ||
      admission.identity.generation !== options.identity.generation ||
      admission.identity.cacheIdentity !== options.identity.cacheIdentity ||
      envelope.sources.length !== 1 ||
      source?.role !== "user" ||
      !isDeepStrictEqual(source.texts, wire?.userText) ||
      !(yield* admission.valid)
    )
      return yield* Effect.fail(
        new JolliCourseRequestError("A course session title needs student input that the gateway has accepted."),
      )
    return {
      scope: binding.target.org,
      headers: jolliCodingAgentHeaders({ ...target, requestKind: "title" }),
    }
  }

  const student = envelope.sources.filter((source) => source.role === "user" && source.origin === "interactive")
  const delegated = yield* delegatedInputs(options.database, envelope)
  const inputs = new Set([...student, ...delegated])
  const turn = envelope.sources.findLast((source) => inputs.has(source))
  const execution = current.execution
  const hidden = yield* hiddenTurn({
    db: options.database,
    envelope,
    provenance: current,
    course: binding.selection,
    model: current.model,
    visibleID: turn?.messageID,
  })
  const prior = hidden?.proof
  const continued =
    prior &&
    prior.identity.generation === options.identity.generation &&
    prior.identity.cacheIdentity === options.identity.cacheIdentity
      ? prior
      : undefined
  const turnID = hidden ? continued?.messageID : turn?.messageID
  if (!turnID)
    return yield* Effect.fail(
      new JolliCourseRequestError("A course request needs trusted student input or a verified subagent task."),
    )
  if (!wire)
    return yield* Effect.fail(new JolliCourseRequestError("Could not verify the student text in this course request."))
  const trustedFeedback = SessionRequestContext.feedback(envelope, current.request.messages)
  const wireFeedback = new Set(feedbackBlocks(model.protocol, wire.body))
  if (!trustedFeedback || [...trustedFeedback.values()].some((block) => !wireFeedback.has(block.text)))
    return yield* Effect.fail(
      new JolliCourseRequestError("Could not verify the student feedback in this course request."),
    )
  const feedback = [...trustedFeedback.values()]
  const declared =
    current.compactedText === undefined ? declarations(wire.userText, current, feedback, model.protocol) : undefined
  if (declared === tooMuchToDeclare) return yield* Effect.fail(declarationOverflow())
  const studentHeader = current.compactedText
    ? compactionDeclaration(wire.userText, current.compactedText, feedback)
    : declared?.headers[JOLLI_INPUT_TEXT_HEADER]
  if (studentHeader === tooMuchToDeclare)
    return yield* Effect.fail(
      current.compactedText
        ? // Compaction already keeps only the newest exchange it can declare; compacting again cannot shorten it.
          new JolliCourseRequestError(
            "The student text in the latest exchange is too long to declare in a compaction request.",
          )
        : declarationOverflow(),
    )
  if (studentHeader === undefined)
    return yield* Effect.fail(new JolliCourseRequestError("Could not verify the student text in this course request."))
  // Only a stored prompt's plain text can serve as the student or delegation anchor.
  for (const source of inputs) {
    const persisted = source.messageID
      ? yield* options.store.messageWithRefs(SessionMessage.ID.make(source.messageID))
      : undefined
    if (
      persisted?.sessionID !== envelope.session.id ||
      persisted.message.type !== "user" ||
      (SessionRequestContext.prompt(envelope, source) ?? "") !== persisted.message.text
    )
      return yield* Effect.fail(
        new JolliCourseRequestError(
          source.origin === "interactive"
            ? "Could not confirm the student's original text in this course request."
            : "Could not confirm the original subagent task in this course request.",
        ),
      )
  }
  // Compaction can be the first protected request. Only a verified student prompt can reserve its owner.
  const reserveOwner =
    envelope.kind === "primary" ||
    (envelope.kind === "compaction" && student.some((source) => source.texts.some((text) => text.trim() !== "")))
  if (!(yield* options.owners.allows(envelope.session.id, options.identity, reserveOwner)))
    return yield* Effect.fail(
      new JolliCourseRequestError(
        "This course session belongs to another account, or the session it came from is not trusted.",
      ),
    )
  const fork = (yield* options.store.get(envelope.session.id))?.fork
  if (fork) {
    const sourceIDs = current.courseSkillForkSourceIDs
    const stale = new Set(sourceIDs)
    const toolReferences = current.request.messages.flatMap((message) =>
      message.content.flatMap((part) => {
        if (part.type !== "tool-result" || part.name !== "skill") return []
        if (part.result.type === "text" && typeof part.result.value === "string")
          return CourseSkillHistory.parse(part.result.value)
        if (part.result.type !== "content") return []
        return part.result.value.flatMap((item) => (item.type === "text" ? CourseSkillHistory.parse(item.text) : []))
      }),
    )
    const refs = [...(current.courseSkillReferences ?? []), ...toolReferences]
    if (refs.length > 0 && (!sourceIDs || refs.some((ref) => stale.has(ref.messageId))))
      return yield* Effect.fail(
        new JolliCourseRequestError("The course skills of this fork have not been synced yet.", true),
      )
  }
  const record = (messageID: SessionMessage.ID) =>
    recordPrompt(
      options.database,
      envelope.session.id,
      messageID,
      [
        ...current.request.system.map((part) => part.text),
        // An instruction update is a message. A revert deletes it, and a model that cannot replay a native checkpoint
        // is not sent it, while what the answer wrote to a file stays.
        ...current.request.messages.flatMap((message) =>
          message.role === "system" ? message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])) : [],
        ),
      ],
      courseWireTools(model.protocol, wire.body),
    )
  if (envelope.kind === "compaction") {
    // The summary may repeat what no answer has seen yet, such as the prompt of an agent selected just before.
    if (options.egress && (yield* options.flags.enabled("jolli_course_egress"))) yield* record(pendingSummary)
    return {
      scope: binding.target.org,
      headers: {
        ...jolliCodingAgentHeaders({ ...target, requestKind: "compaction" }),
        [JOLLI_INPUT_TEXT_HEADER]: studentHeader,
      },
    }
  }

  if (!declared)
    return yield* Effect.fail(new JolliCourseRequestError("Could not verify the student text in this course request."))
  if (!envelope.assistantMessageID || !execution)
    return yield* Effect.fail(
      new JolliCourseRequestError("This course request does not say which session run it belongs to."),
    )
  const scheduleTitle = yield* JolliCourseTitle.OnAccepted
  const title = options.title
  const first = student[0]
  const firstCommand = SessionRequestContext.command(envelope, first?.messageID)
  const firstText = first && SessionRequestContext.prompt(envelope, first)
  const confirm =
    !envelope.session.parentID && title?.confirmation && first?.sequence !== undefined
      ? yield* title.confirmation(envelope.session.id, binding.selection, first.sequence)
      : Effect.void
  const valid = Effect.gen(function* () {
    if (!title || !(yield* options.flags.enabled("jolli_session")) || !(yield* title.current)) return false
    const session = yield* options.store.get(envelope.session.id)
    if (!session || session.parentID || !isDeepStrictEqual(session.location, envelope.session.location)) return false
    const latest = yield* JolliSessionBinding.read(options.store, session.id)
    return latest.type === "course" && isDeepStrictEqual(latest.selection, binding.selection)
  })
  // Derived, so a restart names the same attempt, and a UUID (RFC 9562 version 8, name-based by our own hash): the
  // gateway only reports, clears and stores the tool calls of a step whose `x-jolli-request-id` is `<uuid>:<step>`.
  const digest = jolliInputTextHash(JSON.stringify([execution.id, turnID, envelope.attempt]))
  const clientAttemptID =
    continued?.clientAttemptID ??
    [
      digest.slice(0, 8),
      digest.slice(8, 12),
      `8${digest.slice(13, 16)}`,
      `${((Number.parseInt(digest[16] ?? "0", 16) & 0x3) | 0x8).toString(16)}${digest.slice(17, 20)}`,
      digest.slice(20, 32),
    ].join("-")
  const stepIndex = continued ? Math.max(envelope.step, continued.stepIndex + 1) : envelope.step
  const command = continued?.command ?? SessionRequestContext.command(envelope, turn?.messageID)?.name
  const egress = options.egress
  const egressGuard =
    egress?.service.declaration && (yield* egress.service.declaration(options.identity, binding.selection))
  const offeredTools = current.request.tools.map((tool) => tool.name)
  const catalog = options.mcp ? yield* options.mcp.tools() : []
  // The Tool runtime imports this module through Code Mode; resolve its naming helpers after startup.
  const { McpTool } = yield* Effect.promise(() => import("../../tool/mcp.js"))
  const servers = new Map(catalog.map((tool) => [McpTool.name(tool.server, tool.name), McpTool.namespace(tool.server)]))
  for (const name of JolliCourseToolPolicy.of(envelope)?.connectors ?? []) servers.set(name, "jolliedu")
  const mcp = JolliCourseToolRules.mcpReport(offeredTools, servers)
  const lastAssistant = current.request.messages.findLast((message) => message.role === "assistant" && message.id)
  // Retries trim unfinished tool inputs. Only report calls retained in the prepared request.
  const calls = new Set(lastAssistant?.content.flatMap((part) => (part.type === "tool-call" ? [part.id] : [])))
  const previous =
    lastAssistant?.id && calls.size
      ? yield* options.store.messageWithRefs(SessionMessage.ID.make(lastAssistant.id))
      : undefined
  // The batch is captured once: the reply may settle only what this request carried, never a later cut.
  const revert = revertBatch(yield* JolliRevertQueue.pending(options.database, envelope.session.id))
  const headers = jolliCodingAgentHeaders({
    ...mcp,
    ...JolliCourseToolRules.toolReport(
      previous?.message.type === "assistant"
        ? { content: previous.message.content.filter((part) => part.type === "tool" && calls.has(part.id)) }
        : undefined,
      wireCallID(model.protocol, current.request.model),
    ),
    ...target,
    parentSessionID: envelope.session.parentID,
    turnID,
    clientAttemptID,
    stepIndex,
    assistantMessageID: envelope.assistantMessageID,
    skillMessageIds: current.courseSkillReferences?.map((reference) => reference.messageId),
    modelID: current.model.id,
    egressGuard,
    command: command && command.length <= 160 ? command : undefined,
    revert,
  })
  const prompt =
    egress && (yield* options.flags.enabled("jolli_course_egress"))
      ? yield* record(envelope.assistantMessageID)
      : undefined
  const evidence =
    egress &&
    requestEvidence(model.protocol, wire.body, declared, current.request.messages, current.request.system, prompt)
  const reports = egress && envelope.session.parentID ? reportInputs(envelope, declared.agent) : undefined
  const sourceTurn: SourceTurn | undefined = continued
    ? {
        messageID: continued.messageID,
        sequence: continued.sequence,
        text: continued.text,
        command: continued.command,
        checkpointID: current.checkpoint?.id,
        overflowAfter: overflowReplay(execution),
      }
    : turn?.origin === "interactive" && turn.sequence !== undefined
      ? {
          messageID: SessionMessage.ID.make(turnID),
          sequence: turn.sequence,
          text: SessionRequestContext.prompt(envelope, turn) ?? "",
          command,
        }
      : undefined
  if (options.recordAttempt)
    yield* options.recordAttempt({
      sessionID: envelope.session.id,
      executionID: execution.id,
      org: binding.target.org,
      turnId: turnID,
      clientAttemptId: clientAttemptID,
    })
  return {
    scope: binding.target.org,
    receipt: revert
      ? (status: number, headers: Readonly<Record<string, string>>) =>
          JolliRevertQueue.acknowledge(
            options.database,
            envelope.session.id,
            settledRevisions(revert, headers, status >= 200 && status < 300),
          )
      : undefined,
    observe: (status: number, headers: Readonly<Record<string, string>>, currentAccount: Effect.Effect<boolean>) =>
      Effect.gen(function* () {
        const validates = (model: Model.Ref) =>
          Effect.gen(function* () {
            if (!(yield* currentAccount) || !(yield* options.flags.enabled("jolli_session"))) return false
            if (options.egress && !(yield* options.egress.current)) return false
            const session = yield* options.store.get(envelope.session.id)
            if (!session || !isDeepStrictEqual(session.location, envelope.session.location)) return false
            const latest = yield* JolliSessionBinding.read(options.store, envelope.session.id)
            if (latest.type !== "course" || !isDeepStrictEqual(latest.selection, binding.selection)) return false
            if (!(yield* options.owners.allows(session.id, options.identity))) return false
            return yield* grant(latest, model, options).pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            )
          })
        if (status === 409) {
          observeRefusal(envelope, validates)
          return
        }
        const provider = headers[servedProviderHeader]
        const served = headers[servedModelHeader]
        if (provider === undefined && served === undefined) return
        const model = servedModel(provider, served)
        if (!model || model.providerID !== current.model.providerID || !(yield* validates(model)))
          return yield* Effect.fail(
            new JolliCourseRequestError("The model the gateway reports using is not allowed in this course."),
          )
        if (model.id !== current.model.id) observeSuccess(envelope, model)
      }),
    accepted: (header: string | undefined) =>
      Effect.gen(function* () {
        const gatewayRequestID = headers["x-jolli-request-id"]
        const watermarks =
          egress && gatewayRequestID
            ? yield* egress.service
                .accepted({
                  envelope,
                  identity: options.identity,
                  course: binding.selection,
                  gatewayRequestID,
                  header,
                  evidence,
                  checkpointID: evidence ? current.checkpoint?.id : undefined,
                  continuation: continued && { messageID: continued.messageID, sequence: continued.sequence },
                  reports,
                  live: egress.current,
                  childReceipts: egressGuard !== undefined,
                })
                .pipe(
                  Effect.catchCauseIf(
                    (cause) => !Cause.hasInterruptsOnly(cause),
                    () => Effect.logDebug("Could not record Jolli course egress response"),
                  ),
                )
            : undefined
        const turn =
          continued ??
          (sourceTurn && {
            ...sourceTurn,
            session: envelope.session,
            identity: options.identity,
            course: binding.selection,
            clientAttemptID,
          })
        if (turn) remember(execution, { ...turn, model: actualModel(envelope) ?? current.model, stepIndex })
        acceptedPrimary.set(envelope, {
          identity: options.identity,
          sources: granted.showCitations ? sourceTurn : undefined,
          watermarks: watermarks || undefined,
        })
        // In the background: the model's answer never waits for the activity queue's write.
        if (options.activity)
          yield* options.activity.gatewayKnown(envelope.session.id).pipe(Effect.forkDetach({ startImmediately: true }))
        yield* confirm
        if (scheduleTitle && title && !envelope.session.parentID && first?.messageID && firstText)
          yield* scheduleTitle({
            session: envelope.session,
            identity: options.identity,
            first: {
              id: first.messageID,
              text: firstText,
              typedText:
                firstCommand && firstCommand.ranges.map(([start, end]) => firstText.slice(start, end)).join("\n"),
            },
            valid,
            sync: (name) => title.sync(envelope.session, name, valid),
          })
      }),
    headers: { ...headers, ...declared.headers },
  }
})
