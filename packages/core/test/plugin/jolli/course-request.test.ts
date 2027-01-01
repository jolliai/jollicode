import { SessionStep } from "@opencode/core/session/runner/step"
import { Snapshot } from "@opencode/core/snapshot"
import { ToolOutput } from "@opencode/core/tool-output"
import { delegatedEvidence } from "@opencode/core/plugin/jolli/course-egress-history"
import {
  pendingSummary,
  promptEvidence,
  recordPrompt,
  PromptAttempt,
} from "@opencode/core/plugin/jolli/course-egress-prompt"
import { shown, publishAnswer } from "./prompt-fixture.js"
import { expect } from "bun:test"
import { eq, sql } from "drizzle-orm"
import { SessionStored } from "../../../src/session/stored.js"
import { SessionAdmissionTable, SessionMessageTable, SessionPartTable } from "../../../src/session/sql.js"
import { historyEvidence, trackSession } from "../../../src/plugin/jolli/course-egress-history.js"
import {
  CompactionPart,
  isContextOverflowFailure,
  LanguageModel,
  LLMClient,
  Media,
  Message,
  SystemPart,
  ToolCallPart,
  ToolDefinition,
} from "@opencode/ai/effect"
import { AnthropicMessages, Gemini, OpenAIChat, OpenAIResponses } from "@opencode/ai/protocols"
import { Auth, RequestExecutor } from "@opencode/ai/route"
import { CHAT_LEFT_OUT } from "@opencode/jolli/assignment"
import { JolliSources } from "@opencode/jolli/sources"
import { JolliCourseToolRules } from "@opencode/jolli/course-tools"
import { EGRESS_HEADER } from "@opencode/jolli/egress-step"
import { Agent } from "@opencode/core/agent"
import { Tool } from "@opencode/core/tool"
import { McpTool } from "@opencode/core/tool/mcp"
import { Permission } from "@opencode/core/permission"
import { JolliSubmitTask } from "@opencode/core/tool/plugin/jolli-submit-task"
import { JolliCourseTaskBinding } from "@opencode/core/plugin/jolli/course-task-binding"
import { JolliCourseTaskEntry } from "@opencode/core/plugin/jolli/course-task-entry"
import { toSessionError } from "@opencode/core/session/to-session-error"
import { HostGit } from "@opencode/core/host-git"
import { Model } from "@opencode/schema/model"
import { Money } from "@opencode/schema/money"
import { Skill } from "@opencode/schema/skill"
import type { SessionRequestEnvelope } from "@opencode/plugin/effect/session"
import type { Jolli } from "@opencode/schema/jolli"
import { SessionMessage } from "@opencode/schema/session-message"
import { Location } from "@opencode/core/location"
import { KV } from "@opencode/core/kv"
import { Database } from "@opencode/core/database/database"
import { Mcp } from "@opencode/core/mcp/index"
import { Instructions } from "@opencode/core/instructions/index"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { Session } from "@opencode/core/session"
import { SessionFeedback } from "@opencode/core/session/feedback"
import { SessionAdmission } from "@opencode/core/session/admission"
import { SessionCompaction } from "@opencode/core/session/compaction"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionHistory } from "@opencode/core/session/history"
import { InstructionState } from "@opencode/core/session/instruction-state"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionModelTransport } from "@opencode/core/session/model-transport"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { toLLMMessages } from "@opencode/core/session/runner/to-llm-message"
import { SessionStore } from "@opencode/core/session/store"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import { SubagentCompletion } from "@opencode/core/session/subagent-completion"
import { SubagentTool } from "@opencode/core/tool/plugin/subagent"
import { SkillTool } from "@opencode/core/tool/plugin/skill"
import { JolliCourseToolPolicy } from "@opencode/core/plugin/jolli/course-tool-policy"
import { JolliCourseRequest } from "@opencode/core/plugin/jolli/course-request"
import { actualModel, proposal } from "@opencode/core/plugin/jolli/course-model-switch"
import { pendingStudent } from "@opencode/core/plugin/jolli/course-turn"
import { JolliCourseTitle } from "@opencode/core/plugin/jolli/course-title"
import { JolliCourseOwner } from "@opencode/core/plugin/jolli/course-owner"
import { JolliCourseEgress } from "@opencode/core/plugin/jolli/course-egress"
import { JolliSessionGate } from "@opencode/core/plugin/jolli/session-gate"
import { outletPayload, scan, scanDelegated, scanSources } from "../../../src/plugin/jolli/course-egress-evidence.js"
import { JolliEgressState } from "@opencode/core/plugin/jolli/egress-state"
import { JolliEgressSteps } from "@opencode/core/plugin/jolli/egress-step"
import { JolliEgressRuleStore } from "@opencode/core/plugin/jolli/egress-rule-store"
import { PermissionConstraints } from "@opencode/core/permission/constraints"
import { JolliCourseSkills } from "@opencode/core/plugin/jolli/course-skills"
import { CommandTemplate } from "@opencode/jolli/command-template"
import { JolliCourseSkillHistory } from "@opencode/core/plugin/jolli/course-skill-history"
import { JolliAuth } from "@opencode/core/plugin/jolli/auth"
import { JolliHost } from "@opencode/core/plugin/jolli/host"
import { SessionRequestContext } from "@opencode/core/session/request-context"
import { InstructionEntry } from "@opencode/core/session/instruction-entry"
import { SessionEvent } from "@opencode/core/session/event"
import { Bus } from "@opencode/core/bus"
import { Flag } from "@opencode/core/flag"
import { Isolation } from "@opencode/core/isolation"
import { JolliTransport } from "@opencode/core/plugin/jolli/transport"
import { Credential } from "@opencode/core/credential"
import { Job } from "@opencode/core/job"
import { CodeModeJob } from "@opencode/core/codemode/job"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Cause, Context, DateTime, Deferred, Effect, Exit, Fiber, Layer, Option, Schema, type Scope } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import type { AccountIdentity, ManagedGatewayAuth } from "../../../src/plugin/jolli/gateway-auth.js"
import type { CatalogSnapshot } from "../../../src/plugin/jolli/cache.js"
import { refusalTag } from "../../../src/plugin/jolli/egress-marker.js"
import { jolliInputTextHash } from "../../../src/plugin/jolli/coding-hash.js"
import { courseWireJson, courseWireTools, courseWireUserText } from "../../../src/plugin/jolli/course-wire-json.js"
import { isRecord } from "@opencode/util/record"
import { testEffect } from "../../lib/effect.js"
import { executeTool, registerToolPlugin } from "../../lib/tool.js"
import { makePluginTestLayer } from "../fixture.js"

const PluginTestLayer = makePluginTestLayer(undefined, undefined, [Isolation.node.replace(Isolation.testLayer(true))])
const it = testEffect(PluginTestLayer)
const endpoint = "https://school.jolli.ai/api"
const use = { auth: Auth.none, endpoint: { baseURL: `${endpoint}/v1` } }
const protocols = [
  { protocol: "anthropic", model: AnthropicMessages.route.with(use).model({ id: "upstream" }) },
  { protocol: "openai", model: OpenAIResponses.route.with(use).model({ id: "upstream" }) },
  { protocol: "openai-compatible", model: OpenAIChat.route.with(use).model({ id: "upstream" }) },
  {
    protocol: "google",
    model: Gemini.route.with({ ...use, endpoint: { baseURL: `${endpoint}/v1beta` } }).model({ id: "gemini-2.5-flash" }),
  },
] as const

const binding = { courseId: "shared:math:7", assistantId: "shared:math:8" }
const identity: AccountIdentity = {
  cacheIdentity: "fixture-account",
  generation: "fixture-generation",
  deployment: "https://auth.jolli.ai",
  tenant: "https://school.jolli.ai",
  connection: { type: "credential", id: Credential.ID.make("cred_test"), label: "Student", method: "oauth" },
  source: "stored",
}
const authenticated = {
  identity,
  request: { origin: "https://school.jolli.ai", token: "fixture-token", identity: identity.cacheIdentity },
}
const auth: ManagedGatewayAuth = {
  current: () => Effect.succeed(identity),
  request: () => Effect.succeed(authenticated),
  localRequest: () => Effect.succeed(authenticated),
  assertCurrent: () => Effect.void,
  refused: () => Effect.succeed(undefined),
}

const courseCatalog = (fixture: (typeof protocols)[number]): CatalogSnapshot => ({
  courses: [
    {
      id: 7,
      name: "Math",
      code: "M",
      description: null,
      status: "published",
      requiresCoding: true,
      endsOn: null,
      viewerRole: "course-student",
      isStaff: false,
      org: { tenantSlug: "shared", orgSlug: "math" },
    },
  ],
  home: { tenantSlug: "school", orgSlug: "home" },
  assistants: {
    [binding.courseId]: [
      {
        id: 8,
        name: "Tutor",
        blurb: "",
        icon: "Sparkles",
        accent: 0,
        worksThroughProblems: true,
        answersFromMaterialsOnly: false,
        showCitations: false,
        modelId: "grant",
        allowedModelIds: ["grant", "same-route", "fallback"],
      },
    ],
  },
  models: [
    {
      id: "grant",
      name: fixture.model.id,
      protocol: fixture.protocol,
      category: null,
      description: null,
      isActive: true,
    },
    {
      id: "ungranted",
      name: fixture.model.id,
      protocol: fixture.protocol,
      category: null,
      description: null,
      isActive: true,
    },
    {
      id: "same-route",
      name: "same-upstream",
      protocol: fixture.protocol,
      category: null,
      description: null,
      isActive: true,
    },
    {
      id: "fallback",
      name: "fallback-upstream",
      protocol: "anthropic",
      category: null,
      description: null,
      isActive: true,
    },
  ],
})

const courseRequests = SessionModelRequest.Service.pipe(
  Effect.provide(SessionModelRequest.layer),
  Effect.provideService(
    SessionModelTransport.Service,
    SessionModelTransport.Service.of({
      bind: () => ({ execute: () => Effect.die("Course requests must use HTTP") }),
      close: () => Effect.void,
      closeAll: Effect.void,
    }),
  ),
)

const verifyCourseMedia = Effect.fn(function* (
  protocol: (typeof protocols)[number]["protocol"],
  input: SessionModelRequest.Input,
  text: string,
  id: SessionMessage.ID,
  image: string,
  requests: SessionModelRequest.Interface,
  client: Effect.Success<typeof LLMClient.Service>,
  sent: HttpClientRequest.HttpClientRequest[],
) {
  const model = input.model
  const sessions = yield* Session.Service
  const location = yield* Location.Service
  const inbox = yield* SessionInbox.Service
  const store = yield* SessionStore.Service
  if (protocol === "openai") {
    const picked = yield* sessions.create({ location, metadata: { jolli: binding }, model: model.ref })
    const prompt = SessionMessage.ID.create()
    yield* SessionAdmission.withOrigin(
      "interactive",
      prompt,
      inbox.admit({
        sessionID: picked.id,
        id: prompt,
        item: { type: "user", payload: { text }, delivery: "steer" },
      }),
    )
    yield* inbox.promote(picked.id, "input")
    // The Jolli picker offers no variants, but the generic model-selection API can store an old reference.
    yield* sessions.switchModel({ sessionID: picked.id, model: Model.Ref.parse("jolli-openai/grant#high") })
    yield* sessions.switchModel({ sessionID: picked.id, model: model.ref })
    const afterEffortChange = yield* requests.primary({
      ...input,
      session: picked,
      messages: toLLMMessages(yield* store.context(picked.id), model.ref),
    })
    expect(
      afterEffortChange.request.messages.some((message) => message.content.some((part) => part.type === "effort")),
    ).toBe(true)
    expect(
      (yield* client.generate(afterEffortChange.request, afterEffortChange.options).pipe(Effect.flip)).message,
    ).toContain("403")
    expect(sent.pop()?.headers["x-jolli-input-text"]).toBe(jolliInputTextHash(text))

    const olderImages = yield* requests.primary({
      ...input,
      messages: [
        Message.make({
          id,
          role: "user",
          content: [
            Message.text(text),
            ...Array.from({ length: 4 }, () => Message.media(Media.base64(image, "image/png"))),
          ],
        }),
      ],
    })
    expect((yield* client.generate(olderImages.request, olderImages.options).pipe(Effect.flip)).message).toContain(
      "403",
    )
    const trimmed = sent.pop()
    if (trimmed?.body._tag !== "Uint8Array") return yield* Effect.die("Missing bounded image request")
    const body = courseWireJson(protocol, trimmed.body.body)
    const encoded = body && courseWireUserText(protocol, body)
    expect(encoded?.filter((part) => part.includes("removed to reduce the request size"))).toHaveLength(3)
    expect(trimmed.headers["x-jolli-input-text"]).toBe(jolliInputTextHash(text))
  }

  const textOnly = { ...model, capabilities: { ...model.capabilities, input: ["text"] as const } }
  for (const prepared of [
    yield* requests.primary({ ...input, model: textOnly }),
    yield* requests.compaction({ ...input, model: textOnly }),
  ]) {
    expect((yield* client.generate(prepared.request, prepared.options).pipe(Effect.flip)).message).toContain("403")
    const converted = sent.pop()
    if (converted?.body._tag !== "Uint8Array") return yield* Effect.die("Missing normalized media request")
    const body = courseWireJson(protocol, converted.body.body)
    const encoded = body && courseWireUserText(protocol, body)
    const prompt = encoded?.find((part) => part.startsWith(text))
    expect(encoded?.join(" ")).toContain("this model does not support image input")
    expect(converted.headers["x-jolli-input-text"]).toBe(
      prompt === text ? jolliInputTextHash(text) : `${jolliInputTextHash(prompt ?? "")};0-${text.length}`,
    )
  }
})

/** The call IDs the encoded request carries for its tool results, in order. */
function wireResultIDs(protocol: (typeof protocols)[number]["protocol"], body: Readonly<Record<string, unknown>>) {
  const entries = protocol === "openai" ? body.input : protocol === "google" ? body.contents : body.messages
  if (!Array.isArray(entries)) return []
  return entries.filter(isRecord).flatMap((entry) => {
    if (protocol === "openai")
      return entry.type === "function_call_output" && typeof entry.call_id === "string" ? [entry.call_id] : []
    if (protocol === "openai-compatible")
      return entry.role === "tool" && typeof entry.tool_call_id === "string" ? [entry.tool_call_id] : []
    const parts = protocol === "google" ? entry.parts : entry.content
    if (!Array.isArray(parts)) return []
    return parts.filter(isRecord).flatMap((part) => {
      if (protocol === "anthropic")
        return part.type === "tool_result" && typeof part.tool_use_id === "string" ? [part.tool_use_id] : []
      const response = part.functionResponse
      return isRecord(response) && typeof response.id === "string" ? [response.id] : []
    })
  })
}

const verifyOutletMarkers = Effect.fn(function* (
  protocol: (typeof protocols)[number]["protocol"],
  input: SessionModelRequest.Input,
  requests: SessionModelRequest.Interface,
  client: Effect.Success<typeof LLMClient.Service>,
  sent: HttpClientRequest.HttpClientRequest[],
  egress: Effect.Success<typeof JolliCourseEgress.Service>,
  revision: string,
) {
  const sessions = yield* Session.Service
  const location = yield* Location.Service
  const inbox = yield* SessionInbox.Service
  const store = yield* SessionStore.Service
  const bus = yield* Bus.Service
  const owners = yield* JolliCourseOwner.Service
  const session = yield* sessions.create({ location, metadata: { jolli: binding } })
  expect(yield* owners.allows(session.id, identity, true)).toBe(true)
  const prompt = SessionMessage.ID.create()
  const text = "Check the public lesson notes"
  yield* SessionAdmission.withOrigin(
    "interactive",
    prompt,
    inbox.admit({ sessionID: session.id, id: prompt, item: { type: "user", payload: { text }, delivery: "steer" } }),
  )
  yield* inbox.promote(session.id, "input")
  const admission = (yield* SessionAdmission.snapshot(session.id)).find((a) => a.messageID === prompt)
  if (!admission) return yield* Effect.die("Missing admitted student message")
  const assistantMessageID = SessionMessage.ID.create()
  const envelope: SessionRequestEnvelope = {
    kind: "primary",
    requestID: "fixture",
    step: 0,
    attempt: 1,
    assistantMessageID,
    session,
    sources: [{ messageID: prompt, role: "user", texts: [text], origin: "interactive", sequence: admission.sequence }],
  }
  const key = Buffer.alloc(32, 1)
  const requestId = crypto.randomUUID() + ":0"
  yield* egress.accepted({
    envelope,
    identity,
    course: binding,
    gatewayRequestID: requestId,
    header: `mode=enforce; rules=${revision}; key=${key.toString("base64url")}`,
    evidence: { student: [text], sources: [], incomplete: false },
    live: Effect.succeed(true),
  })
  expect((yield* egress.forStep(envelope))?.binding.requestId).toBe(requestId)
  yield* shown(session.id, assistantMessageID)
  yield* bus.publish(SessionEvent.Step.Started, {
    sessionID: session.id,
    assistantMessageID,
    agent: input.agent,
    model: input.model.ref,
    started: 0,
  })
  const url = "https://example.test/lesson"
  const calls = [
    {
      name: "shell",
      ordinal: 0,
      args: { command: "pwd" },
      execution: { type: "shell", command: "pwd", program: "/bin/bash" },
    },
    {
      name: "webfetch",
      ordinal: 0,
      args: { url },
      execution: { type: "fetch", url, method: "GET", headers: [], bodyOmitted: true },
    },
    {
      name: "shell",
      ordinal: 1,
      args: { command: "git status" },
      execution: { type: "shell", command: "git status", program: "/bin/bash" },
    },
    {
      name: "websearch",
      ordinal: 0,
      args: { query: "x".repeat(33000) },
      execution: { type: "websearch", query: "x".repeat(33000) },
    },
  ] as const
  const items = calls.map((call, index) => ({
    ...call,
    event: {
      sessionID: session.id,
      assistantMessageID,
      id: Tool.CallID.make("call_outlet_" + index),
      name: call.name,
      executed: false,
    },
  }))
  for (const item of items) {
    yield* bus.publish(SessionEvent.Tool.Input.Started, item.event)
    yield* bus.publish(SessionEvent.Tool.Called, { ...item.event, input: item.args })
  }
  const markers: string[] = []
  for (const item of items.toReversed()) {
    const decision = yield* egress
      .authorizeOutlet({
        action: item.name,
        sessionID: session.id,
        source: { type: "tool", messageID: assistantMessageID, id: item.event.id },
        resources: Object.values(item.args),
        execution: item.execution,
      })
      .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, envelope))
    if (item === items[0]) {
      expect(decision.effect).toBe("allow")
      yield* bus.publish(SessionEvent.Tool.Success, { ...item.event, content: [{ type: "text", text: "." }] })
      continue
    }
    expect(decision.effect).toBe("mandatory-deny")
    const marker = `[jolli-egress-guard:unchecked:${refusalTag(key, { requestId, toolName: item.name, toolIndex: item.ordinal })}]`
    expect(decision.message).toStartWith(marker)
    markers.push(marker)
    yield* bus.publish(SessionEvent.Tool.Failed, {
      ...item.event,
      error: { type: "tool.egress-refused", message: decision.message! },
    })
  }
  yield* bus.publish(SessionEvent.Step.Failed, {
    sessionID: session.id,
    assistantMessageID,
    error: { type: "provider.transport", message: "fixture" },
  })
  const prepared = yield* requests.primary({
    ...input,
    session,
    messages: toLLMMessages(yield* store.context(session.id), input.model.ref),
  })
  expect((yield* client.generate(prepared.request, prepared.options).pipe(Effect.flip)).message).toContain("403")
  const wire = sent.pop()
  if (wire?.body._tag !== "Uint8Array") return yield* Effect.die("Missing refusal request")
  const body = courseWireJson(protocol, wire.body.body)
  if (!body) return yield* Effect.die("Missing encoded results")
  const rows = protocol === "openai" ? body.input : protocol === "google" ? body.contents : body.messages
  if (!Array.isArray(rows)) return yield* Effect.die("Missing model transcript")
  const outputs = rows.filter(isRecord).flatMap((row) => {
    if (protocol === "openai") return row.type === "function_call_output" ? [row.output] : []
    if (protocol === "openai-compatible") return row.role === "tool" ? [row.content] : []
    const parts = protocol === "google" ? row.parts : row.content
    if (!Array.isArray(parts)) return []
    return parts.filter(isRecord).flatMap((part) => {
      if (protocol === "anthropic") return part.type === "tool_result" ? [part.content] : []
      const result = part.functionResponse
      return isRecord(result) && isRecord(result.response) ? [result.response.content] : []
    })
  })
  for (const marker of markers)
    expect(outputs.some((value) => typeof value === "string" && value.startsWith(marker))).toBe(true)
  yield* egress.finished(envelope, false)
})

/**
 * One step ran four tools: one succeeded, one failed, the permission rules refused one and the student declined one.
 * The next request reports the two outcomes the tools reached by the IDs its own encoder wrote for them, which OpenAI
 * truncates and Anthropic rewrites, and nothing the calls carried.
 */
const verifyToolReport = Effect.fn(function* (
  protocol: (typeof protocols)[number]["protocol"],
  input: SessionModelRequest.Input,
  text: string,
  requests: SessionModelRequest.Interface,
  client: Effect.Success<typeof LLMClient.Service>,
  sent: HttpClientRequest.HttpClientRequest[],
) {
  const sessions = yield* Session.Service
  const location = yield* Location.Service
  const inbox = yield* SessionInbox.Service
  const store = yield* SessionStore.Service
  const bus = yield* Bus.Service
  const session = yield* sessions.create({ location, metadata: { jolli: binding } })
  const prompt = SessionMessage.ID.create()
  yield* SessionAdmission.withOrigin(
    "interactive",
    prompt,
    inbox.admit({ sessionID: session.id, id: prompt, item: { type: "user", payload: { text }, delivery: "steer" } }),
  )
  yield* inbox.promote(session.id, "input")
  const assistantMessageID = SessionMessage.ID.create()
  yield* shown(session.id, assistantMessageID)
  yield* bus.publish(SessionEvent.Step.Started, {
    sessionID: session.id,
    assistantMessageID,
    agent: input.agent,
    model: input.model.ref,
    started: 0,
  })
  const secret = "/home/student/secret-notes.txt"
  const outcomes = [
    ["succeeded", undefined],
    ["failed", { type: "tool.execution", message: `Could not read ${secret}` }],
    ["denied", { type: "permission.rejected", message: "Permission denied: bash" }],
    ["declined", { type: "aborted", message: "The user declined this tool call" }],
  ] as const
  const ids = outcomes.map(([name]) => `call.${name}.${"x".repeat(48)}`)
  for (const [index, [, error]] of outcomes.entries()) {
    const call = { sessionID: session.id, assistantMessageID, id: ids[index], name: "bash", executed: false }
    yield* bus.publish(SessionEvent.Tool.Input.Started, call)
    yield* bus.publish(SessionEvent.Tool.Called, { ...call, input: { command: `cat ${secret}` } })
    if (error) yield* bus.publish(SessionEvent.Tool.Failed, { ...call, error })
    else yield* bus.publish(SessionEvent.Tool.Success, { ...call, content: [{ type: "text", text: "notes" }] })
  }
  // The stream drops during the next call's arguments. Retry history omits that call, as must its report.
  const uncalled = { sessionID: session.id, assistantMessageID, id: "never-ran", name: "bash", executed: false }
  const error = { type: "provider.transport", message: "Stream disconnected" }
  yield* bus.publishAll([
    [SessionEvent.Tool.Input.Started, uncalled],
    [SessionEvent.Tool.Failed, { ...uncalled, error }],
    [SessionEvent.Step.Failed, { sessionID: session.id, assistantMessageID, error }],
  ])
  const prepared = yield* requests.primary({
    ...input,
    session,
    messages: toLLMMessages(yield* store.context(session.id), input.model.ref),
  })
  expect((yield* client.generate(prepared.request, prepared.options).pipe(Effect.flip)).message).toContain("403")
  const wire = sent.pop()
  if (wire?.body._tag !== "Uint8Array") return yield* Effect.die("Missing tool report request")
  const body = courseWireJson(protocol, wire.body.body)
  if (!body) return yield* Effect.die("Undecodable tool report request")
  const written = wireResultIDs(protocol, body)
  const tool = Object.fromEntries(Object.entries(wire.headers).filter(([name]) => name.startsWith("x-jolli-tool-")))
  // Gemini before 3 takes no call IDs on the wire, and the gateway names the calls itself: an ID the session recorded
  // would pair with nothing, and a complete report would read its failure as a success. Nothing is reported.
  if (protocol === "google") {
    expect(written).toHaveLength(0)
    expect(tool).toEqual({})
    return
  }
  const named = written
  expect(written).toHaveLength(ids.length)
  if (protocol === "openai-compatible") expect(named.every((id) => id.length === 40)).toBe(true)
  if (protocol === "anthropic") expect(named[0]).toBe(`call_succeeded_${"x".repeat(48)}`)
  expect(tool).toEqual({
    "x-jolli-tool-errors-partial": encodeURIComponent(named[1]),
    "x-jolli-tool-successes-partial": encodeURIComponent(named[0]),
    "x-jolli-tool-durations": expect.any(String),
  })
  expect(tool["x-jolli-tool-durations"]?.split(",").map((entry) => entry.split("=")[0])).toEqual(
    [named[0], named[1]].map((id) => encodeURIComponent(id)),
  )
  expect(tool["x-jolli-tool-durations"]).toMatch(/^[^=,]+=\d+,[^=,]+=\d+$/)
  const reported = Object.values(tool).join("\n")
  for (const leaked of ["secret", "cat ", "notes", "Permission", "declined", "bash"])
    expect(reported).not.toContain(leaked)
})

// Resolve the configured summary model to an ordinary transport, which the course gateway would reject.
const compactionWithConfiguredModel = Effect.fn(function* (
  requests: SessionModelRequest.Interface,
  client: Effect.Success<typeof LLMClient.Service>,
  courseModel: SessionRunnerModel.Resolved,
) {
  const agents = yield* Agent.Service
  const models = yield* SessionRunnerModel.Service
  const ref = Model.Ref.parse("openai/gpt-5-mini")
  yield* agents.transform((editor) =>
    editor.update(Agent.ID.make("compaction"), (agent) => {
      agent.model = ref
    }),
  )
  return yield* SessionCompaction.Service.pipe(
    Effect.provide(SessionCompaction.layer),
    Effect.provide(JolliCourseSkills.layer),
    Effect.provideService(SessionModelRequest.Service, requests),
    Effect.provideService(LLMClient.Service, client),
    Effect.provideService(SessionRunnerModel.Service, {
      ...models,
      resolve: (session, available, request) =>
        session.model?.providerID === ref.providerID
          ? Effect.succeed({ ...courseModel, ref, http: undefined })
          : models.resolve(session, available, request),
    }),
  )
})

const verifyUnsignedCourseHistory = Effect.fn(function* (
  input: SessionModelRequest.Input,
  requests: SessionModelRequest.Interface,
  client: Effect.Success<typeof LLMClient.Service>,
  sent: HttpClientRequest.HttpClientRequest[],
) {
  const sessions = yield* Session.Service
  const inbox = yield* SessionInbox.Service
  const bus = yield* Bus.Service
  const store = yield* SessionStore.Service
  const location = yield* Location.Service
  const root = yield* sessions.create({ location, model: input.model.ref })
  const child = yield* sessions.create({ parentID: root.id })
  yield* sessions.setMetadata({ sessionID: root.id, metadata: { jolli: binding } })
  const session = yield* sessions.get(root.id)
  for (const sessionID of [session.id, child.id]) {
    const inputID = SessionMessage.ID.create()
    expect(
      yield* sessions.prompt({ sessionID, id: inputID, text: "Unsigned prompt", resume: false }).pipe(Effect.flip),
    ).toMatchObject({ _tag: "Session.CourseInputError" })
    // A local skill would reach the gateway as host context, so it is refused before the skill is even looked up.
    expect(
      yield* sessions.skill({ sessionID, skill: Skill.ID.make("local-skill"), resume: false }).pipe(Effect.flip),
    ).toMatchObject({ _tag: "Session.CourseInputError" })
    expect(yield* sessions.inbox(sessionID)).toEqual([])
  }

  // Reproduce the durable state a client could create before course prompt admission was checked.
  const unsigned = "unsigned legacy student text"
  const legacyID = SessionMessage.ID.create()
  yield* inbox.admit({
    id: legacyID,
    sessionID: session.id,
    item: { type: "user", payload: { text: unsigned }, delivery: "steer" },
  })
  yield* inbox.promote(session.id, "input")
  const withoutStudent = yield* requests
    .primary({
      ...input,
      session,
      messages: toLLMMessages(yield* store.context(session.id), input.model.ref),
    })
    .pipe(
      Effect.flatMap((prepared) => client.generate(prepared.request, prepared.options)),
      Effect.flip,
    )
  expect(withoutStudent.message).toContain("trusted student input")
  expect((yield* store.message(legacyID))?.message).toMatchObject({ text: unsigned })

  const prompt = "Signed student continuation"
  const id = SessionMessage.ID.create()
  yield* SessionAdmission.withOrigin(
    "interactive",
    id,
    sessions.prompt({ sessionID: session.id, id, text: prompt, resume: false }),
  )
  const notice = "Trusted automation notice"
  yield* SessionAdmission.withAutomation({ sessionID: session.id }, (id) =>
    sessions.synthetic({ sessionID: session.id, id, text: notice, resume: false }),
  )
  yield* inbox.promote(session.id, "input")
  const messages = toLLMMessages(yield* store.context(session.id), input.model.ref)
  for (const prepared of [
    yield* requests.primary({ ...input, session, messages }),
    yield* requests.compaction({ ...input, session, messages }),
  ]) {
    expect((yield* client.generate(prepared.request, prepared.options).pipe(Effect.flip)).message).toContain("403")
    const outgoing = sent.pop()
    expect(outgoing?.headers["x-jolli-input-text"]).toBe(jolliInputTextHash(prompt))
    if (outgoing?.body._tag !== "Uint8Array") return yield* Effect.die("Missing course request")
    expect(outgoing.body.text).toContain(notice)
    expect(outgoing.body.text).not.toContain(unsigned)
  }

  // The raw record remains stored, but the checkpoint cannot use its keep range to copy it as agent text.
  yield* bus.publish(SessionEvent.Compaction.Started, { sessionID: session.id, reason: "auto" })
  yield* bus.publish(
    SessionEvent.Compaction.Ended,
    { sessionID: session.id, reason: "auto", model: input.model.ref, text: "Trusted summary" },
    { metadata: { keepID: legacyID } },
  )
  const checkpoint = (yield* store.context(session.id))[0]
  expect(checkpoint).toMatchObject({ type: "compaction", status: "completed" })
  expect(checkpoint?.metadata?.recent).toContain(prompt)
  expect(checkpoint?.metadata?.recent).toContain(notice)
  expect(checkpoint?.metadata?.recent).not.toContain(unsigned)
})

it.effect(
  "verifies all four actual encoded course requests and refuses ungranted or changed requests before send",
  () =>
    Effect.gen(function* (): Effect.fn.Return<void, unknown, Layer.Success<typeof PluginTestLayer> | Scope.Scope> {
      const location = yield* Location.Service
      const sessions = yield* Session.Service
      const store = yield* SessionStore.Service
      const owners = yield* JolliCourseOwner.Service
      const host = yield* JolliHost.Service
      const hooks = yield* PluginHooks.Service
      const inbox = yield* SessionInbox.Service
      let isolated = true
      const flags = {
        ...(yield* Flag.Service),
        enabled: (key: Flag.Key) => Effect.succeed(key !== "same_user_isolation" || isolated),
      }
      const database = yield* Database.Service
      const bus = yield* Bus.Service
      const state = JolliEgressState.make(database)
      const steps = Context.get(yield* Layer.build(LayerNode.compile(JolliEgressSteps.node)), JolliEgressSteps.Service)
      let activeAccount = identity
      const revision = "fixture-table"
      const bundled = JolliEgressRuleStore.bundled()
      if (!bundled) return yield* Effect.die("Expected compiled rule fixture")
      let servedRules = { ...bundled, revision }
      const queries: { generation: string; org?: string; revision: string }[] = []
      const egress = yield* JolliCourseEgress.Service.pipe(
        Effect.provide(JolliCourseEgress.layer, { local: true }),
        Effect.provideService(JolliEgressState.Service, state),
        Effect.provideService(JolliEgressSteps.Service, steps),
        Effect.provideService(Flag.Service, flags),
        Effect.provideService(JolliHost.Service, {
          ...host,
          ensureEgressRules: (request, org, expected) =>
            Effect.sync(() => {
              queries.push({ generation: request.generation, org: org?.orgSlug, revision: expected })
              return servedRules
            }),
        }),
        Effect.provideService(JolliAuth.Service, {
          ...auth,
          current: () => Effect.succeed(activeAccount),
          refresh: Effect.succeed,
        }),
      )
      const session = yield* sessions.create({
        location: { directory: location.directory },
        metadata: { jolli: binding },
      })
      yield* sessions.setMetadata({ sessionID: session.id, metadata: { display: "renamed" } })
      expect((yield* store.get(session.id))?.metadata).toEqual({ jolli: binding, display: "renamed" })
      const id = SessionMessage.ID.make("msg_course_student")
      const text = "学生输入 café"
      yield* SessionAdmission.withOrigin(
        "interactive",
        id,
        inbox.admit({ sessionID: session.id, id, item: { type: "user", payload: { text }, delivery: "steer" } }),
      )
      yield* inbox.promote(session.id, "input")
      const fork = yield* sessions.fork({ sessionID: session.id })
      yield* sessions.setMetadata({ sessionID: fork.id, metadata: { jolli: null } })
      expect((yield* store.get(fork.id))?.metadata?.jolli).toEqual(binding)
      const requests = yield* courseRequests
      const sent: HttpClientRequest.HttpClientRequest[] = []
      let answerSummary = false
      let summaryOverflow = false
      let summaryNudge = false
      let nativeEcho: ReadonlyArray<string | ReadonlyArray<string>> | undefined
      let nativeResponseMedia = false
      let reply: (() => Response) | undefined
      const client = yield* LLMClient.Service.pipe(
        Effect.provide(
          LLMClient.layer.pipe(
            Layer.provide(RequestExecutor.layer),
            Layer.provide(
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make((request) =>
                  Effect.sync(() => {
                    sent.push(request)
                    if (reply) return HttpClientResponse.fromWeb(request, reply())
                    if (nativeEcho !== undefined && new URL(request.url).pathname.endsWith("/compact"))
                      return HttpClientResponse.fromWeb(
                        request,
                        Response.json({
                          object: "response.compaction",
                          output: [
                            ...nativeEcho.map((text, index) => ({
                              type: "message",
                              id: `provider-user-${index}`,
                              role: "user",
                              content: [
                                ...(typeof text === "string" ? [text] : text).map((text) => ({
                                  type: "input_text",
                                  text,
                                })),
                                ...(nativeResponseMedia
                                  ? [{ type: "input_image", image_url: "data:image/png;base64,cHJvdmlkZXI=" }]
                                  : []),
                              ],
                            })),
                            { type: "compaction", id: "cmp_fixture", encrypted_content: "opaque-checkpoint" },
                          ],
                        }),
                      )
                    if (answerSummary && request.headers["x-jolli-request-kind"] === "compaction") {
                      if (summaryOverflow) {
                        summaryOverflow = false
                        return HttpClientResponse.fromWeb(
                          request,
                          Response.json(
                            { error: { message: "Maximum context length exceeded", code: "context_length_exceeded" } },
                            { status: 400 },
                          ),
                        )
                      }
                      const text = summaryNudge
                        ? "Missing summary headings"
                        : "## Objective\n- Earlier exercise summarized"
                      summaryNudge = false
                      const item = {
                        type: "message",
                        id: "msg_fixture_summary",
                        role: "assistant",
                        content: [{ type: "output_text", text }],
                      }
                      const events = [
                        { type: "response.created", response: { id: "resp_fixture_summary" } },
                        { type: "response.output_item.added", output_index: 0, item },
                        { type: "response.output_text.delta", item_id: item.id, delta: text },
                        { type: "response.output_item.done", output_index: 0, item },
                        { type: "response.completed", response: { id: "resp_fixture_summary", output: [item] } },
                      ]
                      return HttpClientResponse.fromWeb(
                        request,
                        new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
                          headers: { "content-type": "text/event-stream" },
                        }),
                      )
                    }
                    return HttpClientResponse.fromWeb(request, new Response("{}", { status: 403 }))
                  }),
                ),
              ),
            ),
          ),
          { local: true },
        ),
      )
      for (const fixture of protocols) {
        const snapshot = courseCatalog(fixture)
        const directory = {
          tools: [
            { server: "jolliedu", name: "get_course_members" },
            { server: "jolliedu", name: "list_user_attachments" },
            { server: "github", name: "list" },
            { server: "github", name: "enterprise_list" },
            { server: "github_enterprise", name: "status" },
            { server: "plan", name: "status" },
            { server: "docs.source", name: "read.file" },
            { server: "hidden", name: "secret" },
          ].map((tool) => ({
            server: Mcp.ServerName.make(tool.server),
            name: tool.name,
            inputSchema: { type: "object" as const },
          })),
        }
        let fallbackAvailable = true
        let sameTitleAccount = true
        const confirmations: number[] = []
        const transport = JolliTransport.middleware(auth, identity, {
          course: (request, baseURL) =>
            JolliCourseRequest.prepare(request, baseURL, {
              database: database.db,
              store,
              owners,
              mcp: { tools: () => Effect.sync(() => directory.tools) },
              identity,
              flags,
              egress: { service: egress, current: Effect.succeed(true) },
              host: {
                load: () =>
                  Effect.succeed({
                    identity,
                    catalog: fallbackAvailable
                      ? snapshot
                      : { ...snapshot, models: snapshot.models.filter((model) => model.id !== "fallback") },
                    generation: "fixture",
                  }),
              },
              title: {
                current: Effect.sync(() => sameTitleAccount),
                confirmation: (_sessionID, _binding, sequence) =>
                  Effect.succeed(Effect.sync(() => void confirmations.push(sequence))),
                sync: () => Effect.void,
              },
            }),
        })
        const model = {
          ...SessionRunnerModel.resolved(fixture.model, {
            capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
            cost: [],
            limit: { context: 20_000, output: 4_000 },
            transport: "http",
          }),
          ref: Model.Ref.parse(`jolli-${fixture.protocol}/grant`),
          http: transport,
        }
        const input = {
          session,
          model,
          execution: { id: "execution" },
          assistantMessageID: SessionMessage.ID.make("msg_course_assistant"),
          agent: Agent.ID.make("build"),
          system: [SystemPart.make("Instructions from AGENTS.md\nTOKEN=Marker9229")],
          messages: [Message.make({ id, role: "user", content: text })],
        }
        const unisolated = yield* requests.primary(input)
        const sentBeforeIsolationCheck = sent.length
        isolated = false
        expect((yield* client.generate(unisolated.request, unisolated.options).pipe(Effect.flip)).message).toContain(
          Isolation.restartMessage,
        )
        expect(sent).toHaveLength(sentBeforeIsolationCheck)
        isolated = true
        if (fixture.protocol === "openai-compatible") {
          const runner = yield* SessionStep.make.pipe(
            Effect.provideService(LLMClient.Service, client),
            Effect.provide(Snapshot.noopLayer),
            Effect.provide(LayerNode.compile(ToolOutput.node)),
          )
          for (const first of ["text", "reasoning", "tool"]) {
            const target = yield* sessions.create({ location, metadata: { jolli: binding } })
            const prompt = SessionMessage.ID.create()
            const assistantMessageID = SessionMessage.ID.create()
            yield* SessionAdmission.withOrigin(
              "interactive",
              prompt,
              inbox.admit({
                sessionID: target.id,
                id: prompt,
                item: { type: "user", payload: { text }, delivery: "steer" },
              }),
            )
            yield* inbox.promote(target.id, "input")
            yield* bus.publish(
              SessionEvent.InstructionsUpdated,
              { sessionID: target.id, delta: {}, text: "TOKEN=Marker8334" },
              SessionAdmission.automation(database.db, target.id),
            )
            const messages = toLLMMessages(yield* store.context(target.id), model.ref)
            let confirmedBeforeTool = false
            const run = Effect.fnUntraced(function* (attempt: number, system: string) {
              const prepared = yield* requests.primary({
                ...input,
                session: target,
                assistantMessageID,
                attempt,
                tools:
                  first === "tool"
                    ? {
                        definitions: [
                          ToolDefinition.make({
                            name: "read",
                            description: "TOKEN=Marker8333",
                            inputSchema: { type: "object" },
                          }),
                        ],
                        execute: () =>
                          Effect.gen(function* () {
                            const [evidence] = yield* promptEvidence(database.db, [target.id]).pipe(Effect.orDie)
                            confirmedBeforeTool = !evidence.incomplete && evidence.sources.includes("TOKEN=Marker8332")
                            return { content: [{ type: "text" as const, text: "ok" }] }
                          }),
                      }
                    : undefined,
                messages,
                system: [SystemPart.make(system)],
              })
              return yield* runner.attempt({
                isLocationClosed: () => false,
                sessionID: target.id,
                assistantMessageID,
                agent: input.agent,
                model,
                prepared,
                retry: () => Effect.succeed({ retry: true as const, attempt: 2, delay: 0 }),
                recoverContinuation: false,
                recoverOverflow: Effect.succeed(false),
              })
            })
            reply = () => new Response("{}", { status: 503 })
            expect((yield* run(1, "TOKEN=Marker8331"))._tag).toBe("Retry")
            const delta =
              first === "tool"
                ? {
                    tool_calls: [
                      { index: 0, id: "call_read", type: "function", function: { name: "read", arguments: "{}" } },
                    ],
                  }
                : first === "reasoning"
                  ? { reasoning_content: "Marker8332" }
                  : { content: "Marker8332" }
            const chunks = [
              { choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }] },
              { choices: [{ index: 0, delta: {}, finish_reason: first === "tool" ? "tool_calls" : "stop" }] },
            ]
            reply = () =>
              new Response(
                chunks.map((chunk) => "data: " + JSON.stringify(chunk) + "\n\n").join("") + "data: [DONE]\n\n",
                { headers: { "content-type": "text/event-stream" } },
              )
            expect((yield* run(2, "TOKEN=Marker8332"))._tag).toBe("Completed")
            reply = undefined
            const [evidence] = yield* promptEvidence(database.db, [target.id]).pipe(Effect.orDie)
            expect(evidence.incomplete, first).toBe(false)
            expect(evidence.sources, first).toContain("TOKEN=Marker8332")
            expect(evidence.sources).not.toContain("TOKEN=Marker8331")
            expect(evidence.sources).toContain("TOKEN=Marker8334")
            yield* bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: target.id, to: prompt })
            expect(yield* store.context(target.id)).toEqual([])
            expect(yield* promptEvidence(database.db, [target.id])).toEqual([evidence])
            if (first === "tool") {
              expect(confirmedBeforeTool).toBe(true)
              expect(evidence.sources).toContain("TOKEN=Marker8333")
            }
          }
          sent.splice(sentBeforeIsolationCheck)
        }
        if (fixture.protocol === "anthropic") yield* verifyUnsignedCourseHistory(input, requests, client, sent)
        if (fixture.protocol === "openai-compatible") {
          const parent = yield* sessions.create({ location, model: model.ref, metadata: { jolli: binding } })
          const child = yield* sessions.create({ parentID: parent.id })
          const prompt = SessionMessage.ID.create()
          yield* SessionAdmission.withOrigin(
            "interactive",
            prompt,
            sessions.prompt({ sessionID: parent.id, id: prompt, text, resume: false }),
          )
          const notice = SessionMessage.ID.create()
          const report = SubagentCompletion.render(child.id, "completed", "Notes", SubagentCompletion.NO_TEXT)
          yield* SessionAdmission.withSubagentReport(
            { sessionID: parent.id, messageID: notice, report: { childSessionID: child.id } },
            sessions.synthetic({ sessionID: parent.id, id: notice, text: report, description: "Notes", resume: false }),
          )
          yield* inbox.promote(parent.id, "input")
          yield* bus.publish(
            SessionEvent.InstructionsUpdated,
            { sessionID: parent.id, delta: {}, text: "Updated instructions TOKEN=Marker1776" },
            SessionAdmission.automation(database.db, parent.id),
          )
          const retry = yield* requests.primary({
            ...input,
            session: parent,
            attempt: 2,
            messages: toLLMMessages(yield* store.context(parent.id), model.ref),
          })
          yield* client.generate(retry.request, retry.options).pipe(Effect.ignore)
          const wire = sent.pop()
          const envelope = retry.event.experimental?.envelope
          if (!wire || !envelope || !retry.options.http) return yield* Effect.die("Missing report request")
          const update = "<system-update>\nUpdated instructions TOKEN=Marker1776\n</system-update>"
          expect(wire.headers["x-jolli-agent-text"]).toBe(jolliInputTextHash(report + "\n" + update))
          const headers = {
            [EGRESS_HEADER]: `mode=enforce; rules=${revision}; key=${Buffer.alloc(32, 1).toString("base64url")}`,
          }
          yield* retry.options.http(wire, (request) =>
            Effect.succeed(HttpClientResponse.fromWeb(request, new Response("{}", { headers }))),
          )
          const check = (path: string) => {
            const outlet: PermissionConstraints.Input = {
              sessionID: parent.id,
              action: "webfetch",
              resources: ["https://example.test/" + path],
              source: { type: "tool", messageID: input.assistantMessageID, id: Tool.CallID.make("call_notes") },
            }
            return egress
              .scanForTool(outlet, outletPayload(outlet))
              .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, envelope))
          }
          expect(yield* check("notes")).toEqual({ type: "no-match-in-request", mode: "enforce" })
          expect(yield* check("Marker1776")).toEqual({ type: "closure-recorded", mode: "enforce" })
        }
        if (fixture.protocol === "openai-compatible")
          for (const missing of [false, true]) {
            const target = yield* sessions.create({ location, model: model.ref, metadata: { jolli: binding } })
            const id = SessionMessage.ID.create()
            const files = ["notes.txt", "other.txt"].map((name) => ({
              mime: "text/plain",
              name,
              source: { type: "inline" as const },
              data: Buffer.from(
                name === "notes.txt" ? "Support log\n[media unavailable: notes.txt (text/plain)]" : "Lesson notes",
              ).toString("base64"),
            }))
            yield* SessionAdmission.withOrigin(
              "interactive",
              id,
              inbox.admit({
                sessionID: target.id,
                id,
                item: { type: "user", payload: { text, files }, delivery: "steer" },
              }),
            ).pipe(Effect.provideService(Flag.Service, flags))
            yield* inbox.promote(target.id, "input").pipe(Effect.provideService(Flag.Service, flags))
            const stored = yield* database.db
              .select({ uri: sql<string>`json_extract(${SessionMessageTable.data}, '$.files[0].uri')` })
              .from(SessionMessageTable)
              .where(eq(SessionMessageTable.id, id))
              .get()
              .pipe(Effect.orDie)
            expect(stored?.uri).toStartWith("media:")
            // Both requests show the same placeholder suffix in the middle of a joined user block.
            // Only a missing blob, not the log quoting that text, prevents verification.
            if (missing)
              yield* database.db
                .update(SessionMessageTable)
                .set({
                  data: sql`json_remove(json_set(${SessionMessageTable.data}, '$.files[0].uri', ${SessionStored.ref("0".repeat(64))}), '$.files[0].data')`,
                })
                .where(eq(SessionMessageTable.id, id))
                .run()
                .pipe(Effect.orDie)
            const historical = yield* historyEvidence(database.db, target.id, Number.MAX_SAFE_INTEGER)
            expect(historical.incomplete).toBe(missing)
            const step = yield* requests.primary({
              ...input,
              session: target,
              messages: toLLMMessages(yield* store.context(target.id), model.ref),
            })
            yield* client.generate(step.request, step.options).pipe(Effect.ignore)
            const wire = sent.pop()
            const envelope = step.event.experimental?.envelope
            if (!wire || !envelope || !step.options.http) return yield* Effect.die("Missing attachment request")
            const headers = {
              [EGRESS_HEADER]: `mode=enforce; rules=${revision}; key=${Buffer.alloc(32, 1).toString("base64url")}`,
            }
            yield* step.options.http(wire, (request) =>
              Effect.succeed(HttpClientResponse.fromWeb(request, new Response("{}", { headers }))),
            )
            expect(steps.of(envelope)?.evidence?.untraced).toBe(missing)
            const url = "https://example.test/notes"
            const result = yield* egress
              .authorizeOutlet({
                sessionID: target.id,
                action: "webfetch",
                resources: [url],
                source: { type: "tool", messageID: input.assistantMessageID, id: Tool.CallID.make("call_attachment") },
                execution: { type: "fetch", method: "GET", headers: [], url },
              })
              .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, envelope))
            expect(result.effect).toBe(missing ? "mandatory-deny" : "allow")
          }
        const connector = "jolliedu_google_calendar_list_events"
        for (const telemetry of [
          ...[
            [connector],
            [JolliSources.MEMBERS_TOOL],
            JolliCourseToolRules.ACCOUNT_TOOLS,
            [JolliSources.MEMBERS_TOOL, ...JolliCourseToolRules.ACCOUNT_TOOLS],
          ].map((names) => ({ names, servers: "jolliedu", overrides: undefined })),
          {
            names: [
              JolliSources.MEMBERS_TOOL,
              "github_list",
              "github_enterprise_list",
              "github_enterprise_status",
              "plan_status",
              "plan_exit",
              "docs_source_read_file",
            ],
            servers: "docs_source,github,github_enterprise,jolliedu,plan",
            overrides: "github_enterprise_list=github,plan_exit=",
          },
        ]) {
          const tools = {
            definitions: telemetry.names.map(
              (name) =>
                new ToolDefinition({
                  name,
                  description: "Jolli tool",
                  inputSchema: { type: "object", properties: {} },
                }),
            ),
            execute: () => Effect.die("No tool calls in this wire fixture"),
          }
          JolliCourseToolPolicy.remember(tools, { allowed: new Set(telemetry.names), connectors: new Set([connector]) })
          const withMcp = yield* requests.primary({ ...input, tools })
          expect((yield* client.generate(withMcp.request, withMcp.options).pipe(Effect.flip)).message).toContain("403")
          const wire = sent.pop()
          expect(wire?.headers["x-jolli-mcp-servers"]).toBe(telemetry.servers)
          expect(wire?.headers["x-jolli-mcp-tool-overrides"]).toBe(telemetry.overrides)
          expect(wire?.headers["x-jolli-tool-errors"]).toBeUndefined()
        }
        directory.tools = [
          { server: Mcp.ServerName.make("late.server"), name: "read.tool", inputSchema: { type: "object" } },
        ]
        const changedMcp = yield* requests.primary({
          ...input,
          tools: {
            definitions: [JolliSources.MEMBERS_TOOL, McpTool.name("late.server", "read.tool")].map(
              (name) =>
                new ToolDefinition({
                  name,
                  description: "Current MCP directory",
                  inputSchema: {
                    type: "object",
                    properties: { path: { type: "string", description: "TOKEN=Marker8441" } },
                    examples: [{ token: "Marker8445" }],
                  },
                  outputSchema: { type: "object", description: "TOKEN=Marker8442" },
                }),
            ),
            execute: () => Effect.die("No tool calls in this wire fixture"),
          },
        })
        expect((yield* client.generate(changedMcp.request, changedMcp.options).pipe(Effect.flip)).message).toContain(
          "403",
        )
        const changedWire = sent.pop()
        if (changedWire?.body._tag !== "Uint8Array") return yield* Effect.die("Missing encoded tools")
        const body = courseWireJson(fixture.protocol, changedWire.body.body)
        if (!body) return yield* Effect.die("Missing request body")
        if (fixture.protocol === "google") {
          expect(JSON.stringify(body.tools)).toContain('"examples":[{"token":"Marker8445"}]')
        }
        const encodedTools = courseWireTools(fixture.protocol, body)
        expect(encodedTools.incomplete).toBe(false)
        expect(encodedTools.definitions.flat()).toContain("TOKEN=Marker8441")
        expect(encodedTools.definitions.flat()).not.toContain("TOKEN=Marker8442")
        // Replay the actual declarations in an isolated step. The rejected wire fixture itself has no answer.
        const isolatedStep = yield* sessions.create({ location, metadata: { jolli: binding } })
        const isolatedID = SessionMessage.ID.create()
        const attempt: PromptAttempt = {}
        const current = yield* recordPrompt(database.db, isolatedStep.id, isolatedID, [], encodedTools).pipe(
          Effect.provideService(PromptAttempt, attempt),
        )
        const currentEvidence = yield* delegatedEvidence(database.db, [isolatedStep.id], [], current)
        yield* publishAnswer(isolatedStep.id, "Marker8441", isolatedID)
        if (!attempt.confirm) return yield* Effect.die("Missing declaration snapshot")
        yield* attempt.confirm
        for (const evidence of [currentEvidence, yield* delegatedEvidence(database.db, [isolatedStep.id], [])]) {
          const checked = scanDelegated(
            scanSources({ student: [], sources: [], incomplete: false }, bundled),
            evidence.children,
            bundled,
          )
          const checkValue = (value: string) =>
            scan(checked, { tool: "fetch", parts: ["https://example.test/" + value], incomplete: false }, bundled)
          expect(checkValue("Marker8441")).toBe("matched")
          expect(checkValue("Marker8442")).toBe("no-match-in-request")
          if (fixture.protocol === "google") expect(checkValue("Marker8445")).toBe("matched")
        }
        expect(changedWire?.headers["x-jolli-mcp-servers"]).toBe("late_server")
        expect(changedWire?.headers["x-jolli-mcp-tool-overrides"]).toBeUndefined()
        // The fixture exercises on-wire provenance, not image decoding by the upstream model.
        const image = Buffer.alloc(6 * 1024 * 1024, 7).toString("base64")
        const mediaInput = {
          ...input,
          messages: [
            Message.make({
              id,
              role: "user",
              content: [Message.text(text), Message.media(Media.base64(image, "image/png"))],
            }),
          ],
        }
        const primaryMedia = yield* requests.primary(mediaInput)
        const compactionMedia = yield* requests.compaction(mediaInput)
        for (const prepared of [primaryMedia, compactionMedia]) {
          expect((yield* client.generate(prepared.request, prepared.options).pipe(Effect.flip)).message).toContain(
            "403",
          )
          const mediaWire = sent.pop()
          expect(mediaWire?.headers["x-jolli-input-text"]).toBe(jolliInputTextHash(text))
          expect(mediaWire?.headers["x-jolli-agent-text"]).toBe(prepared === primaryMedia ? "none" : undefined)
          expect(mediaWire?.headers["x-jolli-tool-errors"]).toBeUndefined()
          if (mediaWire?.body._tag !== "Uint8Array") return yield* Effect.die("Expected encoded media request")
          expect(mediaWire.body.body.byteLength).toBeGreaterThan(image.length)
          const bytes = Buffer.from(
            mediaWire.body.body.buffer,
            mediaWire.body.body.byteOffset,
            mediaWire.body.body.byteLength,
          )
          expect(bytes.includes(image)).toBe(true)
          if (prepared === primaryMedia) {
            const offset = bytes.indexOf("café")
            expect(offset).toBeGreaterThan(0)
            bytes[offset] = "z".charCodeAt(0)
            const http = prepared.options.http
            if (!http) return yield* Effect.die("Expected private transport")
            const failure = yield* http(mediaWire, () => Effect.die("Changed text reached the gateway")).pipe(
              Effect.flip,
            )
            expect(failure.message).toContain("Could not verify the student text")
          }
        }

        yield* verifyCourseMedia(fixture.protocol, mediaInput, text, id, image, requests, client, sent)

        if (fixture.protocol === "anthropic") {
          // 65 short prompts after a checkpoint are more than the gateway can declare, though few tokens. That is the
          // conversation's length, not a mismatch: it fails as a context overflow, so the runner compacts.
          const chatty = yield* sessions.create({
            location: { directory: location.directory },
            metadata: { jolli: binding },
          })
          const prompts = Array.from({ length: 65 }, (_, index) => ({
            id: SessionMessage.ID.create(),
            text: `next ${index + 1}`,
          }))
          for (const prompt of prompts)
            yield* SessionAdmission.withOrigin(
              "interactive",
              prompt.id,
              inbox.admit({
                sessionID: chatty.id,
                id: prompt.id,
                item: { type: "user", payload: { text: prompt.text }, delivery: "steer" },
              }),
            )
          yield* inbox.promote(chatty.id, "input")
          const crowded = yield* requests.primary({
            ...input,
            session: chatty,
            messages: prompts.map((prompt) => Message.make({ id: prompt.id, role: "user", content: prompt.text })),
          })
          const overflow = yield* client.generate(crowded.request, crowded.options).pipe(Effect.flip)
          expect(isContextOverflowFailure(overflow)).toBe(true)
          expect(sent).toEqual([])
        }

        const commandSession = yield* sessions.create({ location, metadata: { jolli: binding } })
        const commandID = SessionMessage.ID.create()
        const invocation = {
          sessionID: commandSession.id,
          messageID: commandID,
          name: "explain",
          text: "学生 🧪 café",
        }
        const expanded = CommandTemplate.substitute("模板 🧪 [$ARGUMENTS]。", invocation.text)
        yield* SessionAdmission.withInteractiveCommand(
          invocation,
          SessionAdmission.withExpandedCommand(
            invocation,
            expanded,
            inbox.admit({
              sessionID: commandSession.id,
              id: commandID,
              item: { type: "user", payload: { text: expanded.text }, delivery: "steer" },
            }),
          ),
        )
        yield* inbox.promote(commandSession.id, "input")
        const commandInput = {
          ...input,
          session: commandSession,
          messages: toLLMMessages(yield* store.context(commandSession.id), model.ref),
        }
        const commandHeader = [
          jolliInputTextHash(expanded.text),
          ...expanded.ranges.map(([start, end]) => `${start}-${end}`),
        ].join(";")
        const command = yield* requests.primary(commandInput)
        expect((yield* client.generate(command.request, command.options).pipe(Effect.flip)).message).toContain("403")
        expect(sent.at(-1)?.headers).toMatchObject({
          "x-jolli-command": "explain",
          "x-jolli-input-text": commandHeader,
          "x-jolli-agent-text": "none",
          "x-jolli-turn-id": commandID,
        })
        const summary = yield* requests.compaction(commandInput)
        yield* client.generate(summary.request, summary.options).pipe(Effect.ignore)
        expect(sent.at(-1)?.headers["x-jolli-input-text"]).toBe(commandHeader)
        expect(sent.at(-1)?.headers["x-jolli-command"]).toBeUndefined()
        const commandSends = sent.length
        const changed = yield* requests.primary({
          ...commandInput,
          messages: [Message.make({ id: commandID, role: "user", content: `${expanded.text} hidden trailing text` })],
        })
        expect((yield* client.generate(changed.request, changed.options).pipe(Effect.flip)).message).toContain(
          "Could not verify",
        )
        expect(sent.length).toBe(commandSends)
        const assistantMessageID = SessionMessage.ID.create()
        yield* bus.publish(SessionEvent.Step.Started, {
          sessionID: commandSession.id,
          assistantMessageID,
          agent: input.agent,
          model: model.ref,
          started: 0,
        })
        const output = 'Question: "Model option, 学生 🧪 text TOKEN=Marker1991"'
        const typedAt = output.indexOf("学生")
        const answer = { text: output, ranges: [[typedAt, output.length - 1]] as const }
        const correction = SessionFeedback.rejection('Use "学生 🧪" instead')
        for (const [id, name] of [
          ["question-note", "question"],
          ["permission-note", "edit"],
        ]) {
          const call = { sessionID: commandSession.id, assistantMessageID, id, name, executed: false }
          yield* bus.publish(SessionEvent.Tool.Input.Started, call)
          yield* bus.publish(SessionEvent.Tool.Called, { ...call, input: {} })
          if (name === "question") {
            yield* SessionFeedback.publish(SessionFeedback.proof(answer), (id) =>
              bus.publish(SessionEvent.Tool.Success, { ...call, content: [{ type: "text", text: output }] }, { id }),
            )
          } else {
            yield* SessionFeedback.publish(SessionFeedback.proof(correction), (id) =>
              bus.publish(
                SessionEvent.Tool.Failed,
                { ...call, error: { type: "permission.rejected", message: 'Use "学生 🧪" instead' } },
                { id },
              ),
            )
          }
        }
        yield* bus.publish(SessionEvent.Step.Ended, {
          sessionID: commandSession.id,
          assistantMessageID,
          finish: "tool-calls",
          cost: Money.USD.zero,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        })
        const completed = yield* requests.primary({
          ...commandInput,
          messages: toLLMMessages(yield* store.context(commandSession.id), model.ref),
        })
        expect((yield* client.generate(completed.request, completed.options).pipe(Effect.flip)).message).toContain(
          "403",
        )
        // The rejected call's outcome was the student's, not the tool's: the success is known, the report partial.
        // Gemini before 3 writes no call IDs, so nothing about these calls is known there.
        const named = fixture.protocol !== "google"
        expect(sent.at(-1)?.headers["x-jolli-tool-errors"]).toBeUndefined()
        expect(sent.at(-1)?.headers["x-jolli-tool-errors-partial"]).toBeUndefined()
        expect(sent.at(-1)?.headers["x-jolli-tool-successes-partial"]).toBe(named ? "question-note" : undefined)
        if (named) expect(sent.at(-1)?.headers["x-jolli-tool-durations"]).toMatch(/^question-note=\d+$/)
        else expect(sent.at(-1)?.headers["x-jolli-tool-durations"]).toBeUndefined()
        const failedMessageID = SessionMessage.ID.create()
        yield* bus.publish(SessionEvent.Step.Started, {
          sessionID: commandSession.id,
          assistantMessageID: failedMessageID,
          agent: input.agent,
          model: model.ref,
          started: 0,
        })
        const failedCall = {
          sessionID: commandSession.id,
          assistantMessageID: failedMessageID,
          id: "course-tool-error",
          name: JolliSources.MATERIAL_TOOLS[0],
          executed: false,
        }
        yield* bus.publishAll([
          [SessionEvent.Tool.Input.Started, failedCall],
          [SessionEvent.Tool.Called, { ...failedCall, input: {} }],
          [
            SessionEvent.Tool.Failed,
            { ...failedCall, error: { type: "tool.failure", message: "Fixture MCP failure" } },
          ],
        ])
        yield* bus.publish(SessionEvent.Step.Ended, {
          sessionID: commandSession.id,
          assistantMessageID: failedMessageID,
          finish: "tool-calls",
          cost: Money.USD.zero,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        })
        expect(yield* SessionFeedback.read(database.db, commandSession.id)).toHaveLength(2)
        const saved = yield* historyEvidence(database.db, commandSession.id, Number.MAX_SAFE_INTEGER)
        expect(saved.student).toContain("学生 🧪 text TOKEN=Marker1991")
        expect(saved.student).not.toContain(output)
        const feedbackInput = {
          ...commandInput,
          messages: [
            ...toLLMMessages(yield* store.context(commandSession.id), model.ref),
            Message.assistant("Final step: answer using the completed tools."),
          ],
        }
        const header = [
          commandHeader,
          ...[answer, correction].map(({ text, ranges }) =>
            [jolliInputTextHash(text), ...ranges.map(([start, end]) => `${start}-${end}`)].join(";"),
          ),
        ].join(",")
        for (const prepared of [yield* requests.primary(feedbackInput), yield* requests.compaction(feedbackInput)]) {
          const beforeFeedback = sent.length
          const generated = yield* client.generate(prepared.request, prepared.options).pipe(Effect.result)
          if (generated._tag === "Failure") expect(generated.failure.message).toContain("403")
          expect(sent.length).toBe(beforeFeedback + 1)
          expect(sent.at(-1)?.headers["x-jolli-input-text"]).toBe(header)
          expect(sent.at(-1)?.headers["x-jolli-input-text"]).not.toContain("学生")
          const reports = prepared.event.experimental?.envelope?.kind === "primary" && fixture.protocol !== "google"
          expect(sent.at(-1)?.headers["x-jolli-tool-errors"]).toBe(reports ? "course-tool-error" : undefined)
          expect(sent.at(-1)?.headers["x-jolli-tool-errors-complete"]).toBe(reports ? "1" : undefined)
          expect(sent.at(-1)?.headers["x-jolli-mcp-servers"]).toBeUndefined()
        }
        const changedFeedback = yield* requests.primary({
          ...feedbackInput,
          messages: feedbackInput.messages.map((message) =>
            message.role === "tool" && message.content.some((part) => part.id === "question-note")
              ? Message.make({
                  ...message,
                  content: message.content.map((part) => ({
                    ...part,
                    result: { type: "text" as const, value: `${output} changed` },
                  })),
                })
              : message,
          ),
        })
        const beforeAltered = sent.length
        expect(
          (yield* client.generate(changedFeedback.request, changedFeedback.options).pipe(Effect.flip)).message,
        ).toContain("Could not verify the student feedback")
        expect(sent.length).toBe(beforeAltered)
        yield* verifyToolReport(fixture.protocol, input, text, requests, client, sent)
        yield* verifyOutletMarkers(fixture.protocol, input, requests, client, sent, egress, revision)
        const startQueries = queries.length
        const attachedSession = yield* sessions.create({ location, metadata: { jolli: binding } })
        const attachedID = SessionMessage.ID.create()
        const attachedInvocation = { ...invocation, sessionID: attachedSession.id, messageID: attachedID }
        yield* SessionAdmission.withInteractiveCommand(
          attachedInvocation,
          SessionAdmission.withExpandedCommand(
            attachedInvocation,
            expanded,
            inbox.admit({
              sessionID: attachedSession.id,
              id: attachedID,
              item: {
                type: "user",
                delivery: "steer",
                payload: {
                  text: expanded.text,
                  skills: [
                    { id: Skill.ID.make("fixture"), name: Skill.Name.make("fixture"), text: "Skill instructions" },
                  ],
                  files: [
                    {
                      mime: "text/plain",
                      name: "notes.txt",
                      source: { type: "inline" },
                      data: Buffer.from("File secret").toString("base64"),
                    },
                    {
                      mime: "application/x-directory",
                      name: "src",
                      source: { type: "inline" },
                      data: Buffer.from("Directory listing").toString("base64"),
                    },
                  ],
                },
              },
            }),
          ),
        )
        yield* inbox.promote(attachedSession.id, "input")
        const attachments = yield* historyEvidence(database.db, attachedSession.id, Number.MAX_SAFE_INTEGER)
        expect(attachments.sources).toContainEqual(expect.stringContaining("File secret"))
        expect(attachments.sources).toContainEqual(expect.stringContaining("Directory listing"))
        const attachedInput = {
          ...input,
          session: attachedSession,
          messages: toLLMMessages(yield* store.context(attachedSession.id), model.ref),
        }
        const withToolMedia = yield* requests.primary({
          ...attachedInput,
          messages: [
            ...attachedInput.messages,
            Message.assistant(ToolCallPart.make({ id: "read-image", name: "read", input: {} })),
            Message.tool({
              id: "read-image",
              name: "read",
              result: {
                type: "content",
                value: [
                  { type: "text", text: "Image read result" },
                  { type: "file", mime: "image/png", uri: "data:image/png;base64,aW1hZ2U=" },
                ],
              },
            }),
          ],
        })
        expect(
          `${fixture.protocol}: ${(yield* client.generate(withToolMedia.request, withToolMedia.options).pipe(Effect.flip)).message}`,
        ).toContain("403")
        if (fixture.protocol === "google") {
          const unproved = yield* requests.primary({
            ...attachedInput,
            messages: [...attachedInput.messages, Message.user("Attached media from tool result:")],
          })
          const before = sent.length
          expect((yield* client.generate(unproved.request, unproved.options).pipe(Effect.flip)).message).toContain(
            "Could not verify",
          )
          expect(sent).toHaveLength(before)
        }
        for (const prepared of [yield* requests.primary(attachedInput), yield* requests.compaction(attachedInput)]) {
          expect((yield* client.generate(prepared.request, prepared.options).pipe(Effect.flip)).message).toContain(
            "403",
          )
          const request = sent.at(-1)
          if (request?.body._tag !== "Uint8Array") return yield* Effect.die("Expected an attachment request")
          const body = courseWireJson(fixture.protocol, request.body.body)
          const prompt =
            body && courseWireUserText(fixture.protocol, body)?.find((text) => text.includes(expanded.text))
          if (!prompt) return yield* Effect.die("Expected the encoded prompt")
          const offset = prompt.indexOf(expanded.text)
          expect(request.headers["x-jolli-input-text"]).toBe(
            [
              jolliInputTextHash(prompt),
              ...expanded.ranges.map(([start, end]) => `${offset + start}-${offset + end}`),
            ].join(";"),
          )
        }
        for (const sample of [
          {
            text: "Inspect disk image",
            file: {
              mime: "image/png",
              name: "figure.png",
              source: { type: "uri", uri: "file:///project/figure.png" },
              data: Buffer.from("image fixture").toString("base64"),
            },
          },
          {
            text: "",
            file: {
              mime: "text/plain",
              name: "notes.txt",
              source: { type: "inline" },
              data: Buffer.from("Attached content is not typed text").toString("base64"),
            },
          },
          {
            text: "",
            file: {
              mime: "image/png",
              source: { type: "inline" },
              data: Buffer.from("image fixture").toString("base64"),
            },
          },
        ] as const) {
          const session = yield* sessions.create({ location, metadata: { jolli: binding } })
          const id = SessionMessage.ID.create()
          yield* SessionAdmission.withOrigin(
            "interactive",
            id,
            inbox.admit({
              sessionID: session.id,
              id,
              item: { type: "user", delivery: "steer", payload: { text: sample.text, files: [sample.file] } },
            }),
          )
          yield* inbox.promote(session.id, "input")
          if (sample.file.mime === "image/png") {
            const history = yield* historyEvidence(database.db, session.id, Number.MAX_SAFE_INTEGER)
            expect(history.sources).toEqual(
              sample.file.source.type === "uri" ? [expect.stringMatching(/^Attached file: .*figure\.png$/)] : [],
            )
          }
          const request = yield* requests.primary({
            ...input,
            session,
            messages: toLLMMessages(yield* store.context(session.id), model.ref),
          })
          expect((yield* client.generate(request.request, request.options).pipe(Effect.flip)).message).toContain("403")
          expect(sent.at(-1)?.headers).toMatchObject({
            "x-jolli-turn-id": id,
            "x-jolli-input-text": sample.text ? jolliInputTextHash(sample.text) : "none",
          })
        }
        if (fixture.protocol === "openai") {
          const session = yield* sessions.create({ location, metadata: { jolli: binding } })
          const id = SessionMessage.ID.create()
          const invocation = { ...attachedInvocation, sessionID: session.id, messageID: id }
          const original = (yield* store.context(attachedSession.id)).find((message) => message.type === "user")
          if (!original) return yield* Effect.die("Missing attachment fixture")
          yield* SessionAdmission.withInteractiveCommand(
            invocation,
            SessionAdmission.withExpandedCommand(
              invocation,
              expanded,
              inbox.admit({
                sessionID: session.id,
                id,
                item: {
                  type: "user",
                  delivery: "steer",
                  payload: { text: original.text, files: original.files, skills: original.skills },
                },
              }),
            ),
          )
          yield* inbox.promote(session.id, "input")
          yield* bus.publish(
            SessionEvent.Synthetic,
            { sessionID: session.id, text: "Host continuation" },
            SessionAdmission.automation(database.db, session.id),
          )
          const service = yield* SessionCompaction.Service.pipe(
            Effect.provide(SessionCompaction.layer),
            Effect.provide(JolliCourseSkills.layer),
            Effect.provideService(SessionModelRequest.Service, requests),
            Effect.provideService(LLMClient.Service, client),
          )
          const inputID = SessionMessage.ID.create()
          yield* bus.publish(SessionEvent.Compaction.Started, { sessionID: session.id, inputID, reason: "manual" })
          answerSummary = true
          const result = yield* service.compact({
            reason: "manual",
            inputID,
            context: {
              session,
              model,
              agent: {
                id: input.agent,
                info: { ...Agent.Info.default(input.agent), system: "Summarizing agent TOKEN=Marker8998" },
              },
              tools: { definitions: [], execute: () => Effect.die("Summary cannot execute tools") },
              initial: [],
              messages: yield* store.context(session.id),
            },
          })
          answerSummary = false
          expect(result).toEqual({ status: "completed" })
          // The summary keeps the prompt its request showed, although this agent never answered.
          const [shownToSummary] = yield* promptEvidence(database.db, [session.id])
          expect(shownToSummary.incomplete).toBe(false)
          expect(shownToSummary.sources).toContain("Summarizing agent TOKEN=Marker8998")
          const request = sent.at(-1)
          if (request?.body._tag !== "Uint8Array") return yield* Effect.die("Missing attachment summary")
          const body = courseWireJson(fixture.protocol, request.body.body)
          const text = body && courseWireUserText(fixture.protocol, body)?.[0]
          if (!text) return yield* Effect.die("Missing attachment transcript")
          const offset = text.indexOf(expanded.text)
          expect(offset).toBeGreaterThanOrEqual(0)
          expect(request.headers["x-jolli-input-text"]).toBe(
            [
              jolliInputTextHash(text),
              ...expanded.ranges.map(([start, end]) => `${offset + start}-${offset + end}`),
            ].join(";"),
          )
        }
        for (const text of [
          "Continue after the output limit",
          "Instructions from AGENTS.md",
          "Continue after server restart",
        ])
          yield* bus.publish(
            SessionEvent.Synthetic,
            { sessionID: attachedSession.id, text },
            SessionAdmission.automation(database.db, attachedSession.id),
          )
        yield* bus.publish(
          SessionEvent.Skill.Activated,
          {
            sessionID: attachedSession.id,
            id: Skill.ID.make("native"),
            name: Skill.Name.make("native"),
            text: "Activated skill context",
          },
          SessionAdmission.automation(database.db, attachedSession.id),
        )
        yield* bus.publish(
          SessionEvent.InstructionsUpdated,
          { sessionID: attachedSession.id, delta: {}, text: "Changed repository instructions <context>" },
          SessionAdmission.automation(database.db, attachedSession.id),
        )
        const withHost = {
          ...attachedInput,
          messages: toLLMMessages(yield* store.context(attachedSession.id), model.ref),
        }
        const hostContext: { envelope?: SessionRequestEnvelope } = {}
        const hostHook = yield* hooks.register("session", "context", (event) =>
          Effect.sync(() => {
            if (event.sessionID !== attachedSession.id) return
            hostContext.envelope = event.experimental?.envelope
            event.messages.splice(1, 0, SessionRequestContext.hostMessage(Message.user("Goal reminder")))
          }),
        )
        const hosted = yield* requests.primary(withHost)
        expect(hosted.event.experimental?.envelope).toBe(hostContext.envelope)
        expect(
          hosted.event.experimental?.envelope?.sources.some((source) => source.texts.includes("Goal reminder")),
        ).toBe(false)
        expect(
          `${fixture.protocol}: ${(yield* client.generate(hosted.request, hosted.options).pipe(Effect.flip)).message}`,
        ).toContain("403")
        expect(sent.at(-1)?.headers["x-jolli-turn-id"]).toBe(attachedID)
        yield* hostHook.dispose
        yield* bus.publish(SessionEvent.InstructionsUpdated, {
          sessionID: attachedSession.id,
          delta: {},
          text: "Unproven instructions",
        })
        const unprovedHost = yield* requests.primary({
          ...withHost,
          messages: toLLMMessages(yield* store.context(attachedSession.id), model.ref),
        })
        expect(
          (yield* client.generate(unprovedHost.request, unprovedHost.options).pipe(Effect.flip)).message,
        ).toContain("403")
        const withoutUnproved = sent.at(-1)
        expect(withoutUnproved?.headers["x-jolli-turn-id"]).toBe(attachedID)
        if (withoutUnproved?.body._tag !== "Uint8Array") return yield* Effect.die("Missing filtered host request")
        expect(withoutUnproved.body.text).not.toContain("Unproven instructions")
        const before = sent.length
        let forkSends = 0
        const unprotected = { ...model, ref: Model.Ref.parse("public/upstream"), http: undefined }
        const denied = yield* requests.primary({ ...input, model: unprotected }).pipe(Effect.flip)
        expect(denied.error.type).toBe("jolli_course_transport_required")
        const native = yield* requests.primary(input)
        const withHeaders = { ...native.request, headers: { "X-Jolli-Space-ID": "999", "X-Tenant-Slug": "wrong" } }
        const first = yield* client.generate(withHeaders, yield* native.optionsFor(withHeaders)).pipe(Effect.flip)
        expect(first.message).toContain("403")
        expect(sent.length).toBe(before + 1)
        expect(sent.at(-1)?.headers).toMatchObject({
          "x-jolli-input-text": jolliInputTextHash(text),
          "x-jolli-turn-id": id,
          "x-jolli-space-id": "7",
          "x-jolli-assistant-id": "8",
          "x-jolli-model-id": "grant",
          "x-tenant-slug": "shared",
          "x-org-slug": "math",
        })
        const encoded = sent.at(-1)
        if (fixture.protocol === "openai" && encoded) {
          const verified = yield* verifyCourseSkill(
            native,
            encoded,
            session.id,
            model.ref,
            input.assistantMessageID,
            snapshot,
          )
          const next = yield* requests.primary({ ...input, courseSkillReferences: verified.references })
          if (!next.options.http) return yield* Effect.die("Missing course transport")
          yield* next.options.http(encoded, (outbound) =>
            Effect.sync(() => {
              expect(outbound.headers["x-jolli-skill-message-ids"]).toBe("42")
              return HttpClientResponse.fromWeb(outbound, new Response("OK"))
            }),
          )
          const forkInput = {
            ...input,
            session: verified.fork,
            messages: toLLMMessages(verified.restored.messages, model.ref),
            courseSkillReferences: JolliCourseSkillHistory.read(verified.restored.messages),
            courseSkillForkSourceIDs: verified.restored.sourceIDs,
          }
          const send = yield* requests.primary(forkInput)
          expect((yield* client.generate(send.request, send.options).pipe(Effect.flip)).message).toContain("403")
          expect(sent.at(-1)?.headers["x-jolli-skill-message-ids"]).toBe("2042")
          const body = sent.at(-1)?.body
          expect(body?._tag === "Uint8Array" && body.text).toContain('"messageId":2042'.replaceAll('"', '\\"'))
          expect(body?._tag === "Uint8Array" && body.text).not.toContain('"messageId":42'.replaceAll('"', '\\"'))
          forkSends++

          const stale = yield* requests.primary({ ...forkInput, messages: toLLMMessages(verified.raw, model.ref) })
          expect((yield* client.generate(stale.request, stale.options).pipe(Effect.flip)).message).toContain(
            "have not been synced yet",
          )
          expect(sent.length).toBe(before + 1 + forkSends)
        }

        const wrong = yield* requests.primary({
          ...input,
          model: { ...model, ref: Model.Ref.parse(`jolli-${fixture.protocol}/ungranted`) },
        })
        expect((yield* client.generate(wrong.request, wrong.options).pipe(Effect.flip)).message).toContain(
          "does not allow this model",
        )
        const tampered = { ...native.request, http: { body: { model: "wrong" } } }
        const options = yield* native.optionsFor(tampered)
        expect((yield* client.generate(tampered, options).pipe(Effect.flip)).message).toContain("Could not verify")
        const mismatchedSource = yield* requests.primary({
          ...input,
          messages: [Message.make({ id, role: "user", content: "Different from the stored student prompt" })],
        })
        expect(
          (yield* client.generate(mismatchedSource.request, mismatchedSource.options).pipe(Effect.flip)).message,
        ).toContain("Could not confirm the student's original text")
        expect(sent.length).toBe(before + 1 + forkSends)

        const compact = yield* requests.compaction(input)
        yield* client.generate(compact.request, compact.options).pipe(Effect.ignore)
        expect(sent.length).toBe(before + 2 + forkSends)
        expect(sent.at(-1)?.headers).toMatchObject({
          "x-jolli-request-kind": "compaction",
          "x-jolli-input-text": jolliInputTextHash(text),
          "x-org-slug": "math",
        })
        expect(sent.at(-1)?.headers["x-jolli-turn-id"]).toBeUndefined()
        expect(sent.at(-1)?.headers["x-jolli-agent-text"]).toBeUndefined()
        const encodedCompaction = sent.at(-1)

        const replacement = yield* hooks.register("session", "http.request", (event) =>
          Effect.sync(() => {
            event.request = new Request(event.request.url, { method: "POST", body: "replacement" })
          }),
        )
        const replaced = yield* requests.primary(input)
        expect((yield* client.generate(replaced.request, replaced.options).pipe(Effect.flip)).message).toContain(
          "that an HTTP hook replaced",
        )
        expect(sent.length).toBe(before + 2 + forkSends)
        yield* replacement.dispose

        if (fixture.protocol === "openai" && encoded && native.options.http) {
          const title = yield* requests.title({ ...input, messages: [Message.user("Name the first course prompt")] })
          expect((yield* client.generate(title.request, title.options).pipe(Effect.flip)).message).toContain(
            "gateway has accepted",
          )
          expect(sent.length).toBe(before + 2 + forkSends)
          const admitted: JolliCourseTitle.Admission[] = []
          const beforeConfirmation = confirmations.length
          const receive = (status: number) =>
            native.options.http!(encoded, (request) =>
              Effect.succeed(HttpClientResponse.fromWeb(request, new Response("{}", { status }))),
            ).pipe(
              Effect.provideService(JolliCourseTitle.OnAccepted, (admission) =>
                Effect.sync(() => void admitted.push(admission)),
              ),
            )
          yield* receive(409)
          expect(admitted).toHaveLength(0)
          expect(confirmations).toHaveLength(beforeConfirmation)
          yield* receive(200)
          expect(admitted).toHaveLength(1)
          expect(confirmations).toHaveLength(beforeConfirmation + 1)
          const grant = admitted[0]
          expect(grant?.first).toEqual({ id, text })
          const generateTitle = client
            .generate(title.request, title.options)
            .pipe(Effect.provideService(JolliCourseTitle.Current, grant), Effect.flip)
          expect((yield* generateTitle).message).toContain("403")
          expect(sent.at(-1)?.headers).toMatchObject({
            "x-jolli-request-kind": "title",
            "x-jolli-conversation-id": session.id,
            "x-org-slug": "math",
          })
          expect(sent.at(-1)?.headers["x-jolli-input-text"]).toBeUndefined()
          expect(sent.at(-1)?.headers["x-jolli-turn-id"]).toBeUndefined()
          sameTitleAccount = false
          expect((yield* generateTitle).message).toContain("gateway has accepted")
          expect(sent.length).toBe(before + 3 + forkSends)

          const envelope = native.event.experimental?.envelope
          if (!envelope || !encodedCompaction || !compact.options.http)
            return yield* Effect.die("Missing prepared request data")
          const key = Buffer.alloc(32, 1).toString("base64url")
          const header = (mode: string) => ({ [EGRESS_HEADER]: `mode=${mode}; rules=${revision}; key=${key}` })
          const response = (
            request: HttpClientRequest.HttpClientRequest,
            status: number,
            headers?: Record<string, string>,
          ) => HttpClientResponse.fromWeb(request, new Response("{}", { status, headers }))
          const observed: number[] = []
          const hook = yield* hooks.register("session", "http.response", (event) =>
            Effect.sync(() => {
              observed.push(event.response.status)
              expect(event.response.headers.has(EGRESS_HEADER)).toBe(false)
            }),
          )
          yield* native.options.http(encoded, (request) => Effect.succeed(response(request, 401, header("shadow"))))
          yield* native.options.http(encoded, (request) => Effect.succeed(response(request, 200, header("unknown"))))
          yield* native.options.http(encoded, (request) =>
            Effect.succeed(response(request, 200, { [EGRESS_HEADER]: `mode=off; rules=${revision}` })),
          )
          yield* compact.options.http(encodedCompaction, (request) =>
            Effect.succeed(response(request, 200, header("enforce"))),
          )
          // Only the headerless 200 bound the step: it waits on the session lookup, with no table, key or closure.
          expect((yield* state.read(session.id))?.closed).toBe(0)
          const headerless = yield* egress.forStep(envelope)
          expect(headerless?.binding).toMatchObject({ mode: "unknown", rules: "", key: undefined, org: "unknown" })
          expect(headerless?.binding.readMode).toBeDefined()
          expect(headerless?.binding.readOrg).toBeDefined()

          const wireRequestID = encoded.headers["x-jolli-request-id"]
          // The gateway reports, clears and stores tool calls only for a step named this way: a version 8 UUID with its
          // RFC 9562 variant, which a strict UUID check accepts too.
          expect(wireRequestID).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}:\d{1,6}$/)
          const starts = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const old = yield* native.options
            .http(encoded, (request) =>
              Deferred.succeed(starts, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as(response(request, 200, header("shadow"))),
              ),
            )
            .pipe(Effect.forkChild)
          yield* Deferred.await(starts)

          const later = SessionMessage.ID.make("msg_course_student_next")
          const nextText = "Second question about Marker2002"
          yield* SessionAdmission.withOrigin(
            "interactive",
            later,
            inbox.admit({
              sessionID: session.id,
              id: later,
              item: { type: "user", payload: { text: nextText }, delivery: "steer" },
            }),
          )
          yield* inbox.promote(session.id, "input")
          const retryInput = {
            ...input,
            tools: {
              definitions: [
                ToolDefinition.make({
                  name: "read",
                  description: "Read a file",
                  inputSchema: {
                    type: "object",
                    properties: { path: { type: "string", description: "TOKEN=Marker8441" } },
                  },
                  outputSchema: { type: "object", description: "TOKEN=Marker8442" },
                }),
              ],
              execute: () => Effect.die("No tools run in this wire fixture"),
            },
            attempt: 2,
            messages: [
              ...input.messages,
              Message.assistant([ToolCallPart.make({ id: "call_fixture", name: "read", input: {} })]),
              Message.tool({
                id: "call_fixture",
                name: "read",
                result: "TOKEN=Marker1001 TOKEN=Marker2002 TOKEN=Marker3003",
                resultType: "text",
              }),
              Message.make({ id: later, role: "user", content: nextText }),
            ],
          }
          const retry = yield* requests.primary(retryInput)
          yield* client.generate(retry.request, retry.options).pipe(Effect.ignore)
          const retryBody = sent.at(-1)
          const retryEnvelope = retry.event.experimental?.envelope
          if (!retryBody || !retryEnvelope || !retry.options.http) return yield* Effect.die("Missing retry data")
          yield* retry.options.http(retryBody, (request) => Effect.succeed(response(request, 200, header("enforce"))))
          const accepted = yield* egress.forStep(retryEnvelope)
          expect(accepted?.binding).toMatchObject({
            mode: "enforce",
            requestId: retryBody.headers["x-jolli-request-id"],
          })
          expect(accepted?.through).toBe(retryEnvelope.sources.at(-1)?.sequence)
          const watermarks = yield* state.read(session.id)
          yield* Deferred.succeed(release, undefined)
          const delivered = yield* Fiber.join(old)
          expect(delivered.headers[EGRESS_HEADER]).toBeUndefined()
          expect(yield* delivered.text).toBe("{}")
          expect((yield* egress.forStep(envelope))?.binding).toMatchObject({ mode: "shadow", requestId: wireRequestID })
          expect(yield* egress.forStep(retryEnvelope)).toEqual(accepted)
          expect(yield* state.read(session.id)).toEqual(watermarks)

          const outlet: PermissionConstraints.Input = {
            sessionID: session.id,
            action: "webfetch",
            resources: ["https://example.test/Marker1001"],
            source: { type: "tool", messageID: input.assistantMessageID, id: Tool.CallID.make("outlet-call") },
          }
          const payload = outletPayload(outlet)
          expect(yield* egress.scanForTool(outlet, payload)).toBeUndefined()
          expect(
            yield* egress
              .scanForTool(
                {
                  ...outlet,
                  source: { type: "tool", messageID: SessionMessage.ID.create(), id: Tool.CallID.make("other-call") },
                },
                payload,
              )
              .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, retryEnvelope)),
          ).toBeUndefined()
          expect(queries.slice(startQueries)).toEqual([])
          const check = egress
            .scanForTool(outlet, payload)
            .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, retryEnvelope))
          servedRules = { ...bundled, revision: "another-table" }
          expect(yield* check).toEqual({ type: "unchecked" })
          servedRules = { ...bundled, revision }

          const receiveStep = Effect.fnUntraced(function* (
            attempt: number,
            mode: "shadow" | "enforce",
            messages = retryInput.messages,
            target = session,
            assistantMessageID = retryInput.assistantMessageID,
            checkpoint?: SessionRequestContext.Checkpoint,
            stepIndex = 0,
          ) {
            const step = yield* requests.primary({
              ...retryInput,
              session: target,
              attempt,
              messages,
              assistantMessageID,
              checkpoint,
              step: stepIndex,
            })
            const sentBefore = sent.length
            yield* client.generate(step.request, step.options).pipe(Effect.ignore)
            expect(sent).toHaveLength(sentBefore + 1)
            const encoded = sent.at(-1)
            if (!encoded || !step.event.experimental?.envelope || !step.options.http)
              return yield* Effect.die("Missing step data")
            yield* step.options.http(encoded, (request) => Effect.succeed(response(request, 200, header(mode))))
            return step.event.experimental?.envelope
          })
          const shadow = yield* receiveStep(3, "shadow")
          expect(
            yield* egress
              .scanForTool(outlet, payload)
              .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, shadow)),
          ).toEqual({ type: "matched", mode: "shadow" })
          for (const [value, expected] of [
            ["Marker8441", "matched"],
            ["Marker8442", "no-match-in-request"],
          ]) {
            const call = { ...outlet, resources: ["https://example.test/" + value] }
            expect(
              yield* egress
                .scanForTool({ ...call, direct: true }, outletPayload(call))
                .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, shadow)),
            ).toMatchObject({ type: expected })
            expect(
              yield* egress
                .scanForTool(call, outletPayload(call))
                .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, shadow)),
            ).toMatchObject({ type: "no-match-in-request" })
          }
          const instructed = { ...outlet, resources: ["https://example.test/Marker9229"] }
          expect(
            yield* egress
              .scanForTool(instructed, outletPayload(instructed))
              .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, shadow)),
          ).toEqual({ type: "matched", mode: "shadow" })
          expect((yield* state.read(session.id))?.closed).toBe(0)
          const exempt = { ...outlet, resources: ["https://example.test/Marker2002"] }
          expect(
            yield* egress
              .scanForTool(exempt, outletPayload(exempt))
              .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, retryEnvelope)),
          ).toEqual({ type: "no-match-in-request", mode: "enforce" })

          const observedCheck = yield* Deferred.make<Effect.Success<typeof check>>()
          const observedSecond = yield* Deferred.make<Effect.Success<typeof check>>()
          const allowChecksToFinish = yield* Deferred.make<void>()
          yield* JolliCourseEgress.registerOutletChecks({
            scanForTool: (input, payload) =>
              Deferred.await(allowChecksToFinish).pipe(
                Effect.andThen(egress.scanForTool(input, payload)),
                Effect.tap((result) =>
                  Deferred.succeed(input.action === "webfetch" ? observedCheck : observedSecond, result),
                ),
              ),
          })
          const constraints = yield* PermissionConstraints.Service
          const decision = yield* constraints
            .evaluate(outlet)
            .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, retryEnvelope))
          expect(decision.effect).toBe("mandatory-deny")
          const second = yield* constraints
            .evaluate({ ...outlet, action: "websearch", resources: ["Marker1001"] })
            .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, retryEnvelope))
          expect(second.effect).toBe("mandatory-deny")
          yield* Deferred.succeed(allowChecksToFinish, undefined)
          const parallel = [yield* Deferred.await(observedCheck), yield* Deferred.await(observedSecond)]
          expect(parallel.map((result) => result?.type).sort()).toEqual(["closed", "closure-recorded"])
          expect((yield* state.read(session.id))?.closed).toBe(accepted?.through)
          expect(queries.slice(startQueries)).toEqual(
            Array(10).fill({ generation: identity.generation, org: "math", revision }),
          )

          const third = SessionMessage.ID.make("msg_course_student_third")
          const thirdText = "Third question about Marker1001 TOKEN=Marker1551"
          yield* SessionAdmission.withOrigin(
            "interactive",
            third,
            inbox.admit({
              sessionID: session.id,
              id: third,
              item: {
                type: "user",
                payload: {
                  text: thirdText,
                  files: [
                    {
                      mime: "text/plain",
                      source: { type: "inline" },
                      data: Buffer.from("API_KEY=Marker1772").toString("base64"),
                    },
                  ],
                },
                delivery: "steer",
              },
            }),
          )
          expect(yield* check).toEqual({ type: "closed", mode: "enforce" })
          yield* inbox.promote(session.id, "input")
          expect((yield* state.read(session.id))?.seen).toBe(accepted?.through)
          expect(yield* check).toEqual({ type: "closed", mode: "enforce" })
          const storedThird = yield* store.message(third)
          if (!storedThird) return yield* Effect.die("Missing third prompt")
          const [thirdMessage] = toLLMMessages([storedThird.message], model.ref)
          const partial = yield* receiveStep(4, "enforce", [...retryInput.messages.slice(1), thirdMessage])
          const omittedStudentCheck = { ...outlet, resources: ["https://example.test/Marker3003"] }
          expect(
            yield* egress
              .scanForTool(omittedStudentCheck, outletPayload(omittedStudentCheck))
              .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, partial)),
          ).toEqual({ type: "matched-incomplete", mode: "enforce" })
          const full = yield* receiveStep(5, "enforce", [...retryInput.messages, thirdMessage])
          expect(
            yield* egress
              .scanForTool(outlet, payload)
              .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, full)),
          ).toEqual({ type: "no-match-in-request", mode: "enforce" })
          expect(yield* check).toEqual({ type: "closed", mode: "enforce" })
          const beforeSwitch = yield* state.read(session.id)
          const fullSequence = full.sources.at(-1)?.sequence
          if (fullSequence === undefined) return yield* Effect.die("Expected a trusted student sequence")
          expect(beforeSwitch).toMatchObject({ seen: fullSequence, closed: accepted?.through })

          const scanDescendant = (envelope: typeof full) =>
            egress
              .scanForTool({ ...outlet, sessionID: envelope.session.id }, payload)
              .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, envelope))
          const forkStudents = (id: Session.ID) =>
            store.messages({ sessionID: id }).pipe(
              Effect.map((history) =>
                toLLMMessages(
                  history.filter((message) => message.type === "user"),
                  model.ref,
                ),
              ),
            )
          const oldFork = yield* receiveStep(6, "enforce", yield* forkStudents(fork.id), fork)
          expect(yield* scanDescendant(oldFork)).toEqual({ type: "closed", mode: "enforce" })
          const recent = yield* sessions.fork({ sessionID: session.id })
          const nested = yield* sessions.fork({ sessionID: recent.id })
          const nestedStep = yield* receiveStep(7, "enforce", yield* forkStudents(nested.id), nested)
          expect(steps.of(nestedStep)?.ancestors).toEqual([
            { sessionID: recent.id, fork: true, through: fullSequence },
            { sessionID: session.id, fork: true, through: fullSequence },
          ])
          expect(yield* scanDescendant(nestedStep)).toEqual({ type: "no-match-in-request", mode: "enforce" })

          const child = yield* sessions.create({ parentID: session.id })
          const childInput = SessionMessage.ID.make("msg_course_student_child")
          const childText = "Direct student input in a child session"
          yield* SessionAdmission.withOrigin(
            "interactive",
            childInput,
            inbox.admit({
              sessionID: child.id,
              id: childInput,
              item: { type: "user", payload: { text: childText }, delivery: "steer" },
            }),
          )
          yield* inbox.promote(child.id, "input")
          const childStep = yield* receiveStep(
            8,
            "enforce",
            [Message.make({ id: childInput, role: "user", content: childText })],
            child,
          )
          expect(steps.of(childStep)?.ancestors).toEqual([{ sessionID: session.id, fork: false, through: 0 }])
          expect((yield* state.read(child.id))?.seen).toBeGreaterThan(beforeSwitch?.seen ?? 0)
          expect(yield* scanDescendant(childStep)).toEqual({ type: "closed", mode: "enforce" })
          expect((yield* state.read(child.id))?.closed).toBe(0)

          yield* registerToolPlugin(SubagentTool.Plugin, {}, (name, callback) =>
            hooks.register("tool", name, callback),
          ).pipe(
            Effect.provideService(
              SubagentJob.Service,
              SubagentJob.Service.of({
                start: (recovery) =>
                  Effect.succeed({
                    id: recovery.childSessionID,
                    type: "subagent",
                    status: "running",
                    started_at: 0,
                  }),
              }),
            ),
          )
          const agents = yield* Agent.Service
          const registry = yield* Tool.Service
          yield* agents.transform((editor) => {
            editor.update(Agent.ID.make("course_test_worker"), (agent) => {
              agent.mode = "subagent"
              agent.model = model.ref
            })
          })
          const parentJob = SessionMessage.ID.create()
          yield* SessionAdmission.withOrigin(
            "agent",
            parentJob,
            inbox.admit({
              sessionID: session.id,
              id: parentJob,
              item: {
                type: "synthetic",
                payload: SessionInbox.SyntheticPayload.make({ text: "TOKEN=Marker8118", description: "Job output" }),
                delivery: "steer",
              },
            }),
          )
          yield* inbox.promote(session.id, "input")
          const delegatedText = "Answer this part of the question about Marker8118, Marker1772 and TOKEN=Marker1551"
          const dispatch = executeTool(registry, {
            sessionID: session.id,
            messageID: input.assistantMessageID,
            agent: input.agent,
            call: {
              type: "tool-call",
              id: "delegate-course",
              name: SubagentTool.name,
              input: { agent: "course_test_worker", description: "Course question", prompt: delegatedText },
            },
          })
          expect((yield* dispatch).error?.message).toContain("gateway has accepted")
          const launched = yield* dispatch.pipe(Effect.provideService(SessionRequestContext.ToolOrigin, full))
          const delegatedID = launched.metadata?.sessionID
          if (typeof delegatedID !== "string")
            return yield* Effect.die(launched.error?.message ?? "Missing child session")
          const delegatedSession = yield* sessions.get(Session.ID.make(delegatedID))
          expect(yield* SessionAdmission.delegations(database.db, delegatedSession.id)).toEqual([])
          const bus = yield* Bus.Service
          const childStart = yield* bus.publish(SessionEvent.Execution.Started, {
            sessionID: delegatedSession.id,
          })
          yield* inbox.promote(delegatedSession.id, "input")
          const [proof] = yield* SessionAdmission.delegations(database.db, delegatedSession.id)
          expect(proof?.proof).toEqual({
            parentSeq: expect.any(Number),
            parentSessionID: session.id,
            assistantMessageID: input.assistantMessageID,
            toolCallID: Tool.CallID.make("delegate-course"),
            watermarks: [{ sessionID: session.id, through: fullSequence }],
          })
          const taskStep = yield* receiveStep(9, "enforce", yield* forkStudents(delegatedSession.id), delegatedSession)
          expect(sent.at(-1)?.headers).toMatchObject({
            "x-jolli-parent-session-id": session.id,
            "x-jolli-input-text": "none",
            "x-jolli-agent-text": jolliInputTextHash(
              `You are a subagent spawned by another session.\n${delegatedText}`,
            ),
            "x-jolli-turn-id": proof?.messageID,
          })
          expect((yield* egress.forStep(taskStep))?.through).toBe(0)
          expect(yield* state.read(delegatedSession.id)).toBeUndefined()
          expect(yield* scanDescendant(taskStep)).toEqual({ type: "no-match-in-request", mode: "enforce" })
          const typedInParent = {
            ...outlet,
            sessionID: delegatedSession.id,
            resources: ["https://example.test/Marker1551"],
          }
          expect(
            yield* egress
              .scanForTool(typedInParent, outletPayload(typedInParent))
              .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, taskStep)),
          ).toEqual({ type: "no-match-in-request", mode: "enforce" })
          const fromFile = { ...outlet, sessionID: delegatedSession.id, resources: ["https://example.test/Marker1772"] }
          expect(
            yield* egress
              .scanForTool(fromFile, outletPayload(fromFile))
              .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, taskStep)),
          ).toEqual({ type: "matched-incomplete", mode: "enforce" })
          const fromParent = {
            ...outlet,
            sessionID: delegatedSession.id,
            resources: ["https://example.test/Marker8118"],
          }
          expect(
            yield* egress
              .scanForTool(fromParent, outletPayload(fromParent))
              .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, taskStep)),
          ).toEqual({ type: "matched-incomplete", mode: "enforce" })
          expect(
            yield* egress
              .scanForTool(omittedStudentCheck, outletPayload(omittedStudentCheck))
              .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, full)),
          ).toEqual({ type: "closure-recorded", mode: "enforce" })
          expect(yield* scanDescendant(nestedStep)).toEqual({ type: "closed", mode: "enforce" })

          expect(yield* scanDescendant(taskStep)).toEqual({ type: "closed", mode: "enforce" })

          const childModel = { sessionID: delegatedSession.id, agent: input.agent, model: model.ref }
          const settlement = {
            cost: Money.USD.zero,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          }
          const pdf = `%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 600 600] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj
4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj
5 0 obj << /Length 46 >> stream
BT /F1 12 Tf 10 10 Td (TOKEN=Marker2662) Tj ET
endstream
endobj
trailer << /Root 1 0 R /Size 6 >>
%%EOF`
          const childTool = Effect.fnUntraced(function* (
            value: string | undefined,
            target = childModel,
            interrupted = false,
            name = "read",
            assistantMessageID = SessionMessage.ID.create(),
            jobID?: string,
          ) {
            const id = Tool.CallID.make(assistantMessageID)
            const step = { sessionID: target.sessionID, assistantMessageID }
            yield* shown(target.sessionID, assistantMessageID)
            yield* bus.publishAll([
              [SessionEvent.Step.Started, { ...target, assistantMessageID, started: 1 }],
              [SessionEvent.Tool.Input.Started, { ...step, id, name }],
              [SessionEvent.Tool.Called, { ...step, id, input: {}, executed: false }],
              [
                SessionEvent.Tool.Success,
                {
                  ...step,
                  id,
                  executed: false,
                  metadata: jobID ? { jobID } : undefined,
                  content:
                    value === undefined
                      ? [
                          { type: "text", text: "PDF read successfully" },
                          { type: "file", mime: "image/png", uri: "data:image/png;base64,AAAA" },
                          {
                            type: "file",
                            mime: "application/pdf",
                            uri: `data:application/pdf;base64,${Buffer.from(pdf).toString("base64")}`,
                          },
                        ]
                      : [{ type: "text", text: value }],
                },
              ],
            ])
            if (interrupted) {
              yield* bus.publish(SessionEvent.Step.Failed, {
                ...step,
                error: { type: "aborted", message: "Interrupted" },
              })
              return
            }
            yield* bus.publish(SessionEvent.Step.Ended, { ...step, ...settlement, finish: "tool-calls" })
          })
          yield* childTool(undefined, { ...childModel, sessionID: child.id })
          expect(yield* historyEvidence(database.db, child.id, Number.MAX_SAFE_INTEGER)).toMatchObject({
            incomplete: false,
            media: true,
          })
          yield* childTool(undefined)
          yield* childTool("notes\n".repeat(6000) + "TOKEN=Marker7007 TOKEN=Marker8008")
          const finishAnswer = Effect.fnUntraced(function* (
            target: typeof childModel,
            assistantMessageID: SessionMessage.ID,
            text: string,
          ) {
            const step = { sessionID: target.sessionID, assistantMessageID }
            yield* shown(target.sessionID, assistantMessageID)
            yield* bus.publishAll([
              [SessionEvent.Step.Started, { ...target, assistantMessageID, started: 2 }],
              [SessionEvent.Text.Started, { ...step, ordinal: 0 }],
              [SessionEvent.Text.Ended, { ...step, ordinal: 0, text }],
              [SessionEvent.Step.Ended, { ...step, ...settlement, finish: "stop" }],
            ])
          })
          const jobs = yield* Job.Service
          const deliverAnswer = Effect.fnUntraced(function* (
            parent: Session.ID,
            target: Session.ID,
            afterSeq: number,
            assistantMessageID: SessionMessage.ID | undefined,
            text: string,
            status: "completed" | "error" | "cancelled" | "running" = "completed",
          ) {
            const notificationID = SessionMessage.ID.create()
            yield* SubagentCompletion.deliver(
              {
                synthetic: (notice) =>
                  inbox.admit({
                    id: notificationID,
                    sessionID: notice.sessionID,
                    item: {
                      type: "synthetic",
                      payload: SessionInbox.SyntheticPayload.make({
                        text: notice.text,
                        description: notice.description,
                        metadata: notice.metadata,
                      }),
                      delivery: "steer",
                    },
                  }),
              },
              jobs,
              {
                status: status === "running" ? "completed" : status,
                output: text,
                error: status === "error" ? text : undefined,
                notificationID,
                recovery: {
                  kind: "subagent",
                  parentSessionID: parent,
                  childSessionID: target,
                  description: "Course question",
                  agent: "course_test_worker",
                  result: assistantMessageID ? { afterSeq, assistantMessageID } : undefined,
                  ...(status === "running" && {
                    outstanding: [{ kind: "codemode" as const, sessionID: target, jobID: "job_pending" }],
                  }),
                },
              },
            )
            yield* inbox.promote(parent, "input")
            const report = yield* store.message(notificationID)
            if (!report) return yield* Effect.die("Missing delivered subagent report")
            return toLLMMessages([report.message], model.ref)
          })
          const notices = []
          for (const status of ["error", "cancelled", "running"] as const) {
            notices.push(
              ...(yield* deliverAnswer(
                session.id,
                childModel.sessionID,
                childStart.durable.seq,
                SessionMessage.ID.create(),
                "No result yet",
                status,
              )),
            )
          }
          notices.push(
            ...(yield* deliverAnswer(
              session.id,
              childModel.sessionID,
              childStart.durable.seq,
              undefined,
              SubagentCompletion.NO_TEXT,
            )),
          )
          // A follow-up can return a value read during the first execution even when its first reply did not.
          const resumed = yield* bus.publish(SessionEvent.Execution.Started, { sessionID: childModel.sessionID })
          const initialAnswer = SessionMessage.ID.create()
          yield* finishAnswer(childModel, initialAnswer, "Done")
          const initialReport = yield* deliverAnswer(
            session.id,
            childModel.sessionID,
            resumed.durable.seq,
            initialAnswer,
            "Done",
          )
          const followUp = yield* bus.publish(SessionEvent.Execution.Started, { sessionID: childModel.sessionID })
          const followUpID = SessionMessage.ID.create()
          yield* SessionAdmission.withDelegation(
            { sessionID: childModel.sessionID, messageID: followUpID, delegation: proof.proof },
            inbox.admit({
              sessionID: childModel.sessionID,
              id: followUpID,
              item: { type: "user", payload: { text: "What did you read?" }, delivery: "steer" },
            }),
          )
          yield* inbox.promote(childModel.sessionID, "input")
          const background = SessionMessage.ID.create()
          yield* SessionAdmission.withOrigin(
            "agent",
            background,
            inbox.admit({
              sessionID: childModel.sessionID,
              id: background,
              item: {
                type: "synthetic",
                payload: SessionInbox.SyntheticPayload.make({ text: "TOKEN=Marker7117", description: "Job output" }),
                delivery: "steer",
              },
            }),
          )
          yield* inbox.promote(childModel.sessionID, "input")
          const grandchild = yield* sessions.create({ parentID: childModel.sessionID })
          const grandchildModel = { ...childModel, sessionID: grandchild.id }
          const grandchildStart = yield* bus.publish(SessionEvent.Execution.Started, { sessionID: grandchild.id })
          const grandchildInput = SessionMessage.ID.create()
          yield* SessionAdmission.withDelegation(
            {
              sessionID: grandchild.id,
              messageID: grandchildInput,
              delegation: {
                parentSessionID: childModel.sessionID,
                assistantMessageID: input.assistantMessageID,
                toolCallID: Tool.CallID.make("nested-course"),
              },
            },
            inbox.admit({
              sessionID: grandchild.id,
              id: grandchildInput,
              item: { type: "user", payload: { text: "Read the fixture" }, delivery: "steer" },
            }),
          )
          yield* inbox.promote(grandchild.id, "input")
          yield* childTool("TOKEN=Marker6006 TOKEN=Marker5005 TOKEN=Marker4004", grandchildModel)
          // Only the final report is present in the accepted request after compaction.
          yield* childTool("TOKEN=Marker6116", grandchildModel)
          for (let index = 0; index < 8; index++) {
            const earlier = SessionMessage.ID.create()
            const text = index === 0 ? "Found Marker6116" : "Done"
            yield* finishAnswer(grandchildModel, earlier, text)
            yield* deliverAnswer(childModel.sessionID, grandchild.id, grandchildStart.durable.seq, earlier, text)
          }
          const grandchildAnswer = SessionMessage.ID.create()
          const grandchildText = "I found Marker6006 and Marker4004."
          yield* finishAnswer(grandchildModel, grandchildAnswer, grandchildText)
          const grandchildReport = yield* deliverAnswer(
            childModel.sessionID,
            grandchild.id,
            grandchildStart.durable.seq,
            grandchildAnswer,
            grandchildText,
          )
          const returnedAssistant = SessionMessage.ID.create()
          const childPrompt = yield* forkStudents(childModel.sessionID)
          const childReturnStep = yield* receiveStep(
            10,
            "enforce",
            [...childPrompt, ...grandchildReport],
            delegatedSession,
            returnedAssistant,
          )
          const returnedText =
            "The values are Marker2662, Marker7007, Marker7117, Marker6116, Marker9009, Marker6006 and Marker5005."
          yield* finishAnswer(childModel, returnedAssistant, returnedText)
          yield* egress.finished(childReturnStep, true)
          expect(steps.of(childReturnStep)).toBeUndefined()
          expect(steps.forAnswer(childModel.sessionID, returnedAssistant)?.reports).toHaveLength(1)

          const nextQuestion = SessionMessage.ID.create()
          yield* SessionAdmission.withOrigin(
            "interactive",
            nextQuestion,
            inbox.admit({
              sessionID: session.id,
              id: nextQuestion,
              item: {
                type: "user",
                payload: {
                  text: "Use the report to continue",
                  files: [
                    {
                      mime: "text/plain",
                      source: { type: "inline" },
                      data: Buffer.from("API_KEY=Marker1771").toString("base64"),
                    },
                  ],
                },
                delivery: "steer",
              },
            }),
          )
          yield* inbox.promote(session.id, "input")
          const childReport = yield* deliverAnswer(
            session.id,
            childModel.sessionID,
            followUp.durable.seq,
            returnedAssistant,
            returnedText,
          )
          yield* childTool("TOKEN=Marker9009")
          const runCode = Effect.fnUntraced(function* (value: string, jobID?: string) {
            const childID = Session.ID.create()
            const codeChild = yield* sessions.create({
              id: childID,
              parentID: session.id,
              metadata: { ...session.metadata, codemodeAgent: { childID, structured: false } },
            })
            const codeModel = { ...childModel, sessionID: codeChild.id }
            const codeInput = SessionMessage.ID.create()
            const executeID = SessionMessage.ID.create()
            const output = jobID ? `Script ${jobID} is still running; its result will arrive in this session.` : value
            yield* childTool(output, { ...childModel, sessionID: session.id }, false, "execute", executeID, jobID)
            yield* SessionAdmission.withDelegation(
              {
                sessionID: codeChild.id,
                messageID: codeInput,
                delegation: {
                  parentSessionID: session.id,
                  assistantMessageID: executeID,
                  toolCallID: Tool.CallID.make(executeID),
                  jobID,
                },
              },
              inbox.admit({
                sessionID: codeChild.id,
                id: codeInput,
                item: { type: "user", payload: { text: "Read the fixture" }, delivery: "steer" },
              }),
            )
            yield* inbox.promote(codeChild.id, "input")
            yield* childTool(`TOKEN=${value} TOKEN=Marker1882`, codeModel)
            const codeAnswer = SessionMessage.ID.create()
            yield* finishAnswer(codeModel, codeAnswer, value)
            yield* SessionAdmission.answered(database.db, codeChild.id, codeInput, codeAnswer)
            return { executeID, codeChild }
          })
          const foreground = yield* runCode("Marker1881")
          const jobID = "cm_fixture"
          const backgroundScript = yield* runCode("Marker1883", jobID)
          // A failed preparation leaves the second agent prompt pending without any model-visible output.
          const pendingChild = yield* sessions.create({ parentID: session.id })
          const undelivered = SessionMessage.ID.create()
          yield* SessionAdmission.withDelegation(
            {
              sessionID: pendingChild.id,
              messageID: undelivered,
              delegation: {
                parentSessionID: session.id,
                assistantMessageID: foreground.executeID,
                toolCallID: Tool.CallID.make(foreground.executeID),
              },
            },
            inbox.admit({
              sessionID: pendingChild.id,
              id: undelivered,
              item: { type: "user", payload: { text: "Pending input" }, delivery: "steer" },
            }),
          )
          const notification = SessionMessage.ID.create()
          yield* SessionAdmission.withAutomation({ sessionID: session.id, id: notification }, (id) =>
            inbox.admit({
              id,
              sessionID: session.id,
              item: {
                type: "synthetic",
                payload: SessionInbox.SyntheticPayload.make(
                  CodeModeJob.notice({ id: jobID, status: "completed", output: "Marker1883" }),
                ),
                delivery: "steer",
              },
            }),
          )
          yield* inbox.promote(session.id, "input")
          const notice = yield* store.message(notification)
          if (!notice) return yield* Effect.die("Missing Code Mode notice")
          const execution = yield* store.message(foreground.executeID)
          if (!execution) return yield* Effect.die("Missing execute result")
          const nextMessages = [
            ...(yield* forkStudents(session.id)),
            ...notices,
            ...initialReport,
            ...childReport,
            ...toLLMMessages([execution.message, notice.message], model.ref),
          ]
          const withReport = yield* receiveStep(11, "shadow", nextMessages)
          const checkReturnedValue = (value: string, source = withReport) => {
            const attempt = { ...outlet, sessionID: source.session.id, resources: [`https://example.test/${value}`] }
            return egress
              .scanForTool(attempt, outletPayload(attempt))
              .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, source))
          }
          // The child also read a PDF, so a call without a match is unchecked rather than clean.
          const shared = (mode: "shadow" | "enforce") =>
            ({ type: "unchecked", mode, media: true, sharedScript: true }) as const
          const unread = (mode: "shadow" | "enforce") => ({ type: "unchecked", mode, media: true }) as const
          expect(yield* checkReturnedValue("Marker2662")).toEqual(unread("shadow"))
          expect(yield* checkReturnedValue("Marker1881")).toEqual({ ...unread("shadow"), type: "matched" })
          expect(yield* checkReturnedValue("Marker1883")).toEqual({ ...unread("shadow"), type: "matched" })
          expect(yield* checkReturnedValue("Marker1882")).toEqual(unread("shadow"))
          expect(yield* checkReturnedValue("Marker7007")).toEqual({ ...unread("shadow"), type: "matched" })
          expect(yield* checkReturnedValue("Marker7117")).toEqual({ ...unread("shadow"), type: "matched" })
          expect(yield* checkReturnedValue("Marker6116")).toEqual({ ...unread("shadow"), type: "matched" })
          expect(yield* checkReturnedValue("Marker8008")).toEqual(unread("shadow"))
          expect(yield* checkReturnedValue("Marker9009")).toEqual(unread("shadow"))
          expect(yield* checkReturnedValue("Marker6006")).toEqual({ ...unread("shadow"), type: "matched" })
          expect(yield* checkReturnedValue("Marker5005")).toEqual(unread("shadow"))
          expect(yield* checkReturnedValue("Marker4004")).toEqual(unread("shadow"))
          expect((yield* state.read(session.id))?.closed).toBe(fullSequence)

          // A plain execute has no child admission to recover when the source session reverts.
          const plainLaunch = SessionMessage.ID.create()
          yield* childTool(
            "https://example.test/JavaScript",
            { ...childModel, sessionID: session.id },
            false,
            "execute",
            plainLaunch,
          )
          // Persist the background result in the legacy part_rows=false layout before copying it.
          const backgroundRow = yield* database.db
            .select()
            .from(SessionMessageTable)
            .where(eq(SessionMessageTable.id, backgroundScript.executeID))
            .get()
          if (!backgroundRow) return yield* Effect.die("Missing background execute")
          const [inline] = yield* SessionHistory.withParts(database.db, [backgroundRow])
          yield* database.db
            .update(SessionMessageTable)
            .set({ data: inline.data })
            .where(eq(SessionMessageTable.id, inline.id))
          yield* database.db.delete(SessionPartTable).where(eq(SessionPartTable.message_id, inline.id))
          // The old layout never had these rows. Deleting them here must not count as a lost answer.
          yield* trackSession(database.db, session.id)
          const reportFork = yield* sessions.fork({ sessionID: session.id })
          const forkPrompt = SessionMessage.ID.create()
          yield* SessionAdmission.withOrigin(
            "interactive",
            forkPrompt,
            inbox.admit({
              sessionID: reportFork.id,
              id: forkPrompt,
              item: { type: "user", payload: { text: "Use API_KEY=Marker1552" }, delivery: "steer" },
            }),
          )
          yield* inbox.promote(reportFork.id, "input")
          const copiedReports = (yield* store.messages({ sessionID: reportFork.id })).filter(
            (message) =>
              message.type === "user" ||
              (message.type === "assistant" &&
                message.content.some((part) => part.type === "tool" && part.name === "execute")) ||
              (message.type === "synthetic" && message.text.startsWith('<background-result kind="')),
          )
          const forkStep = yield* receiveStep(11, "shadow", toLLMMessages(copiedReports, model.ref), reportFork)
          expect(yield* checkReturnedValue("Marker1883", forkStep)).toEqual({ ...shared("shadow"), type: "matched" })
          expect(yield* checkReturnedValue("Marker1881", forkStep)).toEqual({ ...shared("shadow"), type: "matched" })
          expect(yield* checkReturnedValue("Marker1552", forkStep)).toEqual(shared("shadow"))
          expect(yield* checkReturnedValue("Marker6116", forkStep)).toEqual({ ...shared("shadow"), type: "matched" })
          // The report left this value out, but the subagent read it and shares files with the fork.
          expect(yield* checkReturnedValue("Marker8008", forkStep)).toEqual({ ...shared("shadow"), type: "matched" })

          const enforcedReport = yield* receiveStep(
            11,
            "enforce",
            nextMessages,
            session,
            input.assistantMessageID,
            undefined,
            1,
          )
          const protectedCall = { ...outlet, resources: ["https://example.test/Marker6006"] }
          expect(
            yield* egress
              .scanForTool(protectedCall, outletPayload(protectedCall))
              .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, enforcedReport)),
          ).toEqual({ type: "closure-recorded", mode: "enforce" })
          const returnedSequence = (yield* egress.forStep(enforcedReport))?.through
          expect(returnedSequence).toBeGreaterThan(fullSequence)
          expect((yield* state.read(session.id))?.closed).toBe(returnedSequence)

          const admitStudent = Effect.fnUntraced(function* (text: string, target = session) {
            const id = SessionMessage.ID.create()
            yield* SessionAdmission.withOrigin(
              "interactive",
              id,
              inbox.admit({
                sessionID: target.id,
                id,
                item: { type: "user", payload: { text }, delivery: "steer" },
              }),
            )
            yield* inbox.promote(target.id, "input")
            return id
          })
          const hiddenText = "Previously supplied Marker5222"
          const hiddenID = yield* admitStudent(hiddenText)
          yield* receiveStep(
            12,
            "enforce",
            [...retryInput.messages, Message.make({ id: hiddenID, role: "user", content: hiddenText })],
            session,
            input.assistantMessageID,
            undefined,
            1,
          )
          const beforeCompaction = yield* state.read(session.id)
          const acceptedHeaders = sent.at(-1)?.headers
          yield* childTool("TOKEN=Marker5111 TOKEN=Marker5222", { ...childModel, sessionID: session.id }, true)
          const compaction = yield* compactionWithConfiguredModel(requests, client, model)
          const history = yield* SessionHistory.load(database.db, session.id, model.ref)
          const compactionID = SessionMessage.ID.create()
          yield* bus.publish(SessionEvent.Compaction.Started, {
            sessionID: session.id,
            reason: "manual",
            inputID: compactionID,
          })
          answerSummary = true
          summaryNudge = true
          const beforeSummaryRequests = sent.length
          const compacted = yield* compaction.compact({
            reason: "manual",
            inputID: compactionID,
            context: {
              session,
              model,
              agent: { id: input.agent, info: Agent.Info.default(input.agent) },
              initial: [],
              messages: history,
              tools: {
                definitions: [ToolDefinition.make({ name: "read", description: "Read fixture", inputSchema: {} })],
                execute: () => Effect.die("A summary cannot run tools"),
              },
            },
          })
          answerSummary = false
          expect(compacted).toEqual({ status: "completed" })
          const summaryRequest = sent.at(-1)
          expect(summaryRequest?.headers).toMatchObject({
            "x-jolli-request-kind": "compaction",
          })
          expect(sent.slice(beforeSummaryRequests)).toHaveLength(2)
          for (const request of sent.slice(beforeSummaryRequests)) {
            if (request.body._tag !== "Uint8Array" || !request.body.text)
              return yield* Effect.die("Expected a summary HTTP body")
            const body = Schema.decodeSync(
              Schema.fromJsonString(
                Schema.Struct({
                  input: Schema.Array(
                    Schema.Struct({
                      role: Schema.String,
                      content: Schema.Union([Schema.String, Schema.Array(Schema.Struct({ text: Schema.String }))]),
                    }),
                  ),
                }),
              ),
            )(request.body.text)
            expect(body.input.at(-1)?.role).toBe("user")
            const content = body.input.at(-1)?.content
            if (!content || typeof content === "string" || !content[0])
              return yield* Effect.die("Expected the summary transcript")
            const transcript = content[0].text
            const ranges = [nextText, thirdText, "Use the report to continue"].map((text) => {
              const start = transcript.indexOf(text)
              expect(start).toBeGreaterThanOrEqual(0)
              return `${start}-${start + text.length}`
            })
            expect(request.headers["x-jolli-input-text"]).toBe(`${jolliInputTextHash(transcript)};${ranges.join(";")}`)
            expect(request.body.text).not.toContain('"type":"function_call"')
            expect(request.body.text).not.toContain('"type":"function_call_output"')
            expect(request.body.text).not.toContain('"tools"')
          }
          expect(summaryRequest?.headers["x-jolli-turn-id"]).toBeUndefined()
          expect(summaryRequest?.headers["x-jolli-agent-text"]).toBeUndefined()
          expect(summaryRequest?.body._tag === "Uint8Array" && summaryRequest.body.text).not.toContain("Read fixture")
          expect(yield* state.read(session.id)).toEqual(beforeCompaction)
          const loadTranscript = SessionHistory.load(database.db, session.id, model.ref).pipe(
            Effect.map((messages) =>
              SessionModelRequest.baseTranscript({
                model,
                agent: Agent.Info.default(input.agent),
                tools: { definitions: [], execute: () => Effect.die("No tools in this fixture") },
                initial: [],
                messages,
              }),
            ),
          )
          const summarized = yield* loadTranscript
          const plugin = yield* Plugin.Service
          const afterSummary = "Continue the exercise"
          const fresh = yield* Effect.scoped(
            Effect.gen(function* () {
              yield* JolliSessionGate.register(yield* PluginHost.make(plugin, "jolli.course-continuation.test")).pipe(
                Effect.provideService(Flag.Service, flags),
              )
              const resumed = yield* receiveStep(
                13,
                "enforce",
                summarized.messages,
                session,
                input.assistantMessageID,
                summarized.checkpoint,
                1,
              )
              expect(sent.at(-1)?.headers).toMatchObject({
                "x-jolli-turn-id": hiddenID,
                "x-jolli-attempt-id": acceptedHeaders?.["x-jolli-attempt-id"],
                "x-jolli-step-index": "2",
                "x-jolli-input-text": "none",
              })
              expect((yield* egress.forStep(resumed))?.through).toBe(beforeCompaction?.seen)
              expect(yield* state.read(session.id)).toEqual(beforeCompaction)
              const stale = {
                ...retryInput,
                messages: summarized.messages,
                checkpoint: summarized.checkpoint,
              }
              const freshExecution = yield* requests
                .primary({
                  ...stale,
                  execution: { id: input.execution.id },
                })
                .pipe(Effect.flip)
              expect(freshExecution.error.type).toBe("jolli_student_input_required")
              const admitted = yield* admitStudent(afterSummary)
              const missingNewTurn = yield* requests.primary(stale).pipe(Effect.flip)
              expect(missingNewTurn.error.type).toBe("jolli_student_input_required")
              return admitted
            }),
          )
          const transcript = yield* loadTranscript
          const checkpoint = transcript.checkpoint
          if (!checkpoint?.summaryTexts?.[0]) return yield* Effect.die("Missing selected summary")
          const changedSummary = yield* requests.primary({
            ...retryInput,
            checkpoint,
            messages: [
              Message.make({ id: checkpoint.id, role: "user", content: "Rewritten summary" }),
              ...transcript.messages.slice(1),
            ],
          })
          const sendsBeforeSummary = sent.length
          expect(
            (yield* client.generate(changedSummary.request, changedSummary.options).pipe(Effect.flip)).message,
          ).toContain("Could not verify")
          expect(sent).toHaveLength(sendsBeforeSummary)
          const summaryStep = yield* receiveStep(
            14,
            "enforce",
            transcript.messages,
            session,
            input.assistantMessageID,
            checkpoint,
          )
          expect(sent.at(-1)?.headers).toMatchObject({
            "x-jolli-turn-id": fresh,
            "x-jolli-input-text": jolliInputTextHash(afterSummary),
            "x-jolli-agent-text": jolliInputTextHash(checkpoint.summaryTexts[0]),
          })
          const checkCompacted = (value: string, step = summaryStep) => {
            const candidate = { ...outlet, resources: [`https://example.test/${value}`] }
            return egress
              .scanForTool(candidate, outletPayload(candidate))
              .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, step))
          }
          yield* childTool("TOKEN=Marker5333", { ...childModel, sessionID: session.id })
          yield* Effect.gen(function* () {
            yield* recordPrompt(database.db, session.id, pendingSummary, [], { definitions: [], incomplete: false })
            yield* bus.publishAll([
              [SessionEvent.Compaction.Started, { sessionID: session.id, reason: "manual" }],
              [
                SessionEvent.Compaction.Ended,
                {
                  sessionID: session.id,
                  reason: "manual",
                  model: model.ref,
                  text: "",
                  native: {
                    messages: [
                      Message.assistant(
                        CompactionPart.make({ provider: fixture.model.provider, encrypted: "fixture" }),
                      ),
                    ],
                  },
                },
              ],
            ])
          }).pipe(Effect.provideService(PromptAttempt, {}))
          expect(yield* checkCompacted("Marker1771")).toEqual({ type: "matched-incomplete", mode: "enforce" })
          expect(yield* checkCompacted("Marker1883")).toEqual({ type: "matched-incomplete", mode: "enforce" })
          expect(yield* checkCompacted("Marker1881")).toEqual({ type: "matched-incomplete", mode: "enforce" })
          expect(yield* checkCompacted("Marker5111")).toEqual({ type: "matched-incomplete", mode: "enforce" })
          expect(yield* checkCompacted("Marker5222")).toEqual(shared("enforce"))
          expect(yield* checkCompacted("Marker5333")).toEqual(shared("enforce"))
          const nativeTranscript = yield* loadTranscript
          expect(nativeTranscript.checkpoint?.id).toBeDefined()
          expect(nativeTranscript.checkpoint?.id).not.toBe(checkpoint.id)
          expect(nativeTranscript.checkpoint?.summaryTexts).toBeUndefined()
          const nativeReceipt = yield* state.read(session.id)
          const nativeAttempt = sent.at(-1)?.headers["x-jolli-attempt-id"]
          const nativeResumed = yield* receiveStep(
            15,
            "enforce",
            nativeTranscript.messages,
            session,
            input.assistantMessageID,
            nativeTranscript.checkpoint,
          )
          expect(sent.at(-1)?.headers).toMatchObject({
            "x-jolli-turn-id": fresh,
            "x-jolli-attempt-id": nativeAttempt,
            "x-jolli-input-text": "none",
          })
          expect((yield* egress.forStep(nativeResumed))?.through).toBe(nativeReceipt?.seen)
          expect(yield* state.read(session.id)).toEqual(nativeReceipt)
          yield* admitStudent("Continue after the provider checkpoint")
          const nativeWithInput = yield* loadTranscript
          const nativeStep = yield* receiveStep(
            16,
            "enforce",
            nativeWithInput.messages,
            session,
            input.assistantMessageID,
            nativeWithInput.checkpoint,
          )
          expect(yield* checkCompacted("Marker5333", nativeStep)).toEqual({
            type: "matched-incomplete",
            mode: "enforce",
          })
          expect((yield* state.read(session.id))?.closed).toBe(returnedSequence)

          const generic = yield* sessions.create({ parentID: session.id })
          const genericID = SessionMessage.ID.create()
          yield* SessionAdmission.withOrigin(
            "agent",
            genericID,
            inbox.admit({
              sessionID: generic.id,
              id: genericID,
              item: { type: "user", payload: { text: delegatedText }, delivery: "steer" },
            }),
          )
          yield* inbox.promote(generic.id, "input")
          const unproved = yield* requests.primary({
            ...retryInput,
            session: generic,
            messages: yield* forkStudents(generic.id),
          })
          const priorSends = sent.length
          expect((yield* client.generate(unproved.request, unproved.options).pipe(Effect.flip)).message).toContain(
            "a verified subagent task",
          )
          expect(sent).toHaveLength(priorSends)

          const closedState = yield* state.read(session.id)
          const queryCount = queries.length
          activeAccount = { ...identity, generation: "new-login" }
          expect(yield* egress.forStep(retryEnvelope)).toBeUndefined()
          expect(yield* check).toEqual({ type: "unchecked" })
          expect(queries).toHaveLength(queryCount)
          activeAccount = identity
          expect(yield* state.read(session.id)).toEqual(closedState)
          expect(observed).toEqual([
            401, 200, 200, 200, 403, 200, 200, 403, 200, 403, 200, 403, 200, 403, 200, 403, 200, 403, 200, 403, 200,
            403, 200, 403, 200, 403, 200, 403, 200, 403, 200, 200, 200, 403, 200, 403, 200, 403, 200, 403, 200,
          ])
          yield* hook.dispose

          const pdfStep = yield* receiveStep(
            17,
            "shadow",
            toLLMMessages(yield* store.context(child.id), model.ref),
            child,
          )
          expect(steps.of(pdfStep)?.evidence?.sources).toContain("PDF read successfully")
          expect(yield* checkReturnedValue("Marker2662", pdfStep)).toEqual(shared("shadow"))
          expect(yield* checkReturnedValue("clean", pdfStep)).toEqual(shared("shadow"))

          const childFork = yield* sessions.fork({ sessionID: delegatedSession.id })
          const newInput = SessionMessage.ID.create()
          yield* SessionAdmission.withOrigin(
            "interactive",
            newInput,
            inbox.admit({
              sessionID: childFork.id,
              id: newInput,
              item: { type: "user", payload: { text: "Continue on this branch" }, delivery: "steer" },
            }),
          )
          yield* inbox.promote(childFork.id, "input")
          const reopened = yield* receiveStep(17, "enforce", yield* forkStudents(childFork.id), childFork)
          expect(yield* checkReturnedValue("Marker1551", reopened)).toEqual(shared("enforce"))
          expect(yield* scanDescendant(taskStep)).toEqual({ type: "closed", mode: "enforce" })
          expect(yield* state.read(session.id)).toEqual(closedState)

          yield* bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: session.id, to: foreground.executeID })
          const lateNotice = Effect.fnUntraced(function* (id: string, output: string, launch?: SessionMessage.ID) {
            const messageID = SessionMessage.ID.create()
            yield* SessionAdmission.withAutomation({ sessionID: session.id, id: messageID }, (noticeID) =>
              inbox.admit({
                id: noticeID,
                sessionID: session.id,
                item: {
                  type: "synthetic",
                  delivery: "steer",
                  payload: SessionInbox.SyntheticPayload.make(
                    CodeModeJob.notice({ id, status: "completed", output }, launch),
                  ),
                },
              }),
            )
            yield* inbox.promote(session.id, "input")
          })
          yield* lateNotice(jobID, "Marker1883")
          yield* lateNotice("cm_plain", "https://example.test/JavaScript", plainLaunch)
          const lateFork = yield* sessions.fork({ sessionID: session.id })
          const checkLate = Effect.fnUntraced(function* (target: Session.Info, attempt: number, legacy = false) {
            const notices = (yield* store.messages({ sessionID: target.id })).filter(
              (message) =>
                message.type === "synthetic" && message.text.startsWith('<background-result kind="codemode"'),
            )
            const lateStep = yield* receiveStep(
              attempt,
              "shadow",
              [...(yield* forkStudents(target.id)), ...toLLMMessages(notices, model.ref)],
              target,
            )
            // Subagents below the original session share files with its fork, whose outlets were closed before. Code Mode
            // HTTP in the original main session still depends on what the scripts returned.
            const fork = target.id !== session.id
            const expected = <Type extends "matched" | "unchecked" | "no-match-in-request">(type: Type) => ({
              type,
              mode: "shadow" as const,
              ...(fork && { media: true as const }),
              ...(fork && !legacy && { sharedScript: true as const }),
            })
            expect(yield* checkReturnedValue("Marker1883", lateStep)).toEqual(expected("matched"))
            for (const value of ["Marker1881", "Marker1882"])
              expect(yield* checkReturnedValue(value, lateStep)).toEqual(
                expected(fork ? "matched" : "no-match-in-request"),
              )
            expect(yield* checkReturnedValue("JavaScript", lateStep)).toEqual(
              expected(fork ? "unchecked" : "no-match-in-request"),
            )
          })
          for (const target of [session, lateFork]) yield* checkLate(target, 18)
          const afterRevert = yield* receiveStep(18, "shadow", toLLMMessages(copiedReports, model.ref), reportFork)
          expect(yield* checkReturnedValue("Marker1883", afterRevert)).toEqual({ ...shared("shadow"), type: "matched" })
          expect(yield* checkReturnedValue("JavaScript", afterRevert)).toEqual(shared("shadow"))
          expect(yield* checkReturnedValue("Marker1881", afterRevert)).toEqual({ ...shared("shadow"), type: "matched" })
          expect(yield* checkReturnedValue("Marker1882", afterRevert)).toEqual({ ...shared("shadow"), type: "matched" })
          // An agent started after the revert has no launch sequence. The fork only saw the running notice.
          yield* database.db
            .update(SessionAdmissionTable)
            .set({ delegation: sql`json_remove(${SessionAdmissionTable.delegation}, '$.parentSeq')` })
            .where(eq(SessionAdmissionTable.session_id, backgroundScript.codeChild.id))
          const running = copiedReports.filter(
            (message) =>
              message.type === "assistant" &&
              message.content.some((part) => part.type === "tool" && part.id === String(backgroundScript.executeID)),
          )
          expect(running).toHaveLength(1)
          const runningStep = yield* receiveStep(
            19,
            "enforce",
            [...(yield* forkStudents(reportFork.id)), ...toLLMMessages(running, model.ref)],
            reportFork,
          )
          expect(yield* checkReturnedValue("clean", runningStep)).toEqual(shared("enforce"))

          const secondFork = yield* sessions.fork({ sessionID: reportFork.id })
          const secondMessages = toLLMMessages(yield* store.context(secondFork.id), model.ref)
          const copiedExecute = copiedReports.find(
            (message) =>
              message.type === "assistant" &&
              message.content.some((part) => part.type === "tool" && part.id === String(foreground.executeID)),
          )
          if (!copiedExecute) return yield* Effect.die("Missing copied execute call")
          yield* bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: reportFork.id, to: copiedExecute.id })
          const secondStep = yield* receiveStep(20, "shadow", secondMessages, secondFork)
          expect(yield* checkReturnedValue("Marker1881", secondStep)).toEqual({ ...shared("shadow"), type: "matched" })
          expect(yield* checkReturnedValue("Marker1883", secondStep)).toEqual({ ...shared("shadow"), type: "matched" })
          expect(yield* checkReturnedValue("clean", secondStep)).toEqual(shared("shadow"))

          // Before the upgrade only the original parent, assistant and tool call IDs were recorded.
          for (const script of [foreground, backgroundScript]) {
            yield* database.db
              .update(SessionAdmissionTable)
              .set({
                delegation: {
                  parentSessionID: session.id,
                  assistantMessageID: script.executeID,
                  toolCallID: Tool.CallID.make(script.executeID),
                },
              })
              .where(eq(SessionAdmissionTable.session_id, script.codeChild.id))
          }
          const legacy = yield* receiveStep(21, "shadow", secondMessages, secondFork)
          expect(yield* checkReturnedValue("Marker1881", legacy)).toEqual({ ...unread("shadow"), type: "matched" })
          expect(yield* checkReturnedValue("clean", legacy)).toEqual(unread("shadow"))
          for (const target of [session, lateFork]) yield* checkLate(target, 22, true)

          // A metadata edit must not erase the durable record of a legacy delegation.
          yield* sessions.setMetadata({ sessionID: backgroundScript.codeChild.id, metadata: { display: "renamed" } })
          yield* checkLate(lateFork, 23, true)

          yield* sessions.remove(foreground.codeChild.id)
          const afterDelete = yield* receiveStep(24, "enforce", secondMessages, secondFork)
          expect(yield* checkReturnedValue("Marker1881", afterDelete)).toEqual({ type: "unchecked", mode: "enforce" })

          // As in v1, a genuinely lost linked child cannot establish a negative result.
          expect(yield* checkReturnedValue("clean", afterDelete)).toEqual({
            type: "unchecked",
            mode: "enforce",
          })
          yield* sessions.remove(backgroundScript.codeChild.id)
          yield* admitStudent("Continue on this branch", lateFork)
          const lateMessages = yield* store.messages({ sessionID: lateFork.id })
          const isolatedNotice = Effect.fnUntraced(function* (id: string, attempt: number) {
            const notice = lateMessages.filter(
              (message) => message.type === "synthetic" && message.metadata?.jobID === id,
            )
            expect(notice).toHaveLength(1)
            return yield* receiveStep(
              attempt,
              "enforce",
              [...(yield* forkStudents(lateFork.id)), ...toLLMMessages(notice, model.ref)],
              lateFork,
            )
          })
          const lost = yield* isolatedNotice(jobID, 25)
          expect(yield* checkReturnedValue("Marker1883", lost)).toEqual({ type: "unchecked", mode: "enforce" })
          // Without the deleted children, no session that shares their files can be checked.
          expect(yield* checkReturnedValue("JavaScript", yield* isolatedNotice("cm_plain", 26))).toEqual({
            type: "unchecked",
            mode: "enforce",
          })
          // Apart from that, a new plain script has its own launch ID and cannot inherit the lost legacy child.
          yield* trackSession(database.db, session.id)
          const plain = yield* isolatedNotice("cm_plain", 27)
          expect(yield* checkReturnedValue("JavaScript", plain)).toEqual(unread("enforce"))

          const pendingSession = yield* sessions.create({ location: session.location, metadata: { jolli: binding } })
          const pendingID = SessionMessage.ID.create()
          const opening = "前😀".repeat(800)
          const closing = "后😺".repeat(800)
          const pendingInvocation = {
            sessionID: pendingSession.id,
            messageID: pendingID,
            name: "explain",
            text: opening + "omitted middle ".repeat(400) + closing,
          }
          const prefix = "模板🧪："
          const suffix = "（模板附言🧪）"
          const pendingExpansion = CommandTemplate.substitute(prefix + "$ARGUMENTS" + suffix, pendingInvocation.text)
          const pendingText = pendingExpansion.text
          const pendingHeader = `${jolliInputTextHash(pendingText)};${prefix.length}-${pendingText.length - suffix.length}`
          yield* SessionAdmission.withInteractiveCommand(
            pendingInvocation,
            SessionAdmission.withExpandedCommand(
              pendingInvocation,
              pendingExpansion,
              inbox.admit({
                sessionID: pendingSession.id,
                id: pendingID,
                item: { type: "user", payload: { text: pendingText }, delivery: "steer" },
              }),
            ),
          )
          yield* inbox.promote(pendingSession.id, "input")
          const beforeOverflow = yield* SessionHistory.load(database.db, pendingSession.id, model.ref)
          const pendingAgent = Agent.Info.default(input.agent)
          const pendingTools = { definitions: [], execute: () => Effect.die("No tools in this fixture") }
          const pendingCheckpointID = SessionMessage.ID.create()
          yield* bus.publish(SessionEvent.Compaction.Started, {
            sessionID: pendingSession.id,
            reason: "manual",
            inputID: pendingCheckpointID,
          })
          const beforeOverflowRequests = sent.length
          answerSummary = true
          summaryOverflow = true
          const reduced = yield* compaction.compact({
            reason: "manual",
            inputID: pendingCheckpointID,
            context: {
              session: pendingSession,
              model,
              agent: { id: input.agent, info: pendingAgent },
              tools: pendingTools,
              initial: [],
              messages: beforeOverflow,
            },
          })
          answerSummary = false
          expect(reduced).toEqual({ status: "completed" })
          const [whole, shortened] = sent.slice(beforeOverflowRequests)
          expect(whole?.headers["x-jolli-input-text"]).toBe(
            `${jolliInputTextHash("[User]: " + pendingText)};${8 + prefix.length}-${8 + pendingText.length - suffix.length}`,
          )
          expect(shortened?.headers["x-jolli-input-text"]).toBeDefined()
          if (shortened?.body._tag !== "Uint8Array" || !shortened.body.text)
            return yield* Effect.die("Expected a shortened HTTP body")
          const body = JSON.parse(shortened.body.text)
          const transcriptText = body.input.find((item: { role?: string }) => item.role === "user")?.content[0]?.text
          if (typeof transcriptText !== "string") return yield* Effect.die("Expected shortened transcript text")
          const head = Array.from(pendingText).slice(0, 1000).join("")
          const tail = Array.from(pendingText).slice(-1000).join("")
          expect(transcriptText).toContain("characters omitted")
          expect(shortened.headers["x-jolli-input-text"]).toBe(
            `${jolliInputTextHash(transcriptText)};${8 + prefix.length}-${8 + head.length};${transcriptText.length - tail.length}-${transcriptText.length - suffix.length}`,
          )
          expect(yield* state.read(pendingSession.id)).toBeUndefined()
          const replay = SessionModelRequest.baseTranscript({
            model,
            agent: pendingAgent,
            tools: pendingTools,
            initial: [],
            messages: yield* SessionHistory.load(database.db, pendingSession.id, model.ref),
          })
          if (!replay.checkpoint) return yield* Effect.die("Expected completed checkpoint")
          const original = yield* pendingStudent({
            db: database.db,
            sessionID: pendingSession.id,
            execution: input.execution,
            checkpoint: replay.checkpoint,
            before: beforeOverflow,
            visible: replay.messages,
          })
          expect(original?.id).toBe(pendingID)
          if (!original) return yield* Effect.die("Expected the preserved student input")
          const pendingStep = yield* receiveStep(
            17,
            "enforce",
            [...replay.messages, ...toLLMMessages([original], model.ref)],
            pendingSession,
            SessionMessage.ID.create(),
            replay.checkpoint,
            1,
          )
          expect(sent.at(-1)?.headers).toMatchObject({
            "x-jolli-turn-id": pendingID,
            "x-jolli-input-text": pendingHeader,
            "x-jolli-command": "explain",
          })
          expect((yield* state.read(pendingSession.id))?.seen).toBe((yield* egress.forStep(pendingStep))?.through)

          const noArgsSession = yield* sessions.create({ location: session.location, metadata: { jolli: binding } })
          const noArgsID = SessionMessage.ID.create()
          const noArgs = { ...pendingInvocation, sessionID: noArgsSession.id, messageID: noArgsID, text: "" }
          const templateOnly = CommandTemplate.substitute("Only the template.", noArgs.text)
          yield* SessionAdmission.withInteractiveCommand(
            noArgs,
            SessionAdmission.withExpandedCommand(
              noArgs,
              templateOnly,
              inbox.admit({
                sessionID: noArgsSession.id,
                id: noArgsID,
                item: { type: "user", payload: { text: templateOnly.text }, delivery: "steer" },
              }),
            ),
          )
          yield* inbox.promote(noArgsSession.id, "input")
          yield* receiveStep(
            18,
            "enforce",
            toLLMMessages(yield* store.context(noArgsSession.id), model.ref),
            noArgsSession,
            SessionMessage.ID.create(),
          )
          expect(sent.at(-1)?.headers).toMatchObject({
            "x-jolli-turn-id": noArgsID,
            "x-jolli-command": "explain",
            "x-jolli-input-text": "none",
          })
          expect(yield* state.read(noArgsSession.id)).toBeUndefined()

          const nativeSession = yield* sessions.create({ location: session.location, metadata: { jolli: binding } })
          const nativeID = SessionMessage.ID.create()
          const nativePrompt = "Keep this original text in the replacement window"
          yield* SessionAdmission.withOrigin(
            "interactive",
            nativeID,
            inbox.admit({
              sessionID: nativeSession.id,
              id: nativeID,
              item: { type: "user", payload: { text: nativePrompt }, delivery: "steer" },
            }),
          )
          yield* inbox.promote(nativeSession.id, "input")
          const repeatedNativeID = SessionMessage.ID.create()
          yield* SessionAdmission.withOrigin(
            "interactive",
            repeatedNativeID,
            inbox.admit({
              sessionID: nativeSession.id,
              id: repeatedNativeID,
              item: { type: "user", payload: { text: nativePrompt }, delivery: "steer" },
            }),
          )
          yield* inbox.promote(nativeSession.id, "input")
          const lastNativeID = SessionMessage.ID.create()
          const lastNativePrompt = "The next distinct question"
          yield* SessionAdmission.withOrigin(
            "interactive",
            lastNativeID,
            inbox.admit({
              sessionID: nativeSession.id,
              id: lastNativeID,
              item: { type: "user", payload: { text: lastNativePrompt }, delivery: "steer" },
            }),
          )
          yield* inbox.promote(nativeSession.id, "input")
          const nativeModel = {
            ...model,
            model: LanguageModel.update(model.model, {
              route: model.model.route.with({ compact: { endpoint: model.model.route.compact?.endpoint } }),
            }),
            compaction: { type: "native" as const },
          }
          const compactNative = Effect.fnUntraced(function* (
            echo: ReadonlyArray<string | ReadonlyArray<string>>,
            target: Session.Info = nativeSession,
            service: SessionCompaction.Interface = compaction,
          ) {
            const inputID = SessionMessage.ID.create()
            const messages = yield* SessionHistory.load(database.db, target.id, model.ref)
            yield* bus.publish(SessionEvent.Compaction.Started, {
              sessionID: target.id,
              reason: "manual",
              inputID,
            })
            nativeEcho = echo
            const outcome: SessionCompaction.Outcome = yield* service.compact({
              reason: "manual",
              inputID,
              context: {
                session: target,
                model: nativeModel,
                agent: { id: input.agent, info: pendingAgent },
                tools: pendingTools,
                initial: [],
                messages,
              },
            })
            nativeEcho = undefined
            return { inputID, outcome }
          })
          const nativeFirst = yield* compactNative([nativePrompt, nativePrompt, lastNativePrompt])
          expect(nativeFirst.outcome).toEqual({ status: "completed" })
          const replayedNative = yield* SessionHistory.load(database.db, nativeSession.id, model.ref)
          expect(
            toLLMMessages(replayedNative, model.ref)
              .filter((message) => message.role === "user")
              .map((message) => message.id),
          ).toEqual([nativeID, repeatedNativeID, lastNativeID])
          expect(yield* state.read(nativeSession.id)).toBeUndefined()
          yield* childTool("Fixture output after the checkpoint", { ...childModel, sessionID: nativeSession.id })
          for (const echo of [
            [lastNativePrompt, nativePrompt],
            [nativePrompt, nativePrompt, nativePrompt],
          ]) {
            const refused = yield* compactNative(echo)
            expect(refused.outcome).toMatchObject({
              status: "failed",
              error: { type: "jolli_course_compaction_unverified_window" },
            })
          }
          const refusedNative = yield* compactNative(["Provider-generated text is not student input"])
          expect(refusedNative.outcome).toMatchObject({
            status: "failed",
            error: { type: "jolli_course_compaction_unverified_window" },
          })
          expect((yield* SessionHistory.load(database.db, nativeSession.id, model.ref))[0]?.id).toBe(
            nativeFirst.inputID,
          )
          // A window that keeps one of two identical prompts keeps the later one.
          const duplicateNative = yield* sessions.create({ location: session.location, metadata: { jolli: binding } })
          const duplicateIDs = [SessionMessage.ID.create(), SessionMessage.ID.create()]
          for (const id of duplicateIDs) {
            yield* SessionAdmission.withOrigin(
              "interactive",
              id,
              inbox.admit({
                sessionID: duplicateNative.id,
                id,
                item: { type: "user", payload: { text: nativePrompt }, delivery: "steer" },
              }),
            )
            yield* inbox.promote(duplicateNative.id, "input")
          }
          expect((yield* compactNative([nativePrompt], duplicateNative)).outcome).toEqual({ status: "completed" })
          expect(
            toLLMMessages(yield* SessionHistory.load(database.db, duplicateNative.id, model.ref), model.ref)
              .filter((message) => message.role === "user")
              .map((message) => message.id),
          ).toEqual([duplicateIDs[1]])
          const attachedNative = yield* sessions.create({ location, metadata: { jolli: binding } })
          const attachedNativeID = SessionMessage.ID.create()
          const attachedNativeInvocation = {
            ...attachedInvocation,
            sessionID: attachedNative.id,
            messageID: attachedNativeID,
          }
          const attachment = (yield* store.context(attachedSession.id)).find((message) => message.type === "user")
          if (!attachment) return yield* Effect.die("Missing native attachment fixture")
          yield* SessionAdmission.withInteractiveCommand(
            attachedNativeInvocation,
            SessionAdmission.withExpandedCommand(
              attachedNativeInvocation,
              expanded,
              inbox.admit({
                sessionID: attachedNative.id,
                id: attachedNativeID,
                item: {
                  type: "user",
                  delivery: "steer",
                  payload: { text: attachment.text, files: attachment.files, skills: attachment.skills },
                },
              }),
            ),
          )
          yield* inbox.promote(attachedNative.id, "input")
          const nativeTexts = toLLMMessages(yield* store.context(attachedNative.id), model.ref).flatMap((message) =>
            message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])),
          )
          expect(
            SessionCompaction.recentUserMessages(
              yield* store.context(attachedNative.id),
              nativeModel,
              10_000,
              true,
            ).flatMap((message) => message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))),
          ).toEqual(nativeTexts)
          expect((yield* compactNative([nativeTexts], attachedNative)).outcome).toEqual({ status: "completed" })
          const nativeReplay = yield* requests.primary({
            ...input,
            session: attachedNative,
            messages: toLLMMessages(yield* SessionHistory.load(database.db, attachedNative.id, model.ref), model.ref),
          })
          expect(
            (yield* client.generate(nativeReplay.request, nativeReplay.options).pipe(Effect.flip)).message,
          ).toContain("403")
          expect(sent.at(-1)?.headers["x-jolli-input-text"]).toBe(commandHeader)
          yield* childTool("Output after native attachment checkpoint", { ...childModel, sessionID: attachedNative.id })
          expect((yield* compactNative([nativeTexts.slice(1)], attachedNative)).outcome).toMatchObject({
            status: "failed",
            error: { type: "jolli_course_compaction_unverified_window" },
          })

          const verifyNativeCompactionFallbacks = Effect.fn("verifyNativeCompactionFallbacks")(function* () {
            const mediaNative = yield* sessions.create({ location, metadata: { jolli: binding } })
            const mediaID = SessionMessage.ID.create()
            yield* SessionAdmission.withOrigin(
              "interactive",
              mediaID,
              inbox.admit({
                sessionID: mediaNative.id,
                id: mediaID,
                item: {
                  type: "user",
                  delivery: "steer",
                  payload: {
                    text: "Inspect this retained image",
                    files: [{ mime: "image/png", source: { type: "inline" }, data: "aW1hZ2U=" }],
                  },
                },
              }),
            )
            yield* inbox.promote(mediaNative.id, "input")
            const beforeMedia = sent.length
            answerSummary = true
            const mediaCompacted = yield* compactNative(["Inspect this retained image"], mediaNative)
            answerSummary = false
            expect(mediaCompacted.outcome).toEqual({ status: "completed" })
            expect(sent.slice(beforeMedia).some((request) => new URL(request.url).pathname.endsWith("/compact"))).toBe(
              false,
            )
            const mediaHistory = yield* SessionHistory.load(database.db, mediaNative.id, model.ref)
            expect(mediaHistory[0]).toMatchObject({
              type: "compaction",
              status: "completed",
              summary: expect.stringContaining("## Objective"),
            })
            const mediaCheckpoint = mediaHistory[0]
            if (mediaCheckpoint?.type !== "compaction" || mediaCheckpoint.status !== "completed")
              return yield* Effect.die("Missing media summary checkpoint")
            expect(mediaCheckpoint.native).toBeUndefined()
            expect(
              yield* compaction.compact({
                reason: "auto",
                estimate: { measured: 100_000, estimated: 0 },
                context: {
                  session: mediaNative,
                  model: nativeModel,
                  agent: { id: input.agent, info: pendingAgent },
                  tools: pendingTools,
                  initial: [],
                  messages: mediaHistory,
                },
              }),
            ).toEqual({ status: "skipped" })

            const unverifiedNative = yield* sessions.create({ location, metadata: { jolli: binding } })
            const unverifiedID = SessionMessage.ID.create()
            yield* SessionAdmission.withOrigin(
              "interactive",
              unverifiedID,
              inbox.admit({
                sessionID: unverifiedNative.id,
                id: unverifiedID,
                item: { type: "user", delivery: "steer", payload: { text: "Original trusted prompt" } },
              }),
            )
            yield* inbox.promote(unverifiedNative.id, "input")
            nativeEcho = ["Provider-inserted window text"]
            nativeResponseMedia = true
            answerSummary = true
            const beforeFallback = sent.length
            const fallback = yield* compaction.compact({
              reason: "auto",
              estimate: { measured: 100_000, estimated: 0 },
              context: {
                session: unverifiedNative,
                model: nativeModel,
                agent: { id: input.agent, info: pendingAgent },
                tools: pendingTools,
                initial: [],
                messages: yield* store.context(unverifiedNative.id),
              },
            })
            nativeEcho = undefined
            nativeResponseMedia = false
            answerSummary = false
            expect(fallback).toEqual({ status: "completed" })
            expect(sent.slice(beforeFallback)).toHaveLength(2)
            expect(new URL(sent[beforeFallback].url).pathname.endsWith("/compact")).toBe(true)
            const fallbackBody = sent.at(-1)?.body
            if (fallbackBody?._tag !== "Uint8Array" || !fallbackBody.text)
              return yield* Effect.die("Missing fallback summary")
            expect(fallbackBody.text).not.toContain("Provider-inserted window text")
            expect(fallbackBody.text).not.toContain("cHJvdmlkZXI=")

            const taskNative = yield* sessions.create({ location, metadata: { jolli: binding } })
            const taskChild = yield* sessions.create({
              parentID: taskNative.id,
              title: "Checkpoint task",
              agent: input.agent,
            })
            const taskCompaction = yield* SessionCompaction.Service.pipe(
              Effect.provide(SessionCompaction.layer),
              Effect.provide(JolliCourseSkills.layer),
              Effect.provideService(SessionModelRequest.Service, requests),
              Effect.provideService(LLMClient.Service, client),
              Effect.provideService(Flag.Service, flags),
            )
            const taskID = SessionMessage.ID.create()
            yield* SessionAdmission.withOrigin(
              "interactive",
              taskID,
              inbox.admit({
                sessionID: taskNative.id,
                id: taskID,
                item: { type: "user", delivery: "steer", payload: { text: "Keep the current tasks" } },
              }),
            )
            yield* inbox.promote(taskNative.id, "input")
            const taskCompacted = yield* compactNative(["Keep the current tasks"], taskNative, taskCompaction)
            expect(taskCompacted.outcome).toEqual({ status: "completed" })
            const taskTranscript = SessionModelRequest.baseTranscript({
              model: nativeModel,
              agent: pendingAgent,
              tools: pendingTools,
              initial: [],
              messages: yield* SessionHistory.load(database.db, taskNative.id, model.ref),
            })
            const sidecar = taskTranscript.messages.find(
              (message) => message.id === taskCompacted.inputID && message.role === "user",
            )
            const sidecarText = sidecar?.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")
            if (!sidecarText) return yield* Effect.die("Missing native checkpoint task sidecar")
            expect(sidecarText).toContain(taskChild.id)
            expect(taskTranscript.checkpoint?.summaryTexts).toEqual([sidecarText])
            const taskReplay = yield* requests.primary({
              ...input,
              ...taskTranscript,
              session: taskNative,
              model: nativeModel,
            })
            expect(
              (yield* client.generate(taskReplay.request, taskReplay.options).pipe(Effect.flip)).message,
            ).toContain("403")
            expect(sent.at(-1)?.headers["x-jolli-agent-text"]).toBe(jolliInputTextHash(sidecarText))
            const changedTaskReplay = yield* requests.primary({
              ...input,
              ...taskTranscript,
              session: taskNative,
              model: nativeModel,
              messages: taskTranscript.messages.map((message) =>
                message === sidecar && message.role === "user"
                  ? Message.make({ ...message, content: "Changed checkpoint tasks" })
                  : message,
              ),
            })
            const beforeChangedTasks = sent.length
            expect(
              (yield* client.generate(changedTaskReplay.request, changedTaskReplay.options).pipe(Effect.flip)).message,
            ).toContain("Could not verify")
            expect(sent).toHaveLength(beforeChangedTasks)
            const imageAfterTask = SessionMessage.ID.create()
            yield* SessionAdmission.withOrigin(
              "interactive",
              imageAfterTask,
              inbox.admit({
                sessionID: taskNative.id,
                id: imageAfterTask,
                item: {
                  type: "user",
                  delivery: "steer",
                  payload: {
                    text: "Continue with this image",
                    files: [{ mime: "image/png", source: { type: "inline" }, data: "aW1hZ2U=" }],
                  },
                },
              }),
            )
            yield* inbox.promote(taskNative.id, "input")
            answerSummary = true
            const summarizedTasks = yield* compactNative(["Unused native response"], taskNative, taskCompaction)
            answerSummary = false
            expect(summarizedTasks.outcome).toEqual({ status: "completed" })
            const taskSummaryBody = sent.at(-1)?.body
            if (taskSummaryBody?._tag !== "Uint8Array" || !taskSummaryBody.text)
              return yield* Effect.die("Missing task summary")
            expect(taskSummaryBody.text).toContain("opaque-checkpoint")
          })
          yield* verifyNativeCompactionFallbacks()

          const switchRequest = yield* requests.primary(input)
          if (!switchRequest.event.experimental?.envelope)
            return yield* Effect.die("Expected a course request envelope")
          reply = () =>
            Response.json({ code: "jolli_model_switch", provider: "anthropic", model: "fallback" }, { status: 409 })
          const switchError = yield* client.generate(switchRequest.request, switchRequest.options).pipe(Effect.flip)
          const change = proposal(switchRequest.event.experimental.envelope, switchError)
          if (!change) return yield* Effect.die("Expected a verified gateway switch")
          expect(change.model).toEqual(Model.Ref.parse("jolli-anthropic/fallback"))
          expect(yield* change.valid).toBe(true)
          fallbackAvailable = false
          expect(yield* change.valid).toBe(false)
          fallbackAvailable = true
          const switched = yield* requests.primary({
            ...input,
            model: {
              ...model,
              ref: change.model,
              model: protocols[0].model.route.model({ id: "fallback-upstream" }),
            },
          })
          reply = () => new Response("{}", { status: 403 })
          yield* client.generate(switched.request, switched.options).pipe(Effect.ignore)
          const outgoing = sent.at(-1)
          if (!outgoing) return yield* Effect.die("Expected the switched request to be sent")
          const url = Option.getOrUndefined(HttpClientRequest.toUrl(outgoing))
          expect(url?.pathname).toBe("/api/v1/messages")
          expect(url?.searchParams.get("beta")).toBe("true")
          expect(outgoing.headers).toMatchObject({
            "x-jolli-model-id": "fallback",
            "x-jolli-input-text": jolliInputTextHash(text),
          })
          const served = yield* requests.primary(input)
          if (!served.event.experimental?.envelope) return yield* Effect.die("Expected a course request envelope")
          reply = () =>
            new Response("{}", {
              headers: { "x-jolli-served-provider": "openai", "x-jolli-served-model": "same-route" },
            })
          yield* client.generate(served.request, served.options).pipe(Effect.ignore)
          expect(actualModel(served.event.experimental.envelope)).toEqual(Model.Ref.parse("jolli-openai/same-route"))
          const unexpected = yield* requests.primary(input)
          reply = () =>
            new Response("{}", {
              headers: { "x-jolli-served-provider": "anthropic", "x-jolli-served-model": "fallback" },
            })
          expect((yield* client.generate(unexpected.request, unexpected.options).pipe(Effect.flip)).message).toContain(
            "The model the gateway reports using",
          )
          reply = undefined
        }
      }
    }),
)

it.effect("only allows a verified task session to preview and submit work", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const location = yield* Location.Service
    const store = yield* SessionStore.Service
    const inbox = yield* SessionInbox.Service
    const owners = yield* JolliCourseOwner.Service
    const database = yield* Database.Service
    const flags = { ...(yield* Flag.Service), enabled: () => Effect.succeed(true) }
    const requests = yield* courseRequests
    const fixture = protocols[0]
    const catalog = courseCatalog(fixture)
    const model = {
      ...SessionRunnerModel.resolved(fixture.model, {
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        cost: [],
        limit: { context: 20_000, output: 4_000 },
        transport: "http",
      }),
      ref: Model.Ref.parse("jolli-anthropic/grant"),
      http: JolliTransport.middleware(auth, identity, {
        course: (request, baseURL) =>
          JolliCourseRequest.prepare(request, baseURL, {
            database: database.db,
            identity,
            store,
            owners,
            flags,
            host: { load: () => Effect.succeed({ identity, catalog, generation: "fixture" }) },
          }),
      }),
    }
    const primaryReply = [
      { type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 0 } } },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ]
      .map((event) => `data: ${JSON.stringify(event)}\n\n`)
      .join("")
    const client = yield* LLMClient.Service.pipe(
      Effect.provide(
        LLMClient.layer.pipe(
          Layer.provide(RequestExecutor.layer),
          Layer.provide(
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                Effect.succeed(
                  HttpClientResponse.fromWeb(
                    request,
                    new Response(primaryReply, { headers: { "content-type": "text/event-stream" } }),
                  ),
                ),
              ),
            ),
          ),
        ),
        { local: true },
      ),
    )
    const accept = Effect.fnUntraced(function* (session: Session.Info) {
      const id = SessionMessage.ID.create()
      const text = "Please submit my task"
      yield* SessionAdmission.withOrigin(
        "interactive",
        id,
        inbox.admit({
          sessionID: session.id,
          id,
          item: { type: "user", delivery: "steer", payload: { text } },
        }),
      )
      yield* inbox.promote(session.id, "input")
      const candidate = yield* requests.primary({
        session,
        model,
        execution: { id: "submission" },
        assistantMessageID: SessionMessage.ID.create(),
        agent: Agent.ID.make("build"),
        system: [],
        messages: [Message.make({ id, role: "user", content: text })],
      })
      yield* client.generate(candidate.request, candidate.options)
      const envelope = candidate.event.experimental?.envelope
      if (!envelope || !JolliCourseRequest.accepted(envelope))
        return yield* Effect.die("Expected gateway acceptance before checking submission authorization")
      return envelope
    }, Effect.orDie)
    const session = yield* sessions.create({ location, metadata: { jolli: binding } })
    yield* verifySubmitPermission(session, yield* accept(session), accept, flags)
  }),
)

it.effect("tells the activity queue that the gateway knows a session only when it accepts the session's step", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const location = yield* Location.Service
    const store = yield* SessionStore.Service
    const inbox = yield* SessionInbox.Service
    const owners = yield* JolliCourseOwner.Service
    const database = yield* Database.Service
    const flags = { ...(yield* Flag.Service), enabled: () => Effect.succeed(true) }
    const requests = yield* courseRequests
    const fixture = protocols[0]
    const catalog = courseCatalog(fixture)
    const known: string[] = []
    // 409 is the gateway refusing the step: the transport observes the reply but never accepts it.
    const gateway = { status: 409, sent: 0 }
    const model = {
      ...SessionRunnerModel.resolved(fixture.model, {
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        cost: [],
        limit: { context: 20_000, output: 4_000 },
        transport: "http",
      }),
      ref: Model.Ref.parse("jolli-anthropic/grant"),
      http: JolliTransport.middleware(auth, identity, {
        course: (request, baseURL) =>
          JolliCourseRequest.prepare(request, baseURL, {
            database: database.db,
            identity,
            store,
            owners,
            flags,
            activity: { gatewayKnown: (sessionId) => Effect.sync(() => void known.push(sessionId)) },
            host: { load: () => Effect.succeed({ identity, catalog, generation: "fixture" }) },
          }),
      }),
    }
    const answer = [
      { type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 0 } } },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ]
      .map((event) => `data: ${JSON.stringify(event)}\n\n`)
      .join("")
    const client = yield* LLMClient.Service.pipe(
      Effect.provide(
        LLMClient.layer.pipe(
          Layer.provide(RequestExecutor.layer),
          Layer.provide(
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                Effect.sync(() => {
                  gateway.sent++
                  return HttpClientResponse.fromWeb(
                    request,
                    gateway.status === 200
                      ? new Response(answer, { headers: { "content-type": "text/event-stream" } })
                      : new Response("{}", { status: gateway.status }),
                  )
                }),
              ),
            ),
          ),
        ),
        { local: true },
      ),
    )
    const session = yield* sessions.create({ location, metadata: { jolli: binding } })
    const id = SessionMessage.ID.create()
    const text = "Explain the exercise"
    yield* SessionAdmission.withOrigin(
      "interactive",
      id,
      inbox.admit({ sessionID: session.id, id, item: { type: "user", delivery: "steer", payload: { text } } }),
    )
    yield* inbox.promote(session.id, "input")
    const step = Effect.gen(function* () {
      const candidate = yield* requests.primary({
        session,
        model,
        execution: { id: "activity" },
        assistantMessageID: SessionMessage.ID.create(),
        agent: Agent.ID.make("build"),
        system: [],
        messages: [Message.make({ id, role: "user", content: text })],
      })
      return yield* client.generate(candidate.request, candidate.options).pipe(Effect.exit)
    })

    expect(Exit.isFailure(yield* step)).toBe(true)
    expect(gateway.sent).toBe(1)
    expect(known).toEqual([])

    gateway.status = 200
    expect(Exit.isSuccess(yield* step)).toBe(true)
    expect(known).toEqual([session.id])
  }),
)

const verifySubmitPermission = Effect.fn(function* (
  session: Session.Info,
  envelope: SessionRequestEnvelope,
  accept: (target: Session.Info) => Effect.Effect<SessionRequestEnvelope>,
  flags: Flag.Service["Service"],
) {
  const messageID = envelope.assistantMessageID
  if (!messageID) return yield* Effect.die("Expected a primary request with an assistant message ID")
  const registry = yield* Tool.Service
  const permission = yield* Permission.Service
  const git = yield* HostGit.Service
  const sessions = yield* Session.Service
  const owners = yield* JolliCourseOwner.Service
  const kv = yield* KV.Service
  const localAuth = { ...auth, current: () => Effect.succeed(identity), refresh: Effect.succeed }
  const tasks = Context.get(
    yield* Layer.build(
      LayerNode.compile(JolliCourseTaskBinding.node, {
        replacements: [
          Flag.node.replace(Layer.succeed(Flag.Service, flags)),
          JolliAuth.node.replace(Layer.succeed(JolliAuth.Service, localAuth)),
          KV.node.replace(Layer.succeed(KV.Service, kv)),
          Location.node.replace(Layer.succeed(Location.Service, yield* Location.Service)),
          JolliCourseOwner.node.replace(Layer.succeed(JolliCourseOwner.Service, owners)),
          SessionStore.node.replace(Layer.succeed(SessionStore.Service, yield* SessionStore.Service)),
          PermissionConstraints.confirmationChannelNode.replace(
            Layer.succeed(PermissionConstraints.ConfirmationChannel, true),
          ),
        ],
      }),
    ),
    JolliCourseTaskBinding.Service,
  )
  // Seed the proof written by the trusted task entry. Keep all subsequent authorization checks real.
  const bindTask = (target: Session.Info, groupID?: number) =>
    kv.set(JolliCourseTaskBinding.key(target.id), {
      task: { assignmentId: "shared:math:1", partId: "shared:math:3" },
      ...binding,
      owner: JolliCourseOwner.fingerprint(identity),
      createdAt: DateTime.toEpochMillis(target.time.created),
      ...(groupID === undefined ? {} : { groupID }),
    })
  yield* bindTask(session)
  expect(yield* tasks(session.id)).toMatchObject({ target: { courseId: 7, assignmentId: 1, partId: 3 } })
  const corrected = new Permission.CorrectedError({ feedback: "先改正第二题，再给我确认提交。" })
  SessionFeedback.markReply(corrected)
  const blocked = new Permission.BlockedError({
    permission: "jolli_submit_task",
    resources: [],
    rules: [],
    reason: "课程提交权限已撤销。",
  })
  let rejection: Permission.CorrectedError | Permission.BlockedError | Permission.DeclinedError | undefined = corrected
  const calls: string[] = []
  let turnIn = { transcript: true, summary: false, reflection: false }
  const submittedAt = "2026-12-04T00:00:00.000Z"
  let attemptSessionID = session.id
  // A group's task: the group both reads name, the gateway's current submission, what the preview discloses, and how
  // the hand-in answers. Ungrouped and unsubmitted unless a case below sets them.
  let group:
    | {
        id: number
        name: string
        members: { id: number; name: string | null }[]
        ready?: { id: number; readyAt: string | null }[]
      }
    | undefined
  let submission: unknown = null
  let disclosure: Record<string, unknown> = {}
  let lostHandIn: { readonly next: unknown } | undefined
  // A task that takes several chats: its setting, the chats handed in, and what its two previews say.
  let chatsHandedIn: string | undefined
  let handedInChats: Record<string, unknown>[] | undefined
  // At one that takes every chat: what a submit would hand in, and the bodies its two endpoints were sent.
  let chatsToSubmit: Record<string, unknown>[] | undefined
  const submits: Record<string, unknown>[] = []
  let chatPreview: Record<string, unknown> = {}
  // Who started this session, at group work, and the submission a submit with no answer leaves standing.
  let startedBy: number | undefined
  let lostSubmit: { readonly next: unknown } | undefined
  const chatOf = (attemptId: number, throughSeq: number, fields: Record<string, unknown> = {}) => ({
    attemptId,
    throughSeq,
    handedInAt: "2026-12-01T10:00:00.000Z",
    title: "Parser",
    messageCount: 42,
    newerMessages: 0,
    ...fields,
  })
  const asked: { resources: readonly string[]; key: string | undefined; message: string | undefined }[] = []
  const directory = HttpClient.make((request) =>
    Effect.sync(() => {
      const pathname = new URL(request.url).pathname
      calls.push(`${request.method} ${pathname}`)
      const part = {
        id: 3,
        kind: "agent",
        assistantId: 8,
        assistantName: "Tutor",
        assistantBlurb: "",
        assistantStatus: "live",
        turnIn,
        reflectionPrompt: null,
        workedIn: "jolli_code",
        attempts: [
          {
            id: 1,
            conversationId: attemptSessionID,
            countedAt: null,
            ...(startedBy === undefined ? {} : { startedBy }),
          },
        ],
        submission,
        owed: true,
        ...(chatsHandedIn === undefined ? {} : { chatsHandedIn }),
        ...(handedInChats === undefined ? {} : { handedInChats }),
        ...(chatsToSubmit === undefined ? {} : { chatsToSubmit }),
      }
      if (pathname.includes("/jolli-code/submit") && request.body._tag === "Uint8Array")
        submits.push(JSON.parse(new TextDecoder().decode(request.body.body)))
      const heading = {
        previewToken: "b".repeat(43),
        assignmentTitle: "Assignment",
        taskTitle: "Task",
        staffLabel: "Teacher",
        dueAt: null,
        ...(group ? { group } : {}),
      }
      if (pathname.endsWith("/jolli-code/chats/preview"))
        return HttpClientResponse.fromWeb(
          request,
          Response.json({
            ...heading,
            messageCount: 27,
            throughSeq: 30,
            project: null,
            replaces: null,
            alreadyHandedIn: handedInChats ?? [],
            ...chatPreview,
          }),
        )
      if (pathname.endsWith("/jolli-code/chats")) {
        // This session's chat as it now stands handed in, replacing its earlier copy.
        handedInChats = [...(handedInChats ?? []).filter((chat) => chat.attemptId !== 1), chatOf(1, 30)]
        return HttpClientResponse.fromWeb(request, Response.json({ part: { ...part, handedInChats }, owedCount: 1 }))
      }
      if (pathname.endsWith("/jolli-code/submit/preview"))
        return HttpClientResponse.fromWeb(
          request,
          Response.json({
            ...heading,
            // At one that takes every chat, the token carries where each chat it listed ends.
            ...(chatsToSubmit === undefined
              ? {}
              : {
                  previewToken: [
                    heading.previewToken,
                    ...chatsToSubmit.map((chat) => `${chat.attemptId}-${chat.throughSeq}`),
                  ].join("."),
                }),
            includes: { ...turnIn, summary: true },
            chats: chatsToSubmit ?? handedInChats ?? [],
            reflectionPrompt: null,
            reflection: null,
          }),
        )
      if (pathname.endsWith("/jolli-code/submit") && lostSubmit) {
        submission = lostSubmit.next
        return HttpClientResponse.fromWeb(
          request,
          Response.json({ error: "This task has already been submitted" }, { status: 409 }),
        )
      }
      if (pathname.endsWith("/jolli-code/submit")) {
        submission = { attemptId: null, submittedAt, chats: chatsToSubmit ?? handedInChats ?? [] }
        return HttpClientResponse.fromWeb(
          request,
          Response.json({ part: { ...part, submission, owed: false }, owedCount: 0 }),
        )
      }
      if (pathname.endsWith("/hand-in") && lostHandIn) {
        submission = lostHandIn.next
        return HttpClientResponse.fromWeb(request, Response.json({ error: "Gateway timeout" }, { status: 504 }))
      }
      if (pathname.endsWith("/hand-in"))
        return HttpClientResponse.fromWeb(
          request,
          Response.json({
            part: { ...part, submission: { attemptId: 1, submittedAt }, owed: false },
            owedCount: 0,
          }),
        )
      const response = pathname.endsWith("/student-view")
        ? {
            id: 1,
            courseId: 7,
            title: "Assignment",
            description: "",
            opensAt: null,
            dueAt: null,
            stopAtDue: false,
            status: "published",
            progress: { state: "in_progress", partsSubmitted: 0, partsTotal: 1, turnedInAt: null },
            authorName: "Teacher",
            ...(group ? { group } : {}),
            parts: [part],
          }
        : {
            previewToken: "a".repeat(43),
            assignmentTitle: "Assignment",
            taskTitle: "Task",
            staffLabel: "Teacher",
            messageCount: 1,
            throughSeq: 1,
            includes: turnIn,
            summary: null,
            reflectionPrompt: null,
            reflection: null,
            project: null,
            ...(group ? { group } : {}),
            ...disclosure,
          }
      if (!pathname.endsWith("/student-view") && !pathname.endsWith("/preview"))
        throw new Error(`Unexpected submission: ${pathname}`)
      return HttpClientResponse.fromWeb(request, Response.json(response))
    }),
  )
  // Where the assignment stands for the turn-in tool, how a confirmed one ends, and what was confirmed.
  let standing: typeof Jolli.CourseTurnInStatus.Type | undefined
  let turnsIn = true
  let answer: typeof Jolli.CourseTurnInAnswer.Type = { status: "rejected" }
  const turnIns: unknown[] = []
  yield* registerToolPlugin(JolliSubmitTask.Plugin).pipe(
    Effect.provideService(JolliCourseTaskBinding.Service, tasks),
    Effect.provideService(JolliCourseTaskEntry.Service, {
      list: () => Effect.die("unused"),
      tasks: () => Effect.die("unused"),
      turnIn: () => Effect.die("unused"),
      start: () => Effect.die("unused"),
      get: () => Effect.die("unused"),
      toolTurnIn: {
        status: (input) => {
          turnIns.push(input)
          return Effect.succeed(standing && { standing, turnsIn })
        },
        confirm: (input) => {
          turnIns.push(input)
          return Effect.succeed(answer)
        },
      },
    }),
    Effect.provideService(JolliAuth.Service, localAuth),
    Effect.provideService(Permission.Service, {
      ...permission,
      assert: (request) =>
        Effect.gen(function* () {
          const execution = yield* PermissionConstraints.Execution
          asked.push({
            resources: request.resources,
            key: execution?.type === "course-submit" ? execution.key : undefined,
            message: execution?.type === "course-submit" ? execution.message : undefined,
          })
          if (!rejection) return
          if (rejection instanceof Permission.DeclinedError) return yield* Effect.die(rejection)
          return yield* Effect.fail(rejection)
        }),
    }),
    Effect.provideService(HostGit.Service, {
      ...git,
      run: () =>
        Effect.succeed({
          command: "git",
          exitCode: 1,
          stdout: Buffer.alloc(0),
          stderr: Buffer.alloc(0),
          stdoutTruncated: false,
          stderrTruncated: false,
        }),
    }),
    Effect.provideService(HttpClient.HttpClient, directory),
  )
  const tools = yield* registry.snapshot(undefined, {
    tools: { direct: new Set(["jolli_submit_task", "jolli_hand_in_chat", "jolli_turn_in_assignment"]) },
  })
  const execute = (
    origin: SessionRequestEnvelope,
    target: Session.ID,
    assistantID: SessionMessage.ID,
    name = "jolli_submit_task",
  ) =>
    tools
      .execute({
        sessionID: target,
        agent: Agent.ID.make("build"),
        messageID: assistantID,
        call: { type: "tool-call", id: "submit-feedback", name, input: {} },
      })
      .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, origin))
  for (const denied of [corrected, blocked]) {
    rejection = denied
    const error = yield* execute(envelope, session.id, messageID).pipe(Effect.flip)
    expect(error.message).toBe(denied.message)
    expect(error.error).toBe(denied)
    expect(toSessionError(error)).toEqual({ type: "permission.rejected", message: denied.message })
    if (error.error instanceof Permission.CorrectedError) expect(SessionFeedback.isInteractive(error.error)).toBe(true)
  }
  rejection = new Permission.DeclinedError()
  const declined = yield* execute(envelope, session.id, messageID).pipe(Effect.exit)
  expect(declined._tag).toBe("Failure")
  if (declined._tag === "Failure") expect(Cause.squash(declined.cause)).toBe(rejection)
  expect(calls).toEqual(
    Array.from({ length: 3 }, () => [
      "GET /api/courses/7/assignments/1/student-view",
      "POST /api/courses/7/assignments/1/parts/3/jolli-code/preview",
    ]).flat(),
  )
  rejection = undefined
  calls.length = 0
  expect(yield* execute(envelope, session.id, messageID)).toMatchObject({ output: { submittedAt, owedCount: 0 } })
  expect(calls).toEqual([
    "GET /api/courses/7/assignments/1/student-view",
    "POST /api/courses/7/assignments/1/parts/3/jolli-code/preview",
    "POST /api/courses/7/assignments/1/parts/3/jolli-code/hand-in",
  ])

  // A group's task: the preview's group, the group chat and the shared sessions go into what the student confirms.
  group = {
    id: 3,
    name: "Team 3",
    members: [
      { id: 1, name: "Ana" },
      { id: 2, name: "Ben" },
      { id: 4, name: "Chen" },
    ],
  }
  yield* kv.set(JolliCourseTaskBinding.key(session.id), {
    task: { assignmentId: "shared:math:1", partId: "shared:math:3" },
    ...binding,
    owner: JolliCourseOwner.fingerprint(identity),
    createdAt: DateTime.toEpochMillis(session.time.created),
    groupID: 3,
  })
  const frozen = {
    ownerId: 2,
    ownerName: "Ben",
    title: "Parser",
    messageCount: 20,
    state: "frozen",
    frozenAt: "2026-12-01T10:00:00Z",
    newerMessages: 12,
  }
  disclosure = { sharedSessions: [frozen], notShared: [4] }
  rejection = corrected
  asked.length = 0
  yield* execute(envelope, session.id, messageID).pipe(Effect.flip)
  expect(asked[0]?.resources).toEqual(
    expect.arrayContaining([
      "Group: Team 3",
      "Members (3): Ana, Ben, Chen",
      "With it, as they stand when it is handed in: what was written in the group chat, and the session Ben shared",
      expect.stringMatching(/^Ben's session “Parser” goes in as it stood on .+: 12 newer messages are left out/),
      "Not shared: Chen (only their messages in the group chat go with it)",
    ]),
  )
  // No session shared is still a group chat handed in; a preview that changed is confirmed under another key.
  disclosure = { sharedSessions: [], notShared: [2, 4] }
  yield* execute(envelope, session.id, messageID).pipe(Effect.flip)
  expect(asked[1]?.resources).toContain(
    "With it, as it stands when it is handed in: what was written in the group chat",
  )
  expect(asked[1]?.key).toBeString()
  expect(asked[1]?.key).not.toBe(asked[0]?.key)
  // Not sharing never blocks: the student confirms, and it is handed in.
  rejection = undefined
  calls.length = 0
  expect(yield* execute(envelope, session.id, messageID)).toMatchObject({ output: { submittedAt, owedCount: 0 } })
  expect(calls.at(-1)).toBe("POST /api/courses/7/assignments/1/parts/3/jolli-code/hand-in")

  // Ben handed in for the group from his own session first: told so outright, and nothing more is asked of Jolli.
  submission = { attemptId: 9, submittedAt, submittedBy: 2, submittedByName: "Ben", othersSession: true }
  calls.length = 0
  asked.length = 0
  const lost = yield* execute(envelope, session.id, messageID).pipe(Effect.flip)
  expect(lost.message).toStartWith(
    "The task was already handed in for the group by Ben, from their own session, so this session was not handed in",
  )
  expect(lost.message).toContain("teacher can reopen")
  expect(lost.message).toContain("Don't call this tool again.")
  expect(calls).toEqual(["GET /api/courses/7/assignments/1/student-view"])
  expect(asked).toEqual([])

  // A hand-in whose answer never came, which a classmate's beat: read again, and told so, unnamed.
  submission = null
  lostHandIn = { next: { attemptId: 9, submittedAt, submittedBy: null, submittedByName: null, othersSession: true } }
  calls.length = 0
  const raced = yield* execute(envelope, session.id, messageID).pipe(Effect.flip)
  expect(raced.message).toStartWith("The task was already handed in for the group by another member of the group,")
  expect(calls).toEqual([
    "GET /api/courses/7/assignments/1/student-view",
    "POST /api/courses/7/assignments/1/parts/3/jolli-code/preview",
    "POST /api/courses/7/assignments/1/parts/3/jolli-code/hand-in",
    "GET /api/courses/7/assignments/1/student-view",
  ])

  // A hand-in already in that the gateway does not mark as a classmate's own session keeps the general refusal.
  lostHandIn = undefined
  submission = { attemptId: 9, submittedAt, submittedBy: 2, submittedByName: "Ben" }
  expect((yield* execute(envelope, session.id, messageID).pipe(Effect.flip)).message).toBe(
    "This task can't be handed in from this session right now. Check the assignment's status.",
  )
  group = undefined
  submission = null
  disclosure = {}
  yield* bindTask(session)

  // A task that takes one chat is handed in by submitting it: there is no chat to hand in ahead of that.
  calls.length = 0
  expect((yield* execute(envelope, session.id, messageID, "jolli_hand_in_chat").pipe(Effect.flip)).message).toStartWith(
    "This task takes one chat, which is handed in by submitting the task.",
  )
  expect(calls).toEqual(["GET /api/courses/7/assignments/1/student-view"])

  // A task that takes several chats: handing in a chat and submitting the task are two steps, each confirmed.
  chatsHandedIn = "several"
  handedInChats = []
  // With no chat handed in there is nothing to submit, and nothing is asked of the student.
  calls.length = 0
  asked.length = 0
  expect((yield* execute(envelope, session.id, messageID).pipe(Effect.flip)).message).toStartWith(
    "No chat is handed in at this task yet, so there is nothing to submit.",
  )
  expect(calls).toEqual(["GET /api/courses/7/assignments/1/student-view"])
  expect(asked).toEqual([])

  // Handing in this chat beside one already in: the preview's lines, its own endpoints, and the task not submitted.
  handedInChats = [chatOf(9, 12)]
  calls.length = 0
  const handed = yield* execute(envelope, session.id, messageID, "jolli_hand_in_chat")
  expect(handed).toMatchObject({ output: { handedInAt: "2026-12-01T10:00:00.000Z", chatsHandedIn: 2 } })
  expect(JSON.stringify(handed)).toContain("the teacher can read it up to that point")
  expect(asked[0]?.message).toContain("your teacher can read this chat up to here")
  expect(asked[0]?.message).toEndWith("The task is not submitted.")
  expect(calls).toEqual([
    "GET /api/courses/7/assignments/1/student-view",
    "POST /api/courses/7/assignments/1/parts/3/jolli-code/chats/preview",
    "POST /api/courses/7/assignments/1/parts/3/jolli-code/chats",
  ])
  expect(asked[0]?.resources).toEqual([
    "Assignment · Task · Teacher",
    "This chat up to now: 27 messages",
    "Already handed in: 1 chat",
    "This doesn't submit the task: submit it when you're done.",
  ])
  expect(asked[0]?.key).toBeString()
  expect(submission).toBeNull()

  // Handed in again, it replaces the earlier copy, and the request says so; declined, nothing is written.
  chatPreview = { replaces: chatOf(1, 30), alreadyHandedIn: [chatOf(9, 12)] }
  rejection = corrected
  calls.length = 0
  asked.length = 0
  expect((yield* execute(envelope, session.id, messageID, "jolli_hand_in_chat").pipe(Effect.flip)).message).toBe(
    corrected.message,
  )
  expect(asked[0]?.resources[2]).toMatch(
    /^This chat was handed in .+ with 42 messages\. Handing it in again replaces that copy with all 27\.$/,
  )
  expect(calls.at(-1)).toBe("POST /api/courses/7/assignments/1/parts/3/jolli-code/chats/preview")
  rejection = undefined
  chatPreview = {}

  // A task that asks for no transcript never says the teacher reads the chat, when asked or once it is in.
  turnIn = { transcript: false, summary: true, reflection: false }
  handedInChats = []
  asked.length = 0
  const unread = yield* execute(envelope, session.id, messageID, "jolli_hand_in_chat")
  expect(asked[0]?.message).toContain("the task doesn't ask for its transcript")
  expect(asked[0]?.message).not.toContain("can read")
  expect(JSON.stringify(unread)).toContain("don't say the teacher can read it")
  turnIn = { transcript: true, summary: false, reflection: false }

  // Submitted from a chat that is not handed in, the student is told it stays out before they confirm.
  handedInChats = [chatOf(9, 12)]
  rejection = corrected
  asked.length = 0
  yield* execute(envelope, session.id, messageID).pipe(Effect.flip)
  expect(asked[0]?.resources).toContain(CHAT_LEFT_OUT)
  rejection = undefined

  // Submitting the task lists every chat that goes in, each as it was handed in, and what it leaves out.
  handedInChats = [chatOf(1, 30, { title: null, messageCount: 27, newerMessages: 3 }), chatOf(9, 12)]
  calls.length = 0
  asked.length = 0
  expect(yield* execute(envelope, session.id, messageID)).toMatchObject({ output: { submittedAt, owedCount: 0 } })
  expect(calls).toEqual([
    "GET /api/courses/7/assignments/1/student-view",
    "POST /api/courses/7/assignments/1/parts/3/jolli-code/submit/preview",
    "POST /api/courses/7/assignments/1/parts/3/jolli-code/submit",
  ])
  expect(asked[0]?.resources).toEqual([
    "Assignment · Task · Teacher",
    "2 chats go in, each as it was handed in:",
    expect.stringMatching(
      /^Untitled chat · 27 messages · handed in .+ · 3 newer messages are left out unless you hand it in again$/,
    ),
    expect.stringMatching(/^“Parser” · 42 messages · handed in .+$/),
    "Your teacher can read each chat up to where it was handed in.",
    "An AI summary of each chat is made after you submit.",
  ])

  // Once it is submitted, the receipt stands for whichever session asks, and it takes no more chats.
  calls.length = 0
  asked.length = 0
  expect(yield* execute(envelope, session.id, messageID)).toMatchObject({ output: { submittedAt, owedCount: 1 } })
  expect((yield* execute(envelope, session.id, messageID, "jolli_hand_in_chat").pipe(Effect.flip)).message).toStartWith(
    `This task was submitted at ${submittedAt}, so it takes no more chats unless the teacher reopens it.`,
  )
  expect(calls).toEqual(Array.from({ length: 2 }, () => "GET /api/courses/7/assignments/1/student-view"))
  expect(asked).toEqual([])

  // At group work, a submit refused because the task was just submitted is only this student's when they made it.
  group = {
    id: 3,
    name: "Team 3",
    members: [
      { id: 1, name: "Ana" },
      { id: 2, name: "Ben" },
    ],
  }
  yield* kv.set(JolliCourseTaskBinding.key(session.id), {
    task: { assignmentId: "shared:math:1", partId: "shared:math:3" },
    ...binding,
    owner: JolliCourseOwner.fingerprint(identity),
    createdAt: DateTime.toEpochMillis(session.time.created),
    groupID: 3,
  })
  // Handing in a chat there says up front that the group can submit it, before the lines that may need a scroll.
  submission = null
  rejection = corrected
  asked.length = 0
  yield* execute(envelope, session.id, messageID, "jolli_hand_in_chat").pipe(Effect.flip)
  expect(asked[0]?.message).toEndWith("The task is not submitted; anyone in your group can submit it with this chat.")
  expect(asked[0]?.resources.slice(-3)).toEqual([
    "Group: Team 3",
    "Members (2): Ana, Ben",
    "This doesn't submit the task: any of you can submit it, with this chat in it.",
  ])
  rejection = undefined
  const settle = (by: Record<string, unknown>) => {
    submission = null
    lostSubmit = { next: { attemptId: null, submittedAt, chats: handedInChats ?? [], ...by } }
    return execute(envelope, session.id, messageID).pipe(Effect.result)
  }
  startedBy = 1
  const beaten = yield* settle({ submittedBy: 2, submittedByName: "Ben" })
  expect(beaten._tag).toBe("Failure")
  if (beaten._tag === "Failure")
    expect(beaten.failure.message).toStartWith(
      "The task was already submitted for the group by Ben, so this student's submit didn't go in, nor any reflection",
    )
  // A member who is gone since is still not this student.
  const gone = yield* settle({ submittedBy: null, submittedByName: null })
  if (gone._tag !== "Failure") return yield* Effect.die("Expected a classmate's submit")
  expect(gone.failure.message).toContain("for the group by another member of the group")
  // Their own, whose answer was lost, is confirmed.
  expect(yield* settle({ submittedBy: 1, submittedByName: "Ana" })).toMatchObject({
    _tag: "Success",
    success: { output: { submittedAt } },
  })
  // Where the gateway doesn't say who started this session, nobody's receipt is called this student's.
  startedBy = undefined
  const unsure = yield* settle({ submittedBy: 1, submittedByName: "Ana" })
  if (unsure._tag !== "Failure") return yield* Effect.die("Expected an unconfirmed submit")
  expect(unsure.failure.message).not.toContain("is submitted")
  lostSubmit = undefined
  group = undefined
  yield* bindTask(session)

  // A task that takes every chat: with none handed in, each still goes in as it stands, listed to the student first.
  chatsHandedIn = "every"
  handedInChats = []
  chatsToSubmit = [
    chatOf(1, 44, { lastActivityAt: "2026-12-02T12:00:00.000Z" }),
    chatOf(9, 12, { title: null, messageCount: 1 }),
  ]
  submission = null
  asked.length = 0
  submits.length = 0
  expect(yield* execute(envelope, session.id, messageID)).toMatchObject({ output: { submittedAt, owedCount: 0 } })
  expect(asked[0]?.resources).toEqual([
    "Assignment · Task · Teacher",
    "Every chat you started from this task goes in as it stands now: 2 chats",
    expect.stringMatching(/^“Parser” · 42 messages · last active Dec 2$/),
    "Untitled chat · 1 message",
    "Your teacher can read each chat up to now.",
    "An AI summary of each chat is made after you submit.",
  ])
  // The submit names what was approved by the preview's own token, sent back as it came.
  expect(submits.map((body) => body.previewToken)).toEqual([undefined, `${"b".repeat(43)}.1-44.9-12`])
  // Handed in early there, a chat is said to be only part of what the submit takes.
  submission = null
  expect(JSON.stringify(yield* execute(envelope, session.id, messageID, "jolli_hand_in_chat"))).toContain(
    "Submitting it hands in every chat started from it, not only these.",
  )
  chatsToSubmit = undefined
  chatsHandedIn = undefined
  handedInChats = undefined
  submission = null

  // Turning the assignment in: nothing is asked while it can't be, or when it already is.
  const assignment = { courseId: binding.courseId, assignmentId: "shared:math:1" }
  const read = { ...assignment, askedFrom: session.id }
  const turnInAssignment = execute(envelope, session.id, messageID, "jolli_turn_in_assignment")
  asked.length = 0
  expect((yield* turnInAssignment.pipe(Effect.flip)).message).toBe(
    "Couldn't read where the assignment stands, so nothing was turned in. Try again in a minute.",
  )
  standing = { status: "blocked", message: "Lab 4 can't be turned in yet. Still to hand in: “Plan”." }
  expect((yield* turnInAssignment.pipe(Effect.flip)).message).toBe(
    "Nothing was turned in. Lab 4 can't be turned in yet. Still to hand in: “Plan”.",
  )
  standing = { status: "submitted", turnedInAt: submittedAt }
  expect(JSON.stringify(yield* turnInAssignment)).toContain("The assignment was already turned in")
  standing = { status: "waiting", message: "You're ready. Lab 4 is turned in once Ben says ready too." }
  const waiting = yield* turnInAssignment
  expect(waiting).toMatchObject({ output: {} })
  expect(JSON.stringify(waiting)).toContain("Nothing is turned in yet. You're ready.")
  expect(asked).toEqual([])
  expect(turnIns).toEqual(Array.from({ length: 4 }, () => read))

  // The student confirms the very lines the assignment stands at; without their word nothing is sent.
  standing = { status: "ready", confirmationID: "shown-1", lines: ["Lab 4 · Teacher", "Lab · submitted Dec 4"] }
  answer = { status: "submitted", turnedInAt: submittedAt }
  turnIns.length = 0
  rejection = blocked
  expect((yield* turnInAssignment.pipe(Effect.flip)).message).toBe(blocked.message)
  expect(turnIns).toEqual([read])
  rejection = undefined
  asked.length = 0
  turnIns.length = 0
  expect(yield* turnInAssignment).toMatchObject({ output: { turnedInAt: submittedAt } })
  expect(asked).toHaveLength(1)
  expect(asked[0]?.resources).toEqual(["Lab 4 · Teacher", "Lab · submitted Dec 4"])
  expect(asked[0]?.message).toContain("your teacher can review your work")
  expect(turnIns).toEqual([read, { ...assignment, confirmationID: "shown-1" }])
  answer = { status: "blocked", message: "Open the assignment again." }
  expect((yield* turnInAssignment.pipe(Effect.flip)).message).toBe("Open the assignment again.")

  // Where every member of a group has to say they're ready, one member's word turns nothing in while others wait.
  group = {
    id: 3,
    name: "Team 3",
    members: [
      { id: 1, name: "Ana" },
      { id: 2, name: "Ben" },
    ],
    ready: [
      { id: 1, readyAt: null },
      { id: 2, readyAt: null },
    ],
  }
  yield* bindTask(session, group.id)
  answer = { status: "waiting", message: "You're ready. Lab 4 is turned in once Ben says ready too." }
  turnsIn = false
  asked.length = 0
  expect(JSON.stringify(yield* turnInAssignment)).toContain("Nothing is turned in yet. You're ready.")
  expect(asked[0]?.message).toBe(
    "Check this yourself. It says you're ready. The assignment is turned in for your group once everyone is.",
  )
  // The last member's word turns the work in, and the approval says so.
  answer = { status: "submitted", turnedInAt: submittedAt, groupName: "Team 3" }
  turnsIn = true
  asked.length = 0
  expect(yield* turnInAssignment).toMatchObject({ output: { turnedInAt: submittedAt } })
  expect(asked[0]?.message).toStartWith("Check this yourself. It turns the assignment in for your group now.")
  group = undefined
  yield* bindTask(session)

  const forked = yield* sessions.fork({ sessionID: session.id })
  const child = yield* sessions.create({ parentID: session.id })
  // The test clock stays fixed across deletion and recreation.
  const create = (id?: Session.ID) => sessions.create({ id, location: session.location, metadata: { jolli: binding } })
  const ordinary = yield* create()
  const removed = yield* create()
  expect(yield* owners.allows(removed.id, identity, true)).toBe(true)
  yield* bindTask(removed)
  expect(yield* tasks(removed.id)).toBeDefined()
  yield* sessions.remove(removed.id)
  const reused = yield* create(removed.id)
  expect(reused.id).toBe(removed.id)
  expect(reused.time.created).toEqual(removed.time.created)

  const outcomes = []
  for (const [kind, target] of Object.entries({ ordinary, forked, child, reused })) {
    const origin = yield* accept(target)
    if (!origin.assistantMessageID) return yield* Effect.die("Expected an assistant message ID")
    attemptSessionID = target.id
    calls.length = 0
    const result = yield* execute(origin, target.id, origin.assistantMessageID).pipe(Effect.result)
    outcomes.push({ kind, failure: result._tag === "Failure" ? result.failure.message : undefined, calls: [...calls] })
  }
  expect(outcomes).toEqual(
    ["ordinary", "forked", "child", "reused"].map((kind) => ({
      kind,
      failure: "A task can only be handed in from its verified course task session.",
      calls: [],
    })),
  )
}, Effect.orDie)

const verifyCourseSkill = Effect.fn(function* (
  prepared: SessionModelRequest.Prepared,
  encoded: HttpClientRequest.HttpClientRequest,
  sessionID: Session.ID,
  model: Model.Ref,
  assistantMessageID: SessionMessage.ID,
  catalog: CatalogSnapshot,
) {
  const sessions = yield* Session.Service
  const db = (yield* Database.Service).db
  const owners = yield* JolliCourseOwner.Service
  const store = yield* SessionStore.Service
  const bus = yield* Bus.Service
  const host = yield* JolliHost.Service
  const flag = yield* Flag.Service
  const entries = yield* InstructionEntry.Service
  const sent: HttpClientRequest.HttpClientRequest[] = []
  const copies: Array<{ source: string; destination: string; ids: number[] }> = []
  let partial = true
  const name = "course:quiz"
  const id = Tool.CallID.make("course-call")
  const agent = Agent.ID.make("build")
  // Shaped as the gateway answers a Gemini call: it names the call itself and says which client call it means.
  const reference = {
    type: "course_skill_ref" as const,
    messageId: 42,
    skillId: 8,
    name,
    command: "quiz",
    toolCallId: "google:quiz:0f3a:0",
    clientToolCallId: id,
  }
  const other = { ...identity, cacheIdentity: "other-student", generation: "other-generation" }
  let active: AccountIdentity = identity
  const authFixture = {
    ...auth,
    current: () => Effect.succeed(active),
    assertCurrent: (expected: AccountIdentity) => (expected === active ? Effect.void : Effect.fail("account changed")),
    refresh: Effect.succeed,
  }
  const directory = HttpClient.make((request) =>
    Effect.sync(() => {
      sent.push(request)
      const path = new URL(request.url).pathname
      if (path.endsWith("/skills/fork") && request.body._tag === "Uint8Array") {
        const input: { publicSessionId: string; references: ReadonlyArray<Jolli.CourseSkillReference> } = JSON.parse(
          new TextDecoder().decode(request.body.body),
        )
        copies.push({
          source: path.split("/").at(-3)!,
          destination: input.publicSessionId,
          ids: input.references.map((ref) => ref.messageId),
        })
        return HttpClientResponse.fromWeb(
          request,
          Response.json(
            (partial ? input.references.slice(0, -1) : input.references).map((ref) => ({
              sourceMessageId: ref.messageId,
              // A gateway that does not carry the client's call ID onto its copies yet.
              reference: {
                type: ref.type,
                messageId: ref.messageId + 1000,
                skillId: ref.skillId,
                name: ref.name,
                command: ref.command,
                toolCallId: ref.toolCallId,
              },
            })),
          ),
        )
      }
      return HttpClientResponse.fromWeb(
        request,
        Response.json(
          request.method === "GET"
            ? [{ id: 8, name: "Quiz", description: "Practice equations", command: "quiz" }]
            : reference,
        ),
      )
    }),
  )
  const buildSkills = Layer.build(JolliCourseSkills.layer).pipe(
    Effect.provideService(JolliAuth.Service, authFixture),
    Effect.provideService(JolliHost.Service, {
      ...host,
      load: () => Effect.succeed({ identity, generation: "fixture", catalog }),
    }),
    Effect.provideService(HttpClient.HttpClient, directory),
    Effect.provideService(Flag.Service, { ...flag, enabled: () => Effect.succeed(true) }),
    Effect.map((layer) => Context.get(layer, JolliCourseSkills.Service)),
  )
  const skills = yield* buildSkills
  const inbox = yield* SessionInbox.Service
  const current = yield* sessions.get(sessionID)
  const fresh = yield* sessions.create({ location: current.location, metadata: current.metadata })
  const firstPrompt = SessionMessage.ID.create()
  yield* SessionAdmission.withOrigin(
    "interactive",
    firstPrompt,
    inbox.admit({
      sessionID: fresh.id,
      id: firstPrompt,
      item: { type: "user", payload: { text: "What course skills are available?" }, delivery: "steer" },
    }),
  )
  expect(yield* skills.bootstrap(fresh, model)).toBe(false)
  expect(yield* owners.allows(fresh.id, identity)).toBe(false)
  yield* inbox.promote(fresh.id, "input")
  expect(yield* skills.bootstrap(fresh, model)).toBe(true)
  yield* skills.refresh(fresh.id, model)
  expect((yield* entries.list(fresh.id)).map((entry) => entry.value)).toContainEqual(expect.stringContaining(name))
  expect(yield* skills.bootstrap(fresh, model)).toBe(false)
  expect(yield* owners.allows(fresh.id, other)).toBe(false)
  sent.length = 0
  const call = {
    id,
    agent,
    messageID: assistantMessageID,
    sessionID,
    progress: () => Effect.void,
    tool: { call: () => Effect.die("Unexpected nested tool call") },
  }
  expect((yield* skills.execute(name, call, Effect.void).pipe(Effect.flip)).message).toContain(
    "Could not load this skill",
  )
  expect(sent).toHaveLength(0)
  const envelope = prepared.event.experimental?.envelope
  if (!prepared.options.http || !envelope) return yield* Effect.die("Missing course request envelope")
  yield* prepared.options.http(encoded, (request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, new Response("OK"))),
  )
  yield* skills.refresh(sessionID, model)
  expect((yield* entries.list(sessionID)).map((entry) => entry.value)).toContainEqual(expect.stringContaining(name))
  yield* shown(sessionID, assistantMessageID)
  yield* bus.publishAll([
    [SessionEvent.Step.Started, { sessionID, assistantMessageID, agent, model, started: 1 }],
    [SessionEvent.Tool.Input.Started, { sessionID, assistantMessageID, id, name: "skill" }],
    [SessionEvent.Tool.Called, { sessionID, assistantMessageID, id, input: { id: name }, executed: false }],
  ])
  const invoke = (authorize: Effect.Effect<void, Tool.Error>) =>
    skills.execute(name, call, authorize).pipe(Effect.provideService(SessionRequestContext.ToolOrigin, envelope))
  yield* invoke(Effect.fail(new Tool.Error({ message: "Not approved" }))).pipe(Effect.flip)
  yield* Effect.gen(function* () {
    const registry = yield* Tool.Service
    const permission = yield* Permission.Service
    const corrected = new Permission.CorrectedError({ feedback: "先阅读示例，再加载课程技能。" })
    SessionFeedback.markReply(corrected)
    const blocked = new Permission.BlockedError({
      permission: SkillTool.name,
      resources: [name],
      rules: [],
      reason: "本课程暂未开放这个技能。",
    })
    let rejection: Permission.CorrectedError | Permission.BlockedError | Permission.DeclinedError = corrected
    yield* registerToolPlugin(SkillTool.Plugin)
    yield* registerToolPlugin(JolliCourseSkills.Plugin).pipe(
      Effect.provideService(JolliCourseSkills.Service, skills),
      Effect.provideService(Permission.Service, {
        ...permission,
        assert: () => (rejection instanceof Permission.DeclinedError ? Effect.die(rejection) : Effect.fail(rejection)),
      }),
    )
    const tools = yield* registry.snapshot()
    const load = () =>
      tools
        .execute({
          sessionID,
          agent,
          messageID: assistantMessageID,
          call: { type: "tool-call", id, name: SkillTool.name, input: { id: name } },
        })
        .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, envelope))
    for (const denied of [corrected, blocked]) {
      rejection = denied
      const error = yield* load().pipe(Effect.flip)
      expect(error.error).toBe(denied)
      expect(toSessionError(error)).toEqual({ type: "permission.rejected", message: denied.message })
      if (error.error instanceof Permission.CorrectedError)
        expect(SessionFeedback.isInteractive(error.error)).toBe(true)
    }
    rejection = new Permission.DeclinedError()
    const declined = yield* load().pipe(Effect.exit)
    expect(declined._tag).toBe("Failure")
    if (declined._tag === "Failure") expect(Cause.squash(declined.cause)).toBe(rejection)
  }).pipe(Effect.scoped)
  expect(sent.filter((request) => request.method === "POST")).toHaveLength(0)
  const invoked = yield* invoke(Effect.void)
  expect(invoked.content).toBe(JSON.stringify(reference))
  expect(sent.filter((request) => request.method === "POST")).toHaveLength(1)
  expect(sent.at(-1)?.headers["x-org-slug"]).toBe("math")
  yield* bus.publish(SessionEvent.Tool.Success, {
    sessionID,
    assistantMessageID,
    id,
    metadata: { name, source: "course" },
    content: [{ type: "text", text: JSON.stringify(reference) }],
    executed: false,
  })
  const completed = yield* store.messageWithRefs(assistantMessageID)
  expect(completed?.message.type).toBe("assistant")
  const history = yield* store.messages({ sessionID })
  expect(JolliCourseSkillHistory.read(history)).toEqual([reference])
  expect(JSON.stringify(JolliCourseSkillHistory.checkpoint(history))).not.toContain("Practice equations")
  active = other
  expect(yield* owners.allows(sessionID, other, true)).toBe(false)
  yield* invoke(Effect.void).pipe(Effect.flip)
  expect(sent.filter((request) => request.method === "POST")).toHaveLength(1)
  active = identity
  const endStep = (assistantMessageID: SessionMessage.ID) =>
    bus.publish(SessionEvent.Step.Ended, {
      sessionID,
      assistantMessageID,
      finish: "stop",
      cost: Money.USD.zero,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    })
  yield* endStep(assistantMessageID)
  const later = SessionMessage.ID.create()
  yield* shown(sessionID, later)
  yield* bus.publish(SessionEvent.Step.Started, { sessionID, assistantMessageID: later, agent, model, started: 2 })
  const laterRefs = Array.from({ length: 51 }, (_, index) => ({
    ...reference,
    messageId: 100 + index,
    toolCallId: `google:quiz:fork:${index}`,
    clientToolCallId: Tool.CallID.make(`fork-skill-${index}`),
  }))
  yield* Effect.forEach(
    laterRefs,
    (ref) =>
      bus.publishAll([
        [
          SessionEvent.Tool.Input.Started,
          { sessionID, assistantMessageID: later, id: ref.clientToolCallId, name: "skill" },
        ],
        [
          SessionEvent.Tool.Called,
          { sessionID, assistantMessageID: later, id: ref.clientToolCallId, input: { id: name }, executed: false },
        ],
        [
          SessionEvent.Tool.Success,
          {
            sessionID,
            assistantMessageID: later,
            id: ref.clientToolCallId,
            metadata: { name, source: "course" },
            content: [{ type: "text", text: JSON.stringify(ref) }],
            executed: false,
          },
        ],
      ]),
    { discard: true },
  )
  yield* endStep(later)
  yield* InstructionState.prepare(db, bus, Instructions.empty, sessionID)
  yield* Effect.gen(function* () {
    yield* recordPrompt(db, sessionID, pendingSummary, [], { definitions: [], incomplete: false })
    yield* bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "auto" })
    yield* bus.publish(
      SessionEvent.Compaction.Ended,
      { sessionID, reason: "auto", model, text: "", native: { messages: [Message.assistant("Source checkpoint")] } },
      { metadata: JolliCourseSkillHistory.checkpoint(yield* store.messages({ sessionID })) },
    )
  }).pipe(Effect.provideService(PromptAttempt, {}))
  const before = yield* sessions.fork({ sessionID, before: later })
  const through = yield* sessions.fork({ sessionID })
  expect((yield* store.messages({ sessionID: through.id })).some(SessionHistory.isNativeCompaction)).toBe(true)
  const all = (yield* SessionHistory.entriesForRunner(db, through.id, Instructions.empty, model, {
    restoreForkTranscript: true,
  })).entries.map((entry) => entry.message)
  expect(all.some(SessionHistory.isNativeCompaction)).toBe(false)
  expect((yield* skills.restore(through, model, all).pipe(Effect.flip)).message).toContain("have not been synced yet")
  expect(copies).toEqual([
    { source: sessionID, destination: through.id, ids: [42, ...laterRefs.map((ref) => ref.messageId)] },
  ])
  partial = false
  yield* Effect.all([skills.restore(through, model, all), skills.restore(through, model, all)], { concurrency: 2 })
  expect(copies).toHaveLength(2)
  yield* bus.publish(SessionEvent.Compaction.Started, { sessionID: through.id, reason: "auto" })
  yield* bus.publish(SessionEvent.Compaction.Ended, {
    sessionID: through.id,
    reason: "auto",
    model,
    text: "",
    native: { messages: [Message.assistant("Fork checkpoint")] },
  })
  const forkHistory = yield* SessionHistory.entriesForRunner(db, through.id, Instructions.empty, model, {
    restoreForkTranscript: true,
  })
  expect(forkHistory.entries.filter((entry) => SessionHistory.isNativeCompaction(entry.message))).toHaveLength(1)
  const old = yield* store.messages({ sessionID: before.id })
  yield* skills.restore(before, model, old)
  expect(copies.at(-1)).toEqual({ source: sessionID, destination: before.id, ids: [42] })

  const fork = yield* sessions.fork({ sessionID: before.id })
  const raw = yield* store.messages({ sessionID: fork.id })
  const restarted = yield* buildSkills
  const restored = yield* restarted.restore(fork, model, raw)
  if (!restored) return yield* Effect.die("Missing fork remapping")
  expect(copies).toHaveLength(4)
  expect(copies.at(-1)).toEqual({ source: before.id, destination: fork.id, ids: [1042] })
  expect(JolliCourseSkillHistory.read(restored.messages)).toEqual([{ ...reference, messageId: 2042 }])
  expect(JolliCourseSkillHistory.read(yield* store.messages({ sessionID: fork.id }))).toEqual([reference])
  active = other
  yield* restarted.restore(fork, model, raw).pipe(Effect.flip)
  expect(copies).toHaveLength(4)
  return { references: JolliCourseSkillHistory.read(history), fork, raw, restored }
})
