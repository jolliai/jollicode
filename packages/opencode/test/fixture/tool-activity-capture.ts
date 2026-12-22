/**
 * THE TOOL-ACTIVITY CAPTURE HARNESS: a real `JolliToolActivity` reporting for a signed-in student in a reporting
 * org, and the whole prompt loop around it on the test LLM server.
 *
 * ⚠ THE REPORTER LIVES IN ITS OWN WORLD. Its store, sign-in and queue sit on their own in-memory database, apart
 * from the prompt graph's, so signing the student in here changes nothing else the loop does: the prompt graph
 * stays signed out and reaches no gateway. The fake gateway answers settings reads with reporting on under
 * {@link CAPTURE_SINCE}, or off, and records every POST.
 *
 * ⚠ THE HARNESS NEVER MARKS A SESSION GATEWAY-KNOWN. Only the loop does, as the test LLM server's answer to a step
 * begins, so what reaches the fake gateway is what the reporter would send. {@link eventsOf} reads every captured
 * event, held, waiting or sent, straight from the queue's table and the POSTs: it claims nothing a flush would send.
 * The harness does stand in for the student: it reads the notice and acknowledges it as it starts, unless told the
 * student has not seen it yet.
 */
import { and, eq } from "drizzle-orm"
import { Context, Effect, Layer } from "effect"
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/unstable/http"
import { Database } from "@opencode-ai/core/database/database"
import { makeGlobalNode } from "@opencode-ai/core/effect/app-node"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { groupChatOwner } from "@opencode-ai/core/jolli/group-chat-cache"
import { JolliSession } from "@opencode-ai/core/jolli/session"
import { JolliToolActivityEventTable } from "@opencode-ai/core/jolli/sql"
import { JolliStore } from "@opencode-ai/core/jolli/store"
import { JolliToolActivity } from "@opencode-ai/core/jolli/tool-activity"
import { JolliToolActivityClock } from "@opencode-ai/core/jolli/tool-activity-clock"
import { TOOL_ACTIVITY_NOTICE_VERSION, type ToolEvent } from "@opencode-ai/core/jolli/tool-activity-event"
import { JolliEgressRuleStore } from "@opencode-ai/core/jolli/egress-rule-store"
import { providerIdFor } from "@opencode-ai/core/jolli/gateway-config"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { Agent } from "@/agent/agent"
import { BackgroundJob } from "@/background/job"
import { Command } from "@/command"
import { Config } from "@/config/config"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Env } from "@/env"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Format } from "@/format"
import { Git } from "@/git"
import { Image } from "@/image/image"
import { LSP } from "@/lsp/lsp"
import { MCP } from "@/mcp"
import { Permission } from "@/permission"
import { Plugin } from "@/plugin"
import { Provider } from "@/provider/provider"
import { Question } from "@/question"
import { SessionCompaction } from "@/session/compaction"
import { Instruction } from "@/session/instruction"
import { LLM } from "@/session/llm"
import { MessageV2 } from "@/session/message-v2"
import { SessionProcessor } from "@/session/processor"
import { SessionPrompt } from "@/session/prompt"
import { SessionRevert } from "@/session/revert"
import { SessionRunState } from "@/session/run-state"
import { Session } from "@/session/session"
import { SessionStatus } from "@/session/status"
import { SessionSummary } from "@/session/summary"
import { SystemPrompt } from "@/session/system"
import { Todo } from "@/session/todo"
import { Skill } from "@/skill"
import { Snapshot } from "@/snapshot"
import { ToolRegistry } from "@/tool/registry"
import { Truncate } from "@/tool/truncate"
import { TestInstance } from "./fixture"
import { TestLLMServer } from "../lib/llm-server"
import { InstanceTrust } from "../../src/project/instance-trust"
import { TrustTest } from "../fake/trust"

/** A device clock whose boot id is already read and that never changes, so no test reads the real one. */
const STEADY_CLOCK: JolliToolActivityClock.DeviceClock = {
  read: () => ({ boot: "boot-test", base: 1_765_000_000_000 }),
  load: Effect.void,
}

export const CAPTURE_TENANT = "https://acme.jolli.ai"
export const CAPTURE_ORG = { tenantSlug: "acme", orgSlug: "cs" }
export const CAPTURE_SINCE = "2026-12-01T09:00:00.000Z"
/** A session's metadata binding it to a course in {@link CAPTURE_ORG}. */
export const CAPTURE_COURSE = { jolli: { courseId: "acme:cs:7", assistantId: "acme:cs:9" } }

export interface CaptureShape {
  readonly activity: JolliToolActivity.Interface
  readonly queue: NonNullable<JolliStore.Interface["toolActivity"]>
  /** The reporter's own database, which holds the queue. */
  readonly database: Database.Interface
  /** The signed-in student's account, as the queue files events under it. */
  readonly account: string
  /** The bodies of the POSTs the fake gateway received, in order. */
  readonly posts: unknown[]
}

export interface CaptureOptions {
  /** Whether the tenant's `agentActivity` flag is on: settings reads answer on under {@link CAPTURE_SINCE}, or off. */
  readonly reporting?: boolean
  /** Whether the student acknowledged the notice as the harness starts; acknowledged by default. */
  readonly acknowledged?: boolean
}

export class ToolActivityCapture extends Context.Service<ToolActivityCapture, CaptureShape>()(
  "@test/ToolActivityCapture",
) {}

/** A gateway that has reporting on under {@link CAPTURE_SINCE}, or off, and accepts every batch it is sent. */
function gateway(posts: unknown[], reporting: boolean) {
  const settings = reporting ? { enabled: true, since: CAPTURE_SINCE } : { enabled: false, since: null }
  return Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request: HttpClientRequest.HttpClientRequest) =>
      Effect.gen(function* () {
        if (request.method !== "POST") return HttpClientResponse.fromWeb(request, Response.json(settings))
        const body = request.body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(request.body.body)) : {}
        posts.push(body)
        const accepted = Array.isArray(body.events) ? body.events.length : 0
        return HttpClientResponse.fromWeb(
          request,
          Response.json({ accepted, duplicates: 0, rejected: {}, since: CAPTURE_SINCE }),
        )
      }),
    ),
  )
}

const reporterWorld = AppNodeBuilder.build(LayerNode.group([JolliSession.node, JolliStore.node, Database.node]), [
  [Database.node, Database.layerFromPath(":memory:")],
])

/**
 * The signed-in student's reporter, on its own in-memory database. Built fresh, so its store and sign-in are never
 * the prompt graph's own.
 */
export function makeCaptureLayer(options: CaptureOptions = {}) {
  return Layer.effect(
    ToolActivityCapture,
    Effect.gen(function* () {
      const world = yield* Layer.build(Layer.fresh(reporterWorld))
      const store = Context.get(world, JolliStore.Service)
      const session = Context.get(world, JolliSession.Service)
      const row = yield* store.persist({
        subject: "usr_capture",
        baseUrl: CAPTURE_TENANT,
        accessToken: "access-usr_capture",
        refreshToken: "refresh-usr_capture",
        expiry: Date.now() + 30 * 24 * 60 * 60 * 1000,
      })
      const queue = store.toolActivity
      if (!queue) return yield* Effect.die(new Error("the store has no tool activity queue"))
      const posts: unknown[] = []
      const activity = yield* JolliToolActivity.make({
        session,
        queue,
        http: gateway(posts, options.reporting ?? true),
        deviceClock: STEADY_CLOCK,
      })
      const shown = yield* activity.notice(CAPTURE_ORG)
      if (options.acknowledged !== false)
        yield* activity.acknowledge(CAPTURE_ORG, TOOL_ACTIVITY_NOTICE_VERSION, shown.signIn ?? "")
      return ToolActivityCapture.of({
        activity,
        queue,
        database: Context.get(world, Database.Service),
        account: groupChatOwner(row),
        posts,
      })
    }),
  )
}

/** The reporter with reporting on. */
export const captureLayer = makeCaptureLayer()

/** The reporter as `JolliToolActivity.Service`, for a test that resolves tools without the prompt graph. */
export const captureActivityLayer = Layer.effect(
  JolliToolActivity.Service,
  ToolActivityCapture.useSync((capture) => JolliToolActivity.Service.of(capture.activity)),
)

const captureNode = makeGlobalNode({ service: ToolActivityCapture, layer: captureLayer, deps: [] })

/** Replaces `JolliToolActivity.node` in a prompt graph with the harness's reporter. */
const toolActivityNode = makeGlobalNode({
  service: JolliToolActivity.Service,
  layer: captureActivityLayer,
  deps: [captureNode],
})

/** The events of `sessionId` the fake gateway was sent, in the order it got them. */
export const sentOf = Effect.fn("test.sentOf")(function* (sessionId: string) {
  const capture = yield* ToolActivityCapture
  return capture.posts
    .flatMap((post) => (post as { readonly events: ReadonlyArray<ToolEvent> }).events)
    .filter((event) => event.sessionId === sessionId)
})

/** Whether the reporter takes `sessionId` to be known to the gateway, so that its events may be sent. */
export const knownToGateway = Effect.fn("test.knownToGateway")(function* (sessionId: string) {
  const capture = yield* ToolActivityCapture
  return yield* capture.queue.known(sessionId)
})

/**
 * Every event of `sessionId` the reporter captured: held for a session the gateway does not know yet, waiting to be
 * sent, or sent. Claims nothing and marks nothing, so the loop's own flushes send what they would have sent anyway.
 */
export const eventsOf = Effect.fn("test.eventsOf")(function* (sessionId: string) {
  const capture = yield* ToolActivityCapture
  const table = JolliToolActivityEventTable
  // The table before the POSTs: a flush records its POST before it deletes the rows it sent, so no event is missed.
  const rows = yield* capture.database.db
    .select({ payload: table.payload })
    .from(table)
    .where(and(eq(table.account, capture.account), eq(table.session_id, sessionId)))
    .all()
    .pipe(Effect.orDie)
  const events = new Map<string, ToolEvent>()
  // Written by the queue's `enqueue` from a `ToolEvent`, and never by anything else.
  for (const row of rows) {
    const event = JSON.parse(row.payload) as ToolEvent
    events.set(event.executionId, event)
  }
  for (const event of yield* sentOf(sessionId)) events.set(event.executionId, event)
  return [...events.values()].toSorted(
    (a, b) => a.startedAt.localeCompare(b.startedAt) || (a.toolIndex ?? 0) - (b.toolIndex ?? 0),
  )
})

/** Waits until `count` events of `sessionId` are captured (the enqueue is detached), and returns them. */
export const awaitEvents = Effect.fn("test.awaitEvents")(function* (sessionId: string, count: number) {
  for (let tries = 0; tries < 400; tries++) {
    const events = yield* eventsOf(sessionId)
    if (events.length >= count) return events
    yield* Effect.sleep("10 millis")
  }
  return yield* Effect.die(new Error(`${count} events of ${sessionId} were never queued`))
})

/** Waits until one event of `sessionId` is queued, and returns it. */
export const awaitEvent = Effect.fn("test.awaitEvent")(function* (sessionId: string) {
  const [event] = yield* awaitEvents(sessionId, 1)
  return event
})

// The prompt loop ------------------------------------------------------------------------------------------------

/** A Jolli provider id the loop sends to the test LLM server. */
export const captureModel = {
  providerID: ProviderV2.ID.make(providerIdFor("openai")),
  modelID: ModelV2.ID.make("test-model"),
}

/** The config that points {@link captureModel} at the test LLM server at `url`. */
export function captureProviderConfig(url: string) {
  return {
    provider: {
      [captureModel.providerID]: {
        name: "Test",
        id: captureModel.providerID,
        env: [],
        npm: "@ai-sdk/openai-compatible",
        models: {
          "test-model": {
            id: "test-model",
            name: "Test Model",
            attachment: false,
            reasoning: false,
            temperature: false,
            tool_call: true,
            release_date: "2025-01-01",
            limit: { context: 100000, output: 10000 },
            cost: { input: 0, output: 0 },
            options: {},
          },
        },
        options: { apiKey: "test-key", baseURL: url },
      },
    },
  }
}

/** Writes {@link captureProviderConfig} into the test instance and returns its directory and the LLM server. */
export const useCaptureServer = Effect.fn("test.useCaptureServer")(function* () {
  const { directory } = yield* TestInstance
  const llm = yield* TestLLMServer
  const fs = yield* FSUtil.Service
  yield* fs.writeWithDirs(
    `${directory}/jollicode.json`,
    JSON.stringify({ $schema: "https://jolli.ai/config.json", ...captureProviderConfig(llm.url) }),
  )
  return { dir: directory, llm }
})

const summary = Layer.succeed(
  SessionSummary.Service,
  SessionSummary.Service.of({
    summarize: () => Effect.void,
    diff: () => Effect.succeed([]),
    computeDiff: () => Effect.succeed([]),
  }),
)

const lsp = Layer.succeed(
  LSP.Service,
  LSP.Service.of({
    init: () => Effect.void,
    status: () => Effect.succeed([]),
    hasClients: () => Effect.succeed(false),
    touchFile: () => Effect.void,
    diagnostics: () => Effect.succeed({}),
    hover: () => Effect.succeed(undefined),
    definition: () => Effect.succeed([]),
    references: () => Effect.succeed([]),
    implementation: () => Effect.succeed([]),
    documentSymbol: () => Effect.succeed([]),
    workspaceSymbol: () => Effect.succeed([]),
    prepareCallHierarchy: () => Effect.succeed([]),
    incomingCalls: () => Effect.succeed([]),
    outgoingCalls: () => Effect.succeed([]),
  }),
)

const mcp = Layer.succeed(
  MCP.Service,
  MCP.Service.of({
    status: () => Effect.succeed({}),
    clients: () => Effect.succeed({}),
    instructions: () => Effect.succeed([]),
    tools: () => Effect.succeed({}),
    relist: () => Effect.void,
    prompts: () => Effect.succeed({}),
    resources: () => Effect.succeed({}),
    resourceTemplates: () => Effect.succeed({}),
    add: () => Effect.succeed({ status: { status: "disabled" as const } }),
    connect: () => Effect.void,
    disconnect: () => Effect.void,
    getPrompt: () => Effect.succeed(undefined),
    readResource: () => Effect.succeed(undefined),
    startAuth: () => Effect.die("unexpected MCP auth in tool activity tests"),
    authenticate: () => Effect.die("unexpected MCP auth in tool activity tests"),
    finishAuth: () => Effect.die("unexpected MCP auth in tool activity tests"),
    removeAuth: () => Effect.void,
    supportsOAuth: () => Effect.succeed(false),
    hasStoredTokens: () => Effect.succeed(false),
    getAuthStatus: () => Effect.succeed("not_authenticated" as const),
  }),
)

const testLLMServerNode = LayerNode.make({ service: TestLLMServer, layer: TestLLMServer.layer, deps: [] })

const promptRoot = LayerNode.group([
  SessionPrompt.node,
  Session.node,
  SessionProjector.node,
  MessageV2.node,
  Snapshot.node,
  LLM.node,
  Env.node,
  Agent.node,
  Command.node,
  Permission.node,
  Plugin.node,
  Config.node,
  Provider.node,
  LSP.node,
  MCP.node,
  FSUtil.node,
  BackgroundJob.node,
  SessionStatus.node,
  SessionRunState.node,
  Database.node,
  EventV2Bridge.node,
  Question.node,
  Todo.node,
  ToolRegistry.node,
  Skill.node,
  Git.node,
  Ripgrep.node,
  Format.node,
  Truncate.node,
  SessionProcessor.node,
  Image.node,
  SessionCompaction.node,
  SessionRevert.node,
  Instruction.node,
  SystemPrompt.node,
  CrossSpawnSpawner.node,
  RuntimeFlags.node,
  testLLMServerNode,
  captureNode,
])

export interface CapturePromptOptions {
  /** Replaces the plugin service, e.g. to offer a plugin tool. */
  readonly plugin?: Plugin.Interface
  /** Replaces the egress rule store, e.g. with one whose lookups never answer. */
  readonly egressRules?: JolliEgressRuleStore.EgressRuleStore
  /** Replaces the model stream. */
  readonly llm?: LLM.Interface
  /** Whether the tenant's `agentActivity` flag is on; on by default. */
  readonly reporting?: boolean
  /** Whether the student acknowledged the notice before the test starts; acknowledged by default. */
  readonly acknowledged?: boolean
}

/** The prompt graph on the test LLM server, with the harness's reporter as `JolliToolActivity`. */
export function capturePromptLayer(options: CapturePromptOptions = {}) {
  const replacements: LayerNode.Replacement[] = [
    [InstanceTrust.node, TrustTest.trusted],
    [SessionSummary.node, summary],
    [LSP.node, lsp],
    [MCP.node, mcp],
    [RuntimeFlags.node, RuntimeFlags.layer({ experimentalEventSystem: true })],
    [JolliToolActivity.node, toolActivityNode],
  ]
  if (options.plugin) replacements.push([Plugin.node, Layer.succeed(Plugin.Service, options.plugin)])
  if (options.egressRules)
    replacements.push([JolliEgressRuleStore.node, Layer.succeed(JolliEgressRuleStore.Service, options.egressRules)])
  if (options.llm) replacements.push([LLM.node, Layer.succeed(LLM.Service, options.llm)])
  if (options.reporting === false || options.acknowledged === false)
    replacements.push([
      captureNode,
      makeCaptureLayer({ reporting: options.reporting, acknowledged: options.acknowledged }),
    ])
  return LayerNode.compile(promptRoot, replacements)
}
