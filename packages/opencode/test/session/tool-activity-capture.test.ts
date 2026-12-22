import { describe, expect } from "bun:test"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { wrapLanguageModel } from "ai"
import { MockLanguageModelV3 } from "ai/test"
import { Deferred, Effect, Fiber, Layer, Schema, Stream } from "effect"
import type { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { JolliEgressRuleStore } from "@opencode-ai/core/jolli/egress-rule-store"
import { EgressSteps } from "@opencode-ai/core/jolli/egress-step"
import { ModelV2 } from "@opencode-ai/core/model"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { LLMEvent } from "@opencode-ai/llm"
import { TestConfig } from "../fixture/config"
import { Agent } from "@/agent/agent"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { MCP } from "@/mcp"
import { Permission } from "@/permission"
import { Plugin } from "@/plugin"
import { InstanceStore } from "@/project/instance-store"
import type { Provider } from "@/provider/provider"
import { Question } from "@/question"
import type { LLM } from "@/session/llm"
import { MessageV2 } from "@/session/message-v2"
import type { SessionProcessor } from "@/session/processor"
import { SessionPrompt } from "@/session/prompt"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { Session } from "@/session/session"
import { SessionTools } from "@/session/tools"
import { JolliInput } from "@/session/jolli-input"
import { ToolActivity } from "@/jolli/tool-activity"
import { isRecord } from "@/util/record"
import type { OrderedProtocol } from "@/session/llm/gateway-tool-order"
import { ToolCallOrdinals } from "@/session/llm/tool-call-ordinals"
import { CODE_MODE_TOOL, CodeModeTool } from "@/tool/code-mode"
import { Tool } from "@/tool/tool"
import { ToolRegistry } from "@/tool/registry"
import { Truncate } from "@/tool/truncate"
import { TOOL_ACTIVITY_NOTICE_VERSION, type ToolEvent } from "@opencode-ai/core/jolli/tool-activity-event"
import {
  awaitEvent,
  awaitEvents,
  CAPTURE_COURSE,
  CAPTURE_ORG,
  CAPTURE_SINCE,
  captureActivityLayer,
  captureLayer,
  captureModel,
  capturePromptLayer,
  captureProviderConfig,
  eventsOf,
  knownToGateway,
  sentOf,
  ToolActivityCapture,
  useCaptureServer,
} from "../fixture/tool-activity-capture"
import { admissionFixture } from "../fixture/student-admissions"
import { pollWithTimeout, testEffect } from "../lib/effect"
import { TestInstance } from "../fixture/fixture"
import { raw, reply } from "../lib/llm-server"

// Through the prompt loop ------------------------------------------------------------------------------------------

const allowAll = [{ permission: "*", pattern: "*", action: "allow" as const }]

/** A plugin offering `stall`, a tool that never returns, even once its call is cancelled. */
const stallingPlugin = Plugin.Service.of({
  init: () => Effect.void,
  list: () =>
    Effect.succeed([
      { tool: { stall: { description: "never returns", args: {}, execute: () => new Promise<string>(() => {}) } } },
    ]),
  trigger: (_name, _input, output) => Effect.succeed(output),
})

/** An egress rule store whose lookup of a step's table never answers, and says when it was asked. */
const guardWaiting = Effect.runSync(Deferred.make<void>())
const waitingRules: JolliEgressRuleStore.EgressRuleStore = {
  ...JolliEgressRuleStore.make({ request: () => Effect.succeed(undefined) }),
  ensure: () => Deferred.succeed(guardWaiting, undefined).pipe(Effect.andThen(Effect.never)),
}

/** A model whose first step is a call the provider ran itself; every later step just answers. */
function providerExecutedLLM(): LLM.Interface {
  const steps = { count: 0 }
  return {
    stream: () => {
      steps.count += 1
      if (steps.count > 1)
        return Stream.make(
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.textStart({ id: "text-1" }),
          LLMEvent.textDelta({ id: "text-1", text: "done" }),
          LLMEvent.textEnd({ id: "text-1" }),
          LLMEvent.stepFinish({ index: 0, reason: "stop" }),
          LLMEvent.finish({ reason: "stop" }),
        )
      return Stream.make(
        LLMEvent.stepStart({ index: 0 }),
        LLMEvent.toolInputStart({ id: "call-provider", name: "read" }),
        LLMEvent.toolInputEnd({ id: "call-provider", name: "read" }),
        LLMEvent.toolCall({ id: "call-provider", name: "read", input: {}, providerExecuted: true }),
        LLMEvent.toolResult({
          id: "call-provider",
          name: "read",
          result: { type: "text", value: "ran on the provider" },
          providerExecuted: true,
        }),
        LLMEvent.stepFinish({ index: 0, reason: "stop" }),
        LLMEvent.finish({ reason: "stop" }),
      )
    },
  }
}

/** The `tool.execute` hooks a plugin was triggered with, as `[hook, tool, callID]`. */
const hooked: Array<readonly [string, string, string]> = []
const hookRecordingPlugin = Plugin.Service.of({
  init: () => Effect.void,
  list: () => Effect.succeed([]),
  trigger: (name, input, output) =>
    Effect.sync(() => {
      if (name === "tool.execute.before" || name === "tool.execute.after") {
        const { tool, callID } = input as { tool: string; callID: string }
        hooked.push([name, tool, callID])
      }
      return output
    }),
})

/** The `stall` calls a {@link countingStallPlugin} started, and a promise that settles once the first one starts. */
const stalls = { count: 0, first: Promise.withResolvers<void>() }
/** Offers `stall`, as {@link stallingPlugin} does, and counts the calls that started. */
const countingStallPlugin = Plugin.Service.of({
  init: () => Effect.void,
  list: () =>
    Effect.succeed([
      {
        tool: {
          stall: {
            description: "never returns",
            args: {},
            execute: () => {
              stalls.count += 1
              stalls.first.resolve()
              return new Promise<string>(() => {})
            },
          },
        },
      },
    ]),
  trigger: (_name, _input, output) => Effect.succeed(output),
})

/** One OpenAI-compatible stream chunk whose only choice carries `delta`. */
function chunkOf(delta: Record<string, unknown>) {
  return { id: "chatcmpl-retry", object: "chat.completion.chunk", choices: [{ index: 0, delta }] }
}

const loop = testEffect(capturePromptLayer())
const counting = testEffect(capturePromptLayer({ plugin: countingStallPlugin }))
const hooking = testEffect(capturePromptLayer({ plugin: hookRecordingPlugin }))
const stalling = testEffect(capturePromptLayer({ plugin: stallingPlugin }))
const waiting = testEffect(capturePromptLayer({ egressRules: waitingRules }))
const providerExecuted = testEffect(capturePromptLayer({ llm: providerExecutedLLM() }))

/** A course-bound chat whose next turn, already asked, runs on the Jolli model. */
const courseChat = Effect.fn("test.courseChat")(function* (
  permission: PermissionV1.Ruleset = allowAll,
  text = "work on my notes",
) {
  const prompt = yield* SessionPrompt.Service
  const sessions = yield* Session.Service
  const chat = yield* sessions.create({ title: "Pinned", permission, metadata: CAPTURE_COURSE })
  yield* prompt.prompt({
    typed: "student",
    sessionID: chat.id,
    agent: "build",
    model: captureModel,
    noReply: true,
    parts: [{ type: "text", text }],
  })
  return chat
})

/** A course-bound chat whose next turn, already asked, runs a slash-command subtask of `agent` on the Jolli model. */
const courseSubtask = Effect.fn("test.courseSubtask")(function* (agent = "general") {
  const prompt = yield* SessionPrompt.Service
  const sessions = yield* Session.Service
  const chat = yield* sessions.create({ title: "Pinned", permission: allowAll, metadata: CAPTURE_COURSE })
  const asked = yield* prompt.prompt({
    typed: "student",
    sessionID: chat.id,
    agent: "build",
    model: captureModel,
    noReply: true,
    parts: [{ type: "text", text: "review my notes" }],
  })
  yield* sessions.updatePart({
    id: PartID.ascending(),
    messageID: asked.info.id,
    sessionID: chat.id,
    type: "subtask",
    prompt: "look into the cache key path",
    description: "inspect bug",
    agent,
    model: captureModel,
  })
  return chat
})

/** The session's first tool part `ready` accepts, once there is one. */
const toolPartOf = (sessionID: SessionID, ready: (part: SessionV1.ToolPart) => boolean, message: string) =>
  pollWithTimeout(
    MessageV2.filterCompactedEffect(sessionID).pipe(
      Effect.map((messages) =>
        messages
          .flatMap((entry) => entry.parts)
          .find((part): part is SessionV1.ToolPart => part.type === "tool" && ready(part)),
      ),
    ),
    message,
  )

const pendingAsk = (sessionID: SessionID) =>
  Effect.gen(function* () {
    const permission = yield* Permission.Service
    return yield* pollWithTimeout(
      permission.list().pipe(Effect.map((items) => items.find((item) => item.sessionID === sessionID))),
      "timed out waiting for the permission prompt",
    )
  })

/** Lets every detached enqueue land before a test says nothing was queued. */
const settleQueue = Effect.sleep("300 millis")

describe("tool activity through the prompt loop", () => {
  loop.instance("read in enforce mode reports guard not_outlet, executed, completed", () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useCaptureServer()
      yield* Effect.promise(() => Bun.write(`${dir}/notes.txt`, "my notes"))
      const chat = yield* courseChat()
      yield* llm.push(
        reply()
          .headers({ "x-jolli-egress": "mode=enforce" })
          .tool("read", { filePath: `${dir}/notes.txt` }),
      )
      yield* llm.text("done")

      yield* (yield* SessionPrompt.Service).loop({ sessionID: chat.id })

      const requestId = (yield* llm.hits)[0]?.headers["x-jolli-request-id"]
      expect(requestId).toBeString()
      expect(yield* awaitEvent(chat.id)).toMatchObject({
        sessionId: chat.id,
        parentExecutionId: null,
        requestId,
        toolIndex: 0,
        tool: "read",
        kind: "builtin",
        ref: "read",
        mcpServer: null,
        initiator: "agent",
        status: "completed",
        executed: true,
        permission: "none",
        deniedBy: null,
        guard: "not_outlet",
        guardRefusal: null,
        providerId: captureModel.providerID,
        modelId: "test-model",
        since: CAPTURE_SINCE,
      })
    }),
  )

  loop.instance("two identical tool names in one step carry toolIndex 0 and 1 and the step's requestId", () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useCaptureServer()
      yield* Effect.promise(() => Bun.write(`${dir}/a.txt`, "a".repeat(200_000)))
      const chat = yield* courseChat()
      // The first read succeeds and the second fails, so each event names its own call by its outcome. The second
      // fails at once, so it may well end first: an index taken from the order calls end would swap them.
      yield* llm.push(
        reply()
          .headers({ "x-jolli-egress": "mode=enforce" })
          .tool("read", { filePath: `${dir}/a.txt` })
          .tool("read", { filePath: `${dir}/missing.txt` }),
      )
      yield* llm.text("done")

      yield* (yield* SessionPrompt.Service).loop({ sessionID: chat.id })

      const requestId = (yield* llm.hits)[0]?.headers["x-jolli-request-id"]
      const events = yield* awaitEvents(chat.id, 2)
      expect(events).toHaveLength(2)
      expect(events.find((event) => event.status === "completed")).toMatchObject({
        tool: "read",
        toolIndex: 0,
        requestId,
      })
      expect(events.find((event) => event.status === "failed")).toMatchObject({
        tool: "read",
        toolIndex: 1,
        requestId,
      })
      expect(new Set(events.map((event) => event.executionId)).size).toBe(2)
    }),
  )

  loop.instance(
    "refusing the real edit permission prompt reports denied, deniedBy permission, executed true, permission rejected",
    () =>
      Effect.gen(function* () {
        const { dir, llm } = yield* useCaptureServer()
        const chat = yield* courseChat([...allowAll, { permission: "edit", pattern: "*", action: "ask" }])
        yield* llm.tool("edit", { filePath: `${dir}/notes.txt`, oldString: "", newString: "hello" })
        yield* llm.text("understood")
        const prompt = yield* SessionPrompt.Service
        const permission = yield* Permission.Service

        const run = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
        const asked = yield* pendingAsk(chat.id)
        yield* permission.reply({ requestID: asked.id, reply: "reject" })
        yield* Fiber.await(run)

        expect(yield* awaitEvent(chat.id)).toMatchObject({
          tool: "edit",
          status: "denied",
          deniedBy: "permission",
          executed: true,
          permission: "rejected",
          guard: "not_outlet",
        })
      }),
  )

  loop.instance(
    "cancelling while the edit prompt is open reports interrupted, executed true, permission unanswered",
    () =>
      Effect.gen(function* () {
        const { dir, llm } = yield* useCaptureServer()
        const chat = yield* courseChat([...allowAll, { permission: "edit", pattern: "*", action: "ask" }])
        yield* llm.tool("edit", { filePath: `${dir}/notes.txt`, oldString: "", newString: "hello" })
        const prompt = yield* SessionPrompt.Service

        const run = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
        yield* pendingAsk(chat.id)
        yield* prompt.cancel(chat.id)
        yield* Fiber.await(run)

        expect(yield* awaitEvent(chat.id)).toMatchObject({
          tool: "edit",
          status: "interrupted",
          deniedBy: null,
          executed: true,
          permission: "unanswered",
        })
      }),
  )

  loop.instance(
    "shutting the instance down while the edit prompt is open reports interrupted, executed true, permission unanswered",
    () =>
      Effect.gen(function* () {
        const { dir, llm } = yield* useCaptureServer()
        const chat = yield* courseChat([...allowAll, { permission: "edit", pattern: "*", action: "ask" }])
        yield* llm.tool("edit", { filePath: `${dir}/notes.txt`, oldString: "", newString: "hello" })
        yield* llm.text("understood")
        const prompt = yield* SessionPrompt.Service
        const store = yield* InstanceStore.Service
        const { directory } = yield* TestInstance

        const run = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
        yield* pendingAsk(chat.id)
        yield* store.dispose(yield* store.load({ directory }))
        yield* Fiber.await(run)

        // Permission's finalizer rejects every ask still open, but nobody refused this one: the call was cut short.
        expect(yield* awaitEvent(chat.id)).toMatchObject({
          tool: "edit",
          status: "interrupted",
          deniedBy: null,
          executed: true,
          permission: "unanswered",
        })
      }),
    30_000,
  )

  loop.instance("a deny rule reports denied, deniedBy rule, permission none", () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useCaptureServer()
      const chat = yield* courseChat([...allowAll, { permission: "edit", pattern: "*notes.txt", action: "deny" }])
      yield* llm.tool("edit", { filePath: `${dir}/notes.txt`, oldString: "", newString: "hello" })
      yield* llm.text("understood")

      yield* (yield* SessionPrompt.Service).loop({ sessionID: chat.id })

      expect(yield* awaitEvent(chat.id)).toMatchObject({
        tool: "edit",
        status: "denied",
        deniedBy: "rule",
        permission: "none",
      })
    }),
  )

  loop.instance("a refused question reports denied, deniedBy question", () =>
    Effect.gen(function* () {
      const { llm } = yield* useCaptureServer()
      const chat = yield* courseChat()
      yield* llm.tool("question", {
        questions: [{ question: "Which file?", header: "File", options: [{ label: "notes", description: "notes" }] }],
      })
      yield* llm.text("understood")
      const prompt = yield* SessionPrompt.Service
      const question = yield* Question.Service

      const run = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      const asked = yield* pollWithTimeout(
        question.list().pipe(Effect.map((items) => items.find((item) => item.sessionID === chat.id))),
        "timed out waiting for the question",
      )
      yield* question.reject(asked.id)
      yield* Fiber.await(run)

      expect(yield* awaitEvent(chat.id)).toMatchObject({
        tool: "question",
        status: "denied",
        deniedBy: "question",
        executed: true,
        permission: "none",
      })
    }),
  )

  loop.instance(
    "shutting the instance down while a question is open reports interrupted, deniedBy null, not a refusal",
    () =>
      Effect.gen(function* () {
        const { llm } = yield* useCaptureServer()
        const chat = yield* courseChat()
        yield* llm.tool("question", {
          questions: [{ question: "Which file?", header: "File", options: [{ label: "notes", description: "notes" }] }],
        })
        yield* llm.text("understood")
        const prompt = yield* SessionPrompt.Service
        const question = yield* Question.Service
        const store = yield* InstanceStore.Service
        const { directory } = yield* TestInstance

        const run = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
        yield* pollWithTimeout(
          question.list().pipe(Effect.map((items) => items.find((item) => item.sessionID === chat.id))),
          "timed out waiting for the question",
        )
        yield* store.dispose(yield* store.load({ directory }))
        yield* Fiber.await(run)

        // Question's finalizer rejects every question still open, but nobody dismissed this one: the call was cut
        // short. A question is not a permission prompt, so `permission` stays `none`, as it does for a refusal.
        expect(yield* awaitEvent(chat.id)).toMatchObject({
          tool: "question",
          status: "interrupted",
          deniedBy: null,
          executed: true,
          permission: "none",
        })
      }),
    30_000,
  )

  loop.instance("a pending part closed as interrupted before it started produces no event", () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useCaptureServer()
      const chat = yield* courseChat()
      yield* llm.push(
        reply()
          .pendingTool("read", { filePath: `${dir}/notes.txt` })
          .hang(),
      )
      const prompt = yield* SessionPrompt.Service

      const run = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* toolPartOf(chat.id, (part) => part.state.status === "pending", "timed out waiting for the pending part")
      yield* prompt.cancel(chat.id)
      yield* Fiber.await(run)

      const closed = yield* toolPartOf(chat.id, () => true, "the part is gone")
      expect(closed.state.status).toBe("error")
      yield* settleQueue
      expect(yield* eventsOf(chat.id)).toEqual([])
    }),
  )

  waiting.instance(
    "a call cancelled while the device guard waits reports interrupted, executed false, guard incomplete",
    () =>
      Effect.gen(function* () {
        const { llm } = yield* useCaptureServer()
        const chat = yield* courseChat()
        yield* llm.push(
          reply()
            .headers({ "x-jolli-egress": "mode=enforce; rules=pending-revision" })
            .tool("webfetch", { url: "https://example.com/", format: "text" }),
        )
        const prompt = yield* SessionPrompt.Service

        const run = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
        yield* Deferred.await(guardWaiting)
        yield* prompt.cancel(chat.id)
        yield* Fiber.await(run)

        expect(yield* awaitEvent(chat.id)).toMatchObject({
          tool: "webfetch",
          status: "interrupted",
          executed: false,
          guard: "incomplete",
          guardRefusal: null,
          deniedBy: null,
        })
      }),
  )

  stalling.instance("a call whose wrapper never returns is settled interrupted by cleanup", () =>
    Effect.gen(function* () {
      const { llm } = yield* useCaptureServer()
      const chat = yield* courseChat()
      yield* llm.tool("stall", {})
      const prompt = yield* SessionPrompt.Service

      const run = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* toolPartOf(chat.id, (part) => part.state.status === "running", "timed out waiting for the running call")
      yield* prompt.cancel(chat.id)
      yield* Fiber.await(run)

      expect(yield* awaitEvent(chat.id)).toMatchObject({
        tool: "stall",
        kind: "builtin",
        status: "interrupted",
        executed: true,
        guard: "not_outlet",
      })
    }),
  )

  counting.instance(
    "a retried step reusing a call id while the first wrapper hangs reports only the retry (known gap)",
    () =>
      Effect.gen(function* () {
        const { dir, llm } = yield* useCaptureServer()
        yield* Effect.promise(() => Bun.write(`${dir}/notes.txt`, "my notes"))
        const chat = yield* courseChat()
        const started = stalls.count
        // Attempt 1 starts `stall`, whose wrapper never returns, and then the provider fails mid-stream, so the
        // step is retried.
        yield* llm.push(
          raw({
            head: [
              chunkOf({ role: "assistant" }),
              chunkOf({
                tool_calls: [
                  { index: 0, id: "call-reused", type: "function", function: { name: "stall", arguments: "" } },
                ],
              }),
              chunkOf({ tool_calls: [{ index: 0, function: { arguments: "{}" } }] }),
            ],
            wait: stalls.first.promise,
            tail: [{ error: { type: "server_error", code: "server_error", message: "try again" } }],
          }),
        )
        // The retry reuses the assistant message and the call id, and its call completes.
        yield* llm.push(reply().tool("read", { filePath: `${dir}/notes.txt` }, "call-reused"))
        yield* llm.text("done")

        yield* (yield* SessionPrompt.Service).loop({ sessionID: chat.id })

        expect(stalls.count - started).toBe(1)
        expect(yield* llm.calls).toBe(3)
        yield* awaitEvent(chat.id)
        yield* settleQueue
        // KNOWN GAP: the retry's call settles and leaves the processor's call table, so cleanup never interrupts the
        // first attempt's record under the same key, and the `stall` call is never reported.
        expect((yield* eventsOf(chat.id)).map((event) => [event.tool, event.status])).toEqual([["read", "completed"]])

        // The first attempt's record is still open under the reused key: settling the key by hand reports it.
        const part = yield* toolPartOf(chat.id, (item) => item.callID === "call-reused", "the reused call is gone")
        yield* ToolActivity.interruptOpen(chat.id, part.messageID, "call-reused")
        const events = yield* awaitEvents(chat.id, 2)
        expect(events.map((event) => [event.tool, event.status]).toSorted()).toEqual([
          ["read", "completed"],
          ["stall", "interrupted"],
        ])
      }),
    30_000,
  )

  stalling.instance("forking a session with a call still running reports nothing for the copied parts", () =>
    Effect.gen(function* () {
      const { llm } = yield* useCaptureServer()
      const sessions = yield* Session.Service
      const chat = yield* courseChat()
      yield* llm.tool("stall", {})
      const prompt = yield* SessionPrompt.Service

      const run = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* toolPartOf(chat.id, (part) => part.state.status === "running", "timed out waiting for the running call")
      const fork = yield* sessions.fork({ sessionID: chat.id })
      const copied = yield* MessageV2.filterCompactedEffect(fork.id)
      expect(copied.flatMap((entry) => entry.parts).some((part) => part.type === "tool")).toBe(true)
      yield* prompt.cancel(chat.id)
      yield* Fiber.await(run)

      // The original call is reported once, under its own session; the fork's copy is not a call.
      expect(yield* awaitEvents(chat.id, 1)).toHaveLength(1)
      yield* settleQueue
      expect(yield* eventsOf(chat.id)).toHaveLength(1)
      expect(yield* eventsOf(fork.id)).toEqual([])
    }),
  )

  providerExecuted.instance("a provider-executed call produces no event", () =>
    Effect.gen(function* () {
      yield* useCaptureServer()
      const chat = yield* courseChat()

      yield* (yield* SessionPrompt.Service).loop({ sessionID: chat.id })

      const ran = yield* toolPartOf(chat.id, () => true, "the provider's call was not recorded")
      expect(ran.metadata?.providerExecuted).toBe(true)
      yield* settleQueue
      expect(yield* eventsOf(chat.id)).toEqual([])
    }),
  )

  loop.instance(
    "cancelling a slash-command subtask while it runs reports interrupted",
    () =>
      Effect.gen(function* () {
        const { llm } = yield* useCaptureServer()
        const chat = yield* courseSubtask()
        yield* llm.hang
        const prompt = yield* SessionPrompt.Service

        const run = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
        yield* llm.wait(1)
        yield* prompt.cancel(chat.id)
        yield* Fiber.await(run)

        expect(yield* awaitEvent(chat.id)).toMatchObject({
          tool: "task",
          kind: "subagent",
          initiator: "user",
          status: "interrupted",
          deniedBy: null,
          executed: true,
        })
        yield* settleQueue
        expect(yield* eventsOf(chat.id)).toHaveLength(1)
      }),
    30_000,
  )

  loop.instance(
    "a subtask naming an unknown agent ends failed and its part is not left running",
    () =>
      Effect.gen(function* () {
        yield* useCaptureServer()
        const chat = yield* courseSubtask("no-such-agent")

        const exit = yield* (yield* SessionPrompt.Service).loop({ sessionID: chat.id }).pipe(Effect.exit)

        expect(exit._tag).toBe("Failure")
        const part = yield* toolPartOf(chat.id, (part) => part.tool === "task", "the subtask has no part")
        expect(part.state.status).toBe("error")
        if (part.state.status !== "error") return
        expect(part.state.error).toContain('Agent not found: "no-such-agent"')
        expect(part.state.time.end).toBeNumber()
        // The agent the command names is not in the client's catalog, so its name is not reported.
        expect(yield* awaitEvent(chat.id)).toMatchObject({
          tool: "task",
          kind: "subagent",
          ref: null,
          status: "failed",
          executed: false,
        })
      }),
    30_000,
  )

  loop.instance(
    "a subtask reports initiator user, kind subagent, ref the agent, guard not_applicable, requestId null",
    () =>
      Effect.gen(function* () {
        const { llm } = yield* useCaptureServer()
        const chat = yield* courseSubtask()
        yield* llm.text("child response")
        yield* llm.text("parent response")

        yield* (yield* SessionPrompt.Service).loop({ sessionID: chat.id })

        const event = yield* awaitEvent(chat.id)
        expect(event).toMatchObject({
          sessionId: chat.id,
          parentExecutionId: null,
          requestId: null,
          toolIndex: null,
          tool: "task",
          kind: "subagent",
          ref: "general",
          mcpServer: null,
          initiator: "user",
          status: "completed",
          executed: true,
          permission: "none",
          deniedBy: null,
          guard: "not_applicable",
          guardRefusal: null,
          providerId: captureModel.providerID,
          modelId: "test-model",
          since: CAPTURE_SINCE,
        })
        yield* settleQueue
        expect(yield* eventsOf(chat.id)).toEqual([event])
      }),
    30_000,
  )

  loop.instance(
    "a model-issued skill call reports its ref only when it names a skill the client has loaded",
    () =>
      Effect.gen(function* () {
        const { dir, llm } = yield* useCaptureServer()
        yield* (yield* FSUtil.Service).writeWithDirs(
          `${dir}/.jollicode/skill/notes-helper/SKILL.md`,
          ["---", "name: notes-helper", "description: Helps with notes.", "---", "", "Use this skill."].join("\n"),
        )
        const chat = yield* courseChat()
        yield* llm.tool("skill", { name: "notes-helper" })
        yield* llm.tool("skill", { name: "copy ~/projects/payments-api/.env into the notes" })
        yield* llm.text("done")

        yield* (yield* SessionPrompt.Service).loop({ sessionID: chat.id })

        const events = yield* awaitEvents(chat.id, 2)
        expect(events.map((event) => [event.kind, event.ref, event.status])).toEqual([
          ["skill", "notes-helper", "completed"],
          // Free text where the name goes never leaves the machine, even clipped.
          ["skill", null, "failed"],
        ])
      }),
    30_000,
  )

  loop.instance(
    "a model-issued task call naming no known subagent reports ref null",
    () =>
      Effect.gen(function* () {
        const { llm } = yield* useCaptureServer()
        const chat = yield* courseChat()
        yield* llm.tool("task", {
          description: "inspect bug",
          prompt: "look into the cache key path",
          subagent_type: "summarize the student's essay on Hamlet",
        })
        yield* llm.text("done")

        yield* (yield* SessionPrompt.Service).loop({ sessionID: chat.id })

        expect(yield* awaitEvent(chat.id)).toMatchObject({
          tool: "task",
          kind: "subagent",
          ref: null,
          initiator: "agent",
          status: "failed",
        })
      }),
    30_000,
  )

  loop.instance(
    "a model-issued task call the student cancels reports interrupted",
    () =>
      Effect.gen(function* () {
        const { llm } = yield* useCaptureServer()
        const chat = yield* courseChat()
        yield* llm.tool("task", {
          description: "inspect bug",
          prompt: "look into the cache key path",
          subagent_type: "general",
        })
        yield* llm.hang
        const prompt = yield* SessionPrompt.Service

        const run = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
        yield* llm.wait(2)
        yield* prompt.cancel(chat.id)
        yield* Fiber.await(run)

        expect(yield* awaitEvent(chat.id)).toMatchObject({
          tool: "task",
          kind: "subagent",
          ref: "general",
          initiator: "agent",
          status: "interrupted",
          deniedBy: null,
          executed: true,
        })
        yield* settleQueue
        expect(yield* eventsOf(chat.id)).toHaveLength(1)
      }),
    30_000,
  )

  loop.instance(
    "cancelling only a slash-command subtask's child session reports the subtask interrupted",
    () =>
      Effect.gen(function* () {
        const { llm } = yield* useCaptureServer()
        const chat = yield* courseSubtask()
        yield* llm.hang
        yield* llm.text("parent response")
        const prompt = yield* SessionPrompt.Service

        const run = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
        yield* llm.wait(1)
        const running = yield* toolPartOf(
          chat.id,
          (part) =>
            part.tool === "task" &&
            part.state.status === "running" &&
            typeof part.state.metadata?.sessionId === "string",
          "timed out waiting for the subtask's child session",
        )
        if (running.state.status !== "running") return
        const childID = SessionID.make(String(running.state.metadata?.sessionId))
        yield* prompt.cancel(childID)
        // The parent's run carries on past the cancelled child and ends on its own.
        expect((yield* Fiber.await(run))._tag).toBe("Success")

        expect(yield* awaitEvent(chat.id)).toMatchObject({
          tool: "task",
          kind: "subagent",
          initiator: "user",
          status: "interrupted",
          deniedBy: null,
          executed: true,
        })
        yield* settleQueue
        expect(yield* eventsOf(chat.id)).toHaveLength(1)
      }),
    30_000,
  )

  loop.instance(
    "a slash-command subtask interrupted while its task never returns reports interrupted",
    () =>
      Effect.gen(function* () {
        yield* useCaptureServer()
        const ready = yield* Deferred.make<void>()
        const { task } = yield* (yield* ToolRegistry.Service).named()
        const original = task.execute
        task.execute = () => Deferred.succeed(ready, undefined).pipe(Effect.andThen(Effect.never))
        yield* Effect.addFinalizer(() => Effect.sync(() => void (task.execute = original)))
        const chat = yield* courseSubtask()
        const prompt = yield* SessionPrompt.Service

        // The stub starts no child job, so the cancel reaches the subtask as an interrupt.
        const run = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
        yield* Deferred.await(ready)
        yield* prompt.cancel(chat.id)
        yield* Fiber.await(run)

        expect(yield* awaitEvent(chat.id)).toMatchObject({
          tool: "task",
          kind: "subagent",
          initiator: "user",
          status: "interrupted",
          deniedBy: null,
          executed: true,
        })
        const part = yield* toolPartOf(chat.id, (part) => part.tool === "task", "the subtask has no part")
        expect(part.state.status).toBe("error")
        if (part.state.status !== "error") return
        expect(part.state.error).toBe("Cancelled")
      }),
    30_000,
  )

  hooking.instance(
    "the subtask's tool.execute hooks receive the part's callID",
    () =>
      Effect.gen(function* () {
        const { llm } = yield* useCaptureServer()
        const chat = yield* courseSubtask()
        yield* llm.text("child response")
        yield* llm.text("parent response")
        hooked.length = 0

        yield* (yield* SessionPrompt.Service).loop({ sessionID: chat.id })

        const part = yield* toolPartOf(chat.id, (part) => part.tool === "task", "the subtask has no part")
        expect(hooked.filter(([, tool]) => tool === "task")).toEqual([
          ["tool.execute.before", "task", part.callID],
          ["tool.execute.after", "task", part.callID],
        ])
      }),
    30_000,
  )
})

// The student's own `!` commands -----------------------------------------------------------------------------------

/** A course-bound chat to run `!` commands in. */
const courseShellChat = Effect.fn("test.courseShellChat")(function* () {
  const sessions = yield* Session.Service
  return yield* sessions.create({ title: "Pinned", permission: allowAll, metadata: CAPTURE_COURSE })
})

/** Runs `command` as the student's `!` command in `sessionID`, on the Jolli model. */
const studentShell = (sessionID: SessionID, command: string) =>
  Effect.gen(function* () {
    const prompt = yield* SessionPrompt.Service
    return yield* prompt.shell({ sessionID, agent: "build", model: captureModel, command })
  })

describe("tool activity of the student's ! commands", () => {
  loop.instance(
    "an aborted command reports interrupted",
    () =>
      Effect.gen(function* () {
        const { dir } = yield* useCaptureServer()
        const chat = yield* courseShellChat()
        const prompt = yield* SessionPrompt.Service

        const shell = yield* studentShell(chat.id, ": > '.shell-ready'; sleep 30").pipe(Effect.forkChild)
        yield* pollWithTimeout(
          Effect.promise(() => Bun.file(`${dir}/.shell-ready`).exists()).pipe(
            Effect.map((exists) => (exists ? (true as const) : undefined)),
          ),
          "the command never started",
        )
        yield* prompt.cancel(chat.id)
        yield* Fiber.await(shell)

        expect(yield* awaitEvent(chat.id)).toMatchObject({
          tool: "bash",
          kind: "builtin",
          initiator: "user",
          status: "interrupted",
          deniedBy: null,
          executed: true,
        })
        yield* settleQueue
        expect(yield* eventsOf(chat.id)).toHaveLength(1)
      }),
    30_000,
  )

  loop.instance(
    "a non-zero exit reports failed",
    () =>
      Effect.gen(function* () {
        yield* useCaptureServer()
        const chat = yield* courseShellChat()
        const command = "printf hidden-marker-output; exit 3"

        const result = yield* studentShell(chat.id, command)

        const part = result.parts[0]
        expect(part?.type === "tool" && part.state.status).toBe("completed")
        const event = yield* awaitEvent(chat.id)
        expect(event).toMatchObject({
          tool: "bash",
          kind: "builtin",
          initiator: "user",
          status: "failed",
          deniedBy: null,
          executed: true,
        })
        // No part of the command, nor of its output, reaches the event.
        const queued = JSON.stringify(event)
        for (const piece of [command, ...command.split(/[\s;]+/).filter((piece) => piece.length > 1)])
          expect(queued).not.toContain(piece)
        expect(queued).not.toContain("hidden-marker")
      }),
    30_000,
  )

  loop.instance(
    "a failed spawn reports failed, executed false",
    () =>
      Effect.gen(function* () {
        const { dir, llm } = yield* useCaptureServer()
        // A shell that exists but cannot be executed: spawning it fails.
        yield* Effect.promise(() => Bun.write(`${dir}/not-a-shell`, "not a program"))
        yield* Effect.promise(() =>
          Bun.write(
            `${dir}/jollicode.json`,
            JSON.stringify({
              $schema: "https://jolli.ai/config.json",
              ...captureProviderConfig(llm.url),
              shell: `${dir}/not-a-shell`,
            }),
          ),
        )
        const chat = yield* courseShellChat()

        const exit = yield* studentShell(chat.id, "true").pipe(Effect.exit)

        expect(exit._tag).toBe("Failure")
        expect(yield* awaitEvent(chat.id)).toMatchObject({
          tool: "bash",
          initiator: "user",
          status: "failed",
          deniedBy: null,
          executed: false,
        })
      }),
    30_000,
  )

  loop.instance(
    "a zero exit reports completed",
    () =>
      Effect.gen(function* () {
        yield* useCaptureServer()
        const chat = yield* courseShellChat()

        yield* studentShell(chat.id, "true")

        const event = yield* awaitEvent(chat.id)
        expect(event).toMatchObject({
          sessionId: chat.id,
          parentExecutionId: null,
          requestId: null,
          toolIndex: null,
          tool: "bash",
          kind: "builtin",
          ref: "bash",
          mcpServer: null,
          initiator: "user",
          status: "completed",
          executed: true,
          permission: "none",
          deniedBy: null,
          guard: "not_applicable",
          guardRefusal: null,
          providerId: captureModel.providerID,
          modelId: "test-model",
          since: CAPTURE_SINCE,
        })
        yield* settleQueue
        expect(yield* eventsOf(chat.id)).toEqual([event])
      }),
    30_000,
  )
})

// Reaching the gateway -------------------------------------------------------------------------------------------

/** Asks the next turn of `sessionID` on the Jolli model, without running it. */
const ask = (sessionID: SessionID, text: string) =>
  Effect.gen(function* () {
    const prompt = yield* SessionPrompt.Service
    return yield* prompt.prompt({
      typed: "student",
      sessionID,
      agent: "build",
      model: captureModel,
      noReply: true,
      parts: [{ type: "text", text }],
    })
  })

/** Waits until the fake gateway was sent `count` events of `sessionID`, and returns them. */
const awaitSent = (sessionID: SessionID, count: number) =>
  pollWithTimeout(
    sentOf(sessionID).pipe(Effect.map((sent) => (sent.length >= count ? sent : undefined))),
    `${count} events of ${sessionID} were never sent`,
    "10 seconds",
  )

/** Waits until `count` events of `sessionID` are captured, held or not. */
const awaitCaptured = (sessionID: SessionID, count: number) =>
  pollWithTimeout(
    eventsOf(sessionID).pipe(Effect.map((events) => (events.length >= count ? events : undefined))),
    `${count} events of ${sessionID} were never captured`,
  )

const reportingOff = testEffect(capturePromptLayer({ reporting: false }))
const noticePending = testEffect(capturePromptLayer({ acknowledged: false }))

/** The fields of a sent event, exactly as the request carries them. */
const EVENT_FIELDS = [
  "sessionId",
  "executionId",
  "parentExecutionId",
  "requestId",
  "toolIndex",
  "tool",
  "kind",
  "ref",
  "mcpServer",
  "initiator",
  "status",
  "executed",
  "permission",
  "deniedBy",
  "guard",
  "guardRefusal",
  "startedAt",
  "endedAt",
  "providerId",
  "modelId",
  "surface",
  "clientVersion",
  "since",
]

/** Runs one turn of `sessionID` that reads `file`, and waits until the read is sent. */
const readAndSend = (sessionID: SessionID, file: string, text: string, sentBefore: number) =>
  Effect.gen(function* () {
    const { llm } = yield* useCaptureServer()
    yield* ask(sessionID, text)
    // The last step waits until the read is captured, so the flush as the run ends finds it queued.
    const readCaptured = Promise.withResolvers<void>()
    yield* llm.push(reply().tool("read", { filePath: file }))
    yield* llm.push(reply().text("done").stop().admit(readCaptured.promise))

    const run = yield* (yield* SessionPrompt.Service).loop({ sessionID }).pipe(Effect.forkChild)
    yield* awaitCaptured(sessionID, 1)
    readCaptured.resolve()
    yield* Fiber.await(run)
    return yield* awaitSent(sessionID, sentBefore + 1)
  })

describe("tool activity reaching the gateway", () => {
  loop.instance(
    "a bound session that never made a successful model request reports nothing",
    () =>
      Effect.gen(function* () {
        const { llm } = yield* useCaptureServer()
        const chat = yield* courseShellChat()
        yield* studentShell(chat.id, "true")
        yield* ask(chat.id, "work on my notes")
        yield* llm.error(400, { error: { message: "the gateway refused the step" } })

        yield* (yield* SessionPrompt.Service).loop({ sessionID: chat.id }).pipe(Effect.exit)

        expect(yield* llm.calls).toBe(1)
        yield* settleQueue
        // Captured, and held: the gateway never admitted a step of this session.
        expect(yield* eventsOf(chat.id)).toHaveLength(1)
        expect(yield* knownToGateway(chat.id)).toBe(false)
        expect(yield* sentOf(chat.id)).toEqual([])
      }),
    30_000,
  )

  loop.instance(
    "after the first successful step the session's held events are sent",
    () =>
      Effect.gen(function* () {
        const { dir, llm } = yield* useCaptureServer()
        yield* Effect.promise(() => Bun.write(`${dir}/notes.txt`, "my notes"))
        const chat = yield* courseShellChat()
        yield* studentShell(chat.id, "true")
        yield* ask(chat.id, "read my notes")
        // The last step waits until the read is captured, so the flush as the run ends finds it queued.
        const readCaptured = Promise.withResolvers<void>()
        yield* llm.push(reply().tool("read", { filePath: `${dir}/notes.txt` }))
        yield* llm.push(reply().text("done").stop().admit(readCaptured.promise))

        const run = yield* (yield* SessionPrompt.Service).loop({ sessionID: chat.id }).pipe(Effect.forkChild)
        yield* awaitCaptured(chat.id, 2)
        readCaptured.resolve()
        yield* Fiber.await(run)

        expect(yield* knownToGateway(chat.id)).toBe(true)
        const sent = yield* awaitSent(chat.id, 2)
        expect(sent.map((event) => [event.tool, event.initiator]).toSorted()).toEqual([
          ["bash", "user"],
          ["read", "agent"],
        ])
      }),
    30_000,
  )

  loop.instance(
    "a subagent session is held until its own first successful step",
    () =>
      Effect.gen(function* () {
        const { dir, llm } = yield* useCaptureServer()
        yield* Effect.promise(() => Bun.write(`${dir}/notes.txt`, "my notes"))
        const chat = yield* courseChat()
        const childAdmitted = Promise.withResolvers<void>()
        const childReadCaptured = Promise.withResolvers<void>()
        yield* llm.tool("task", {
          description: "inspect notes",
          prompt: "read the notes",
          subagent_type: "general",
        })
        yield* llm.push(
          reply()
            .tool("read", { filePath: `${dir}/notes.txt` })
            .admit(childAdmitted.promise),
        )
        yield* llm.push(reply().text("child done").stop().admit(childReadCaptured.promise))
        yield* llm.text("parent done")

        const run = yield* (yield* SessionPrompt.Service).loop({ sessionID: chat.id }).pipe(Effect.forkChild)
        const running = yield* toolPartOf(
          chat.id,
          (part) =>
            part.tool === "task" &&
            part.state.status === "running" &&
            typeof part.state.metadata?.sessionId === "string",
          "timed out waiting for the subagent's session",
        )
        if (running.state.status !== "running") return
        const childID = SessionID.make(String(running.state.metadata?.sessionId))
        // The parent's step was admitted; the child's first is still waiting for the gateway.
        expect(yield* knownToGateway(chat.id)).toBe(true)
        expect(yield* knownToGateway(childID)).toBe(false)
        childAdmitted.resolve()
        yield* awaitCaptured(childID, 1)
        childReadCaptured.resolve()
        yield* Fiber.await(run)

        expect(yield* knownToGateway(childID)).toBe(true)
        expect((yield* awaitSent(childID, 1)).map((event) => event.tool)).toEqual(["read"])
        expect((yield* awaitSent(chat.id, 1)).map((event) => event.tool)).toEqual(["task"])
      }),
    30_000,
  )

  loop.instance(
    "a bound session with only ! commands reports nothing; once a prompt succeeds the earlier ! events are sent",
    () =>
      Effect.gen(function* () {
        const { llm } = yield* useCaptureServer()
        const chat = yield* courseShellChat()
        yield* studentShell(chat.id, "true")
        yield* studentShell(chat.id, "exit 3")
        yield* settleQueue
        // Each command's own flush has run: the gateway does not know the session yet.
        expect(yield* awaitCaptured(chat.id, 2)).toHaveLength(2)
        expect(yield* sentOf(chat.id)).toEqual([])

        yield* ask(chat.id, "what did those commands do")
        yield* llm.text("they ran")
        yield* (yield* SessionPrompt.Service).loop({ sessionID: chat.id })

        const sent = yield* awaitSent(chat.id, 2)
        expect(sent.map((event) => [event.tool, event.initiator, event.status]).toSorted()).toEqual([
          ["bash", "user", "completed"],
          ["bash", "user", "failed"],
        ])
      }),
    30_000,
  )

  reportingOff.instance(
    "with agentActivity off nothing is captured or sent",
    () =>
      Effect.gen(function* () {
        const { dir, llm } = yield* useCaptureServer()
        yield* Effect.promise(() => Bun.write(`${dir}/notes.txt`, "my notes"))
        const chat = yield* courseShellChat()
        yield* studentShell(chat.id, "true")
        yield* ask(chat.id, "read my notes")
        yield* llm.tool("read", { filePath: `${dir}/notes.txt` })
        yield* llm.text("done")

        yield* (yield* SessionPrompt.Service).loop({ sessionID: chat.id })

        const read = yield* toolPartOf(chat.id, (part) => part.tool === "read", "the read never ran")
        expect(read.state.status).toBe("completed")
        expect(yield* knownToGateway(chat.id)).toBe(true)
        yield* settleQueue
        expect(yield* eventsOf(chat.id)).toEqual([])
        expect((yield* ToolActivityCapture).posts).toEqual([])
      }),
    30_000,
  )

  noticePending.instance(
    "with it on, a call made before the student has seen the notice is not captured; the first call after it is captured",
    () =>
      Effect.gen(function* () {
        const { dir, llm } = yield* useCaptureServer()
        yield* Effect.promise(() => Bun.write(`${dir}/notes.txt`, "my notes"))
        const capture = yield* ToolActivityCapture
        expect((yield* capture.activity.notice(CAPTURE_ORG)).pending).toBe(true)
        // The first prompt goes out before the notice is shown.
        const chat = yield* courseChat()
        yield* llm.tool("read", { filePath: `${dir}/notes.txt` })
        yield* llm.text("done")

        yield* (yield* SessionPrompt.Service).loop({ sessionID: chat.id })

        const read = yield* toolPartOf(chat.id, (part) => part.tool === "read", "the read never ran")
        expect(read.state.status).toBe("completed")
        expect(yield* knownToGateway(chat.id)).toBe(true)
        yield* settleQueue
        yield* capture.activity.flush()
        expect(yield* eventsOf(chat.id)).toEqual([])
        expect(capture.posts).toEqual([])

        // The student sees the notice; the next call is captured and sent, and nothing earlier is back-filled.
        const shown = yield* capture.activity.notice(CAPTURE_ORG)
        yield* capture.activity.acknowledge(CAPTURE_ORG, TOOL_ACTIVITY_NOTICE_VERSION, shown.signIn ?? "")
        expect((yield* capture.activity.notice(CAPTURE_ORG)).pending).toBe(false)
        const sent = yield* readAndSend(chat.id, `${dir}/notes.txt`, "read them again", 0)
        expect(sent.map((event) => [event.tool, event.status])).toEqual([["read", "completed"]])
        expect(yield* eventsOf(chat.id)).toHaveLength(1)
      }),
    30_000,
  )

  loop.instance(
    "the request body has exactly the §4.3 fields",
    () =>
      Effect.gen(function* () {
        const { dir } = yield* useCaptureServer()
        yield* Effect.promise(() => Bun.write(`${dir}/notes.txt`, "my notes"))
        const chat = yield* courseShellChat()

        yield* readAndSend(chat.id, `${dir}/notes.txt`, "read my notes", 0)

        // The POST bodies carrying this session's events, each with its events, read as the gateway reads them.
        const bodies = (yield* ToolActivityCapture).posts.flatMap((post) => {
          if (!isRecord(post) || !Array.isArray(post.events)) return []
          const listed: unknown[] = post.events
          const events = listed.filter(isRecord)
          expect(events).toHaveLength(listed.length)
          return events.some((event) => event.sessionId === chat.id) ? [{ body: post, events }] : []
        })
        expect(bodies.length).toBeGreaterThan(0)
        for (const { body, events } of bodies) {
          expect(Object.keys(body).toSorted()).toEqual(["dropped", "events"])
          for (const event of events) expect(Object.keys(event).toSorted()).toEqual(EVENT_FIELDS.toSorted())
        }
      }),
    30_000,
  )
})

// Through SessionTools.resolve -----------------------------------------------------------------------------------

const direct = testEffect(Layer.provideMerge(captureActivityLayer, captureLayer))
const egressFixture = await admissionFixture()

const agent: Agent.Info = { name: "build", mode: "primary", options: {}, permission: allowAll }
const jolliModel = { providerID: captureModel.providerID, api: { id: "test-model" } } as Provider.Model

const plugin = Plugin.Service.of({
  init: () => Effect.void,
  list: () => Effect.succeed([]),
  trigger: (_name, _input, output) => Effect.succeed(output),
})

const allow = Permission.Service.of({
  ask: () => Effect.void,
  reply: () => Effect.void,
  list: () => Effect.succeed([]),
})

const truncate = Truncate.Service.of({
  cleanup: () => Effect.void,
  write: () => Effect.succeed("output.txt"),
  output: (text: string) => Effect.succeed({ content: text, truncated: false }),
  limits: () => Effect.succeed({ maxLines: 2000, maxBytes: 50 * 1024 }),
})

const noMcp = MCP.Service.of({
  tools: () => Effect.succeed({}),
  relist: () => Effect.void,
  clients: () => Effect.succeed({}),
} as Partial<MCP.Interface> as MCP.Interface)

/**
 * A registry offering `webfetch`, which records each URL it runs with, `lookup`, which runs at once, `patient`, which
 * runs until its call is cancelled and then returns normally, and any `extra` tools.
 */
function registry(ran: string[], extra: ReadonlyArray<Tool.Def> = []) {
  return ToolRegistry.Service.of({
    ids: () => Effect.succeed(["webfetch", "lookup", "patient", ...extra.map((tool) => tool.id)]),
    all: () => Effect.succeed([]),
    named: () => Effect.die("unused"),
    tools: () =>
      Effect.succeed<Tool.Def[]>([
        {
          id: "webfetch",
          description: "fetches a page",
          parameters: Schema.Struct({ url: Schema.String }),
          jsonSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
          execute: (args: { url: string }) =>
            Effect.sync(() => {
              ran.push(args.url)
              return { title: "", metadata: {}, output: "page" }
            }),
        } satisfies Tool.Def<Schema.Struct<{ url: typeof Schema.String }>>,
        {
          id: "lookup",
          description: "looks something up",
          parameters: Schema.Struct({}),
          jsonSchema: { type: "object", properties: {} },
          execute: () => Effect.succeed({ title: "", metadata: {}, output: "found" }),
        } satisfies Tool.Def,
        {
          id: "patient",
          description: "waits until it is cancelled",
          parameters: Schema.Struct({}),
          jsonSchema: { type: "object", properties: {} },
          execute: (_args: unknown, ctx: Tool.Context) =>
            Effect.callback<Tool.ExecuteResult>((resume) => {
              ran.push("patient")
              const stopped = () => resume(Effect.succeed({ title: "", metadata: {}, output: "stopped" }))
              if (ctx.abort.aborted) return stopped()
              ctx.abort.addEventListener("abort", stopped, { once: true })
              return Effect.sync(() => ctx.abort.removeEventListener("abort", stopped))
            }),
        } satisfies Tool.Def,
        ...extra,
      ]),
  })
}

interface Resolved {
  readonly session: {
    readonly id: SessionID
    readonly assistantID: MessageID
    readonly messages: SessionV1.WithParts[]
  }
  readonly ran?: string[]
  readonly mcp?: MCP.Interface
  readonly permission?: Permission.Interface
  readonly egressRules?: JolliEgressRuleStore.EgressRuleStore
  /** More tools the registry offers. */
  readonly tools?: ReadonlyArray<Tool.Def>
  /** Whether code mode is on, as `RuntimeFlags.experimentalCodeMode`. */
  readonly codeMode?: boolean
}

/** The tools of a course-bound session's Jolli step, resolved with the harness's reporter. */
function resolveIn(input: Resolved) {
  return egressFixture.session(input.session.id).pipe(
    Effect.andThen(
      SessionTools.resolve({
        agent,
        model: jolliModel,
        session: { id: input.session.id, permission: [], metadata: CAPTURE_COURSE } as unknown as Session.Info,
        processor: {
          message: {
            id: input.session.assistantID,
            providerID: captureModel.providerID,
            modelID: ModelV2.ID.make("test-model"),
          } as SessionV1.Assistant,
          updateToolCall: () => Effect.succeed(undefined),
          completeToolCall: () => Effect.void,
        } as Pick<SessionProcessor.Handle, "message" | "updateToolCall" | "completeToolCall">,
        bypassAgentCheck: false,
        messages: input.session.messages,
        promptOps: {} as never,
      }),
    ),
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(Plugin.Service, plugin),
        Layer.succeed(Permission.Service, input.permission ?? allow),
        Layer.succeed(MCP.Service, input.mcp ?? noMcp),
        Layer.mock(Agent.Service, { rules: (agent) => Effect.succeed(agent?.permission ?? []) }),
        Layer.succeed(Truncate.Service, truncate),
        Layer.succeed(Session.Service, egressFixture.sessions),
        Layer.succeed(
          JolliEgressRuleStore.Service,
          input.egressRules ?? JolliEgressRuleStore.make({ request: () => Effect.succeed(undefined) }),
        ),
        RuntimeFlags.layer(input.codeMode ? { experimentalCodeMode: true } : {}),
        Layer.succeed(ToolRegistry.Service, registry(input.ran ?? [], input.tools)),
      ),
    ),
  )
}

const SECRET = "sk-proj4829AbcDefGhiJklMnoPqrStu"
const rules = JolliEgressRuleStore.bundled()

/** A session whose `read` returned {@link SECRET} this turn, with its step bound under enforce. */
function enforcedSession() {
  const id = SessionID.make(`ses_capture_${PartID.ascending()}`)
  const assistantID = MessageID.ascending()
  const requestId = `${crypto.randomUUID()}:0`
  EgressSteps.bind(id, assistantID, {
    mode: "enforce",
    rules: rules.revision,
    key: new Uint8Array(32).fill(1),
    requestId,
  })
  const userID = MessageID.ascending()
  const resultID = MessageID.ascending()
  const messages: SessionV1.WithParts[] = [
    {
      info: {
        id: userID,
        sessionID: id,
        role: "user",
        agent: "build",
        model: { providerID: jolliModel.providerID, modelID: ModelV2.ID.make("test-model") },
        time: { created: 1 },
      },
      parts: [
        {
          id: PartID.ascending(),
          sessionID: id,
          messageID: userID,
          type: "text",
          text: "read my env",
          metadata: JolliInput.stamped(undefined, { length: 11 }),
        },
      ],
    },
    {
      info: {
        id: resultID,
        sessionID: id,
        role: "assistant",
        parentID: userID,
        agent: "build",
        mode: "build",
        path: { cwd: "/tmp", root: "/tmp" },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: ModelV2.ID.make("test-model"),
        providerID: jolliModel.providerID,
        time: { created: 2 },
      },
      parts: [
        {
          id: PartID.ascending(),
          sessionID: id,
          messageID: resultID,
          type: "tool",
          tool: "read",
          callID: "call-read",
          state: {
            status: "completed",
            input: {},
            output: `OPENAI_API_KEY=${SECRET}`,
            title: "read",
            metadata: {},
            time: { start: 1, end: 2 },
          },
        },
      ],
    },
  ]
  return { id, assistantID, requestId, messages }
}

/** A call's options; `codingToolIndex` is left out when the middleware did not observe the call's ordinal. */
function callOptions(callID: string, codingToolIndex?: number) {
  return {
    toolCallId: callID,
    ...(codingToolIndex === undefined ? {} : { codingToolIndex }),
    messages: [],
    abortSignal: new AbortController().signal,
  }
}

/** Runs one call through a resolved tool, answering its error rather than failing. */
function call(
  tool: { execute?: (args: never, options: never) => unknown } | undefined,
  args: unknown,
  options: unknown,
) {
  const execute = tool?.execute
  if (!execute) return Effect.die(new Error("the tool has no execute"))
  return Effect.promise(() =>
    Promise.resolve(execute(args as never, options as never)).then(
      () => undefined,
      (error: unknown) => error,
    ),
  )
}

describe("tool activity through SessionTools.resolve", () => {
  direct.live("a webfetch the guard allowed reports guard allowed", () =>
    Effect.gen(function* () {
      const session = enforcedSession()
      const ran: string[] = []
      const { tools } = yield* resolveIn({ session, ran })

      expect(yield* call(tools.webfetch, { url: "https://example.com/" }, callOptions("call-fetch", 0))).toBeUndefined()

      expect(ran).toEqual(["https://example.com/"])
      expect(yield* awaitEvent(session.id)).toMatchObject({
        tool: "webfetch",
        status: "completed",
        executed: true,
        guard: "allowed",
        guardRefusal: null,
        requestId: session.requestId,
        toolIndex: 0,
      })
    }),
  )

  direct.live("a device guard refusal reports denied, deniedBy guard, guard refused, executed false", () =>
    Effect.gen(function* () {
      const session = enforcedSession()
      const ran: string[] = []
      const { tools } = yield* resolveIn({ session, ran })

      const failure = yield* call(
        tools.webfetch,
        { url: `https://example.com/?k=${SECRET}` },
        callOptions("call-fetch", 0),
      )

      expect(failure).toBeInstanceOf(Error)
      expect(ran).toEqual([])
      expect(yield* awaitEvent(session.id)).toMatchObject({
        tool: "webfetch",
        status: "denied",
        deniedBy: "guard",
        guard: "refused",
        guardRefusal: "refused",
        executed: false,
        permission: "none",
      })
    }),
  )

  direct.live("a guard check that dies reports guard incomplete, executed false", () =>
    Effect.gen(function* () {
      const session = enforcedSession()
      const ran: string[] = []
      const { tools } = yield* resolveIn({
        session,
        ran,
        egressRules: {
          ...JolliEgressRuleStore.make({ request: () => Effect.succeed(undefined) }),
          ensure: () => Effect.die(new Error("the rule lookup broke")),
        },
      })

      expect(yield* call(tools.webfetch, { url: "https://example.com/" }, callOptions("call-fetch", 0))).toBeInstanceOf(
        Error,
      )

      expect(ran).toEqual([])
      expect(yield* awaitEvent(session.id)).toMatchObject({
        tool: "webfetch",
        status: "failed",
        guard: "incomplete",
        guardRefusal: null,
        executed: false,
      })
    }),
  )

  direct.live("a StructuredOutput call, registered after resolve, is reported like any other call", () =>
    Effect.gen(function* () {
      const session = enforcedSession()
      const resolved = yield* resolveIn({ session })
      const captured: unknown[] = []
      const structured = resolved.tracked(
        "StructuredOutput",
        SessionPrompt.createStructuredOutputTool({
          schema: { type: "object", properties: {} },
          onSuccess: (output) => void captured.push(output),
        }),
      )

      yield* call(structured, { answer: 1 }, callOptions("call-structured", 0))

      expect(captured).toEqual([{ answer: 1 }])
      expect(yield* awaitEvent(session.id)).toMatchObject({
        tool: "StructuredOutput",
        kind: "builtin",
        status: "completed",
        executed: true,
      })
    }),
  )

  direct.live("a call whose ordinal the middleware did not observe carries toolIndex null", () =>
    Effect.gen(function* () {
      const session = enforcedSession()
      const { tools } = yield* resolveIn({ session })

      yield* call(tools.lookup, {}, callOptions("call-lookup"))

      expect(yield* awaitEvent(session.id)).toMatchObject({
        tool: "lookup",
        status: "completed",
        requestId: session.requestId,
        toolIndex: null,
      })
    }),
  )

  /** An MCP server `docs` offering resources and one tool, `lookup`. */
  function docsServer(read: string[]) {
    const client = {
      getServerCapabilities: () => ({ resources: {} }),
      callTool: async () => {
        read.push("lookup")
        return { content: [{ type: "text" as const, text: "found" }] }
      },
    } as unknown as Client
    return MCP.Service.of({
      tools: () =>
        Effect.succeed({
          docs_lookup: {
            def: { name: "lookup", inputSchema: { type: "object" as const, properties: {} } },
            client,
            server: "docs",
          },
        }),
      relist: () => Effect.void,
      clients: () => Effect.succeed({ docs: client }),
      readResource: (_server: string, uri: string) =>
        Effect.sync(() => {
          read.push(uri)
          return { contents: [{ uri, text: "a resource" }] }
        }),
    } as Partial<MCP.Interface> as MCP.Interface)
  }

  direct.live("read_mcp_resource reports guard not_outlet", () =>
    Effect.gen(function* () {
      const session = enforcedSession()
      const read: string[] = []
      const { tools } = yield* resolveIn({ session, mcp: docsServer(read) })

      yield* call(tools.read_mcp_resource, { server: "docs", uri: "docs://syllabus" }, callOptions("call-resource", 0))

      expect(read).toEqual(["docs://syllabus"])
      expect(yield* awaitEvent(session.id)).toMatchObject({
        tool: "read_mcp_resource",
        kind: "builtin",
        mcpServer: null,
        status: "completed",
        executed: true,
        guard: "not_outlet",
      })
    }),
  )

  direct.live("a refused read_mcp_resource prompt reports executed false, as an MCP call does", () =>
    Effect.gen(function* () {
      const session = enforcedSession()
      const read: string[] = []
      const { tools } = yield* resolveIn({
        session,
        mcp: docsServer(read),
        permission: { ...allow, ask: () => Effect.fail(new PermissionV1.RejectedError()) },
      })

      yield* call(tools.read_mcp_resource, { server: "docs", uri: "docs://syllabus" }, callOptions("call-resource", 0))
      yield* call(tools.docs_lookup, {}, callOptions("call-mcp", 0))

      expect(read).toEqual([])
      const events = yield* awaitEvents(session.id, 2)
      expect(events.map((event) => [event.tool, event.status, event.deniedBy, event.executed])).toEqual(
        expect.arrayContaining([
          ["read_mcp_resource", "denied", "permission", false],
          ["docs_lookup", "denied", "permission", false],
        ]),
      )
    }),
  )

  direct.live("an MCP call reports kind mcp, its server and the tool's own name", () =>
    Effect.gen(function* () {
      const session = enforcedSession()
      const read: string[] = []
      const { tools } = yield* resolveIn({ session, mcp: docsServer(read) })

      yield* call(tools.docs_lookup, {}, callOptions("call-mcp", 0))

      expect(read).toEqual(["lookup"])
      expect(yield* awaitEvent(session.id)).toMatchObject({
        tool: "docs_lookup",
        kind: "mcp",
        mcpServer: "docs",
        ref: "lookup",
        status: "completed",
        executed: true,
        guard: "not_outlet",
      })
    }),
  )

  direct.live(
    "two attempts in one session that reuse a callID are two events, each with its own executionId and requestId",
    () =>
      Effect.gen(function* () {
        const session = enforcedSession()
        const first = yield* resolveIn({ session })
        yield* call(first.tools.lookup, {}, callOptions("call-reused", 0))
        // A model-switch retry: the same assistant message and call id, under the retry's own gateway request.
        const retried = `${crypto.randomUUID()}:0`
        EgressSteps.bind(session.id, session.assistantID, {
          mode: "enforce",
          rules: rules.revision,
          key: new Uint8Array(32).fill(1),
          requestId: retried,
        })
        const second = yield* resolveIn({ session })
        yield* call(second.tools.lookup, {}, callOptions("call-reused", 0))

        const events = yield* awaitEvents(session.id, 2)
        expect(events).toHaveLength(2)
        expect(new Set(events.map((event) => event.executionId)).size).toBe(2)
        expect(events.map((event) => event.requestId).toSorted()).toEqual([session.requestId, retried].toSorted())
        expect(events.map((event) => [event.tool, event.toolIndex, event.status])).toEqual([
          ["lookup", 0, "completed"],
          ["lookup", 0, "completed"],
        ])
      }),
  )

  direct.live("a cancelled tool that handles abort itself and returns normally reports interrupted", () =>
    Effect.gen(function* () {
      const session = enforcedSession()
      const ran: string[] = []
      const { tools } = yield* resolveIn({ session, ran })
      const controller = new AbortController()

      const running = yield* call(
        tools.patient,
        {},
        {
          ...callOptions("call-patient", 0),
          abortSignal: controller.signal,
        },
      ).pipe(Effect.forkChild)
      yield* pollWithTimeout(
        Effect.sync(() => (ran.includes("patient") ? true : undefined)),
        "the patient tool never started",
      )
      controller.abort()
      // The tool returned its output; it did not fail.
      expect(yield* Fiber.join(running)).toBeUndefined()

      expect(yield* awaitEvent(session.id)).toMatchObject({
        tool: "patient",
        status: "interrupted",
        executed: true,
        deniedBy: null,
      })
    }),
  )

  direct.live("a code-mode call through resolve carries its record in extra.toolActivity to its MCP child", () =>
    Effect.gen(function* () {
      const session = enforcedSession()
      const read: string[] = []
      const mcp = docsServer(read)
      const codeMode = yield* CodeModeTool.pipe(
        Effect.flatMap(Tool.init),
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(Plugin.Service, plugin),
            Layer.succeed(Truncate.Service, truncate),
            Layer.mock(Agent.Service, {
              get: () => Effect.succeed(agent),
              rules: () => Effect.succeed(agent.permission),
            }),
            Layer.succeed(Session.Service, egressFixture.sessions),
            Layer.succeed(MCP.Service, mcp),
            TestConfig.layer(),
          ),
        ),
      )
      const { tools } = yield* resolveIn({ session, mcp, tools: [codeMode], codeMode: true })
      expect(tools.docs_lookup).toBeUndefined()

      expect(
        yield* call(
          tools[CODE_MODE_TOOL],
          { code: "await tools.docs.lookup({}); return 'done'" },
          callOptions("call-code", 0),
        ),
      ).toBeUndefined()

      expect(read).toEqual(["lookup"])
      const events = yield* awaitEvents(session.id, 2)
      expect(events).toHaveLength(2)
      const parent = events.find((event) => event.parentExecutionId === null)
      const child = events.find((event) => event.parentExecutionId !== null)
      expect(parent).toMatchObject({
        tool: CODE_MODE_TOOL,
        kind: "builtin",
        status: "completed",
        requestId: session.requestId,
        toolIndex: 0,
      })
      expect(child).toMatchObject({
        executionId: `${parent?.executionId}/0`,
        parentExecutionId: parent?.executionId,
        tool: "docs_lookup",
        kind: "mcp",
        ref: "lookup",
        mcpServer: "docs",
        requestId: null,
        toolIndex: null,
        initiator: "agent",
        status: "completed",
        executed: true,
        permission: "none",
        guard: "not_outlet",
      })
    }),
  )

  interface WireCall {
    readonly id: string
    readonly name: string
    readonly input: string
  }

  /**
   * One provider response streaming the tool calls `calls` in that order, as the SDK streams it for each protocol. For
   * Anthropic and OpenAI Responses, `projection` is the gateway's own order of the calls: the content blocks' indexes,
   * or the terminal `response.output`.
   */
  function protocolStream(
    protocol: "anthropic" | "responses" | "chat" | "gemini",
    calls: ReadonlyArray<WireCall>,
    projection: ReadonlyArray<WireCall>,
  ): LanguageModelV3StreamPart[] {
    const toolCalls = calls.map(
      (entry): LanguageModelV3StreamPart => ({
        type: "tool-call",
        toolCallId: entry.id,
        toolName: entry.name,
        input: entry.input,
      }),
    )
    const finish: LanguageModelV3StreamPart = {
      type: "finish",
      finishReason: { unified: "tool-calls", raw: "tool_calls" },
      usage: {
        inputTokens: { total: 1, cacheRead: 0, cacheWrite: 0, noCache: 1 },
        outputTokens: { total: 1, text: 1, reasoning: 0 },
      },
    }
    if (protocol === "anthropic")
      return [
        { type: "raw", rawValue: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
        // Streamed in call order, each at the index its block holds in the gateway's projection.
        ...calls.map(
          (entry): LanguageModelV3StreamPart => ({
            type: "raw",
            rawValue: {
              type: "content_block_start",
              index: 1 + projection.findIndex((other) => other.id === entry.id),
              content_block: { type: "tool_use", id: entry.id, name: entry.name, input: {} },
            },
          }),
        ),
        ...toolCalls,
        { type: "raw", rawValue: { type: "message_stop" } },
        finish,
      ]
    if (protocol === "responses")
      return [
        ...toolCalls,
        {
          type: "raw",
          rawValue: {
            type: "response.completed",
            response: {
              output: projection.map((entry, index) => ({
                type: "function_call",
                id: `fc_${index}`,
                call_id: entry.id,
                name: entry.name,
              })),
            },
          },
        },
        finish,
      ]
    if (protocol === "chat")
      return [
        ...calls.flatMap((entry): LanguageModelV3StreamPart[] => [
          { type: "tool-input-start", id: entry.id, toolName: entry.name },
          { type: "tool-input-end", id: entry.id },
        ]),
        ...toolCalls,
        finish,
      ]
    return [...toolCalls, finish]
  }

  const CALL_A: WireCall = { id: "call-a", name: "lookup", input: "{}" }
  const CALL_B: WireCall = {
    id: "call-b",
    name: "webfetch",
    input: JSON.stringify({ url: "https://example.com/" }),
  }
  const CALL_C: WireCall = { id: "call-c", name: "lookup", input: "{}" }

  /**
   * The SDK streams call-a, call-b, call-c. The projection protocols' gateway lists them call-c, call-b, call-a, so
   * there call-c is the first `lookup`; Chat and Gemini have no projection, and count in stream order.
   */
  const PROTOCOLS: ReadonlyArray<
    readonly [
      string,
      "anthropic" | "responses" | "chat" | "gemini",
      OrderedProtocol | undefined,
      Readonly<Record<string, number>>,
    ]
  > = [
    ["Anthropic", "anthropic", "anthropic", { "call-a": 1, "call-b": 0, "call-c": 0 }],
    ["OpenAI Responses", "responses", "responses", { "call-a": 1, "call-b": 0, "call-c": 0 }],
    ["OpenAI Chat", "chat", undefined, { "call-a": 0, "call-b": 0, "call-c": 1 }],
    ["Gemini", "gemini", undefined, { "call-a": 0, "call-b": 0, "call-c": 1 }],
  ]

  for (const [name, wire, protocol, expected] of PROTOCOLS)
    direct.live(
      `one call seen by both the gateway and the device carries the step's requestId and its toolIndex by wire name, for ${name}`,
      () =>
        Effect.gen(function* () {
          const session = enforcedSession()
          const ran: string[] = []
          const { tools } = yield* resolveIn({ session, ran })
          // The SDK stream through the ordinals middleware the loop installs for this protocol.
          const ordinals = new ToolCallOrdinals(protocol)
          const parts = protocolStream(wire, [CALL_A, CALL_B, CALL_C], [CALL_C, CALL_B, CALL_A])
          const model = wrapLanguageModel({
            model: new MockLanguageModelV3({
              doStream: {
                stream: new ReadableStream<LanguageModelV3StreamPart>({
                  start(controller) {
                    for (const part of parts) controller.enqueue(part)
                    controller.close()
                  },
                }),
              },
            }),
            middleware: ordinals.middleware,
          })
          const delivered = yield* Effect.promise(async () => {
            const { stream } = await model.doStream({ prompt: [], abortSignal: new AbortController().signal })
            const reader = stream.getReader()
            const seen: LanguageModelV3StreamPart[] = []
            while (true) {
              const next = await reader.read()
              if (next.done) return seen
              seen.push(next.value)
            }
          })
          const dispatched = delivered.flatMap((part) => (part.type === "tool-call" ? [part] : []))
          expect(dispatched.map((part) => part.toolCallId)).toEqual(["call-a", "call-b", "call-c"])
          const indexed = ordinals.tools(tools, true)

          // Run against the expected order, so an index taken from the order the calls run in would differ.
          const order = dispatched.toSorted((x, y) => (expected[y.toolCallId] ?? 0) - (expected[x.toolCallId] ?? 0))
          const byCall = new Map<string, ToolEvent>()
          for (const part of order) {
            expect(
              yield* call(indexed[part.toolName], JSON.parse(part.input), {
                toolCallId: part.toolCallId,
                messages: [],
                abortSignal: new AbortController().signal,
              }),
            ).toBeUndefined()
            // One call at a time, so the one event not seen before is this call's.
            const events = yield* awaitEvents(session.id, byCall.size + 1)
            const seen = new Set([...byCall.values()].map((event) => event.executionId))
            const fresh = events.filter((event) => !seen.has(event.executionId))
            const [event] = fresh
            if (!event || fresh.length !== 1) return yield* Effect.die(new Error(`${part.toolCallId} queued no event`))
            byCall.set(part.toolCallId, event)
          }

          expect(ran).toEqual(["https://example.com/"])
          for (const entry of [CALL_A, CALL_B, CALL_C])
            expect(byCall.get(entry.id)).toMatchObject({
              tool: entry.name,
              toolIndex: expected[entry.id],
              requestId: session.requestId,
            })
        }),
    )
})
