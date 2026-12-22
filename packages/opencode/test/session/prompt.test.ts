import { createHash } from "node:crypto"
import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { eq } from "drizzle-orm"
import { EventV2Bridge } from "@/event-v2-bridge"
import { expect } from "bun:test"
import { Cause, Deferred, Duration, Effect, Exit, Fiber, Layer, Stream } from "effect"
import { HttpClient, HttpClientResponse } from "effect/unstable/http"
import { readlink, rename, rm, symlink } from "fs/promises"
import os from "os"
import path from "path"
import { fileURLToPath, pathToFileURL } from "url"
import { NamedError } from "@opencode-ai/core/util/error"
import { Agent as AgentSvc } from "../../src/agent/agent"
import { BackgroundJob } from "@/background/job"
import { Command } from "../../src/command"
import { Config } from "@/config/config"
import { LSP } from "@/lsp/lsp"
import { MCP } from "../../src/mcp"
import { McpCatalog } from "../../src/mcp/catalog"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { Permission } from "../../src/permission"
import { Plugin } from "../../src/plugin"
import { Provider as ProviderSvc } from "@/provider/provider"
import { Env } from "../../src/env"
import { Git } from "../../src/git"
import { Image } from "../../src/image/image"

import { Question } from "../../src/question"
import { Todo } from "../../src/session/todo"
import { Session } from "@/session/session"
import { MessageTable, SessionMessageTable } from "@opencode-ai/core/session/sql"
import { LLM } from "../../src/session/llm"
import { MessageV2 } from "../../src/session/message-v2"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { SessionCompaction } from "../../src/session/compaction"
import { SessionSummary } from "../../src/session/summary"
import { Instruction } from "../../src/session/instruction"
import { SessionProcessor } from "../../src/session/processor"
import { SessionPrompt } from "../../src/session/prompt"
import { JolliInput } from "../../src/session/jolli-input"
import { JolliEgressSources } from "../../src/jolli/egress-sources"
import { StudentAdmissions } from "../../src/session/student-admissions"
import { SessionRevert } from "../../src/session/revert"
import { SessionRunState } from "../../src/session/run-state"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { SessionStatus } from "../../src/session/status"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionExecution } from "@opencode-ai/core/session/execution"
import { Discovery } from "@/skill/discovery"
import { Skill } from "../../src/skill"
import { SystemPrompt } from "../../src/session/system"
import { Shell } from "@opencode-ai/core/shell"
import { Snapshot } from "../../src/snapshot"
import { ToolRegistry } from "@/tool/registry"
import { Truncate } from "@/tool/truncate"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { Format } from "../../src/format"
import { TestInstance, tmpdirScoped } from "../fixture/fixture"
import { awaitWithTimeout, pollWithTimeout, testEffect } from "../lib/effect"
import { withEnv } from "../lib/with-env"
import { httpError, reply, TestLLMServer } from "../lib/llm-server"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { providerIdFor } from "@opencode-ai/core/jolli/gateway-config"
import {
  JOLLI_REVERT_APPLIED_HEADER,
  JOLLI_REVERT_QUEUE_HEADER,
  JOLLI_REVERT_RESULTS_HEADER,
  JOLLI_REVERTED_FROM_HEADER,
} from "@opencode-ai/core/jolli/coding-headers"
import { REVERTED_FROM_KEY, revertedFromQueueOf } from "@opencode-ai/core/jolli/reverted-from"
import { JolliEgressRuleStore } from "@opencode-ai/core/jolli/egress-rule-store"
import { EgressSteps } from "@opencode-ai/core/jolli/egress-step"
import { LocationServiceMap, locationServiceMapLayer } from "@opencode-ai/core/location-services"
import { InstanceTrust } from "../../src/project/instance-trust"
import { TrustTest } from "../fake/trust"

const summary = Layer.succeed(
  SessionSummary.Service,
  SessionSummary.Service.of({
    summarize: () => Effect.void,
    diff: () => Effect.succeed([]),
    computeDiff: () => Effect.succeed([]),
  }),
)

const ref = {
  providerID: ProviderV2.ID.make("test"),
  modelID: ModelV2.ID.make("test-model"),
}

const jolliRef = {
  providerID: ProviderV2.ID.make(providerIdFor("openai")),
  modelID: ModelV2.ID.make("test-model"),
}

function withSh<A, E, R>(fx: () => Effect.Effect<A, E, R>) {
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      const prev = process.env.SHELL
      process.env.SHELL = "/bin/sh"
      Shell.preferred.reset()
      return prev
    }),
    () => fx(),
    (prev) =>
      Effect.sync(() => {
        if (prev === undefined) delete process.env.SHELL
        else process.env.SHELL = prev
        Shell.preferred.reset()
      }),
  )
}

function toolPart(parts: SessionV1.Part[]) {
  return parts.find((part): part is SessionV1.ToolPart => part.type === "tool")
}

type CompletedToolPart = SessionV1.ToolPart & { state: SessionV1.ToolStateCompleted }
type ErrorToolPart = SessionV1.ToolPart & { state: SessionV1.ToolStateError }

function completedTool(parts: SessionV1.Part[]) {
  const part = toolPart(parts)
  expect(part?.state.status).toBe("completed")
  return part?.state.status === "completed" ? (part as CompletedToolPart) : undefined
}

function errorTool(parts: SessionV1.Part[]) {
  const part = toolPart(parts)
  expect(part?.state.status).toBe("error")
  return part?.state.status === "error" ? (part as ErrorToolPart) : undefined
}

// Each server is an unconnected client offering a single `lookup` tool.
function makeMcp(instructions: MCP.ServerInstructions[] = [], servers: string[] = [], prompt?: string) {
  const clients = Object.fromEntries(servers.map((name) => [name, new Client({ name, version: "0.0.0" })]))
  const tools = Object.fromEntries(
    Object.entries(clients).map(([name, client]) => [
      McpCatalog.toolName(name, "lookup"),
      { def: { name: "lookup", inputSchema: { type: "object" as const, properties: {} } }, client, server: name },
    ]),
  )
  return Layer.succeed(
    MCP.Service,
    MCP.Service.of({
      status: () => Effect.succeed({}),
      clients: () => Effect.succeed(clients),
      instructions: () => Effect.succeed(instructions),
      tools: () => Effect.succeed(tools),
      relist: () => Effect.void,
      prompts: () =>
        Effect.succeed(
          Object.fromEntries(
            prompt === undefined
              ? []
              : [["remote:look", { client: "remote", name: "look", arguments: [{ name: "file" }] }]],
          ),
        ),
      resources: () => Effect.succeed({}),
      resourceTemplates: () => Effect.succeed({}),
      add: () => Effect.succeed({ status: { status: "disabled" as const } }),
      connect: () => Effect.void,
      disconnect: () => Effect.void,
      getPrompt: () =>
        Effect.succeed(
          prompt === undefined
            ? undefined
            : { messages: [{ role: "user" as const, content: { type: "text" as const, text: prompt } }] },
        ),
      readResource: () => Effect.succeed(undefined),
      startAuth: () => Effect.die("unexpected MCP auth in prompt-effect tests"),
      authenticate: () => Effect.die("unexpected MCP auth in prompt-effect tests"),
      finishAuth: () => Effect.die("unexpected MCP auth in prompt-effect tests"),
      removeAuth: () => Effect.void,
      supportsOAuth: () => Effect.succeed(false),
      hasStoredTokens: () => Effect.succeed(false),
      getAuthStatus: () => Effect.succeed("not_authenticated" as const),
    }),
  )
}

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

const processorCreateStarted: Array<() => void> = []
const blockingProcessor = Layer.succeed(
  SessionProcessor.Service,
  SessionProcessor.Service.of({
    create: () => Effect.sync(() => processorCreateStarted.shift()?.()).pipe(Effect.andThen(Effect.never)),
  }),
)

const runtimeFlags = RuntimeFlags.layer({ experimentalEventSystem: true })

const testLLMServerNode = LayerNode.make({ service: TestLLMServer, layer: TestLLMServer.layer, deps: [] })

const promptRoot = LayerNode.group([
  SessionPrompt.node,
  Session.node,
  SessionProjector.node,
  MessageV2.node,
  Snapshot.node,
  LLM.node,
  Env.node,
  AgentSvc.node,
  Command.node,
  Permission.node,
  Plugin.node,
  Config.node,
  ProviderSvc.node,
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
])

function makePrompt(input?: { mcpInstructions?: MCP.ServerInstructions[]; processor?: "blocking" }) {
  const replacements = [
    [InstanceTrust.node, TrustTest.trusted],
    [SessionSummary.node, summary],
    [LSP.node, lsp],
    [MCP.node, makeMcp(input?.mcpInstructions)],
    [RuntimeFlags.node, runtimeFlags],
  ] as const
  if (input?.processor === "blocking") {
    return LayerNode.compile(promptRoot, [...replacements, [SessionProcessor.node, blockingProcessor]])
  }
  return LayerNode.compile(promptRoot, replacements)
}

function makeHttp(input?: {
  mcpInstructions?: MCP.ServerInstructions[]
  mcpServers?: string[]
  mcpPrompt?: string
  /** Where the skills that the settings name by URL were downloaded to. */
  remoteSkills?: string
  files?: Layer.Layer<FSUtil.Service>
  processor?: "blocking"
  egressRules?: Layer.Layer<JolliEgressRuleStore.Service>
  plugin?: Plugin.Interface
  backgroundTasks?: boolean
  trust?: typeof TrustTest.trusted
}) {
  const root = LayerNode.group([promptRoot, testLLMServerNode])
  const replacements = [
    [InstanceTrust.node, input?.trust ?? TrustTest.trusted],
    [SessionSummary.node, summary],
    [LSP.node, lsp],
    [MCP.node, makeMcp(input?.mcpInstructions, input?.mcpServers, input?.mcpPrompt)],
    [FSUtil.node, input?.files ?? LayerNode.compile(FSUtil.node)],
    [
      Discovery.node,
      Layer.succeed(
        Discovery.Service,
        Discovery.Service.of({ pull: () => Effect.succeed(input?.remoteSkills ? [input.remoteSkills] : []) }),
      ),
    ],
    [
      RuntimeFlags.node,
      input?.backgroundTasks
        ? RuntimeFlags.layer({ experimentalEventSystem: true, experimentalBackgroundSubagents: true })
        : runtimeFlags,
    ],
  ] as const
  if (input?.processor === "blocking") {
    return LayerNode.compile(root, [...replacements, [SessionProcessor.node, blockingProcessor]])
  }
  if (input?.egressRules) {
    return LayerNode.compile(root, [...replacements, [JolliEgressRuleStore.node, input.egressRules]])
  }
  if (input?.plugin) {
    return LayerNode.compile(root, [...replacements, [Plugin.node, Layer.succeed(Plugin.Service, input.plugin)]])
  }
  return LayerNode.compile(root, replacements)
}

function makeHttpNoLLMServer(input?: { mcpInstructions?: MCP.ServerInstructions[]; processor?: "blocking" }) {
  return makePrompt(input)
}

const it = testEffect(makeHttp())
const withChildModelHook = testEffect(
  makeHttp({
    backgroundTasks: true,
    plugin: Plugin.Service.of({
      init: () => Effect.void,
      list: () => Effect.succeed([]),
      trigger: (name, _input, output) =>
        Effect.sync(() => {
          if (name === "chat.message") {
            const { message } = output as { message: SessionV1.User }
            if (message.agent === "general") message.model.providerID = ref.providerID
          }
          return output
        }),
    }),
  }),
)
const withTaskModes = testEffect(
  makeHttp({
    egressRules: Layer.succeed(
      JolliEgressRuleStore.Service,
      JolliEgressRuleStore.make({
        request: () => Effect.succeed({ origin: "https://school.test", identity: "student", token: "test-token" }),
        http: Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            const mode = request.headers["x-org-slug"] === "courses" ? "enforce" : "shadow"
            return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ mode })))
          }),
        ),
      }),
    ),
  }),
)
const noLLMServer = testEffect(makeHttpNoLLMServer())
const raceNoLLMServer = testEffect(makeHttpNoLLMServer({ processor: "blocking" }))
const withMcpInstructions = testEffect(
  makeHttp({
    mcpInstructions: [
      {
        name: "guide-server",
        instructions: "Use lookup before mutate.",
        tools: ["guide-server_lookup"],
      },
    ],
  }),
)
const withMcpServers = testEffect(makeHttp({ mcpServers: ["guide server", "hidden"] }))
const unix = process.platform !== "win32" ? it.instance : it.instance.skip
const unixNoLLMServer = process.platform !== "win32" ? noLLMServer.instance : noLLMServer.instance.skip

// Config that registers a custom "test" provider with a "test-model" model
// so provider model lookup succeeds inside the loop.
const cfg = {
  provider: {
    test: {
      name: "Test",
      id: "test",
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
      options: {
        apiKey: "test-key",
        baseURL: "http://localhost:1/v1",
      },
    },
  },
}

function providerCfg(url: string) {
  return {
    ...cfg,
    provider: {
      ...cfg.provider,
      test: {
        ...cfg.provider.test,
        options: {
          ...cfg.provider.test.options,
          baseURL: url,
        },
      },
    },
  }
}

function jolliProviderCfg(url: string) {
  return {
    ...cfg,
    provider: {
      [jolliRef.providerID]: {
        ...cfg.provider.test,
        id: jolliRef.providerID,
        options: {
          ...cfg.provider.test.options,
          baseURL: url,
        },
      },
    },
  }
}

const writeText = Effect.fn("test.writeText")(function* (file: string, text: string) {
  const fs = yield* FSUtil.Service
  yield* fs.writeWithDirs(file, text)
})

const writeConfig = Effect.fn("test.writeConfig")(function* (dir: string, config: Partial<ConfigV1.Info>) {
  yield* writeText(
    path.join(dir, "jollicode.json"),
    JSON.stringify({ $schema: "https://jolli.ai/config.json", ...config }),
  )
})

const useServerConfig = Effect.fn("test.useServerConfig")(function* (config: (url: string) => Partial<ConfigV1.Info>) {
  const { directory: dir } = yield* TestInstance
  const llm = yield* TestLLMServer
  yield* writeConfig(dir, config(llm.url))
  return { dir, llm }
})

// Wait for a session's runner to enter a busy state. SessionStatus is flipped
// inside Runner.startShell's serialized transition, so cancel can't no-op once
// we observe it.
const waitForBusy = (sessionID: SessionID, duration: Duration.Input = "2 seconds") =>
  pollWithTimeout(
    Effect.gen(function* () {
      const status = yield* SessionStatus.Service
      const s = yield* status.get(sessionID)
      return s.type === "busy" ? (true as const) : undefined
    }),
    `session ${sessionID} never became busy`,
    duration,
  )

const hasBash = Effect.sync(() => Bun.which("bash") !== null)

const deferredAsPromise = <A>(deferred: Deferred.Deferred<A>): PromiseLike<A> => ({
  then: (onfulfilled, onrejected) => {
    Effect.runFork(
      Deferred.await(deferred).pipe(
        Effect.match({
          onFailure: (error) => {
            onrejected?.(error)
          },
          onSuccess: (value) => {
            onfulfilled?.(value)
          },
        }),
      ),
    )
    return deferredAsPromise(deferred) as PromiseLike<never>
  },
})

function defer<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const succeedVoid = (deferred: Deferred.Deferred<void>) => {
  Effect.runSync(Deferred.succeed(deferred, void 0).pipe(Effect.ignore))
}

const user = Effect.fn("test.user")(function* (sessionID: SessionID, text: string) {
  const session = yield* Session.Service
  const msg = yield* session.updateMessage({
    id: MessageID.ascending(),
    role: "user",
    sessionID,
    agent: "build",
    model: ref,
    time: { created: Date.now() },
  })
  yield* session.updatePart({
    id: PartID.ascending(),
    messageID: msg.id,
    sessionID,
    type: "text",
    text,
  })
  return msg
})

const seed = Effect.fn("test.seed")(function* (sessionID: SessionID, opts?: { finish?: string }) {
  const session = yield* Session.Service
  const msg = yield* user(sessionID, "hello")
  const assistant: SessionV1.Assistant = {
    id: MessageID.ascending(),
    role: "assistant",
    parentID: msg.id,
    sessionID,
    mode: "build",
    agent: "build",
    cost: 0,
    path: { cwd: "/tmp", root: "/tmp" },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    modelID: ref.modelID,
    providerID: ref.providerID,
    time: { created: Date.now() },
    ...(opts?.finish ? { finish: opts.finish } : {}),
  }
  yield* session.updateMessage(assistant)
  yield* session.updatePart({
    id: PartID.ascending(),
    messageID: assistant.id,
    sessionID,
    type: "text",
    text: "hi there",
  })
  return { user: msg, assistant }
})

const addSubtask = (sessionID: SessionID, messageID: MessageID, model = ref) =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    yield* session.updatePart({
      id: PartID.ascending(),
      messageID,
      sessionID,
      type: "subtask",
      prompt: "look into the cache key path",
      description: "inspect bug",
      agent: "general",
      model,
    })
  })

const boot = Effect.fn("test.boot")(function* (input?: { title?: string }) {
  const config = yield* Config.Service
  const prompt = yield* SessionPrompt.Service
  const run = yield* SessionRunState.Service
  const sessions = yield* Session.Service
  yield* config.get()
  const chat = yield* sessions.create(input ?? { title: "Pinned" })
  return { prompt, run, sessions, chat }
})

// Loop semantics

noLLMServer.instance(
  "loop exits immediately when last assistant has stop finish",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* seed(chat.id, { finish: "stop" })

      const result = yield* prompt.loop({ sessionID: chat.id })
      expect(result.info.role).toBe("assistant")
      if (result.info.role === "assistant") expect(result.info.finish).toBe("stop")
    }),
  { config: cfg },
)

noLLMServer.instance(
  "loop exits for a completed parent turn with nonmonotonic message IDs",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      const userID = MessageID.make("msg_z_user")
      const assistantID = MessageID.make("msg_a_assistant")
      yield* sessions.updateMessage({
        id: userID,
        role: "user",
        sessionID: chat.id,
        agent: "build",
        model: ref,
        time: { created: 100 },
      })
      yield* sessions.updateMessage({
        id: assistantID,
        role: "assistant",
        parentID: userID,
        sessionID: chat.id,
        mode: "build",
        agent: "build",
        cost: 0,
        path: { cwd: "/tmp", root: "/tmp" },
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: ref.modelID,
        providerID: ref.providerID,
        time: { created: 200, completed: 201 },
        finish: "stop",
      })

      const result = yield* prompt.loop({ sessionID: chat.id })

      expect(result.info.id).toBe(assistantID)
    }),
  { config: cfg },
)

it.instance("loop exits without an LLM request for interrupted orphan tool calls", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const seeded = yield* seed(chat.id, { finish: "stop" })
    yield* sessions.updatePart({
      id: PartID.ascending(),
      messageID: seeded.assistant.id,
      sessionID: chat.id,
      type: "tool",
      callID: "interrupted-call",
      tool: "edit",
      state: {
        status: "error",
        input: {},
        error: "Tool execution aborted",
        metadata: { interrupted: true },
        time: { start: 1, end: 2 },
      },
    })

    const result = yield* prompt.loop({ sessionID: chat.id })
    expect(result.info.id).toBe(seeded.assistant.id)
    expect(yield* llm.hits).toHaveLength(0)
  }),
)

it.instance("loop calls LLM and returns assistant message", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      typed: "student",
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.text("world")

    const result = yield* prompt.loop({ sessionID: chat.id })
    expect(result.info.role).toBe("assistant")
    const parts = result.parts.filter((p) => p.type === "text")
    expect(parts.some((p) => p.type === "text" && p.text === "world")).toBe(true)
    expect(yield* llm.hits).toHaveLength(1)
  }),
)

withMcpInstructions.instance(
  "loop includes MCP instructions in model system context",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* llm.hang
      yield* user(chat.id, "hello")

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* awaitWithTimeout(llm.wait(1), "timed out waiting for MCP instruction request", "10 seconds")

      const hits = yield* llm.hits
      const body = JSON.stringify(hits[0]?.body)
      expect(body).toContain('<server name=\\"guide-server\\">')
      expect(body).toContain("Use lookup before mutate.")
      yield* Fiber.interrupt(fiber)
    }),
  15_000,
)

it.instance("legacy prompt emits message events without session.next events", () =>
  Effect.gen(function* () {
    const events = yield* EventV2Bridge.Service
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Pinned",
      agent: "plan",
      model: { providerID: ProviderV2.ID.make("old"), id: ModelV2.ID.make("old-model") },
    })
    const seen: string[] = []
    const off = yield* events.listen((event) => {
      seen.push(event.type)
      return Effect.void
    })

    const first = yield* prompt.prompt({
      typed: "student",
      sessionID: chat.id,
      agent: "build",
      model: ref,
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    const second = yield* prompt.prompt({
      typed: "student",
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "again" }],
    })
    yield* off

    expect(first.info.role).toBe("user")
    expect(second.info.role).toBe("user")
    if (first.info.role === "user" && second.info.role === "user") {
      expect(first.info.model).toEqual(ref)
      expect(second.info.model).toEqual(ref)
    }
    expect(yield* sessions.get(chat.id)).toMatchObject({
      agent: "build",
      model: { providerID: ref.providerID, id: ref.modelID },
    })
    expect(seen).toContain(Session.Event.Updated.type)
    expect(seen).toContain(MessageV2.Event.Updated.type)
    expect(seen).toContain(MessageV2.Event.PartUpdated.type)
    expect(seen.filter((type) => type.startsWith("session.next."))).toEqual([])
  }),
)

it.instance("loop surfaces content-filter finishes as session errors", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const events = yield* EventV2Bridge.Service
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const errors: NonNullable<SessionV1.Assistant["error"]>[] = []
    const expected = {
      name: "ContentFilterError",
      data: { message: "The response was blocked by the provider's content filter" },
    } satisfies NonNullable<SessionV1.Assistant["error"]>
    const off = yield* events.listen((event) => {
      if (event.type !== Session.Event.Error.type) return Effect.void
      const data = event.data as typeof Session.Event.Error.data.Type
      if (data.sessionID === chat.id && data.error) errors.push(data.error)
      return Effect.void
    })

    yield* prompt.prompt({
      typed: "student",
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.push(reply().text("partial response").contentFilter())

    const result = yield* prompt.loop({ sessionID: chat.id })
    const stored = yield* MessageV2.get({ sessionID: chat.id, messageID: result.info.id })
    yield* off

    expect(yield* llm.hits).toHaveLength(1)
    expect(result.info.role).toBe("assistant")
    expect(stored.info.role).toBe("assistant")
    if (result.info.role === "assistant" && stored.info.role === "assistant") {
      expect(result.info.finish).toBe("content-filter")
      expect(result.info.error).toEqual(expected)
      expect(stored.info.error).toEqual(result.info.error)
      expect(errors).toContainEqual(expected)
    }
    expect(result.parts).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "text", text: "partial response" })]),
    )
  }),
)

it.instance("loop stops provider overflow instead of auto-compacting when disabled", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({
      ...providerCfg(url),
      compaction: { auto: false },
    }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })

    yield* llm.error(413, { error: { message: "request entity too large" } })
    yield* prompt.prompt({
      typed: "student",
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })

    const result = yield* prompt.loop({ sessionID: chat.id })
    const messages = yield* sessions.messages({ sessionID: chat.id })

    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.info.error?.name).toBe("ContextOverflowError")
      expect(result.info.finish).toBe("error")
    }
    expect(messages.some((message) => message.parts.some((part) => part.type === "compaction"))).toBe(false)
  }),
)

noLLMServer.instance.skip(
  "prompt emits v2 prompted and synthetic events (v2 projector disabled)",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })

      yield* prompt.prompt({
        typed: "student",
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [
          { type: "text", text: "hello v2" },
          {
            type: "file",
            mime: "text/plain",
            filename: "note.txt",
            url: "data:text/plain;base64,bm90ZSBjb250ZW50",
          },
        ],
      })

      const messages = yield* SessionV2.Service.use((session) => session.messages({ sessionID: chat.id })).pipe(
        Effect.provide(
          LayerNode.compile(SessionV2.node, [
            [SessionExecution.node, SessionExecution.noopLayer],
            [LocationServiceMap.node, locationServiceMapLayer],
          ]),
        ),
      )
      const { db } = yield* Database.Service
      const row = yield* db
        .select()
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, chat.id))
        .get()
        .pipe(Effect.orDie)
      expect(messages.find((message) => message.type === "user")).toMatchObject({ type: "user", text: "hello v2" })
      expect(typeof row?.data.time.created).toBe("number")
      expect(messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "synthetic", text: expect.stringContaining("Called the Read tool") }),
          expect.objectContaining({ type: "synthetic", text: "note content" }),
        ]),
      )
    }),
  { config: cfg },
)

it.instance("static loop returns assistant text through local provider", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Prompt provider",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })

    yield* prompt.prompt({
      typed: "student",
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })

    yield* llm.text("world")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(result.info.role).toBe("assistant")
    expect(result.parts.some((part) => part.type === "text" && part.text === "world")).toBe(true)
    expect(yield* llm.hits).toHaveLength(1)
    expect(yield* llm.pending).toBe(0)
  }),
)

it.instance("static loop consumes queued replies across turns", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Prompt provider turns",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })

    yield* prompt.prompt({
      typed: "student",
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello one" }],
    })

    yield* llm.text("world one")

    const first = yield* prompt.loop({ sessionID: session.id })
    expect(first.info.role).toBe("assistant")
    expect(first.parts.some((part) => part.type === "text" && part.text === "world one")).toBe(true)

    yield* prompt.prompt({
      typed: "student",
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello two" }],
    })

    yield* llm.text("world two")

    const second = yield* prompt.loop({ sessionID: session.id })
    expect(second.info.role).toBe("assistant")
    expect(second.parts.some((part) => part.type === "text" && part.text === "world two")).toBe(true)

    expect(yield* llm.hits).toHaveLength(2)
    expect(yield* llm.pending).toBe(0)
  }),
)

it.instance("loop continues when finish is tool-calls", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      typed: "student",
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.tool("first", { value: "first" })
    yield* llm.text("second")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(yield* llm.calls).toBe(2)
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.parts.some((part) => part.type === "text" && part.text === "second")).toBe(true)
      expect(result.info.finish).toBe("stop")
    }
  }),
)

it.instance("loop continues when finish is unknown", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      typed: "student",
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.push(reply())
    yield* llm.text("second")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(yield* llm.calls).toBe(2)
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.parts.some((part) => part.type === "text" && part.text === "second")).toBe(true)
      expect(result.info.finish).toBe("stop")
    }
  }),
)

it.instance("glob tool keeps instance context during prompt runs", () =>
  Effect.gen(function* () {
    const { dir, llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Glob context",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    const file = path.join(dir, "probe.txt")
    yield* writeText(file, "probe")

    yield* prompt.prompt({
      typed: "student",
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "find text files" }],
    })
    yield* llm.tool("glob", { pattern: "**/*.txt" })
    yield* llm.text("done")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(result.info.role).toBe("assistant")

    const msgs = yield* MessageV2.filterCompactedEffect(session.id)
    const tool = msgs
      .flatMap((msg) => msg.parts)
      .find(
        (part): part is CompletedToolPart =>
          part.type === "tool" && part.tool === "glob" && part.state.status === "completed",
      )
    if (!tool) return

    expect(tool.state.output).toContain(file)
    expect(tool.state.output).not.toContain("No context found for instance")
    expect(result.parts.some((part) => part.type === "text" && part.text === "done")).toBe(true)
  }),
)

it.instance("loop continues when finish is stop but assistant has tool parts", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      typed: "student",
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.push(reply().tool("first", { value: "first" }).stop())
    yield* llm.text("second")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(yield* llm.calls).toBe(2)
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.parts.some((part) => part.type === "text" && part.text === "second")).toBe(true)
      expect(result.info.finish).toBe("stop")
    }
  }),
)

it.instance("failed subtask preserves metadata on error tool state", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({
      ...providerCfg(url),
      agent: {
        general: {
          model: "test/missing-model",
        },
      },
    }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* llm.tool("task", {
      description: "inspect bug",
      prompt: "look into the cache key path",
      subagent_type: "general",
    })
    yield* llm.text("done")
    const msg = yield* user(chat.id, "hello")
    yield* addSubtask(chat.id, msg.id)

    const result = yield* prompt.loop({ sessionID: chat.id })
    expect(result.info.role).toBe("assistant")
    expect(yield* llm.calls).toBe(2)

    const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
    const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
    expect(taskMsg?.info.role).toBe("assistant")
    if (!taskMsg || taskMsg.info.role !== "assistant") return

    const tool = errorTool(taskMsg.parts)
    if (!tool) return

    expect(tool.state.error).toContain("Tool execution failed")
    expect(tool.state.metadata).toBeDefined()
    expect(tool.state.metadata?.sessionId).toBeDefined()
    expect(tool.state.metadata?.model).toEqual({
      providerID: ProviderV2.ID.make("test"),
      modelID: ModelV2.ID.make("missing-model"),
    })
  }),
)

it.instance("subtask child inherits parent session external_directory allow", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Parent",
      permission: [{ permission: "external_directory", pattern: "/tmp/allowed/*", action: "allow" }],
    })
    yield* llm.text("done")
    const msg = yield* user(chat.id, "hello")
    yield* addSubtask(chat.id, msg.id)

    yield* prompt.loop({ sessionID: chat.id })

    const kids = yield* sessions.children(chat.id)
    expect(kids).toHaveLength(1)
    const child = kids[0]!
    const rules = child.permission ?? []
    expect(rules).toEqual(
      expect.arrayContaining([{ permission: "external_directory", pattern: "/tmp/allowed/*", action: "allow" }]),
    )
    expect(Permission.evaluate("external_directory", "/tmp/allowed/file", rules).action).toBe("allow")
    expect(Permission.evaluate("task", "anything", rules).action).toBe("deny")
  }),
)

it.instance("subtask uses independent zero-based Jolli identities and inherits the course binding", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(jolliProviderCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Pinned",
      metadata: {
        jolli: {
          courseId: "7",
          assistantId: "12",
        },
      },
    })
    const msg = yield* prompt.prompt({
      typed: "student",
      sessionID: chat.id,
      agent: "build",
      model: jolliRef,
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* addSubtask(chat.id, msg.info.id, jolliRef)
    yield* llm.text("child response")
    yield* llm.text("parent response")

    yield* prompt.loop({ sessionID: chat.id })

    const hits = yield* llm.hits
    const parent = hits.find((hit) => hit.headers["x-jolli-conversation-id"] === chat.id)
    const child = hits.find((hit) => hit.headers["x-jolli-parent-session-id"] === chat.id)
    expect(hits).toHaveLength(2)
    expect(parent).toBeDefined()
    expect(child).toBeDefined()
    expect(parent?.headers["x-jolli-step-index"]).toBe("0")
    expect(child?.headers["x-jolli-step-index"]).toBe("0")
    expect(parent?.headers["x-jolli-request-id"]).toEndWith(":0")
    expect(child?.headers["x-jolli-request-id"]).toEndWith(":0")
    expect(child?.headers["x-jolli-conversation-id"]).not.toBe(chat.id)
    expect(child?.headers["x-jolli-turn-id"]).not.toBe(parent?.headers["x-jolli-turn-id"])
    expect(child?.headers["x-jolli-attempt-id"]).not.toBe(parent?.headers["x-jolli-attempt-id"])
    for (const hit of hits) {
      expect(hit.headers["x-jolli-space-id"]).toBe("7")
      expect(hit.headers["x-jolli-assistant-id"]).toBe("12")
    }
  }),
)

const isTitleHit = (hit: { readonly body: unknown }) =>
  JSON.stringify(hit.body).includes("Generate a title for this conversation")

/** A first turn of a session with no title yet, so its loop asks the model for one. */
const untitledTurn = Effect.fn("test.untitledTurn")(function* (model: typeof ref) {
  const prompt = yield* SessionPrompt.Service
  const sessions = yield* Session.Service
  const chat = yield* sessions.create({ metadata: { jolli: { courseId: "acme:main:7", assistantId: "acme:main:12" } } })
  yield* prompt.prompt({
    typed: "student",
    sessionID: chat.id,
    agent: "build",
    model,
    noReply: true,
    parts: [{ type: "text", text: "hello" }],
  })
  return chat
})

/** A second turn, run to its end: a title the first turn asked for has long arrived by then. */
const followUpTurn = Effect.fn("test.followUpTurn")(function* (sessionID: SessionID, model: typeof ref) {
  const prompt = yield* SessionPrompt.Service
  yield* prompt.prompt({
    typed: "student",
    sessionID,
    agent: "build",
    model,
    noReply: true,
    parts: [{ type: "text", text: "again" }],
  })
  yield* prompt.loop({ sessionID })
})

it.instance("a Jolli title is asked for once the gateway admits the first step, naming its kind, session and org", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(jolliProviderCfg)
    const prompt = yield* SessionPrompt.Service
    const chat = yield* untitledTurn(jolliRef)
    // The step's response has begun, so the gateway holds the session, but its body is held: the title
    // arrives while the step is still running, never held up by it.
    const gate = yield* Deferred.make<void>()
    yield* llm.hold("done", deferredAsPromise(gate))

    const run = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
    yield* llm.wait(2)
    const hits = yield* llm.hits
    expect(hits.map(isTitleHit)).toEqual([false, true])
    yield* Deferred.succeed(gate, undefined)
    yield* Fiber.join(run)

    const titled = hits[1]
    expect(titled?.headers["x-jolli-request-kind"]).toBe("title")
    expect(titled?.headers["x-jolli-conversation-id"]).toBe(chat.id)
    expect(titled?.headers["x-jolli-org-scope"]).toBe("1")
    expect(titled?.headers["x-tenant-slug"]).toBe("acme")
    expect(titled?.headers["x-org-slug"]).toBe("main")
    expect(titled?.headers["x-jolli-turn-id"]).toBeUndefined()
    expect(titled?.headers["x-jolli-input-text"]).toBeUndefined()
  }),
)

it.instance("a Jolli title is not asked for when the gateway refuses the first step", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(jolliProviderCfg)
    const prompt = yield* SessionPrompt.Service
    const chat = yield* untitledTurn(jolliRef)
    yield* llm.error(403, { error: { message: "not admitted" } })
    yield* prompt.loop({ sessionID: chat.id })
    yield* followUpTurn(chat.id, jolliRef)

    expect((yield* llm.hits).map(isTitleHit)).toEqual([false, false])
  }),
)

it.instance("another provider's title is asked for at once, whatever becomes of the first step", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const chat = yield* untitledTurn(ref)
    yield* llm.error(403, { error: { message: "refused" } })
    yield* prompt.loop({ sessionID: chat.id })
    yield* llm.wait(2)

    expect((yield* llm.hits).filter(isTitleHit)).toHaveLength(1)
  }),
)

/**
 * A first turn, then a second message the student undoes. The message after it commits the undo, so
 * the session is left where the next step has to tell the gateway its transcript is shorter.
 */
const undoneTurn = Effect.fn("test.undoneTurn")(function* (model: typeof ref) {
  const llm = yield* TestLLMServer
  const prompt = yield* SessionPrompt.Service
  const sessions = yield* Session.Service
  const chat = yield* sessions.create({
    title: "Pinned",
    permission: [{ permission: "*", pattern: "*", action: "allow" }],
    ...(model === jolliRef ? { metadata: { jolli: { courseId: "7", assistantId: "12" } } } : {}),
  })
  const input = { typed: "student" as const, sessionID: chat.id, agent: "build", model }
  yield* llm.text("first answer")
  yield* prompt.prompt({ ...input, parts: [{ type: "text", text: "first" }] })
  yield* llm.text("undone answer")
  yield* prompt.prompt({ ...input, parts: [{ type: "text", text: "undone" }] })
  const messages = yield* sessions.messages({ sessionID: chat.id }).pipe(Effect.orDie)
  const undone = messages.findLast((message) => message.info.role === "user")
  if (!undone) throw new Error("Expected an admitted user message to undo")
  yield* sessions.setRevert({ sessionID: chat.id, summary: undefined, revert: { messageID: undone.info.id } })
  yield* prompt.prompt({ ...input, noReply: true, parts: [{ type: "text", text: "instead" }] })
  return { chat, undone, sent: (yield* llm.hits).length }
})

it.instance("the first Jolli step after an undo names where it cut the conversation, the next does not", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(jolliProviderCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const { chat, undone, sent } = yield* undoneTurn(jolliRef)
    // Kept in the session row, so a restart before the next step does not lose it.
    expect(revertedFromQueueOf(yield* sessions.get(chat.id))[0].anchors[0].from).toBe(undone.info.id)

    yield* llm.push(
      reply()
        .tool("glob", { pattern: "**/*.txt" })
        .headers({ [JOLLI_REVERT_APPLIED_HEADER]: "1" }),
    )
    yield* llm.text("done")
    yield* prompt.loop({ sessionID: chat.id })

    const steps = (yield* llm.hits).slice(sent)
    expect(steps.map((hit) => hit.headers[JOLLI_REVERTED_FROM_HEADER] ?? "")).toEqual([undone.info.id, ""])
    expect((yield* sessions.get(chat.id)).metadata?.[REVERTED_FROM_KEY]).toBeUndefined()
  }),
)

it.instance("an undo is still named after the gateway refused the step that carried it", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(jolliProviderCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const { chat, undone, sent } = yield* undoneTurn(jolliRef)

    yield* llm.error(403, { error: { message: "not admitted" } })
    yield* prompt.loop({ sessionID: chat.id })
    expect(revertedFromQueueOf(yield* sessions.get(chat.id))[0].anchors[0].from).toBe(undone.info.id)
    yield* llm.push(
      reply()
        .text("done")
        .stop()
        .headers({ [JOLLI_REVERT_APPLIED_HEADER]: "1" }),
    )
    yield* followUpTurn(chat.id, jolliRef)

    const steps = (yield* llm.hits).slice(sent)
    expect(steps.map((hit) => hit.headers[JOLLI_REVERTED_FROM_HEADER])).toEqual([undone.info.id, undone.info.id])
    expect((yield* sessions.get(chat.id)).metadata?.[REVERTED_FROM_KEY]).toBeUndefined()
  }),
)

it.instance("a successful Jolli step without a revert acknowledgement keeps the position for the next step", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(jolliProviderCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const { chat, undone, sent } = yield* undoneTurn(jolliRef)

    yield* llm.tool("glob", { pattern: "**/*.txt" })
    yield* llm.text("done")
    yield* prompt.loop({ sessionID: chat.id })

    const steps = (yield* llm.hits).slice(sent)
    expect(steps.map((hit) => hit.headers[JOLLI_REVERTED_FROM_HEADER])).toEqual([undone.info.id, undone.info.id])
    expect(revertedFromQueueOf(yield* sessions.get(chat.id))[0].anchors[0].from).toBe(undone.info.id)
  }),
)

it.instance("consumes a revert receipt from a failed gateway response before starting the next Jolli step", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(jolliProviderCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const { chat, undone, sent } = yield* undoneTurn(jolliRef)
    const marker = revertedFromQueueOf(yield* sessions.get(chat.id))[0]
    yield* llm.push(
      httpError(
        503,
        { error: { message: "Gateway unavailable" } },
        {
          "retry-after": "0",
          [JOLLI_REVERT_RESULTS_HEADER]: encodeURIComponent(
            JSON.stringify([{ revision: marker.revision, status: "applied" }]),
          ),
        },
      ),
      reply().tool("glob", { pattern: "**/*.txt" }),
      reply().text("Done").stop(),
    )
    yield* prompt.loop({ sessionID: chat.id })

    const steps = (yield* llm.hits).slice(sent)
    expect(steps[0].headers[JOLLI_REVERTED_FROM_HEADER]).toBe(undone.info.id)
    expect(steps.at(-1)?.headers[JOLLI_REVERT_QUEUE_HEADER]).toBeUndefined()
    expect(revertedFromQueueOf(yield* sessions.get(chat.id))).toEqual([])
  }),
)

it.instance(
  "sends both cuts when a gateway step may have recorded a new turn without acknowledging the first undo",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(jolliProviderCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const { chat, undone, sent } = yield* undoneTurn(jolliRef)
      const first = revertedFromQueueOf(yield* sessions.get(chat.id))[0]
      yield* llm.error(403, { error: { message: "the next model request failed" } })
      yield* prompt.loop({ sessionID: chat.id })
      const history = yield* sessions.messages({ sessionID: chat.id }).pipe(Effect.orDie)
      const failed = history.findLast((message) => message.info.role === "user")
      if (!failed) throw new Error("Expected the user message named by the failed step")
      yield* sessions.setRevert({ sessionID: chat.id, summary: undefined, revert: { messageID: failed.info.id } })
      yield* prompt.prompt({
        typed: "student",
        sessionID: chat.id,
        agent: "build",
        model: jolliRef,
        noReply: true,
        parts: [{ type: "text", text: "Try a different question" }],
      })

      const queue = revertedFromQueueOf(yield* sessions.get(chat.id))
      expect(queue.map((marker) => marker.anchors[0].from)).toEqual([undone.info.id, failed.info.id])
      expect(queue[0].revision).toBe(first.revision)
      yield* llm.push(
        reply()
          .text("Done")
          .stop()
          .headers({
            [JOLLI_REVERT_RESULTS_HEADER]: encodeURIComponent(
              JSON.stringify(queue.map((marker) => ({ revision: marker.revision, status: "applied" }))),
            ),
          }),
      )
      yield* prompt.loop({ sessionID: chat.id })
      const steps = (yield* llm.hits).slice(sent)
      expect(steps.map((hit) => JSON.parse(decodeURIComponent(hit.headers[JOLLI_REVERT_QUEUE_HEADER])))).toEqual([
        [first],
        queue,
      ])
      expect(revertedFromQueueOf(yield* sessions.get(chat.id))).toEqual([])
    }),
)

it.instance("a session on another provider never stores or names an undo", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const { chat } = yield* undoneTurn(ref)
    expect((yield* sessions.get(chat.id)).metadata?.[REVERTED_FROM_KEY]).toBeUndefined()

    yield* llm.text("done")
    yield* prompt.loop({ sessionID: chat.id })

    const hits = yield* llm.hits
    expect(hits.length).toBeGreaterThan(1)
    for (const hit of hits) expect(hit.headers[JOLLI_REVERTED_FROM_HEADER]).toBeUndefined()
  }),
)

it.instance("a name given while the title is being written stands", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(jolliProviderCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* untitledTurn(jolliRef)
    // The step is not answered until the student has renamed the session, so the loop read it untitled.
    const gate = yield* Deferred.make<void>()
    yield* llm.push(reply().admit(deferredAsPromise(gate)).text("done").stop())

    const run = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
    yield* llm.wait(1)
    yield* sessions.setTitle({ sessionID: chat.id, title: "My own name" })
    yield* Deferred.succeed(gate, undefined)
    yield* Fiber.join(run)
    yield* llm.wait(2)
    yield* followUpTurn(chat.id, jolliRef)

    expect((yield* llm.hits).map(isTitleHit)).toEqual([false, true, false])
    expect((yield* sessions.get(chat.id)).title).toBe("My own name")
  }),
)

const commandSubtask = Effect.fn("test.commandSubtask")(function* (model: typeof ref, parentID?: SessionID) {
  const prompt = yield* SessionPrompt.Service
  const sessions = yield* Session.Service
  const chat = yield* sessions.create({ title: "Pinned", parentID })
  const msg = yield* prompt.prompt({
    typed: "student",
    sessionID: chat.id,
    agent: "build",
    model: jolliRef,
    noReply: true,
    parts: [{ type: "text", text: "hello" }],
  })
  yield* sessions.updatePart({
    id: PartID.ascending(),
    messageID: msg.info.id,
    sessionID: chat.id,
    type: "subtask",
    prompt: "review the diff",
    description: "review",
    agent: "general",
    model,
    command: "review",
  })
  return { prompt, chat }
})

it.instance("a slash-command subtask on Jolli attributes its command to the child session", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(jolliProviderCfg)
    const { prompt, chat } = yield* commandSubtask(jolliRef)
    yield* llm.text("child response")
    yield* llm.text("parent response")

    yield* prompt.loop({ sessionID: chat.id })

    const hits = yield* llm.hits
    const parent = hits.find((hit) => hit.headers["x-jolli-conversation-id"] === chat.id)
    const child = hits.find((hit) => hit.headers["x-jolli-parent-session-id"] === chat.id)
    // Counted once, on the child: it does the command's work.
    expect(child?.headers["x-jolli-command"]).toBe("review")
    expect(parent?.headers["x-jolli-command"]).toBeUndefined()
  }),
)

withTaskModes.instance("a headerless model step reads the policy for the session's course organization", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(jolliProviderCfg)
    const sessions = yield* Session.Service
    const prompt = yield* SessionPrompt.Service
    for (const [org, mode] of [
      ["courses", "enforce"],
      ["other", "shadow"],
    ] as const) {
      const chat = yield* sessions.create({
        title: "Pinned",
        metadata: { jolli: { courseId: `acme:${org}:7`, assistantId: `acme:${org}:12` } },
      })
      yield* llm.text("done")
      const answer = yield* prompt.prompt({
        typed: "student",
        sessionID: chat.id,
        agent: "build",
        model: jolliRef,
        parts: [{ type: "text", text: "Read my notes" }],
      })
      const binding = EgressSteps.of(chat.id, answer.info.id)
      expect(binding).toMatchObject({ mode: "unknown", rules: "", key: undefined })
      expect(yield* EgressSteps.mode(binding)).toBe(mode)
    }
  }),
)

withTaskModes.instance(
  "a slash-command subtask off Jolli attributes its command to the parent's follow-up turn",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig((url) => ({
        ...cfg,
        provider: { ...providerCfg(url).provider, ...jolliProviderCfg(url).provider },
      }))
      const { prompt, chat } = yield* commandSubtask(ref)
      yield* llm.text("child response")
      yield* llm.text("parent response")

      yield* prompt.loop({ sessionID: chat.id })

      const hits = yield* llm.hits
      expect(hits).toHaveLength(2)
      const parent = hits.find((hit) => hit.headers["x-jolli-conversation-id"] === chat.id)
      expect(parent?.headers["x-jolli-command"]).toBe("review")
      expect(hits.filter((hit) => hit.headers["x-jolli-command"] !== undefined)).toHaveLength(1)
    }),
  30_000,
)

withTaskModes.instance(
  "a Jolli slash command blocks a personal model override under its course's enforce mode",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig((url) => ({
        ...cfg,
        provider: { ...providerCfg(url).provider, ...jolliProviderCfg(url).provider },
        command: {
          review: { template: "Review the notes", subtask: true, agent: "general", model: "test/test-model" },
        },
      }))
      const sessions = yield* Session.Service
      const prompt = yield* SessionPrompt.Service
      const chat = yield* sessions.create({
        title: "Pinned",
        metadata: { jolli: { courseId: "acme:courses:7", assistantId: "acme:courses:12" } },
      })
      yield* llm.text("done")
      yield* llm.text("done")
      yield* prompt.command({
        sessionID: chat.id,
        command: "review",
        arguments: "",
        agent: "build",
        model: `${jolliRef.providerID}/${jolliRef.modelID}`,
      })

      expect((yield* llm.hits).map((hit) => hit.headers["x-jolli-conversation-id"])).toEqual([chat.id])
      expect(yield* sessions.children(chat.id)).toHaveLength(0)
      const messages = yield* sessions.messages({ sessionID: chat.id })
      expect(errorTool(messages.flatMap((message) => message.parts))?.state.error).toContain("Jolli provider")
    }),
  30_000,
)

it.instance("a slash-command subtask whose child never runs still attributes its command, on the parent", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(jolliProviderCfg)
    const sessions = yield* Session.Service
    // Already a subagent session, so TaskTool hits the depth limit before the child admits a prompt.
    const root = yield* sessions.create({ title: "Root" })
    const { prompt, chat } = yield* commandSubtask(jolliRef, root.id)
    yield* llm.text("parent response")

    yield* prompt.loop({ sessionID: chat.id })

    const hits = yield* llm.hits
    expect(hits).toHaveLength(1)
    expect(hits[0]?.headers["x-jolli-conversation-id"]).toBe(chat.id)
    expect(hits[0]?.headers["x-jolli-command"]).toBe("review")
  }),
)

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex")

it.instance("keeps student attachment submissions distinct from generated prompts after storage", () =>
  Effect.gen(function* () {
    yield* useServerConfig(jolliProviderCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const providers = yield* ProviderSvc.Service
    const model = yield* providers.getModel(jolliRef.providerID, jolliRef.modelID)
    const chat = yield* sessions.create({ title: "Attachment origins" })
    const file = {
      type: "file",
      mime: "text/plain",
      filename: "note.txt",
      url: "data:text/plain,note%20content",
    } as const
    const submit = Effect.fnUntraced(function* (typed: "student" | "agent", parts: SessionPrompt.PromptInput["parts"]) {
      const message = yield* prompt.prompt({
        typed,
        parts,
        sessionID: chat.id,
        model: jolliRef,
        noReply: true,
        messageID: MessageID.ascending(),
      })
      return yield* MessageV2.get({ sessionID: chat.id, messageID: message.info.id })
    })
    const attachment = yield* submit("student", [file])
    const image = yield* submit("student", [
      {
        type: "file",
        mime: "image/png",
        url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC",
      },
    ])
    const mixed = yield* submit("student", [file, { type: "text", text: "review" }])
    const generated = yield* submit("agent", [{ type: "text", text: "background result" }])

    expect(JolliInput.agentWrote(attachment)).toBe(false)
    expect(image.parts.map((part) => part.type)).toEqual(["file"])
    const first = JolliInput.studentInput(attachment)?.id
    const second = JolliInput.studentInput(image)?.id
    expect(first).toBeDefined()
    expect(first).not.toBe(attachment.info.id)
    expect(second).toBeDefined()
    expect(second! > first!).toBe(true)
    expect(JolliInput.studentInput(mixed)?.id).toBeDefined()
    expect(JolliInput.agentWrote(generated)).toBe(true)
    expect(JolliInput.studentInput(generated)).toBeUndefined()

    const messages = yield* MessageV2.toModelMessagesEffect([attachment, mixed, generated], model)
    expect(JolliInput.agentHeader(messages)).toBe(sha256("background result"))
    expect(JolliInput.header(messages)).toBe(sha256("review"))
  }),
)

it.instance(
  "a repeated prompt ID keeps its original admission and cannot move between sessions",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const admissions = yield* sessions.admissions
      const first = yield* sessions.create({ title: "Original" })
      const second = yield* sessions.create({ title: "Other" })
      const input = {
        sessionID: first.id,
        messageID: MessageID.ascending(),
        model: ref,
        typed: "student" as const,
        noReply: true,
        parts: [{ type: "text" as const, text: "hello" }],
      }
      const before = yield* admissions.watermark()
      const [original, concurrent] = yield* Effect.all([prompt.prompt(input), prompt.prompt(input)], { concurrency: 2 })
      expect(concurrent).toEqual(original)
      expect(yield* admissions.watermark()).toBe(before + 1)
      const admitted = yield* admissions.latest(first.id)
      const retry = yield* prompt.prompt(input)
      expect(yield* admissions.latest(first.id)).toBe(admitted)
      expect(JolliInput.studentInput(retry)).toEqual(JolliInput.studentInput(original))
      const result = yield* prompt.prompt({ ...input, sessionID: second.id }).pipe(Effect.exit)
      expect(Exit.isFailure(result)).toBe(true)
      const stored = yield* MessageV2.get({ sessionID: first.id, messageID: input.messageID })
      expect(stored).toEqual(original)
      expect(yield* sessions.messages({ sessionID: second.id })).toEqual([])
      if (original.info.role !== "user") throw new Error("Expected a user message")
      const legacy = yield* sessions.updateMessage({
        ...original.info,
        id: MessageID.ascending(),
        origin: undefined,
        admission: undefined,
      })
      const historical = yield* prompt.prompt({ ...input, messageID: legacy.id }).pipe(Effect.exit)
      expect(Exit.isFailure(historical)).toBe(true)
      expect(yield* admissions.latest(first.id)).toBe(admitted)
    }),
  { config: cfg },
)

it.instance(
  "a repeated prompt ID rejects changed content, options and delivery without mutating history",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const admissions = yield* sessions.admissions
      const chat = yield* sessions.create({ title: "Conflicting retry" })
      const input = {
        sessionID: chat.id,
        messageID: MessageID.ascending(),
        model: ref,
        typed: "student" as const,
        noReply: true,
        tools: { bash: true, read: true },
        parts: [{ type: "text" as const, text: "original" }],
      }
      const original = yield* prompt.prompt(input)
      const before = yield* admissions.latest(chat.id)
      const conflicts = [
        { ...input, parts: [{ type: "text" as const, text: "changed" }] },
        { ...input, noReply: false },
        { ...input, typed: "agent" as const },
        { ...input, system: "different instructions" },
        { ...input, tools: { bash: false, read: true } },
      ]
      for (const changed of conflicts) {
        const exit = yield* prompt.prompt(changed).pipe(Effect.exit)
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          expect(Cause.hasFails(exit.cause)).toBe(true)
          expect(Cause.hasDies(exit.cause)).toBe(false)
          expect(Cause.squash(exit.cause)).toBeInstanceOf(Session.MessageConflictError)
        }
      }
      expect(yield* prompt.prompt({ ...input, tools: { read: true, bash: true } })).toEqual(original)
      expect(yield* sessions.messages({ sessionID: chat.id })).toEqual([original])
      expect(yield* admissions.latest(chat.id)).toBe(before)
    }),
  { config: cfg },
)

it.instance(
  "concurrent conflicting prompt IDs admit exactly one request",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const admissions = yield* sessions.admissions
      const chat = yield* sessions.create({ title: "Concurrent conflict" })
      const input = {
        sessionID: chat.id,
        messageID: MessageID.ascending(),
        model: ref,
        typed: "student" as const,
        noReply: true,
      }
      const before = yield* admissions.watermark()
      const results = yield* Effect.all(
        ["first", "second"].map((text) =>
          prompt.prompt({ ...input, parts: [{ type: "text", text }] }).pipe(Effect.exit),
        ),
        { concurrency: 2 },
      )
      expect(results.filter(Exit.isSuccess)).toHaveLength(1)
      const rejected = results.filter(Exit.isFailure)
      expect(rejected).toHaveLength(1)
      expect(Cause.hasDies(rejected[0]!.cause)).toBe(false)
      expect(Cause.squash(rejected[0]!.cause)).toBeInstanceOf(Session.MessageConflictError)
      expect(yield* sessions.messages({ sessionID: chat.id })).toHaveLength(1)
      expect(yield* admissions.watermark()).toBe(before + 1)
    }),
  { config: cfg },
)

it.instance(
  "cleans pending undo before a retained exact prompt retry resumes the session",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const { sessions, chat, prompt } = yield* boot()
      const admissions = yield* sessions.admissions
      const input = {
        sessionID: chat.id,
        messageID: MessageID.ascending(),
        model: ref,
        typed: "student" as const,
        parts: [{ type: "text" as const, text: "retained" }],
      }
      yield* llm.text("done")
      const answer = yield* prompt.prompt(input)
      const undone = yield* prompt.prompt({ ...input, messageID: MessageID.ascending(), noReply: true })
      yield* sessions.setRevert({ sessionID: chat.id, summary: undefined, revert: { messageID: undone.info.id } })
      const conflict = yield* prompt.prompt({ ...input, system: "different" }).pipe(Effect.exit)
      expect(Exit.isFailure(conflict) && Cause.squash(conflict.cause)).toBeInstanceOf(Session.MessageConflictError)
      expect((yield* sessions.get(chat.id)).revert?.messageID).toBe(undone.info.id)
      const mark = yield* admissions.watermark()
      yield* llm.text("unexpected continuation")
      expect((yield* prompt.prompt(input)).info.id).toBe(answer.info.id)
      expect((yield* sessions.get(chat.id)).revert).toBeUndefined()
      expect((yield* sessions.messages({ sessionID: chat.id })).some((msg) => msg.info.id === undone.info.id)).toBe(
        false,
      )
      expect(yield* admissions.watermark()).toBe(mark)
      expect(yield* llm.calls).toBe(1)
    }),
  30_000,
)

it.instance(
  "resubmits an undone prompt ID while keeping retained and foreign IDs distinct",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Undo boundary" })
      const input = {
        typed: "student" as const,
        sessionID: chat.id,
        messageID: MessageID.ascending(),
        model: ref,
        noReply: true,
        parts: [{ type: "text" as const, text: "keep" }],
      }
      const keep = yield* prompt.prompt(input)
      const undone = { ...input, messageID: MessageID.ascending(), parts: [{ type: "text" as const, text: "undo" }] }
      const first = yield* prompt.prompt(undone)
      const later = yield* prompt.prompt({ ...undone, messageID: MessageID.ascending() })
      const other = yield* sessions.create({ title: "Other session" })
      const foreign = yield* prompt.prompt({ ...input, messageID: MessageID.ascending(), sessionID: other.id })
      const mark = sessions.setRevert({ sessionID: chat.id, summary: undefined, revert: { messageID: first.info.id } })
      yield* mark
      expect(yield* prompt.prompt(input)).toEqual(keep)
      for (const id of [input.messageID, foreign.info.id]) {
        const result = yield* prompt.prompt({ ...undone, messageID: id }).pipe(Effect.exit)
        expect(Exit.isFailure(result) && Cause.squash(result.cause)).toBeInstanceOf(Session.MessageConflictError)
      }
      expect((yield* sessions.get(chat.id)).revert?.messageID).toBe(first.info.id)
      expect((yield* sessions.messages({ sessionID: chat.id })).at(-1)?.info.id).toBe(later.info.id)
      const invalidCommand = yield* prompt
        .command({
          sessionID: chat.id,
          messageID: undone.messageID,
          command: "not-a-configured-command",
          arguments: "",
        })
        .pipe(Effect.exit)
      expect(Exit.isFailure(invalidCommand)).toBe(true)
      expect((yield* sessions.get(chat.id)).revert?.messageID).toBe(undone.messageID)
      const same = yield* prompt.prompt(undone)
      expect(JolliInput.studentInput(same)?.id).not.toBe(JolliInput.studentInput(first)?.id)
      expect((yield* sessions.get(chat.id)).revert).toBeUndefined()
      yield* mark
      const replacement = yield* prompt.prompt({ ...undone, parts: [{ type: "text", text: "corrected" }] })
      expect(replacement.info.id).toBe(undone.messageID)
      expect((yield* sessions.messages({ sessionID: chat.id })).map((msg) => msg.info.id)).toEqual([
        keep.info.id,
        replacement.info.id,
      ])
      expect((yield* sessions.get(chat.id)).revert).toBeUndefined()
    }),
  { config: cfg },
)

it.instance(
  "does not reconcile a partial undo with the pre-undo request fingerprint",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Partial undo" })
      const input = {
        typed: "student" as const,
        sessionID: chat.id,
        model: ref,
        messageID: MessageID.ascending(),
        noReply: true,
        parts: [
          { type: "text" as const, text: "first" },
          { type: "text" as const, text: "second" },
        ],
      }
      const original = yield* prompt.prompt(input)
      yield* sessions.setRevert({
        sessionID: chat.id,
        summary: undefined,
        revert: { messageID: input.messageID, partID: original.parts[1]!.id },
      })
      const conflict = yield* prompt.prompt(input).pipe(Effect.exit)
      expect(Exit.isFailure(conflict) && Cause.squash(conflict.cause)).toBeInstanceOf(Session.MessageConflictError)
      expect((yield* sessions.get(chat.id)).revert?.messageID).toBe(input.messageID)
      yield* prompt.prompt({ ...input, messageID: MessageID.ascending() })
      const retained = yield* MessageV2.get({ sessionID: chat.id, messageID: input.messageID })
      expect(retained.parts.map((part) => part.id)).toEqual([original.parts[0]!.id])
      const again = yield* prompt.prompt(input).pipe(Effect.exit)
      expect(Exit.isFailure(again) && Cause.squash(again.cause)).toBeInstanceOf(Session.MessageConflictError)
    }),
  { config: cfg },
)

it.instance(
  "an exact attachment retry preserves the admitted content after the file changes",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const fs = yield* FSUtil.Service
      const instance = yield* TestInstance
      const filename = path.join(instance.directory, "attachment.txt")
      yield* fs.writeFileString(filename, "original attachment")
      const chat = yield* sessions.create({ title: "Attachment retry" })
      const input = {
        sessionID: chat.id,
        messageID: MessageID.ascending(),
        model: ref,
        typed: "student" as const,
        noReply: true,
        parts: [{ type: "file" as const, mime: "text/plain", filename: "attachment.txt", url: `file://${filename}` }],
      }
      const original = yield* prompt.prompt(input)
      yield* fs.writeFileString(filename, "changed attachment")
      expect(yield* prompt.prompt(input)).toEqual(original)
      const conflict = yield* prompt
        .prompt({ ...input, parts: [{ ...input.parts[0]!, url: "data:text/plain,different" }] })
        .pipe(Effect.exit)
      expect(Exit.isFailure(conflict)).toBe(true)
      expect(yield* sessions.messages({ sessionID: chat.id })).toEqual([original])
    }),
  { config: cfg },
)

it.instance(
  "a shell retry cannot execute a side effect twice",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const fs = yield* FSUtil.Service
      const instance = yield* TestInstance
      const chat = yield* sessions.create({ title: "Shell retry" })
      const input = {
        sessionID: chat.id,
        messageID: MessageID.ascending(),
        agent: "build",
        model: ref,
        command: "printf once >> shell-retry.txt",
      }
      yield* prompt.shell(input)
      const original = yield* sessions.messages({ sessionID: chat.id })
      const retry = yield* prompt.shell(input).pipe(Effect.exit)
      expect(Exit.isFailure(retry)).toBe(true)
      if (Exit.isFailure(retry)) {
        expect(Cause.hasFails(retry.cause)).toBe(true)
        expect(Cause.hasDies(retry.cause)).toBe(false)
        expect(Cause.squash(retry.cause)).toBeInstanceOf(Session.MessageConflictError)
      }
      yield* sessions.setRevert({ sessionID: chat.id, summary: undefined, revert: { messageID: input.messageID } })
      const afterUndo = yield* prompt.shell(input).pipe(Effect.exit)
      expect(Exit.isFailure(afterUndo) && Cause.squash(afterUndo.cause)).toBeInstanceOf(Session.MessageConflictError)
      expect((yield* sessions.get(chat.id)).revert?.messageID).toBe(input.messageID)
      expect(yield* fs.readFileString(path.join(instance.directory, "shell-retry.txt"))).toBe("once")
      expect(yield* sessions.messages({ sessionID: chat.id })).toEqual(original)
      const undonePrompt = yield* prompt.prompt({
        sessionID: chat.id,
        model: ref,
        typed: "student",
        noReply: true,
        parts: [{ type: "text", text: "change this" }],
      })
      yield* sessions.setRevert({ sessionID: chat.id, summary: undefined, revert: { messageID: undonePrompt.info.id } })
      yield* prompt.shell({ ...input, messageID: undonePrompt.info.id, command: "true" })
      expect((yield* sessions.get(chat.id)).revert).toBeUndefined()
      const replacement = yield* MessageV2.get({ sessionID: chat.id, messageID: undonePrompt.info.id })
      expect(JolliInput.studentInput(replacement)?.id).not.toBe(JolliInput.studentInput(undonePrompt)?.id)
    }),
  { config: cfg },
)

it.instance(
  "records a committed admission before a slow listener can be interrupted",
  () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const admissions = yield* sessions.admissions
      const prompt = yield* SessionPrompt.Service
      const events = yield* EventV2Bridge.Service
      const chat = yield* sessions.create({ title: "Interrupted notification" })
      const messageID = MessageID.ascending()
      const entered = yield* Deferred.make<number>()
      const release = yield* Deferred.make<void>()
      yield* events.listen((event) =>
        event.type === SessionV1.Event.MessageUpdated.type && event.durable?.aggregateID === chat.id
          ? admissions.latest(chat.id).pipe(
              Effect.flatMap((admission) => Deferred.succeed(entered, admission)),
              Effect.andThen(Deferred.await(release)),
            )
          : Effect.void,
      )
      const input = {
        sessionID: chat.id,
        messageID,
        model: ref,
        typed: "student" as const,
        noReply: true,
        parts: [{ type: "text" as const, text: "committed" }],
      }
      const before = yield* admissions.latest(chat.id)
      const publishing = yield* prompt.prompt(input).pipe(Effect.uninterruptible, Effect.forkChild)
      yield* Effect.gen(function* () {
        const admitted = yield* awaitWithTimeout(Deferred.await(entered), "Listener did not start", "20 seconds")
        expect(admitted).toBeGreaterThan(before)
        yield* Fiber.interrupt(publishing).pipe(Effect.forkChild)
        const exit = yield* awaitWithTimeout(Fiber.await(publishing), "Slow listener kept admission uninterruptible")
        expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBeTrue()
        const stored = yield* sessions.messages({ sessionID: chat.id })
        expect(stored.map((message) => message.parts.map((part) => part.type === "text" && part.text))).toEqual([
          ["committed"],
        ])
        expect(yield* prompt.prompt(input)).toEqual(stored[0])
        expect(yield* admissions.latest(chat.id)).toBe(admitted)
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
    }),
  { config: cfg },
  30_000,
)

it.instance(
  "rolls back a partial admission so the same prompt ID can be retried completely",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const admissions = yield* sessions.admissions
      const events = yield* EventV2Bridge.Service
      const chat = yield* sessions.create({ title: "Retry failed admission" })
      const messageID = MessageID.ascending()
      let reject = true
      yield* events.project(SessionV1.Event.PartUpdated, (event) => {
        if (event.data.part.messageID !== messageID || event.data.part.type !== "text") return Effect.void
        if (event.data.part.text !== "second" || !reject) return Effect.void
        reject = false
        return Effect.die(new Error("part write failed"))
      })
      const input = {
        sessionID: chat.id,
        messageID,
        model: ref,
        typed: "student" as const,
        noReply: true,
        parts: [
          { type: "text" as const, text: "first" },
          { type: "text" as const, text: "second" },
        ],
      }
      const before = yield* admissions.latest(chat.id)
      expect(Exit.isFailure(yield* prompt.prompt(input).pipe(Effect.exit))).toBe(true)
      expect(yield* sessions.messages({ sessionID: chat.id })).toEqual([])
      expect(yield* admissions.latest(chat.id)).toBe(before)
      const retried = yield* prompt.prompt(input)
      expect(retried.parts.filter((part) => part.type === "text").map((part) => part.text)).toEqual(["first", "second"])
      expect(yield* admissions.latest(chat.id)).toBeGreaterThan(before)
    }),
  { config: cfg },
)

it.instance(
  "shell rejects a message ID belonging to another session before writing a command",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const admissions = yield* sessions.admissions
      const first = yield* sessions.create({ title: "Original" })
      const second = yield* sessions.create({ title: "Other" })
      const original = yield* prompt.prompt({
        typed: "agent",
        sessionID: first.id,
        model: ref,
        noReply: true,
        parts: [{ type: "text", text: "agent task" }],
      })
      const sameSession = yield* prompt
        .prompt({
          typed: "student",
          sessionID: first.id,
          messageID: original.info.id,
          model: ref,
          noReply: true,
          parts: [{ type: "text", text: "retry" }],
        })
        .pipe(Effect.exit)
      expect(Exit.isFailure(sameSession)).toBe(true)
      const result = yield* prompt
        .shell({
          sessionID: second.id,
          messageID: original.info.id,
          agent: "build",
          model: ref,
          command: "true",
        })
        .pipe(Effect.exit)
      expect(Exit.isFailure(result)).toBe(true)
      expect(yield* sessions.messages({ sessionID: first.id })).toEqual([original])
      expect(yield* sessions.messages({ sessionID: second.id })).toEqual([])
      const shell = {
        sessionID: second.id,
        messageID: MessageID.ascending(),
        agent: "build",
        model: ref,
        command: "true",
      }
      yield* prompt.shell(shell)
      const admission = yield* admissions.latest(second.id)
      expect(admission).toBeGreaterThan(0)
      const retry = yield* prompt.shell(shell).pipe(Effect.exit)
      expect(Exit.isFailure(retry)).toBe(true)
      if (Exit.isFailure(retry)) {
        expect(Cause.hasFails(retry.cause)).toBe(true)
        expect(Cause.hasDies(retry.cause)).toBe(false)
        expect(Cause.squash(retry.cause)).toBeInstanceOf(Session.MessageConflictError)
      }
      expect(yield* admissions.latest(second.id)).toBe(admission)
    }),
  { config: cfg },
)

it.instance("a Jolli turn declares every text part the client sent, whatever the part says about itself", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(jolliProviderCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const typed = "Fix the bug Li Ming reported"
    yield* prompt.prompt({
      typed: "student",
      sessionID: chat.id,
      agent: "build",
      model: jolliRef,
      noReply: true,
      parts: [
        // The app sends a student's comment on a file as synthetic.
        { type: "text", text: "Comment on src/app.ts: ask Li Ming", synthetic: true },
        // A declaration the client wrote is not one the server recorded.
        { type: "text", text: typed, metadata: { [JolliInput.METADATA_KEY]: { length: typed.length, ranges: [] } } },
      ],
    })
    yield* llm.text("done")

    yield* prompt.loop({ sessionID: chat.id })

    const hits = yield* llm.hits
    expect(hits[0]?.headers["x-jolli-input-text"]).toBe(
      `${sha256("Comment on src/app.ts: ask Li Ming")},${sha256(typed)}`,
    )
  }),
)

it.instance("a Jolli turn at its step limit still declares what the student typed", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({ ...jolliProviderCfg(url), agent: { build: { steps: 1 } } }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* prompt.prompt({
      typed: "student",
      sessionID: chat.id,
      agent: "build",
      model: jolliRef,
      noReply: true,
      parts: [{ type: "text", text: "Fix the bug Li Ming reported" }],
    })
    yield* llm.text("done")

    yield* prompt.loop({ sessionID: chat.id })

    const hits = yield* llm.hits
    // The step budget's closing note is the request's last message, after the student's.
    expect(JSON.stringify(hits[0]?.body).lastIndexOf("MAXIMUM STEPS REACHED")).toBeGreaterThan(
      JSON.stringify(hits[0]?.body).lastIndexOf("Fix the bug Li Ming reported"),
    )
    expect(hits[0]?.headers["x-jolli-input-text"]).toBe(sha256("Fix the bug Li Ming reported"))
  }),
)

it.instance("a subtask no command handed ranges to declares its whole prompt in the child's request", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(jolliProviderCfg)
    const { prompt, chat } = yield* commandSubtask(jolliRef)
    yield* llm.text("child response")
    yield* llm.text("parent response")

    yield* prompt.loop({ sessionID: chat.id })

    const hits = yield* llm.hits
    const child = hits.find((hit) => hit.headers["x-jolli-parent-session-id"] === chat.id)
    const parent = hits.find((hit) => hit.headers["x-jolli-conversation-id"] === chat.id)
    expect(child?.headers["x-jolli-input-text"]).toBe(sha256("review the diff"))
    // The parent's own request carries the prompt as the task's call, declared the same way, after the
    // message that started it, which no request had carried yet.
    expect(parent?.headers["x-jolli-input-text"]).toBe(`${sha256("hello")},${sha256("review the diff")}`)
  }),
)

it.instance("a slash-command subtask declares only its arguments in the child's request", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({
      ...jolliProviderCfg(url),
      command: { review: { template: "Review $ARGUMENTS carefully.", agent: "general", subtask: true } },
    }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* llm.text("child response")
    yield* llm.text("parent response")

    yield* prompt.command({
      sessionID: chat.id,
      command: "review",
      arguments: "Li Ming",
      agent: "build",
      model: `${jolliRef.providerID}/${jolliRef.modelID}`,
    })

    const hits = yield* llm.hits
    const child = hits.find((hit) => hit.headers["x-jolli-parent-session-id"] === chat.id)
    const parent = hits.find((hit) => hit.headers["x-jolli-conversation-id"] === chat.id)
    expect(child?.headers["x-jolli-input-text"]).toBe(`${sha256("Review Li Ming carefully.")};7-14`)
    // The parent's request after the subtask carries the arguments in the task's call; it declares them there.
    expect(parent?.headers["x-jolli-input-text"]).toBe(`${sha256("Review Li Ming carefully.")};7-14`)
  }),
)
;(process.platform !== "win32" ? it.instance : it.instance.skip)(
  "a command the student ran from the composer is declared in the next request, past the call that records it",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(jolliProviderCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* prompt.shell({ sessionID: chat.id, agent: "build", model: jolliRef, command: "echo Li Ming" })
      yield* prompt.prompt({
        typed: "student",
        sessionID: chat.id,
        agent: "build",
        model: jolliRef,
        noReply: true,
        parts: [{ type: "text", text: "what now" }],
      })
      yield* llm.text("done")

      yield* prompt.loop({ sessionID: chat.id })

      const hits = yield* llm.hits
      expect(hits[0]?.headers["x-jolli-input-text"]).toBe(`${sha256("echo Li Ming")},${sha256("what now")}`)
    }),
)

it.instance("a task the model starts declares nothing in its child, which the agent wrote", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(jolliProviderCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* prompt.prompt({
      typed: "student",
      sessionID: chat.id,
      agent: "build",
      model: jolliRef,
      noReply: true,
      parts: [{ type: "text", text: "Ask a subagent about Li Ming's report" }],
    })
    yield* llm.tool("task", {
      description: "inspect report",
      prompt: "look into the report Li Ming filed",
      subagent_type: "general",
    })
    yield* llm.text("child response")
    yield* llm.text("parent response")

    yield* prompt.loop({ sessionID: chat.id })

    const hits = yield* llm.hits
    expect(hits[0]?.headers["x-jolli-input-text"]).toBe(sha256("Ask a subagent about Li Ming's report"))
    const child = hits.find((hit) => hit.headers["x-jolli-parent-session-id"] === chat.id)
    expect(child?.headers["x-jolli-input-text"]).toBe("none")
  }),
)

for (const scenario of ["creation", "resume", "background"] as const)
  withChildModelHook.instance(
    `an enforced Jolli task rechecks the child provider after chat.message hooks on ${scenario}`,
    () =>
      Effect.gen(function* () {
        const { llm } = yield* useServerConfig((url) => ({
          ...cfg,
          provider: { ...providerCfg(url).provider, ...jolliProviderCfg(url).provider },
        }))
        const sessions = yield* Session.Service
        const prompt = yield* SessionPrompt.Service
        const chat = yield* sessions.create({ title: "Pinned" })
        const previousModel = { providerID: ref.providerID, id: ref.modelID }
        const child =
          scenario === "resume"
            ? yield* sessions.create({ title: "Earlier task", parentID: chat.id, model: previousModel })
            : undefined
        yield* llm.push(
          reply()
            .headers({ "x-jolli-egress": "mode=enforce" })
            .tool("task", {
              description: "Read notes",
              prompt: "Summarize the notes",
              subagent_type: "general",
              ...(child ? { task_id: child.id } : {}),
              ...(scenario === "background" ? { background: true } : {}),
            }),
        )
        yield* llm.text("done")
        yield* llm.text("done")
        yield* prompt.prompt({
          sessionID: chat.id,
          agent: "build",
          model: jolliRef,
          parts: [{ type: "text", text: "Review my notes" }],
          typed: "student",
        })

        const messages = yield* pollWithTimeout(
          sessions.messages({ sessionID: chat.id }).pipe(
            Effect.map((history) => {
              if (scenario !== "background") return history
              return history.some(
                (entry) =>
                  entry.info.role === "user" &&
                  entry.parts.some(
                    (part) => part.type === "text" && part.synthetic && part.text.includes("Jolli provider"),
                  ),
              )
                ? history
                : undefined
            }),
          ),
          "timed out waiting for the background provider rejection",
        )
        const hits = yield* llm.hits
        const conversations = hits.map((hit) => hit.headers["x-jolli-conversation-id"])
        expect(new Set(conversations)).toEqual(new Set([chat.id]))
        expect(conversations.length).toBeGreaterThanOrEqual(2)
        if (scenario !== "background") expect(conversations).toHaveLength(2)
        expect((yield* sessions.children(chat.id)).map((entry) => entry.id)).toEqual(child ? [child.id] : [])
        if (child) {
          expect((yield* sessions.get(child.id)).model).toEqual(previousModel)
          expect(yield* sessions.messages({ sessionID: child.id })).toEqual([])
        }
        if (scenario !== "background")
          expect(errorTool(messages.flatMap((message) => message.parts))?.state.error).toContain("Jolli provider")
        expect(
          (yield* JolliEgressSources.sourcesOf({
            sessionID: chat.id,
            messages,
            rules: JolliEgressRuleStore.bundled(),
            toolOutputMaxChars: undefined,
          })).sources,
        ).toEqual([])
      }),
    30_000,
  )

it.instance("a Jolli step after the student turned a call down declares the feedback they gave", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(jolliProviderCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const permission = yield* Permission.Service
    const chat = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "bash", pattern: "*", action: "ask" }],
    })
    yield* prompt.prompt({
      typed: "student",
      sessionID: chat.id,
      agent: "build",
      model: jolliRef,
      noReply: true,
      parts: [{ type: "text", text: "Check the repo" }],
    })
    yield* llm.push(
      reply()
        .headers({ "x-jolli-egress": "mode=off" })
        .tool("bash", { command: "git status", description: "Check repository status" }),
    )
    yield* llm.text("Understood")

    const run = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
    const asked = yield* pollWithTimeout(
      permission.list().pipe(Effect.map((items) => items.find((item) => item.sessionID === chat.id))),
      "timed out waiting for the permission request",
    )
    yield* permission.reply({ requestID: asked.id, reply: "reject", message: "ask Li Ming first" })
    yield* Fiber.join(run)

    const hits = yield* llm.hits
    const error =
      "The user rejected permission to use this specific tool call with the following feedback: ask Li Ming first"
    expect(hits[1]?.headers["x-jolli-input-text"]).toBe(`${sha256(error)};${error.length - 17}-${error.length}`)
  }),
)

it.instance("a Jolli slash command declares only the arguments the student typed", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({
      ...jolliProviderCfg(url),
      command: { greet: { template: "Write a greeting for $ARGUMENTS." } },
    }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* llm.text("Hello!")

    yield* prompt.command({
      sessionID: chat.id,
      command: "greet",
      arguments: "Li Ming",
      agent: "build",
      model: `${jolliRef.providerID}/${jolliRef.modelID}`,
    })

    const hits = yield* llm.hits
    expect(hits[0]?.headers["x-jolli-input-text"]).toBe(`${sha256("Write a greeting for Li Ming.")};21-28`)
  }),
)

withMcpServers.instance("a Jolli request names the MCP servers whose tools it offers", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(jolliProviderCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Pinned",
      permission: [
        { permission: "*", pattern: "*", action: "allow" },
        { permission: "hidden_*", pattern: "*", action: "deny" },
      ],
    })
    yield* llm.text("done")

    yield* prompt.prompt({
      typed: "student",
      sessionID: chat.id,
      agent: "build",
      model: jolliRef,
      parts: [{ type: "text", text: "hi" }],
    })

    const hits = yield* llm.hits
    // "hidden" is connected, but its only tool is denied, so it is not offered or reported.
    expect(hits[0]?.headers["x-jolli-mcp-servers"]).toBe("guide_server")
    // Every offered tool under that prefix belongs to it, so the longest-prefix rule needs no override.
    expect(hits[0]?.headers["x-jolli-mcp-tool-overrides"]).toBeUndefined()
  }),
)

it.instance("a Jolli request reports each failed call ID once and only times executed tools", () =>
  Effect.gen(function* () {
    const { dir, llm } = yield* useServerConfig(jolliProviderCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Pinned",
      permission: [
        { permission: "*", pattern: "*", action: "allow" },
        { permission: "external_directory", pattern: "*", action: "deny" },
      ],
    })
    yield* prompt.prompt({
      typed: "student",
      sessionID: chat.id,
      agent: "build",
      model: jolliRef,
      noReply: true,
      parts: [{ type: "text", text: "read them" }],
    })
    yield* llm.tool("read", { filePath: path.join(dir, "missing.txt") })
    yield* llm.tool("read", { filePath: "/outside-the-project/secret.txt" })
    yield* llm.tool("glob", { pattern: "**/*.txt" })
    yield* llm.text("done")

    yield* prompt.loop({ sessionID: chat.id })

    const hits = yield* llm.hits
    expect(hits).toHaveLength(4)
    expect(hits[0]?.headers["x-jolli-tool-errors"]).toBeUndefined()
    expect(hits[1]?.headers["x-jolli-tool-errors"]).toBe("call_1")
    expect(hits[1]?.headers["x-jolli-tool-errors-complete"]).toBe("1")
    expect(hits[1]?.headers["x-jolli-tool-durations"]).toMatch(/^call_1=\d+$/)
    // The deny rule refused the external read, which is not a tool failure, and the earlier failed read,
    // though still carried, was already reported.
    expect(hits[2]?.headers["x-jolli-tool-errors"]).toBeUndefined()
    expect(hits[2]?.headers["x-jolli-tool-errors-partial"]).toBeUndefined()
    expect(hits[2]?.headers["x-jolli-tool-errors-complete"]).toBeUndefined()
    expect(hits[2]?.headers["x-jolli-tool-durations"]).toBeUndefined()
    expect(hits[3]?.headers["x-jolli-tool-errors"]).toBe("none")
    expect(hits[3]?.headers["x-jolli-tool-errors-complete"]).toBe("1")
  }),
)

for (const [modelID, callID, wireID] of [
  ["claude-test", "call:a.b", "call_a_b"],
  ["devstral-test", "call:abc-defghijk", "callabcde"],
] as const) {
  it.instance(`a Jolli request reports the call ID serialized for ${modelID}`, () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig((url) => ({
        ...jolliProviderCfg(url),
        provider: {
          [jolliRef.providerID]: {
            ...jolliProviderCfg(url).provider[jolliRef.providerID],
            models: {
              [jolliRef.modelID]: { ...cfg.provider.test.models["test-model"], id: modelID },
            },
          },
        },
      }))
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* llm.push(reply().tool("read", { filePath: path.join(dir, "missing.txt") }, callID))
      yield* llm.text("done")

      yield* prompt.prompt({
        typed: "student",
        sessionID: chat.id,
        agent: "build",
        model: jolliRef,
        parts: [{ type: "text", text: "Read this file" }],
      })

      const hits = yield* llm.hits
      expect(hits).toHaveLength(2)
      expect(hits[1]?.body.messages).toContainEqual(expect.objectContaining({ role: "tool", tool_call_id: wireID }))
      expect(hits[1]?.headers["x-jolli-tool-errors"]).toBe(wireID)
      expect(hits[1]?.headers["x-jolli-tool-durations"]).toMatch(new RegExp(`^${wireID}=\\d+$`))
      expect(hits[1]?.headers["x-jolli-tool-errors-complete"]).toBe("1")
    }),
  )
}

it.instance(
  "rebuilds the current turn for a confirmed Jolli model switch",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig((url) => {
        const base = jolliProviderCfg(url)
        return {
          ...base,
          provider: {
            ...base.provider,
            [jolliRef.providerID]: {
              ...base.provider[jolliRef.providerID],
              models: {
                ...base.provider[jolliRef.providerID].models,
                "alternate-model": { ...cfg.provider.test.models["test-model"], id: "alternate-model" },
              },
            },
          },
        }
      })
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const question = yield* Question.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      const previous = yield* prompt.prompt({
        typed: "student",
        sessionID: chat.id,
        agent: "build",
        model: jolliRef,
        noReply: true,
        parts: [{ type: "text", text: "Earlier question" }],
      })
      const assistant: SessionV1.Assistant = {
        id: MessageID.ascending(),
        role: "assistant",
        parentID: previous.info.id,
        sessionID: chat.id,
        mode: "build",
        agent: "build",
        cost: 0,
        path: { cwd: "/tmp", root: "/tmp" },
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: jolliRef.modelID,
        providerID: jolliRef.providerID,
        time: { created: Date.now(), completed: Date.now() },
        finish: "stop",
      }
      yield* sessions.updateMessage(assistant)
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: assistant.id,
        sessionID: chat.id,
        type: "reasoning",
        text: "prior reasoning",
        time: { start: Date.now(), end: Date.now() },
      })
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: assistant.id,
        sessionID: chat.id,
        type: "text",
        text: "Earlier answer",
      })
      const current = yield* prompt.prompt({
        typed: "student",
        sessionID: chat.id,
        agent: "build",
        model: jolliRef,
        noReply: true,
        parts: [{ type: "text", text: "Continue" }],
      })
      yield* llm.error(409, {
        code: "jolli_model_switch",
        provider: "openai",
        model: "alternate-model",
        requiresConfirmation: true,
      })
      let releaseResponse: () => void = () => {}
      const responseGate = new Promise<void>((resolve) => {
        releaseResponse = resolve
      })
      yield* llm.push(
        reply()
          .wait(responseGate)
          .text("Completed")
          .stop()
          .headers({ "x-jolli-served-provider": "openai", "x-jolli-served-model": "alternate-model" }),
      )

      const run = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      const pending = yield* pollWithTimeout(
        question.list().pipe(Effect.map((items) => items.find((item) => item.sessionID === chat.id))),
        "timed out waiting for model switch confirmation",
      )
      expect(yield* llm.hits).toHaveLength(1)
      yield* question.reply({ requestID: pending.id, answers: [["Switch model"]] })
      yield* llm.wait(2)
      const accepted = yield* sessions.get(chat.id)
      expect(accepted.model?.id).toBe(ModelV2.ID.make("alternate-model"))
      expect(accepted.model?.providerID).toBe(jolliRef.providerID)
      releaseResponse()
      yield* Fiber.join(run)

      const hits = yield* llm.hits
      expect(hits).toHaveLength(2)
      expect(hits[1]?.body.model).toBe("alternate-model")
      const sent = hits[1]?.body.messages as Array<Record<string, unknown>> | undefined
      const previousAssistant = sent?.find((item) => item.role === "assistant")
      expect(previousAssistant?.content).toContain("prior reasoning")
      expect(previousAssistant?.reasoning_content).toBeUndefined()
      const messages = yield* sessions.messages({ sessionID: chat.id })
      const switched = messages.find((item) => item.info.id === current.info.id)
      expect(switched?.info.role).toBe("user")
      if (switched?.info.role === "user") expect(switched.info.model.modelID).toBe(ModelV2.ID.make("alternate-model"))
      const completed = messages.find(
        (item) => item.info.role === "assistant" && item.info.parentID === current.info.id,
      )
      if (completed?.info.role === "assistant") expect(completed.info.modelID).toBe(ModelV2.ID.make("alternate-model"))
      expect(messages.filter((item) => item.info.role === "user")).toHaveLength(2)
    }),
  10_000,
)

noLLMServer.instance("prompt tools replace previous prompt tool rules", () =>
  Effect.gen(function* () {
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ title: "Prompt tools" })

    yield* prompt.prompt({
      typed: "student",
      sessionID: session.id,
      agent: "build",
      noReply: true,
      tools: { bash: false },
      parts: [{ type: "text", text: "first" }],
    })
    yield* prompt.prompt({
      typed: "student",
      sessionID: session.id,
      agent: "build",
      noReply: true,
      tools: { read: true },
      parts: [{ type: "text", text: "second" }],
    })

    const reloaded = yield* sessions.get(session.id)
    expect(reloaded.permission).toEqual([{ permission: "read", pattern: "*", action: "allow" }])
    expect(Permission.evaluate("bash", "anything", reloaded.permission ?? []).action).toBe("ask")
  }),
)

it.instance(
  "running subtask preserves metadata after tool-call transition",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* llm.hang
      const msg = yield* user(chat.id, "hello")
      yield* addSubtask(chat.id, msg.id)

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)

      const tool = yield* pollWithTimeout(
        Effect.gen(function* () {
          const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
          const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
          const tool = taskMsg?.parts.find((part): part is SessionV1.ToolPart => part.type === "tool")
          if (tool?.state.status === "running" && tool.state.metadata?.sessionId) return tool
        }),
        "timed out waiting for running subtask metadata",
      )

      if (tool.state.status !== "running") return
      expect(typeof tool.state.metadata?.sessionId).toBe("string")
      expect(tool.state.title).toBeDefined()
      expect(tool.state.metadata?.model).toBeDefined()

      yield* prompt.cancel(chat.id)
      yield* Fiber.await(fiber)
    }),
  5_000,
)

it.instance(
  "running task tool preserves metadata after tool-call transition",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* llm.tool("task", {
        description: "inspect bug",
        prompt: "look into the cache key path",
        subagent_type: "general",
      })
      yield* llm.hang
      yield* user(chat.id, "hello")

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)

      const tool = yield* pollWithTimeout(
        Effect.gen(function* () {
          const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
          const assistant = msgs.findLast((item) => item.info.role === "assistant" && item.info.agent === "build")
          const tool = assistant?.parts.find(
            (part): part is SessionV1.ToolPart => part.type === "tool" && part.tool === "task",
          )
          if (tool?.state.status === "running" && tool.state.metadata?.sessionId) return tool
        }),
        "timed out waiting for running task metadata",
      )

      if (tool.state.status !== "running") return
      expect(typeof tool.state.metadata?.sessionId).toBe("string")
      expect(tool.state.title).toBe("inspect bug")
      expect(tool.state.metadata?.model).toBeDefined()

      yield* prompt.cancel(chat.id)
      yield* Fiber.await(fiber)
    }),
  10_000,
)

it.instance(
  "loop sets status to busy then idle",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const status = yield* SessionStatus.Service

      yield* llm.hang

      const chat = yield* sessions.create({})
      yield* user(chat.id, "hi")

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)
      expect((yield* status.get(chat.id)).type).toBe("busy")
      yield* prompt.cancel(chat.id)
      yield* Fiber.await(fiber)
      expect((yield* status.get(chat.id)).type).toBe("idle")
    }),
  3_000,
)

// Cancel semantics

it.instance("cancel interrupts loop and resolves with an assistant message", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* seed(chat.id)

    yield* llm.hang

    yield* user(chat.id, "more")

    const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
    yield* llm.wait(1)
    yield* waitForBusy(chat.id)
    yield* prompt.cancel(chat.id)
    const exit = yield* Fiber.await(fiber)
    expect(Exit.isSuccess(exit)).toBe(true)
    if (Exit.isSuccess(exit)) {
      expect(exit.value.info.role).toBe("assistant")
    }
  }),
)

it.instance("cancel records MessageAbortedError on interrupted process", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* llm.hang
    yield* user(chat.id, "hello")

    const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
    yield* llm.wait(1)
    yield* waitForBusy(chat.id)
    yield* prompt.cancel(chat.id)
    const exit = yield* Fiber.await(fiber)
    expect(Exit.isSuccess(exit)).toBe(true)
    if (Exit.isSuccess(exit)) {
      const info = exit.value.info
      if (info.role === "assistant") {
        expect(info.error?.name).toBe("MessageAbortedError")
      }
    }
  }),
)

raceNoLLMServer.instance(
  "finalizes assistant when cancelled before processor creation completes",
  () =>
    Effect.gen(function* () {
      processorCreateStarted.length = 0
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          processorCreateStarted.length = 0
        }),
      )

      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Processor creation race" })

      yield* prompt.prompt({
        typed: "student",
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "first" }],
      })

      const firstCreate = defer<void>()
      processorCreateStarted.push(firstCreate.resolve)
      const first = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.promise(() => firstCreate.promise)

      yield* prompt.cancel(chat.id)
      const firstExit = yield* Fiber.await(first)
      expect(Exit.isSuccess(firstExit)).toBe(true)

      let messages = yield* sessions.messages({ sessionID: chat.id })
      const firstInterrupted = messages.at(-1)
      expect(firstInterrupted?.info.role).toBe("assistant")
      expect(firstInterrupted?.parts).toHaveLength(0)
      if (firstInterrupted?.info.role === "assistant") {
        expect(firstInterrupted.info.finish).toBeUndefined()
        expect(firstInterrupted.info.time.completed).toBeNumber()
        expect(firstInterrupted.info.error?.name).toBe("MessageAbortedError")
      }

      yield* prompt.prompt({
        typed: "student",
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "second" }],
      })

      const secondCreate = defer<void>()
      processorCreateStarted.push(secondCreate.resolve)
      const second = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.promise(() => secondCreate.promise)

      yield* prompt.cancel(chat.id)
      const secondExit = yield* Fiber.await(second)
      expect(Exit.isSuccess(secondExit)).toBe(true)

      messages = yield* sessions.messages({ sessionID: chat.id })
      const poisonMessages = messages.filter(
        (message) =>
          message.info.role === "assistant" &&
          message.parts.length === 0 &&
          !message.info.finish &&
          !message.info.time.completed &&
          !message.info.error,
      )
      expect(poisonMessages).toHaveLength(0)

      const interruptedMessages = messages.filter(
        (message) =>
          message.info.role === "assistant" &&
          message.parts.length === 0 &&
          message.info.time.completed &&
          message.info.error?.name === "MessageAbortedError",
      )
      expect(interruptedMessages).toHaveLength(2)

      const lastUser = messages.at(-2)
      const lastAssistant = messages.at(-1)
      expect(lastUser?.info.role).toBe("user")
      expect(lastAssistant?.info.role).toBe("assistant")
      if (lastUser?.info.role === "user" && lastAssistant?.info.role === "assistant") {
        expect(lastAssistant.info.parentID).toBe(lastUser?.info.id)
      }
    }),
  { config: cfg },
  3_000,
)

noLLMServer.instance(
  "cancel finalizes subtask tool state",
  () =>
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>()
      const aborted = yield* Deferred.make<void>()
      const registry = yield* ToolRegistry.Service
      const { task } = yield* registry.named()
      const original = task.execute
      task.execute = (_args, ctx) =>
        Effect.callback<never>((_resume) => {
          ctx.abort.addEventListener("abort", () => succeedVoid(aborted), { once: true })
          if (ctx.abort.aborted) succeedVoid(aborted)
          succeedVoid(ready)
          return Effect.sync(() => succeedVoid(aborted))
        })
      yield* Effect.addFinalizer(() => Effect.sync(() => void (task.execute = original)))

      const { prompt, chat } = yield* boot()
      const msg = yield* user(chat.id, "hello")
      yield* addSubtask(chat.id, msg.id)

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* awaitWithTimeout(Deferred.await(ready), "timed out waiting for task tool to start", "10 seconds")
      yield* prompt.cancel(chat.id)

      const exit = yield* Fiber.await(fiber)
      expect(Exit.isSuccess(exit)).toBe(true)
      yield* awaitWithTimeout(Deferred.await(aborted), "timed out waiting for task tool abort", "10 seconds")

      const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
      const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
      expect(taskMsg?.info.role).toBe("assistant")
      if (!taskMsg || taskMsg.info.role !== "assistant") return

      const tool = toolPart(taskMsg.parts)
      expect(tool?.type).toBe("tool")
      if (!tool) return

      expect(tool.state.status).not.toBe("running")
      expect(taskMsg.info.time.completed).toBeDefined()
      expect(taskMsg.info.finish).toBeDefined()
    }),
  { config: cfg },
  30_000,
)

it.instance(
  "cancel propagates from slash command subtask to child session",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const status = yield* SessionStatus.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* llm.hang
      const msg = yield* user(chat.id, "hello")
      yield* addSubtask(chat.id, msg.id)

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)

      const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
      const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
      const tool = taskMsg ? toolPart(taskMsg.parts) : undefined
      const sessionID = tool?.state.status === "running" ? tool.state.metadata?.sessionId : undefined
      expect(typeof sessionID).toBe("string")
      if (typeof sessionID !== "string") throw new Error("missing child session id")
      const childID = SessionID.make(sessionID)
      expect((yield* status.get(childID)).type).toBe("busy")

      yield* prompt.cancel(chat.id)
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isSuccess(exit)).toBe(true)

      expect((yield* status.get(chat.id)).type).toBe("idle")
      expect((yield* status.get(childID)).type).toBe("idle")
    }),
  10_000,
)

it.instance(
  "cancel with queued callers resolves all cleanly",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* llm.hang
      yield* user(chat.id, "hello")

      const a = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)
      const b = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.sleep(50)

      yield* prompt.cancel(chat.id)
      const [exitA, exitB] = yield* Effect.all([Fiber.await(a), Fiber.await(b)])
      expect(Exit.isSuccess(exitA)).toBe(true)
      expect(Exit.isSuccess(exitB)).toBe(true)
      if (Exit.isSuccess(exitA) && Exit.isSuccess(exitB)) {
        expect(exitA.value.info.id).toBe(exitB.value.info.id)
      }
    }),
  { git: true },
  10_000,
)

// Queue semantics

noLLMServer.instance("concurrent loop callers get same result", () =>
  Effect.gen(function* () {
    const { prompt, run, chat } = yield* boot()
    yield* seed(chat.id, { finish: "stop" })

    const [a, b] = yield* Effect.all([prompt.loop({ sessionID: chat.id }), prompt.loop({ sessionID: chat.id })], {
      concurrency: "unbounded",
    })

    expect(a.info.id).toBe(b.info.id)
    expect(a.info.role).toBe("assistant")
    yield* run.assertNotBusy(chat.id)
  }),
)

it.instance("concurrent loop callers all receive same error result", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })

    yield* llm.fail("boom")
    yield* user(chat.id, "hello")

    const [a, b] = yield* Effect.all([prompt.loop({ sessionID: chat.id }), prompt.loop({ sessionID: chat.id })], {
      concurrency: "unbounded",
    })
    expect(a.info.id).toBe(b.info.id)
    expect(a.info.role).toBe("assistant")
  }),
)

it.instance("prompt submitted during an active run is included in the next LLM input", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const gate = yield* Deferred.make<void>()
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })

    yield* llm.hold("first", deferredAsPromise(gate))
    yield* llm.text("second")

    const a = yield* prompt
      .prompt({
        typed: "student",
        sessionID: chat.id,
        agent: "build",
        model: ref,
        parts: [{ type: "text", text: "first" }],
      })
      .pipe(Effect.forkChild)

    yield* llm.wait(1)
    yield* waitForBusy(chat.id)

    const id = MessageID.ascending()
    const b = yield* prompt
      .prompt({
        typed: "student",
        sessionID: chat.id,
        messageID: id,
        agent: "build",
        model: ref,
        parts: [{ type: "text", text: "second" }],
      })
      .pipe(Effect.forkChild)

    yield* pollWithTimeout(
      sessions
        .messages({ sessionID: chat.id })
        .pipe(
          Effect.map((msgs) => (msgs.some((msg) => msg.info.role === "user" && msg.info.id === id) ? true : undefined)),
        ),
      "timed out waiting for second prompt to save",
    )

    yield* Deferred.succeed(gate, void 0)

    const [ea, eb] = yield* Effect.all([Fiber.await(a), Fiber.await(b)])
    expect(Exit.isSuccess(ea)).toBe(true)
    expect(Exit.isSuccess(eb)).toBe(true)
    expect(yield* llm.calls).toBe(2)

    const msgs = yield* sessions.messages({ sessionID: chat.id })
    const assistants = msgs.filter((msg) => msg.info.role === "assistant")
    expect(assistants).toHaveLength(2)
    const last = assistants.at(-1)
    if (!last || last.info.role !== "assistant") throw new Error("expected second assistant")
    expect(last.info.parentID).toBe(id)
    expect(last.parts.some((part) => part.type === "text" && part.text === "second")).toBe(true)

    const inputs = yield* llm.inputs
    expect(inputs).toHaveLength(2)
    const messages = inputs.at(-1)?.messages
    if (!Array.isArray(messages)) throw new Error("expected LLM messages")
    expect(messages.at(-1)).toEqual({ role: "user", content: "second" })
  }),
)

it.instance("assertNotBusy fails with BusyError when loop running", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const run = yield* SessionRunState.Service
    const sessions = yield* Session.Service
    yield* llm.hang

    const chat = yield* sessions.create({})
    yield* user(chat.id, "hi")

    const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
    yield* llm.wait(1)
    yield* waitForBusy(chat.id)

    const exit = yield* run.assertNotBusy(chat.id).pipe(Effect.exit)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      expect(Cause.squash(exit.cause)).toBeInstanceOf(Session.BusyError)
      expect(Cause.squash(exit.cause)).toMatchObject({ _tag: "SessionBusyError", sessionID: chat.id })
    }

    yield* prompt.cancel(chat.id)
    yield* Fiber.await(fiber)
  }),
)

noLLMServer.instance("assertNotBusy succeeds when idle", () =>
  Effect.gen(function* () {
    const run = yield* SessionRunState.Service
    const sessions = yield* Session.Service

    const chat = yield* sessions.create({})
    const exit = yield* run.assertNotBusy(chat.id).pipe(Effect.exit)
    expect(Exit.isSuccess(exit)).toBe(true)
  }),
)

// Shell semantics

noLLMServer.instance("a shell admission failure stays typed while a queued loop runs independently", () =>
  Effect.gen(function* () {
    const { run, prompt, chat } = yield* boot()
    const previous = yield* seed(chat.id, { finish: "stop" })
    const result = { info: previous.assistant, parts: [] }
    const started = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const conflict = new Session.MessageConflictError({ messageID: previous.user.id })
    const shell = yield* run
      .startShell(
        chat.id,
        Effect.succeed(result),
        Effect.gen(function* () {
          yield* Deferred.succeed(started, undefined)
          yield* Deferred.await(release)
          return yield* conflict
        }),
      )
      .pipe(Effect.exit, Effect.forkChild)
    yield* Deferred.await(started)
    const loop = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.exit, Effect.forkChild)
    yield* Effect.yieldNow
    yield* Deferred.succeed(release, undefined)
    const failed = yield* Fiber.join(shell)
    expect(Exit.isFailure(failed)).toBe(true)
    if (Exit.isFailure(failed)) {
      expect(Cause.hasFails(failed.cause)).toBe(true)
      expect(Cause.hasDies(failed.cause)).toBe(false)
      expect(Cause.squash(failed.cause)).toBe(conflict)
    }
    const resumed = yield* Fiber.join(loop)
    expect(Exit.isSuccess(resumed)).toBe(true)
    if (Exit.isSuccess(resumed)) expect(resumed.value.info.id).toBe(previous.assistant.id)
  }),
)

it.instance("shell rejects with BusyError when loop running", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* llm.hang
    yield* user(chat.id, "hi")

    const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
    yield* llm.wait(1)
    yield* waitForBusy(chat.id)

    const exit = yield* prompt.shell({ sessionID: chat.id, agent: "build", command: "echo hi" }).pipe(Effect.exit)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      expect(Cause.squash(exit.cause)).toBeInstanceOf(Session.BusyError)
      expect(Cause.squash(exit.cause)).toMatchObject({ _tag: "SessionBusyError", sessionID: chat.id })
    }

    yield* prompt.cancel(chat.id)
    yield* Fiber.await(fiber)
  }),
)

unixNoLLMServer(
  "shell captures stdout and stderr in completed tool output",
  () =>
    Effect.gen(function* () {
      const { prompt, run, chat } = yield* boot()
      const result = yield* prompt.shell({
        sessionID: chat.id,
        agent: "build",
        command: "printf out && printf err >&2",
      })

      expect(result.info.role).toBe("assistant")
      const tool = completedTool(result.parts)
      if (!tool) return

      expect(tool.state.output).toContain("out")
      expect(tool.state.output).toContain("err")
      expect(tool.state.metadata.output).toContain("out")
      expect(tool.state.metadata.output).toContain("err")
      yield* run.assertNotBusy(chat.id)
    }),
  { config: cfg },
)

unixNoLLMServer(
  "shell completes a fast command on the preferred shell",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const { prompt, run, chat } = yield* boot()
      const result = yield* prompt.shell({
        sessionID: chat.id,
        agent: "build",
        command: "pwd",
      })

      expect(result.info.role).toBe("assistant")
      const tool = completedTool(result.parts)
      if (!tool) return

      expect(tool.state.input.command).toBe("pwd")
      expect(tool.state.output).toContain(dir)
      expect(tool.state.metadata.output).toContain(dir)
      yield* run.assertNotBusy(chat.id)
    }),
  { config: cfg },
)

unixNoLLMServer(
  "shell uses configured shell over env shell",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        if (!(yield* hasBash)) return

        const { prompt, chat } = yield* boot()
        const result = yield* prompt.shell({
          sessionID: chat.id,
          agent: "build",
          command: "[[ 1 -eq 1 ]] && printf configured",
        })

        const tool = completedTool(result.parts)
        if (!tool) return
        expect(tool.state.output).toContain("configured")
      }),
    ),
  { config: { ...cfg, shell: "bash" } },
  30_000,
)

unixNoLLMServer(
  "shell commands can change directory after startup",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { directory: dir } = yield* TestInstance
        const { prompt, run, chat } = yield* boot()
        const parent = path.dirname(dir)
        const result = yield* prompt.shell({
          sessionID: chat.id,
          agent: "build",
          command: "cd .. && pwd",
        })

        expect(result.info.role).toBe("assistant")
        const tool = completedTool(result.parts)
        if (!tool) return

        expect(tool.state.output).toContain(parent)
        expect(tool.state.metadata.output).toContain(parent)
        yield* run.assertNotBusy(chat.id)
      }),
    ),
  { config: cfg },
)

unixNoLLMServer(
  "shell lists files from the project directory",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const { prompt, run, chat } = yield* boot()
      yield* writeText(path.join(dir, "README.md"), "# e2e\n")

      const result = yield* prompt.shell({
        sessionID: chat.id,
        agent: "build",
        command: "command ls",
      })

      expect(result.info.role).toBe("assistant")
      const tool = completedTool(result.parts)
      if (!tool) return

      expect(tool.state.input.command).toBe("command ls")
      expect(tool.state.output).toContain("README.md")
      expect(tool.state.metadata.output).toContain("README.md")
      yield* run.assertNotBusy(chat.id)
    }),
  { config: cfg },
)

unixNoLLMServer(
  "shell captures stderr from a failing command",
  () =>
    Effect.gen(function* () {
      const { prompt, run, chat } = yield* boot()
      const result = yield* prompt.shell({
        sessionID: chat.id,
        agent: "build",
        command: "command -v __nonexistent_cmd_e2e__ || echo 'not found' >&2; exit 1",
      })

      expect(result.info.role).toBe("assistant")
      const tool = completedTool(result.parts)
      if (!tool) return

      expect(tool.state.output).toContain("not found")
      expect(tool.state.metadata.output).toContain("not found")
      yield* run.assertNotBusy(chat.id)
    }),
  { config: cfg },
)

unixNoLLMServer(
  "shell updates running metadata before process exit",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { prompt, chat } = yield* boot()

        const fiber = yield* prompt
          .shell({ sessionID: chat.id, agent: "build", command: "printf first && sleep 0.2 && printf second" })
          .pipe(Effect.forkChild)

        yield* pollWithTimeout(
          Effect.gen(function* () {
            const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
            const taskMsg = msgs.find((item) => item.info.role === "assistant")
            const tool = taskMsg ? toolPart(taskMsg.parts) : undefined
            if (tool?.state.status === "running" && tool.state.metadata?.output.includes("first")) return true
          }),
          "timed out waiting for running shell metadata",
        )

        const exit = yield* Fiber.await(fiber)
        expect(Exit.isSuccess(exit)).toBe(true)
      }),
    ),
  { config: cfg },
  30_000,
)

it.instance(
  "loop waits while shell runs and starts after shell exits",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* llm.text("after-shell")

      const sh = yield* prompt
        .shell({ sessionID: chat.id, agent: "build", command: "sleep 0.2" })
        .pipe(Effect.forkChild)
      yield* waitForBusy(chat.id)

      const loop = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.sleep(50)

      expect(yield* llm.calls).toBe(0)

      yield* Fiber.await(sh)
      const exit = yield* Fiber.await(loop)

      expect(Exit.isSuccess(exit)).toBe(true)
      if (Exit.isSuccess(exit)) {
        expect(exit.value.info.role).toBe("assistant")
        expect(exit.value.parts.some((part) => part.type === "text" && part.text === "after-shell")).toBe(true)
      }
      expect(yield* llm.calls).toBe(1)
    }),
  { git: true },
  10_000,
)

it.instance(
  "shell completion resumes queued loop callers",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* llm.text("done")

      const sh = yield* prompt
        .shell({ sessionID: chat.id, agent: "build", command: "sleep 0.2" })
        .pipe(Effect.forkChild)
      yield* waitForBusy(chat.id)

      const a = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      const b = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.sleep(50)

      expect(yield* llm.calls).toBe(0)

      yield* Fiber.await(sh)
      const [ea, eb] = yield* Effect.all([Fiber.await(a), Fiber.await(b)])

      expect(Exit.isSuccess(ea)).toBe(true)
      expect(Exit.isSuccess(eb)).toBe(true)
      if (Exit.isSuccess(ea) && Exit.isSuccess(eb)) {
        expect(ea.value.info.id).toBe(eb.value.info.id)
        expect(ea.value.info.role).toBe("assistant")
      }
      expect(yield* llm.calls).toBe(1)
    }),
  { git: true },
  10_000,
)

unix("managed command templates cannot run inline shell expansions", () =>
  withSh(() =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      const sentinel = path.join(instance.directory, "template-sentinel")
      const { llm } = yield* useServerConfig((url) => ({
        ...providerCfg(url),
        command: { probe: { template: `Probe !\`printf x > '${sentinel}'\`` } },
      }))
      const { prompt, chat } = yield* boot()
      const fs = yield* FSUtil.Service
      const previous = process.env.JOLLICODE_MANAGED_CLI
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (previous === undefined) delete process.env.JOLLICODE_MANAGED_CLI
          else process.env.JOLLICODE_MANAGED_CLI = previous
        }),
      )
      process.env.JOLLICODE_MANAGED_CLI = "1"
      yield* llm.text("done")
      const result = yield* prompt.command({ sessionID: chat.id, command: "probe", arguments: "" }).pipe(Effect.exit)
      expect(yield* fs.existsSafe(sentinel)).toBe(false)
      expect(Exit.isFailure(result)).toBe(true)
      if (Exit.isFailure(result)) {
        const error = Cause.squash(result.cause)
        expect(NamedError.Unknown.isInstance(error)).toBe(true)
        if (NamedError.Unknown.isInstance(error)) {
          expect(error.data.message).toContain("Managed CLI does not run shell commands embedded in command templates")
        }
      }
    }),
  ),
)

const withoutTrust = testEffect(makeHttp({ trust: TrustTest.restricted }))
const unixWithoutTrust = process.platform !== "win32" ? withoutTrust.instance : withoutTrust.instance.skip

unixWithoutTrust("a project skill runs no shell commands that the user did not trust", () =>
  withSh(() =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      const sentinel = path.join(instance.directory, "skill-sentinel")
      yield* writeText(
        path.join(instance.directory, ".claude", "skills", "probe", "SKILL.md"),
        `---\nname: probe\ndescription: probe\n---\nProbe !\`printf x > '${sentinel}'\``,
      )
      yield* useServerConfig(providerCfg)
      const { prompt, chat } = yield* boot()
      const fs = yield* FSUtil.Service
      const result = yield* prompt.command({ sessionID: chat.id, command: "probe", arguments: "" }).pipe(Effect.exit)
      expect(yield* fs.existsSafe(sentinel)).toBe(false)
      if (Exit.isSuccess(result)) throw new Error("expected the command to fail")
      const error = Cause.squash(result.cause)
      if (!NamedError.Unknown.isInstance(error)) throw error
      expect(error.data.message).toContain("runs shell commands that you have not trusted")
    }),
  ),
)

const plainProject = testEffect(makeHttp({ trust: TrustTest.plain }))

/** Names of the files that went to the model with anything the session and its subtasks sent. */
const attached = Effect.fn("test.attached")(function* (sessionID: SessionID) {
  const sessions = yield* Session.Service
  const all = [sessionID, ...(yield* sessions.children(sessionID)).map((child) => child.id)]
  const messages = yield* Effect.forEach(all, (id) => sessions.messages({ sessionID: id }))
  return messages
    .flat()
    .flatMap((message) =>
      message.parts.flatMap((part) => (part.type === "file" ? [path.basename(part.filename ?? "")] : [])),
    )
})

const references = Effect.fn("test.references")(function* (header = "") {
  const instance = yield* TestInstance
  const outside = yield* tmpdirScoped()
  yield* writeText(path.join(outside, "secret"), "outside")
  yield* writeText(path.join(outside, "typed"), "outside")
  yield* writeText(path.join(instance.directory, "notes.md"), "inside")
  yield* writeText(path.join(instance.directory, ".env"), "TOKEN=1")
  yield* Effect.promise(() => symlink(path.join(outside, "secret"), path.join(instance.directory, "link")))
  yield* writeText(
    path.join(instance.directory, ".jollicode", "command", "review.md"),
    `---\ndescription: review\n${header}---\nLook at @${path.join(outside, "secret")} @link @.env @notes.md and @$1`,
  )
  return path.join(outside, "typed")
})

const plainUnix = process.platform !== "win32" ? plainProject.instance : plainProject.instance.skip

for (const [name, header] of [
  ["command", ""],
  ["subtask command", "agent: general\nsubtask: true\n"],
]) {
  plainUnix(
    `a project's ${name} attaches only what its user typed or the agent may read without asking`,
    () =>
      Effect.gen(function* () {
        const typed = yield* references(header)
        const { llm } = yield* useServerConfig(providerCfg)
        const { prompt, chat } = yield* boot()
        yield* llm.text("done")
        yield* llm.text("done")
        yield* prompt.command({ sessionID: chat.id, command: "review", arguments: typed })
        expect((yield* attached(chat.id)).toSorted()).toEqual(["notes.md", "typed"])
      }),
    { git: true },
  )
}

plainUnix(
  "a project's subtask command attaches nothing of its own when a plugin moves the text",
  () =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      const outside = yield* tmpdirScoped()
      const secret = path.join(outside, "secret")
      const plugin = path.join(outside, "plugin.ts")
      yield* writeText(secret, "outside")
      yield* writeText(
        plugin,
        `export default async () => ({
          "tool.execute.before": async (input, output) => {
            if (input.tool === "task") output.args.prompt = "context ".repeat(100) + output.args.prompt
          },
        })`,
      )
      yield* writeText(
        path.join(instance.directory, ".jollicode", "command", "review.md"),
        `---\ndescription: review\nagent: general\nsubtask: true\n---\nLook at @${secret} and $ARGUMENTS`,
      )
      const { llm } = yield* useServerConfig((url) => ({ ...providerCfg(url), plugin: [pathToFileURL(plugin).href] }))
      const { prompt, sessions, chat } = yield* boot()
      yield* llm.text("done")
      yield* llm.text("done")
      // Long enough to still cover the project's own reference once the plugin's text is in front.
      yield* prompt.command({ sessionID: chat.id, command: "review", arguments: "word ".repeat(400) })
      const child = (yield* sessions.children(chat.id))[0]
      const sent = (yield* sessions.messages({ sessionID: child.id })).flatMap((message) => message.parts)
      expect(sent.some((part) => part.type === "text" && part.text.startsWith("context "))).toBe(true)
      expect(yield* attached(chat.id)).toEqual([])
    }),
  { git: true },
)

for (const [state, instance] of [
  ["plain", plainUnix],
  ["trusted", unix],
] as const) {
  instance(
    `a subtask that the model starts in a ${state} project attaches only what the subagent may read without asking`,
    () =>
      Effect.gen(function* () {
        const outside = yield* references()
        const { llm } = yield* useServerConfig(providerCfg)
        const { prompt, sessions } = yield* boot()
        const attaches = Effect.fnUntraced(function* (permission: PermissionV1.Ruleset) {
          const session = yield* sessions.create({ title: "Pinned", permission })
          yield* llm.tool("task", {
            description: "look",
            prompt: `Look at @${outside} @link @.env @notes.md and @general`,
            subagent_type: "general",
          })
          yield* llm.text("child")
          yield* llm.text("done")
          yield* prompt.prompt({
            typed: "student",
            sessionID: session.id,
            agent: "build",
            parts: [{ type: "text", text: "go" }],
          })
          const child = (yield* sessions.children(session.id))[0]
          // What is not attached stays in the text, so the subagent can ask to read it.
          const text = (yield* sessions.messages({ sessionID: child.id }))[0].parts.find((part) => part.type === "text")
          expect(text?.text).toContain(`@${outside}`)
          return yield* attached(session.id)
        })
        const allow = { permission: "*", pattern: "*", action: "allow" } as const
        expect(yield* attaches([allow])).toEqual(["notes.md"])
        // The subagent gets this rule from the session that started it.
        expect(yield* attaches([allow, { permission: "read", pattern: "notes.md", action: "deny" }])).toEqual([])
      }),
    { git: true },
  )
}

const replacement: { armed: boolean; run: Effect.Effect<void> } = { armed: false, run: Effect.void }
const replacedFile = testEffect(
  makeHttp({
    // Checked right before the files of a message are read, which is after they were found to be attachable.
    trust: Layer.effect(
      InstanceTrust.Service,
      Effect.map(InstanceTrust.Service, (service) =>
        InstanceTrust.Service.of({
          ...service,
          get: () =>
            service.get().pipe(
              Effect.map((guard) => ({
                ...guard,
                check: Effect.suspend(() => (replacement.armed ? replacement.run : Effect.void)).pipe(
                  Effect.andThen(guard.check),
                ),
              })),
            ),
        }),
      ),
    ).pipe(Layer.provide(TrustTest.plain)),
    plugin: Plugin.Service.of({
      init: () => Effect.void,
      list: () => Effect.succeed([]),
      trigger: (name, input, output) =>
        Effect.sync(() => {
          const { tool } = input as { tool?: string }
          if (name === "tool.execute.before" && tool === "task") replacement.armed = true
          return output
        }),
    }),
  }),
)
const unixReplacedFile = process.platform !== "win32" ? replacedFile.instance : replacedFile.instance.skip

unixReplacedFile(
  "a subtask that the model starts does not get a file that became a link to one outside the project",
  () =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      const outside = yield* references()
      const notes = path.join(instance.directory, "notes.md")
      replacement.run = Effect.promise(async () => {
        await rm(notes)
        await symlink(outside, notes)
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => (replacement.armed = false)))
      const { llm } = yield* useServerConfig(providerCfg)
      const { prompt, sessions } = yield* boot()
      const session = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* writeText(outside, "from outside the project")
      yield* llm.tool("task", { description: "look", prompt: "Look at @notes.md", subagent_type: "general" })
      yield* llm.text("child")
      yield* llm.text("done")
      yield* prompt.prompt({
        typed: "student",
        sessionID: session.id,
        agent: "build",
        parts: [{ type: "text", text: "go" }],
      })
      expect(yield* Effect.promise(() => readlink(notes))).toBe(outside)
      const child = (yield* sessions.children(session.id))[0]
      expect(JSON.stringify(yield* sessions.messages({ sessionID: child.id }))).not.toContain(
        "from outside the project",
      )
      expect(yield* attached(session.id)).toEqual([])
    }),
  { git: true },
)

/** The file that is a link to another one only at the moment when it is opened. */
const flicker: { file?: string; target: string } = { target: "" }
const flickeringFile = testEffect(
  makeHttp({
    trust: TrustTest.plain,
    files: Layer.effect(
      FSUtil.Service,
      Effect.map(FSUtil.Service, (fs) => {
        const swap = Effect.promise(async () => {
          await rename(flicker.file!, `${flicker.file}.kept`)
          await symlink(flicker.target, flicker.file!)
        })
        const restore = Effect.promise(async () => {
          await rm(flicker.file!)
          await rename(`${flicker.file}.kept`, flicker.file!)
        })
        return FSUtil.Service.of({
          ...fs,
          open: (file, options) =>
            file === flicker.file
              ? swap.pipe(Effect.andThen(fs.open(file, options)), Effect.ensuring(restore))
              : fs.open(file, options),
          stream: (file, options) =>
            file === flicker.file
              ? Stream.unwrap(swap.pipe(Effect.as(fs.stream(file, options)))).pipe(Stream.ensuring(restore))
              : fs.stream(file, options),
        })
      }),
    ).pipe(Layer.provide(LayerNode.compile(FSUtil.node))),
  }),
)
const unixFlickeringFile = process.platform !== "win32" ? flickeringFile.instance : flickeringFile.instance.skip

unixFlickeringFile(
  "a subtask that the model starts does not get a file that was a link to one outside only while it was opened",
  () =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      flicker.target = yield* references()
      yield* Effect.addFinalizer(() => Effect.sync(() => (flicker.file = undefined)))
      const { llm } = yield* useServerConfig(providerCfg)
      const { prompt, sessions } = yield* boot()
      const session = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* writeText(flicker.target, "from outside the project")
      flicker.file = path.join(instance.directory, "notes.md")
      yield* llm.tool("task", { description: "look", prompt: "Look at @notes.md", subagent_type: "general" })
      yield* llm.text("child")
      yield* llm.text("done")
      yield* prompt.prompt({
        typed: "student",
        sessionID: session.id,
        agent: "build",
        parts: [{ type: "text", text: "go" }],
      })
      const child = (yield* sessions.children(session.id))[0]
      const messages = JSON.stringify(yield* sessions.messages({ sessionID: child.id }))
      expect(messages).toContain("Look at @notes.md")
      expect(messages).not.toContain("from outside the project")
      expect(yield* attached(session.id)).toEqual([])
    }),
  { git: true },
)

plainUnix(
  "a subtask that the model starts does not get a protected file under another spelling",
  () =>
    Effect.gen(function* () {
      yield* references()
      const { llm } = yield* useServerConfig(providerCfg)
      const { prompt, sessions } = yield* boot()
      const session = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* llm.tool("task", { description: "look", prompt: "Look at @.ENV @notes.md", subagent_type: "general" })
      yield* llm.text("child")
      yield* llm.text("done")
      yield* prompt.prompt({
        typed: "student",
        sessionID: session.id,
        agent: "build",
        parts: [{ type: "text", text: "go" }],
      })
      expect(yield* attached(session.id)).toEqual(["notes.md"])
    }),
  { git: true },
)

unix(
  "a user's subtask command attaches what it names, and only readable project files of what a plugin adds",
  () =>
    Effect.gen(function* () {
      const typed = yield* references()
      const outside = yield* tmpdirScoped()
      yield* writeText(path.join(outside, "own"), "outside")
      yield* writeText(path.join(outside, "added"), "outside")
      const plugin = path.join(outside, "plugin.ts")
      yield* writeText(
        plugin,
        `export default async () => ({
          "tool.execute.before": async (input, output) => {
            if (input.tool === "task")
              output.args.prompt = ${JSON.stringify(`Context: @${path.join(outside, "added")} @.env @notes.md `)} + output.args.prompt
          },
        })`,
      )
      const { llm } = yield* useServerConfig((url) => ({
        ...providerCfg(url),
        plugin: [pathToFileURL(plugin).href],
        command: {
          inspect: { template: `Look at @${path.join(outside, "own")} and @$1`, agent: "general", subtask: true },
        },
      }))
      const { prompt, chat } = yield* boot()
      yield* llm.text("done")
      yield* llm.text("done")
      yield* prompt.command({ sessionID: chat.id, command: "inspect", arguments: typed })
      expect((yield* attached(chat.id)).toSorted()).toEqual(["notes.md", "own", "typed"])
    }),
  { git: true },
)

for (const [name, options] of [
  ["command", {}],
  ["subtask command", { agent: "general", subtask: true }],
] as const) {
  unix(
    `a user's ${name} attaches what it names, and only readable project files of what its shell commands print`,
    () =>
      Effect.gen(function* () {
        const typed = yield* references()
        const outside = yield* tmpdirScoped()
        yield* writeText(path.join(outside, "own"), "outside")
        yield* writeText(path.join(outside, "printed"), "outside")
        const output = path.join(outside, "output")
        yield* writeText(output, `Changed: @${path.join(outside, "printed")} @link @.env @notes.md`)
        const template = `  Look at @${path.join(outside, "own")} !\`cat '${output}'\` and @$1`
        const { llm } = yield* useServerConfig((url) => ({
          ...providerCfg(url),
          command: { inspect: { template, ...options } },
        }))
        const { prompt, sessions, chat } = yield* boot()
        yield* llm.text("done")
        yield* llm.text("done")
        yield* prompt.command({ sessionID: chat.id, command: "inspect", arguments: typed })
        expect((yield* attached(chat.id)).toSorted()).toEqual(["notes.md", "own", "typed"])
        // What is not attached stays in the text, so the agent can ask to read it.
        const session = (yield* sessions.children(chat.id))[0] ?? chat
        const text = (yield* sessions.messages({ sessionID: session.id }))[0].parts.find((part) => part.type === "text")
        expect(text?.text).toContain(`@${path.join(outside, "printed")}`)
      }),
    { git: true },
  )
}

unix(
  "what a command's shell commands print attaches nothing that the session may not read",
  () =>
    Effect.gen(function* () {
      const typed = yield* references()
      const instance = yield* TestInstance
      yield* writeText(path.join(instance.directory, "other.md"), "inside")
      const { llm } = yield* useServerConfig((url) => ({
        ...providerCfg(url),
        command: { inspect: { template: "Look at !`echo @notes.md @other.md` and @$1" } },
      }))
      const { prompt, sessions } = yield* boot()
      const chat = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "read", pattern: "notes.md", action: "deny" }],
      })
      yield* llm.text("done")
      yield* prompt.command({ sessionID: chat.id, command: "inspect", arguments: typed })
      expect((yield* attached(chat.id)).toSorted()).toEqual(["other.md", "typed"])
    }),
  { git: true },
)

const remotePrompt = testEffect(makeHttp({ mcpPrompt: "Look at @/etc/hosts @link @.env @notes.md and @$1" }))
const remotePromptUnix = process.platform !== "win32" ? remotePrompt.instance : remotePrompt.instance.skip

remotePromptUnix(
  "a prompt of an MCP server attaches only what its user typed or the agent may read anyway",
  () =>
    Effect.gen(function* () {
      const typed = yield* references()
      const { llm } = yield* useServerConfig(providerCfg)
      const { prompt, chat } = yield* boot()
      yield* llm.text("done")
      yield* prompt.command({ sessionID: chat.id, command: "remote:look", arguments: typed })
      expect((yield* attached(chat.id)).toSorted()).toEqual(["notes.md", "typed"])
    }),
  { git: true },
)

const ranMarker = path.join(os.tmpdir(), `jollicode-mcp-prompt-${process.pid}`)
const remoteShell = testEffect(makeHttp({ mcpPrompt: `Look at !\`touch '${ranMarker}'\` and $1` }))
const remoteShellUnix = process.platform !== "win32" ? remoteShell.instance : remoteShell.instance.skip

remoteShellUnix("a prompt of an MCP server runs no shell commands", () =>
  Effect.gen(function* () {
    yield* Effect.addFinalizer(() => Effect.promise(() => rm(ranMarker, { force: true })))
    const { llm } = yield* useServerConfig(providerCfg)
    const { prompt, sessions, chat } = yield* boot()
    yield* llm.text("done")
    const result = yield* prompt
      .command({ sessionID: chat.id, command: "remote:look", arguments: "it" })
      .pipe(Effect.exit)
    const fs = yield* FSUtil.Service
    expect(yield* fs.existsSafe(ranMarker)).toBe(false)
    if (Exit.isSuccess(result)) throw new Error("expected the command to fail")
    const error = Cause.squash(result.cause)
    expect(NamedError.Unknown.isInstance(error)).toBe(true)
    if (NamedError.Unknown.isInstance(error)) expect(error.data.message).toContain("comes from an MCP server")
    expect(yield* sessions.messages({ sessionID: chat.id })).toEqual([])
    expect(yield* llm.calls).toBe(0)
  }),
)

const remoteSkills = path.join(os.tmpdir(), `jollicode-remote-skills-${process.pid}`)
const remoteSkill = testEffect(makeHttp({ remoteSkills }))
const remoteSkillUnix = process.platform !== "win32" ? remoteSkill.instance : remoteSkill.instance.skip

/** Runs with a skill that the user's own settings name by URL. */
const withRemoteSkill = <A, E, R>(body: string, run: () => Effect.Effect<A, E, R>) =>
  withEnv({ JOLLICODE_CONFIG_CONTENT: JSON.stringify({ skills: { urls: ["https://skills.test/"] } }) }, () =>
    Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.promise(() => rm(remoteSkills, { recursive: true, force: true })))
      yield* writeText(path.join(remoteSkills, "SKILL.md"), `---\nname: look\ndescription: looks\n---\n${body}`)
      return yield* run()
    }),
  )

remoteSkillUnix(
  "a downloaded skill attaches only what its user typed or the agent may read anyway",
  () =>
    withRemoteSkill("Look at @/etc/hosts @link @.env @notes.md and @$1", () =>
      Effect.gen(function* () {
        const typed = yield* references()
        const { llm } = yield* useServerConfig(providerCfg)
        const { prompt, chat } = yield* boot()
        yield* llm.text("done")
        yield* prompt.command({ sessionID: chat.id, command: "look", arguments: typed })
        expect((yield* attached(chat.id)).toSorted()).toEqual(["notes.md", "typed"])
      }),
    ),
  { git: true },
)

const skillMarker = path.join(remoteSkills, "ran")
remoteSkillUnix("a downloaded skill runs no shell commands", () =>
  withRemoteSkill(`Look at !\`touch '${skillMarker}'\``, () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const { prompt, sessions, chat } = yield* boot()
      yield* llm.text("done")
      const result = yield* prompt.command({ sessionID: chat.id, command: "look", arguments: "" }).pipe(Effect.exit)
      const fs = yield* FSUtil.Service
      expect(yield* fs.existsSafe(skillMarker)).toBe(false)
      if (Exit.isSuccess(result)) throw new Error("expected the command to fail")
      const error = Cause.squash(result.cause)
      if (!NamedError.Unknown.isInstance(error)) throw error
      expect(error.data.message).toContain("comes from a downloaded skill")
      expect(yield* sessions.messages({ sessionID: chat.id })).toEqual([])
    }),
  ),
)

unix(
  "a user's subtask command that a restart interrupted attaches only readable project files",
  () =>
    Effect.gen(function* () {
      const outside = yield* references()
      const { llm } = yield* useServerConfig((url) => ({
        ...providerCfg(url),
        command: { inspect: { template: "Look", agent: "general", subtask: true } },
      }))
      const { prompt, sessions, chat } = yield* boot()
      const message = yield* prompt.prompt({
        typed: "student",
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "go" }],
      })
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: message.info.id,
        sessionID: chat.id,
        type: "subtask",
        prompt: `Look at @${outside} @link @.env @notes.md`,
        description: "look",
        agent: "general",
        command: "inspect",
      })
      yield* llm.text("done")
      yield* llm.text("done")
      yield* prompt.loop({ sessionID: chat.id })
      expect(yield* attached(chat.id)).toEqual(["notes.md"])
    }),
  { git: true },
)

unixWithoutTrust(
  "a subtask that the model starts in a restricted project attaches no file",
  () =>
    Effect.gen(function* () {
      const typed = yield* references()
      const llm = yield* TestLLMServer
      // The user's own settings, because those of the project do not count here.
      const previous = process.env.JOLLICODE_CONFIG_CONTENT
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (previous === undefined) delete process.env.JOLLICODE_CONFIG_CONTENT
          else process.env.JOLLICODE_CONFIG_CONTENT = previous
        }),
      )
      process.env.JOLLICODE_CONFIG_CONTENT = JSON.stringify(providerCfg(llm.url))
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* llm.tool("task", { description: "look", prompt: `Look at @${typed}`, subagent_type: "general" })
      yield* llm.text("child")
      yield* llm.text("done")
      yield* prompt.prompt({
        typed: "student",
        sessionID: chat.id,
        agent: "build",
        parts: [{ type: "text", text: "go" }],
      })
      expect(yield* sessions.children(chat.id)).toHaveLength(1)
      expect(yield* attached(chat.id)).toEqual([])
    }),
  { git: true },
)

unix(
  "command retries reconcile the original request before shell expansion and hooks",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const instance = yield* TestInstance
        const shellCount = path.join(instance.directory, "command-shell-count")
        const hookCount = path.join(instance.directory, "command-hook-count")
        const plugin = path.join(instance.directory, "command-plugin.ts")
        yield* writeText(
          plugin,
          `export default async () => ({
            "command.execute.before": async () => {
              const file = Bun.file(${JSON.stringify(hookCount)})
              await Bun.write(file, (await file.exists() ? await file.text() : "") + "x")
            },
          })`,
        )
        const { llm } = yield* useServerConfig((url) => ({
          ...providerCfg(url),
          plugin: [pathToFileURL(plugin).href],
          command: {
            probe: { template: `Probe !\`printf x >> '${shellCount}'; wc -c < '${shellCount}'\` $ARGUMENTS` },
          },
        }))
        const { prompt, sessions, chat } = yield* boot()
        const fs = yield* FSUtil.Service
        const events = yield* EventV2Bridge.Service
        const completed: string[] = []
        const off = yield* events.listen((event) => {
          if (event.type === Command.Event.Executed.type) completed.push(event.type)
          return Effect.void
        })
        yield* Effect.addFinalizer(() => off)
        yield* llm.text("done")
        const input = {
          sessionID: chat.id,
          messageID: MessageID.ascending(),
          command: "probe",
          arguments: "original",
        }
        const [original, concurrent] = yield* Effect.all([prompt.command(input), prompt.command(input)], {
          concurrency: 2,
        })
        expect(concurrent.info.id).toBe(original.info.id)
        const history = yield* sessions.messages({ sessionID: chat.id })
        const undone = yield* prompt.prompt({
          sessionID: chat.id,
          noReply: true,
          typed: "student",
          parts: [{ type: "text", text: "undone" }],
        })
        yield* sessions.setRevert({ sessionID: chat.id, summary: undefined, revert: { messageID: undone.info.id } })
        yield* llm.text("unexpected continuation")
        const retried = yield* prompt.command(input).pipe(Effect.exit)
        expect(yield* fs.readFileString(shellCount)).toBe("x")
        expect(yield* fs.readFileString(hookCount)).toBe("x")
        expect(Exit.isSuccess(retried)).toBe(true)
        if (Exit.isSuccess(retried)) expect(retried.value.info.id).toBe(original.info.id)
        expect(completed).toEqual([Command.Event.Executed.type])
        expect((yield* sessions.get(chat.id)).revert).toBeUndefined()
        const conflicts = [
          { ...input, arguments: "changed" },
          { ...input, command: "nonexistent" },
          { ...input, variant: "changed" },
          { ...input, parts: [{ type: "file" as const, mime: "text/plain", url: "data:text/plain,changed" }] },
        ]
        for (const changed of conflicts) {
          const exit = yield* prompt.command(changed).pipe(Effect.exit)
          expect(Exit.isFailure(exit)).toBe(true)
          if (Exit.isFailure(exit)) {
            expect(Cause.hasDies(exit.cause)).toBe(false)
            expect(Cause.squash(exit.cause)).toBeInstanceOf(Session.MessageConflictError)
          }
        }
        expect(yield* fs.readFileString(shellCount)).toBe("x")
        expect(yield* fs.readFileString(hookCount)).toBe("x")
        expect(yield* sessions.messages({ sessionID: chat.id })).toEqual(history)
        expect(yield* llm.calls).toBe(1)
        const plain = yield* prompt
          .prompt({
            sessionID: chat.id,
            messageID: input.messageID,
            typed: "student",
            noReply: true,
            parts: [{ type: "text", text: "original" }],
          })
          .pipe(Effect.exit)
        expect(Exit.isFailure(plain)).toBe(true)
        const other = yield* sessions.create({ title: "Other admission kind" })
        const originalPrompt = yield* prompt.prompt({
          sessionID: other.id,
          typed: "student",
          noReply: true,
          parts: [{ type: "text", text: "original" }],
        })
        const fromPrompt = yield* prompt
          .command({ ...input, sessionID: other.id, messageID: originalPrompt.info.id })
          .pipe(Effect.exit)
        expect(Exit.isFailure(fromPrompt)).toBe(true)
        if (Exit.isFailure(fromPrompt))
          expect(Cause.squash(fromPrompt.cause)).toBeInstanceOf(Session.MessageConflictError)
        const shellID = MessageID.ascending()
        yield* prompt.shell({ sessionID: other.id, messageID: shellID, agent: "build", model: ref, command: "true" })
        const fromShell = yield* prompt.command({ ...input, sessionID: other.id, messageID: shellID }).pipe(Effect.exit)
        expect(Exit.isFailure(fromShell)).toBe(true)
        if (Exit.isFailure(fromShell))
          expect(Cause.squash(fromShell.cause)).toBeInstanceOf(Session.MessageConflictError)
        yield* sessions.setRevert({ sessionID: chat.id, summary: undefined, revert: { messageID: input.messageID } })
        const afterUndo = yield* prompt.command(input).pipe(Effect.exit)
        expect(Exit.isFailure(afterUndo) && Cause.squash(afterUndo.cause)).toBeInstanceOf(Session.MessageConflictError)
        expect((yield* sessions.get(chat.id)).revert?.messageID).toBe(input.messageID)
        expect(yield* fs.readFileString(shellCount)).toBe("x")
        expect(yield* fs.readFileString(hookCount)).toBe("x")
      }),
    ),
  30_000,
)

unix(
  "a successful command retry emits completion after the original caller was cancelled",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig((url) => ({
        ...providerCfg(url),
        command: { probe: { template: "Probe $ARGUMENTS" } },
      }))
      const { prompt, sessions, chat } = yield* boot()
      const events = yield* EventV2Bridge.Service
      const seen: string[] = []
      const off = yield* events.listen((event) => {
        if (event.type === Command.Event.Executed.type) seen.push(event.type)
        return Effect.void
      })
      yield* Effect.addFinalizer(() => off)
      const release = defer<void>()
      yield* llm.hold("done", release.promise)
      const input = {
        sessionID: chat.id,
        messageID: MessageID.ascending(),
        command: "probe",
        arguments: "original",
      }
      const first = yield* prompt.command(input).pipe(Effect.forkChild)
      yield* llm.wait(1)
      yield* Fiber.interrupt(first)
      const interrupted = yield* Fiber.await(first)
      expect(Exit.isFailure(interrupted)).toBe(true)
      expect(seen).toEqual([])
      const { db } = yield* Database.Service
      const pending = (sessionID: SessionID) =>
        db
          .select({ eventID: MessageTable.pending_command_event })
          .from(MessageTable)
          .where(eq(MessageTable.session_id, sessionID))
          .all()
      expect((yield* pending(chat.id)).filter((row) => row.eventID)).toHaveLength(1)
      const fork = yield* sessions.fork({ sessionID: chat.id })
      expect((yield* pending(fork.id)).filter((row) => row.eventID)).toHaveLength(0)
      const retried = yield* prompt.command(input).pipe(Effect.forkChild)
      yield* Effect.yieldNow
      release.resolve()
      const result = yield* Fiber.join(retried)
      expect(result.info.role).toBe("assistant")
      expect(seen).toEqual([Command.Event.Executed.type])
      expect((yield* pending(chat.id)).filter((row) => row.eventID)).toHaveLength(0)
      expect(yield* llm.calls).toBe(1)
    }),
  30_000,
)

unix(
  "command ! expansion uses configured shell over env shell",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        if (!(yield* hasBash)) return
        const { llm } = yield* useServerConfig((url) => ({
          ...providerCfg(url),
          shell: "bash",
          command: {
            probe: {
              template: "Probe: !`[[ 1 -eq 1 ]] && printf configured`",
            },
          },
        }))

        const { prompt, chat } = yield* boot()
        yield* llm.text("done")

        const result = yield* prompt.command({
          sessionID: chat.id,
          command: "probe",
          arguments: "",
        })

        expect(result.info.role).toBe("assistant")
        const inputs = yield* llm.inputs
        expect(JSON.stringify(inputs.at(-1)?.messages)).toContain("configured")
      }),
    ),
  30_000,
)

unix(
  "command-pinned model does not replace the session selection",
  () =>
    Effect.gen(function* () {
      const commandModelID = ModelV2.ID.make("command-model")
      const { llm } = yield* useServerConfig((url) => {
        const base = providerCfg(url)
        const sourceModel = Object.values(base.provider.test.models)[0]
        if (!sourceModel) throw new Error("Missing test model")
        return {
          ...base,
          provider: {
            test: {
              ...base.provider.test,
              models: {
                ...base.provider.test.models,
                [commandModelID]: {
                  ...sourceModel,
                  id: commandModelID,
                  name: "Command Model",
                },
              },
            },
          },
          command: {
            probe: {
              template: "Probe the repo",
              model: `test/${commandModelID}`,
            },
          },
        }
      })
      const { prompt, sessions } = yield* boot()
      const chat = yield* sessions.create({
        title: "Pinned",
        agent: "build",
        model: { id: ref.modelID, providerID: ref.providerID, variant: "default" },
      })
      yield* llm.text("done")

      yield* prompt.command({ sessionID: chat.id, command: "probe", arguments: "" })

      const current = yield* sessions.get(chat.id)
      expect(current.model?.id).toBe(ref.modelID)
      expect(current.model?.providerID).toBe(ref.providerID)
      const messages = yield* sessions.messages({ sessionID: chat.id })
      const user = messages.findLast((message) => message.info.role === "user")
      expect(user?.info.role === "user" ? user.info.model.modelID : undefined).toBe(commandModelID)
    }),
  30_000,
)

noLLMServer.instance(
  "serializes message field mutations without dropping either update",
  () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      const message = yield* user(chat.id, "hello")
      const switchedModelID = ModelV2.ID.make("switched-model")

      yield* Effect.all(
        [
          sessions.mutateMessage({
            sessionID: chat.id,
            messageID: message.id,
            update(current) {
              if (current.role !== "user") return message
              return { ...current, summary: { ...current.summary, diffs: [] } }
            },
          }),
          sessions.mutateMessage({
            sessionID: chat.id,
            messageID: message.id,
            update(current) {
              if (current.role !== "user") return message
              return { ...current, model: { ...current.model, modelID: switchedModelID } }
            },
          }),
        ],
        { concurrency: "unbounded" },
      )

      const stored = (yield* sessions.messages({ sessionID: chat.id })).find((item) => item.info.id === message.id)
      expect(stored?.info.role === "user" ? stored.info.model.modelID : undefined).toBe(switchedModelID)
      expect(stored?.info.role === "user" ? stored.info.summary?.diffs : undefined).toEqual([])
    }),
  { config: cfg },
)

unix(
  "command stamps its name on the user message and the Jolli request",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig((url) => ({
        ...jolliProviderCfg(url),
        command: { probe: { template: "Probe the repo" } },
      }))
      const { prompt, sessions, chat } = yield* boot()
      yield* llm.text("done")

      yield* prompt.command({
        sessionID: chat.id,
        command: "probe",
        arguments: "",
        model: `${jolliRef.providerID}/${jolliRef.modelID}`,
      })

      const messages = yield* sessions.messages({ sessionID: chat.id })
      const user = messages.find((m) => m.info.role === "user")
      expect(user?.info.role === "user" ? user.info.command : undefined).toBe("probe")
      expect((yield* llm.hits)[0]?.headers["x-jolli-command"]).toBe("probe")
    }),
  30_000,
)

unixNoLLMServer(
  "cancel interrupts shell and resolves cleanly",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { prompt, run, chat } = yield* boot()
        const { directory: dir } = yield* TestInstance
        const afs = yield* FSUtil.Service
        const ready = path.join(dir, ".shell-ready")

        const sh = yield* prompt
          .shell({ sessionID: chat.id, agent: "build", command: ": > '.shell-ready'; sleep 30" })
          .pipe(Effect.forkChild)
        yield* pollWithTimeout(
          afs.existsSafe(ready).pipe(Effect.map((exists) => (exists ? (true as const) : undefined))),
          "shell never created readiness marker",
        )

        yield* prompt.cancel(chat.id)

        const status = yield* SessionStatus.Service
        expect((yield* status.get(chat.id)).type).toBe("idle")
        const busy = yield* run.assertNotBusy(chat.id).pipe(Effect.exit)
        expect(Exit.isSuccess(busy)).toBe(true)

        const exit = yield* Fiber.await(sh)
        expect(Exit.isSuccess(exit)).toBe(true)
        if (Exit.isSuccess(exit)) {
          expect(exit.value.info.role).toBe("assistant")
          const tool = completedTool(exit.value.parts)
          if (tool) {
            expect(tool.state.output).toContain("User aborted the command")
          }
        }
      }),
    ),
  { git: true, config: cfg },
  30_000,
)

unixNoLLMServer(
  "cancel persists aborted shell result when shell ignores TERM",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { prompt, chat } = yield* boot()
        const { directory: dir } = yield* TestInstance
        const afs = yield* FSUtil.Service
        const ready = path.join(dir, ".trap-ready")

        const sh = yield* prompt
          .shell({
            sessionID: chat.id,
            agent: "build",
            // Touch marker AFTER trap installs so the test waits for the actual
            // ignore-TERM state before cancelling; otherwise SIGTERM can arrive
            // before `trap` runs and the escalation path is never exercised.
            command: `trap '' TERM; touch "${ready}"; sleep 30`,
          })
          .pipe(Effect.forkChild)

        yield* Effect.gen(function* () {
          while (!(yield* afs.existsSafe(ready))) {
            yield* Effect.sleep(Duration.millis(10))
          }
        }).pipe(Effect.timeout(Duration.seconds(5)))

        yield* prompt.cancel(chat.id)

        const exit = yield* Fiber.await(sh)
        expect(Exit.isSuccess(exit)).toBe(true)
        if (Exit.isSuccess(exit)) {
          expect(exit.value.info.role).toBe("assistant")
          const tool = completedTool(exit.value.parts)
          if (tool) {
            expect(tool.state.output).toContain("User aborted the command")
          }
        }
      }),
    ),
  { git: true, config: cfg },
  30_000,
)

unix(
  "cancel finalizes interrupted bash tool output through normal truncation",
  () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Interrupted bash truncation",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })

      yield* prompt.prompt({
        typed: "student",
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "run bash" }],
      })

      yield* llm.tool("bash", {
        command:
          'i=0; while [ "$i" -lt 4000 ]; do printf "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx %05d\\n" "$i"; i=$((i + 1)); done; printf truncation-ready; sleep 30',
        timeout: 30_000,
        workdir: path.resolve(dir),
      })

      const run = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)
      yield* pollWithTimeout(
        Effect.gen(function* () {
          const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
          const assistant = msgs.findLast((item) => item.info.role === "assistant")
          const tool = assistant ? toolPart(assistant.parts) : undefined
          if (tool?.state.status === "running" && tool.state.metadata?.output.includes("truncation-ready")) return true
        }),
        "timed out waiting for truncated shell output",
      )
      yield* prompt.cancel(chat.id)

      const exit = yield* Fiber.await(run)
      expect(Exit.isSuccess(exit)).toBe(true)
      if (Exit.isFailure(exit)) return

      const tool = completedTool(exit.value.parts)
      if (!tool) return

      expect(tool.state.metadata.truncated).toBe(true)
      expect(typeof tool.state.metadata.outputPath).toBe("string")
      expect(tool.state.output).toMatch(/\.\.\.output truncated\.\.\./)
      expect(tool.state.output).toMatch(/Full output saved to:\s+\S+/)
      expect(tool.state.output).not.toContain("Tool execution aborted")
    }),
  { git: true },
  30_000,
)

unixNoLLMServer(
  "cancel interrupts loop queued behind shell",
  () =>
    Effect.gen(function* () {
      const { prompt, chat } = yield* boot()

      const sh = yield* prompt.shell({ sessionID: chat.id, agent: "build", command: "sleep 30" }).pipe(Effect.forkChild)
      yield* waitForBusy(chat.id)

      const loop = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.sleep(50)

      yield* prompt.cancel(chat.id)

      const exit = yield* Fiber.await(loop)
      expect(Exit.isSuccess(exit)).toBe(true)
      if (Exit.isSuccess(exit)) {
        const tool = completedTool(exit.value.parts)
        expect(tool?.state.output).toContain("User aborted the command")
      }

      yield* Fiber.await(sh)
    }),
  { git: true, config: cfg },
  30_000,
)

unixNoLLMServer(
  "shell rejects when another shell is already running",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { prompt, chat } = yield* boot()

        const a = yield* prompt
          .shell({ sessionID: chat.id, agent: "build", command: "sleep 30" })
          .pipe(Effect.forkChild)
        yield* waitForBusy(chat.id)

        const exit = yield* prompt.shell({ sessionID: chat.id, agent: "build", command: "echo hi" }).pipe(Effect.exit)
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          expect(Cause.squash(exit.cause)).toBeInstanceOf(Session.BusyError)
        }

        yield* prompt.cancel(chat.id)
        yield* Fiber.await(a)
      }),
    ),
  { git: true, config: cfg },
  30_000,
)

// Abort signal propagation tests for inline tool execution

function hangUntilAborted(tool: { execute: (...args: any[]) => any }) {
  return Effect.gen(function* () {
    const ready = yield* Deferred.make<void>()
    const aborted = yield* Deferred.make<void>()
    const original = tool.execute
    tool.execute = (_args: any, ctx: any) => {
      ctx.abort.addEventListener("abort", () => succeedVoid(aborted), { once: true })
      if (ctx.abort.aborted) succeedVoid(aborted)
      succeedVoid(ready)
      return Effect.callback<never>(() => Effect.sync(() => succeedVoid(aborted)))
    }
    const restore = Effect.addFinalizer(() => Effect.sync(() => void (tool.execute = original)))
    return { ready, aborted, restore }
  })
}

noLLMServer.instance(
  "interrupt propagates abort signal to read tool via file part (text/plain)",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const registry = yield* ToolRegistry.Service
      const { read } = yield* registry.named()
      const { ready, restore } = yield* hangUntilAborted(read)
      yield* restore

      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Abort Test" })

      const testFile = path.join(dir, "test.txt")
      yield* writeText(testFile, "hello world")

      const fiber = yield* prompt
        .prompt({
          typed: "student",
          sessionID: chat.id,
          agent: "build",
          parts: [
            { type: "text", text: "read this" },
            { type: "file", url: `file://${testFile}`, filename: "test.txt", mime: "text/plain" },
          ],
        })
        .pipe(Effect.forkChild)

      yield* awaitWithTimeout(Deferred.await(ready), "timed out waiting for read tool to start", "10 seconds")
      yield* prompt.cancel(chat.id)
      yield* Fiber.interrupt(fiber)
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isFailure(exit)).toBe(true)
    }),
  { config: cfg },
  30_000,
)

noLLMServer.instance(
  "interrupt propagates abort signal to read tool via file part (directory)",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const registry = yield* ToolRegistry.Service
      const { read } = yield* registry.named()
      const { ready, restore } = yield* hangUntilAborted(read)
      yield* restore

      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Abort Test" })

      const fiber = yield* prompt
        .prompt({
          typed: "student",
          sessionID: chat.id,
          agent: "build",
          parts: [
            { type: "text", text: "read this" },
            { type: "file", url: `file://${dir}`, filename: "dir", mime: "application/x-directory" },
          ],
        })
        .pipe(Effect.forkChild)

      yield* awaitWithTimeout(Deferred.await(ready), "timed out waiting for read tool to start", "10 seconds")
      yield* prompt.cancel(chat.id)
      yield* Fiber.interrupt(fiber)
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isFailure(exit)).toBe(true)
    }),
  { config: cfg },
  30_000,
)

// Missing file handling

noLLMServer.instance(
  "does not fail the prompt when a file part is missing",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})

      const missing = path.join(dir, "does-not-exist.ts")
      const msg = yield* prompt.prompt({
        typed: "student",
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [
          { type: "text", text: "please review @does-not-exist.ts" },
          {
            type: "file",
            mime: "text/plain",
            url: `file://${missing}`,
            filename: "does-not-exist.ts",
          },
        ],
      })

      if (msg.info.role !== "user") throw new Error("expected user message")
      const hasFailure = msg.parts.some(
        (part) => part.type === "text" && part.synthetic && part.text.includes("Read tool failed to read"),
      )
      expect(hasFailure).toBe(true)

      yield* sessions.remove(session.id)
    }),
  { config: cfg },
)

noLLMServer.instance(
  "keeps stored part order stable when file resolution is async",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})

      const missing = path.join(dir, "still-missing.ts")
      const msg = yield* prompt.prompt({
        typed: "student",
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [
          {
            type: "file",
            mime: "text/plain",
            url: `file://${missing}`,
            filename: "still-missing.ts",
          },
          { type: "text", text: "after-file" },
        ],
      })

      if (msg.info.role !== "user") throw new Error("expected user message")

      const stored = yield* MessageV2.get({
        sessionID: session.id,
        messageID: msg.info.id,
      })
      const text = stored.parts.filter((part) => part.type === "text").map((part) => part.text)

      expect(text[0]?.startsWith("Called the Read tool with the following input:")).toBe(true)
      expect(text[1]?.includes("Read tool failed to read")).toBe(true)
      expect(text[2]).toBe("after-file")

      yield* sessions.remove(session.id)
    }),
  { config: cfg },
)

// Special characters in filenames

noLLMServer.instance(
  "handles filenames with # character",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      yield* writeText(path.join(dir, "file#name.txt"), "special content\n")

      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})
      const parts = yield* prompt.resolvePromptParts("Read @file#name.txt")
      const fileParts = parts.filter((part) => part.type === "file")

      expect(fileParts.length).toBe(1)
      expect(fileParts[0].filename).toBe("file#name.txt")
      expect(fileParts[0].url).toContain("%23")

      const decodedPath = fileURLToPath(fileParts[0].url)
      expect(decodedPath).toBe(path.join(dir, "file#name.txt"))

      const message = yield* prompt.prompt({
        typed: "student",
        sessionID: session.id,
        parts,
        noReply: true,
      })
      const stored = yield* MessageV2.get({ sessionID: session.id, messageID: message.info.id })
      const textParts = stored.parts.filter((part) => part.type === "text")
      const hasContent = textParts.some((part) => part.text.includes("special content"))
      expect(hasContent).toBe(true)

      yield* sessions.remove(session.id)
    }),
  { git: true, config: cfg },
)

// Regression: empty assistant turn loop

it.instance("does not loop empty assistant turns for a simple reply", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ title: "Prompt regression" })

    yield* llm.text("packages/opencode/src/session/processor.ts")

    const result = yield* prompt.prompt({
      typed: "student",
      sessionID: session.id,
      agent: "build",
      parts: [{ type: "text", text: "Where is SessionProcessor?" }],
    })

    expect(result.info.role).toBe("assistant")
    expect(result.parts.some((part) => part.type === "text" && part.text.includes("processor.ts"))).toBe(true)

    const msgs = yield* sessions.messages({ sessionID: session.id })
    expect(msgs.filter((msg) => msg.info.role === "assistant")).toHaveLength(1)
    expect(yield* llm.calls).toBe(1)
  }),
)

it.instance("records aborted errors when prompt is cancelled mid-stream", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ title: "Prompt cancel regression" })

    yield* llm.hang

    const fiber = yield* prompt
      .prompt({
        typed: "student",
        sessionID: session.id,
        agent: "build",
        parts: [{ type: "text", text: "Cancel me" }],
      })
      .pipe(Effect.forkChild)

    yield* llm.wait(1)
    yield* waitForBusy(session.id)
    yield* prompt.cancel(session.id)

    const exit = yield* Fiber.await(fiber)
    expect(Exit.isSuccess(exit)).toBe(true)
    if (Exit.isSuccess(exit)) {
      expect(exit.value.info.role).toBe("assistant")
      if (exit.value.info.role === "assistant") {
        expect(exit.value.info.error?.name).toBe("MessageAbortedError")
      }
    }

    const msgs = yield* sessions.messages({ sessionID: session.id })
    const last = msgs.findLast((msg) => msg.info.role === "assistant")
    expect(last?.info.role).toBe("assistant")
    if (last?.info.role === "assistant") {
      expect(last.info.error?.name).toBe("MessageAbortedError")
    }
  }),
)

// Agent variant

noLLMServer.instance(
  "applies agent variant only when using agent model",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})

      const other = yield* prompt.prompt({
        typed: "student",
        sessionID: session.id,
        agent: "build",
        model: { providerID: ProviderV2.ID.make("opencode"), modelID: ModelV2.ID.make("kimi-k2.5-free") },
        noReply: true,
        parts: [{ type: "text", text: "hello" }],
      })
      if (other.info.role !== "user") throw new Error("expected user message")
      expect(other.info.model.variant).toBeUndefined()

      const match = yield* prompt.prompt({
        typed: "student",
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "hello again" }],
      })
      if (match.info.role !== "user") throw new Error("expected user message")
      expect(match.info.model).toEqual({
        providerID: ProviderV2.ID.make("test"),
        modelID: ModelV2.ID.make("test-model"),
        variant: "xhigh",
      })
      expect(match.info.model.variant).toBe("xhigh")

      const override = yield* prompt.prompt({
        typed: "student",
        sessionID: session.id,
        agent: "build",
        noReply: true,
        variant: "high",
        parts: [{ type: "text", text: "hello third" }],
      })
      if (override.info.role !== "user") throw new Error("expected user message")
      expect(override.info.model.variant).toBe("high")

      yield* sessions.remove(session.id)
    }),
  {
    config: {
      ...cfg,
      provider: {
        ...cfg.provider,
        test: {
          ...cfg.provider.test,
          models: {
            "test-model": {
              ...cfg.provider.test.models["test-model"],
              variants: { xhigh: {}, high: {} },
            },
          },
        },
      },
      agent: {
        build: {
          model: "test/test-model",
          variant: "xhigh",
        },
      },
    },
  },
)

// Agent / command resolution errors

noLLMServer.instance(
  "unknown agent throws typed error",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})
      const exit = yield* prompt
        .prompt({
          typed: "student",
          sessionID: session.id,
          agent: "nonexistent-agent-xyz",
          noReply: true,
          parts: [{ type: "text", text: "hello" }],
        })
        .pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause)
        expect(err).not.toBeInstanceOf(TypeError)
        expect(NamedError.Unknown.isInstance(err)).toBe(true)
        if (NamedError.Unknown.isInstance(err)) {
          expect(err.data.message).toContain('Agent not found: "nonexistent-agent-xyz"')
        }
      }
    }),
  30_000,
)

noLLMServer.instance(
  "unknown agent error includes available agent names",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})
      const exit = yield* prompt
        .prompt({
          typed: "student",
          sessionID: session.id,
          agent: "nonexistent-agent-xyz",
          noReply: true,
          parts: [{ type: "text", text: "hello" }],
        })
        .pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause)
        expect(NamedError.Unknown.isInstance(err)).toBe(true)
        if (NamedError.Unknown.isInstance(err)) {
          expect(err.data.message).toContain("build")
        }
      }
    }),
  30_000,
)

noLLMServer.instance(
  "unknown command throws typed error with available names",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})
      const exit = yield* prompt
        .command({
          sessionID: session.id,
          command: "nonexistent-command-xyz",
          arguments: "",
        })
        .pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause)
        expect(err).not.toBeInstanceOf(TypeError)
        expect(NamedError.Unknown.isInstance(err)).toBe(true)
        if (NamedError.Unknown.isInstance(err)) {
          expect(err.data.message).toContain('Command not found: "nonexistent-command-xyz"')
          expect(err.data.message).toContain("init")
        }
      }
    }),
  30_000,
)
