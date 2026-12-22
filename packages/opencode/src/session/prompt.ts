import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Brand } from "@opencode-ai/core/brand"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import path from "path"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import os from "os"
import { SessionID, MessageID, PartID } from "./schema"
import { MessageV2 } from "./message-v2"
import { SessionRevert } from "./revert"
import { Session } from "./session"
import { Agent } from "../agent/agent"
import { Skill } from "@/skill"
import { Provider } from "@/provider/provider"

import { type Tool as AITool, tool, jsonSchema } from "ai"
import type { JSONSchema7 } from "@ai-sdk/provider"
import { SessionCompaction } from "./compaction"
import { SystemPrompt } from "./system"
import { Instruction } from "./instruction"
import { Plugin } from "../plugin"
import { MAX_STEPS_PROMPT } from "@opencode-ai/core/session/runner/max-steps"
import { ToolRegistry } from "@/tool/registry"
import { MCP } from "../mcp"
import { JolliMcpCall } from "../mcp/jolli-call"
import { LSP } from "@/lsp/lsp"
import { ulid } from "ulid"
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import * as Stream from "effect/Stream"
import { Command } from "../command"
import { pathToFileURL, fileURLToPath } from "url"
import { Config } from "@/config/config"
import { ConfigMarkdown } from "@/config/markdown"
import { CommandTemplate } from "./command-template"
import { JolliInput } from "./jolli-input"
import { TypedText } from "./typed-text"
import { SessionSummary } from "./summary"
import { NamedError } from "@opencode-ai/core/util/error"
import { SessionProcessor } from "./processor"
import { Tool } from "@/tool/tool"
import type { Accepts as ReadAccepts } from "@/tool/read"
import { readPaths } from "@/tool/read-paths"
import { InstanceTrust } from "@/project/instance-trust"
import { Permission } from "@/permission"
import { SessionStatus } from "./status"
import { LLM } from "./llm"
import { LLMRequestPrep } from "./llm/request"
import { Shell } from "@opencode-ai/core/shell"
import { ShellID } from "@/tool/shell/id"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Hash } from "@opencode-ai/core/util/hash"
import { Truncate } from "@/tool/truncate"
import { Image } from "@/image/image"
import { decodeDataUrl } from "@/util/data-url"
import { Process } from "@/util/process"
import { Cause, Effect, Exit, FileSystem, Latch, Layer, Option, Scope, Context, Schema, Types } from "effect"
import { InstanceState } from "@/effect/instance-state"
import { TaskTool, type TaskPromptOps } from "@/tool/task"
import { SessionRunState } from "./run-state"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EventV2Bridge } from "@/event-v2-bridge"
import { EventV2 } from "@opencode-ai/core/event"
import { Database } from "@opencode-ai/core/database/database"
import { KeyedMutex } from "@opencode-ai/core/effect/keyed-mutex"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { and, eq } from "drizzle-orm"
import { MessageTable, SessionTable } from "@opencode-ai/core/session/sql"
import { SessionReminders } from "./reminders"
import { SessionTools } from "./tools"
import { LLMEvent } from "@opencode-ai/llm"
import { courseBindingOf } from "@opencode-ai/core/jolli/binding"
import { bindingOrg, parseCourseBinding } from "@opencode-ai/core/jolli/org-scoped-id"
import {
  codingAttemptCancellation,
  codingAttemptTracker,
  takeCodingAttemptStop,
} from "@opencode-ai/core/jolli/coding-attempt-stop"
import { JolliCourseGuardrails } from "@opencode-ai/core/jolli/course-guardrails"
import { CourseServer } from "./course-server"
import { CourseSources } from "./course-sources"
import { isJolliProviderId } from "@opencode-ai/core/jolli/gateway-config"
import { JolliSession } from "@opencode-ai/core/jolli/session"
import { JolliEgressRuleStore } from "@opencode-ai/core/jolli/egress-rule-store"
import { JolliToolActivity } from "@opencode-ai/core/jolli/tool-activity"
import { EgressGuard } from "@/jolli/egress-guard"
import { ToolActivity } from "@/jolli/tool-activity"
import { syncTitle } from "@opencode-ai/core/jolli/title"
import {
  acknowledgedRevertRevisions,
  revertRequestOf,
  withoutAcknowledgedReverts,
} from "@opencode-ai/core/jolli/reverted-from"
import { FetchHttpClient } from "effect/unstable/http"
import { randomUUID } from "node:crypto"

// @ts-ignore
globalThis.AI_SDK_LOG_WARNINGS = false

const decodeMessageInfo = Schema.decodeUnknownExit(SessionV1.Info)
const decodeMessagePart = Schema.decodeUnknownExit(SessionV1.Part)
const admissionMutex = KeyedMutex.makeUnsafe<MessageID>()
const cleanupMutex = KeyedMutex.makeUnsafe<SessionID>()
const MAX_MCP_RESOURCE_BLOB_BYTES = 10 * 1024 * 1024
const SUPPORTED_MCP_RESOURCE_ATTACHMENT_MIMES = new Set([
  "application/pdf",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
])

const STRUCTURED_OUTPUT_DESCRIPTION = `Use this tool to return your final response in the requested structured format.

IMPORTANT:
- You MUST call this tool exactly once at the end of your response
- The input must be valid JSON matching the required schema
- Complete all necessary research and tool calls BEFORE calling this tool
- This tool provides your final answer - no further actions are taken after calling it`

const STRUCTURED_OUTPUT_SYSTEM_PROMPT = `IMPORTANT: The user has requested structured output. You MUST use the StructuredOutput tool to provide your final response. Do NOT respond with plain text - you MUST call the StructuredOutput tool with your answer formatted according to the schema.`

function mcpResourceBase64Size(value: string) {
  const trimmed = value.replace(/\s/g, "")
  const padding = trimmed.endsWith("==") ? 2 : trimmed.endsWith("=") ? 1 : 0
  return Math.max(0, Math.floor((trimmed.length * 3) / 4) - padding)
}

function formatMcpResourceBytes(value: number) {
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${Math.ceil(value / 1024)} KB`
  return `${Math.ceil(value / (1024 * 1024))} MB`
}

function isOrphanedInterruptedTool(part: SessionV1.ToolPart) {
  // cleanup() marks abandoned tool_use blocks this way after retries/aborts.
  // They are not pending work and must not trigger an assistant-prefill request.
  return part.state.status === "error" && part.state.metadata?.interrupted === true
}

function admissionHash(input: PromptRequest | CommandInput) {
  // Persist the request's identity before plugins, attachment reads and default selection can change it.
  // Transport part IDs and object key order do not change what was admitted.
  return Hash.sha256(
    JSON.stringify(
      "arguments" in input
        ? {
            kind: "command",
            command: input.command,
            arguments: input.arguments,
            agent: input.agent,
            model: input.model,
            variant: input.variant,
            parts: input.parts?.map((part) => ({ ...part, id: undefined })) ?? [],
          }
        : {
            kind: "prompt",
            model: input.model,
            agent: input.agent,
            noReply: input.noReply === true,
            tools: input.tools,
            format: input.format,
            system: input.system,
            variant: input.variant,
            command: input.command,
            persistModelSelection: input.persistModelSelection !== false,
            typed: input.typed ?? "student",
            parts: input.parts.map((part) => ({ ...part, id: undefined })),
          },
      (_key, value: unknown) => {
        if (value === null || typeof value !== "object" || Array.isArray(value)) return value
        return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      },
    ),
  )
}

/**
 * Whether a turn's user message is the one auto-compaction writes to carry on with the turn it
 * compacted, rather than anything the student wrote.
 *
 * ⚠ THE GATEWAY DECIDES A COURSE-BOUND TURN FROM ITS USER MESSAGE, and this one is the client's own
 * words. Marked, the gateway carries the previous turn's course rule over instead of judging them as
 * a question. Same marker the Copilot plugin reads to tell the follow-up apart.
 */
export function continuesTurn(messages: readonly SessionV1.WithParts[], userID: MessageID) {
  return messages.findLast((message) => message.info.id === userID)?.parts.some(MessageV2.isCompactionContinue) ?? false
}

/** What decides which files a text may attach that the user did not write, or not all of it. */
interface AttachmentLimit {
  /** The references in the text that the user chose, by typing them or by running a command of their own. */
  readonly chosen: ReadonlySet<string>
  /** The permissions of the agent that gets the files. */
  readonly rules: PermissionV1.Ruleset
}

export type PromptParts = Pick<PromptRequest, "parts" | "mayAttach">

/** The files that a text refers to, or only those that it names within `ranges`. */
function references(text: string, ranges?: ReadonlyArray<TypedText.Range>) {
  return new Set(
    ConfigMarkdown.files(text).flatMap((match) => {
      const start = match.index + 1
      const within = !ranges || ranges.some((range) => range[0] <= start && start + match[1].length <= range[1])
      return within ? [match[1]] : []
    }),
  )
}

export interface Interface {
  readonly cancel: (sessionID: SessionID) => Effect.Effect<void>
  readonly prompt: (
    input: PromptRequest,
  ) => Effect.Effect<SessionV1.WithParts, Image.Error | Session.MessageConflictError>
  readonly loop: (input: LoopInput) => Effect.Effect<SessionV1.WithParts>
  readonly shell: (
    input: ShellInput,
  ) => Effect.Effect<SessionV1.WithParts, Session.BusyError | Session.MessageConflictError>
  readonly command: (
    input: CommandInput,
  ) => Effect.Effect<SessionV1.WithParts, Image.Error | Session.MessageConflictError>
  readonly resolvePromptParts: (template: string) => Effect.Effect<PromptInput["parts"]>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionPrompt") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const status = yield* SessionStatus.Service
    const sessions = yield* Session.Service
    const agents = yield* Agent.Service
    const skillCatalog = yield* Skill.Service
    const provider = yield* Provider.Service
    const processor = yield* SessionProcessor.Service
    const compaction = yield* SessionCompaction.Service
    const plugin = yield* Plugin.Service
    const commands = yield* Command.Service
    const config = yield* Config.Service
    const permission = yield* Permission.Service
    const trust = yield* InstanceTrust.Service
    const fsys = yield* FSUtil.Service
    const mcp = yield* MCP.Service
    const lsp = yield* LSP.Service
    const registry = yield* ToolRegistry.Service
    const truncate = yield* Truncate.Service
    const image = yield* Image.Service
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const scope = yield* Scope.Scope
    const instruction = yield* Instruction.Service
    const state = yield* SessionRunState.Service
    const revert = yield* SessionRevert.Service
    const summary = yield* SessionSummary.Service
    const sys = yield* SystemPrompt.Service
    const llm = yield* LLM.Service
    const events = yield* EventV2Bridge.Service
    const flags = yield* RuntimeFlags.Service
    const database = yield* Database.Service
    const jolli = yield* JolliSession.Service
    const egressRules = yield* JolliEgressRuleStore.Service
    const toolActivity = yield* JolliToolActivity.Service
    /**
     * ⚠ THE FLUSH ON SESSION IDLE NEVER HOLDS UP WHAT IT FOLLOWS. It is forked detached and interruptible from the
     * uninterruptible release of a run and the uninterruptible tail of a `!` command, and every cause is caught:
     * a send that hangs or fails is the reporter's to log, never the turn's or the shell's.
     */
    const flushOnIdle = Effect.suspend(() => toolActivity.flush()).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Jolli: tool activity flush on idle failed", {
          error: ToolActivity.errorName(Cause.squash(cause)),
        }),
      ),
      Effect.forkDetach({ uninterruptible: false }),
      Effect.asVoid,
    )
    const { db } = database
    const ops = Effect.fn("SessionPrompt.ops")(function* () {
      return {
        cancel: (sessionID: SessionID) => cancel(sessionID),
        // The agent wrote this text, so none of it is what the user asked to attach.
        resolvePromptParts: (template: string, rules: PermissionV1.Ruleset) =>
          Effect.gen(function* () {
            if (Flag.JOLLICODE_MANAGED_CLI || (yield* trust.get()).state() === "restricted") return textOnly(template)
            return yield* resolveParts(template, { chosen: new Set(), rules })
          }),
        prompt: (input: PromptRequest) => prompt(input).pipe(Effect.catch(Effect.die)),
      } satisfies TaskPromptOps
    })

    const cancel = Effect.fn("SessionPrompt.cancel")(function* (sessionID: SessionID) {
      yield* Effect.logInfo("cancel", { "session.id": sessionID })
      yield* takeCodingAttemptStop(sessionID).pipe(Effect.forkDetach({ startImmediately: true }))
      yield* state.cancel(sessionID)
    })

    const textOnly = (template: string): PromptParts => ({ parts: [{ type: "text", text: template }] })

    /**
     * The parts of a command's template. Only the user's explicit attachments are loaded in managed mode. `limit` is for
     * a command that the project brought along, and `own` for one of the user, whose text may hold what shell commands
     * printed or a plugin added.
     */
    const resolveCommandParts = Effect.fn("SessionPrompt.resolveCommandParts")(function* (
      command: string | undefined,
      template: string,
      limit: AttachmentLimit,
      own: AttachmentLimit,
    ) {
      if (Flag.JOLLICODE_MANAGED_CLI) return textOnly(template)
      if (command === undefined || !(yield* commands.untrusted(command))) return yield* resolveParts(template, own)
      if ((yield* trust.get()).state() === "restricted") return textOnly(template)
      return yield* resolveParts(template, limit)
    })

    /**
     * ⚠ AN ATTACHED FILE IS READ WITHOUT ASKING. So a text from the project or from an agent attaches only what the
     * user typed in it, and files of the project that the agent that gets it may read anyway. The rest stays text: that
     * agent can still ask to read it.
     */
    const attachable = Effect.fnUntraced(function* (
      file: string,
      rules: PermissionV1.Ruleset,
      opened?: FileSystem.File.Info,
    ) {
      const ctx = yield* InstanceState.context
      const paths = yield* Effect.promise(() => readPaths(ctx, file))
      if (!paths?.inside) return false
      if (opened && (opened.dev !== paths.dev || Option.getOrUndefined(opened.ino) !== paths.ino)) return false
      return paths.patterns.every((item) => Permission.evaluate("read", item, rules).action === "allow")
    })

    const resolvePromptParts = Effect.fn("SessionPrompt.resolvePromptParts")(function* (template: string) {
      return (yield* resolveParts(template)).parts
    })

    const resolveParts = Effect.fn("SessionPrompt.resolveParts")(function* (template: string, limit?: AttachmentLimit) {
      const ctx = yield* InstanceState.context
      const parts: Types.DeepMutable<PromptInput["parts"]> = [{ type: "text", text: template }]
      const limited = new Map<string, string>()
      yield* Effect.forEach(
        references(template),
        Effect.fnUntraced(function* (name) {
          if (!name) return

          const filepath = name.startsWith("~/")
            ? path.join(os.homedir(), name.slice(2))
            : path.resolve(ctx.worktree, name)

          const info = yield* fsys.stat(filepath).pipe(Effect.option)
          if (Option.isNone(info)) {
            const found = yield* agents.get(name)
            if (found) parts.push({ type: "agent", name: found.name })
            return
          }
          const url = pathToFileURL(filepath).href
          if (limit && !limit.chosen.has(name)) {
            if (!(yield* attachable(filepath, limit.rules))) return
            limited.set(url, filepath)
          }
          const stat = info.value
          parts.push({
            type: "file",
            url,
            filename: name,
            mime: stat.type === "Directory" ? "application/x-directory" : "text/plain",
          })
        }),
        { concurrency: "unbounded", discard: true },
      )
      if (!limit) return { parts }
      return {
        parts,
        mayAttach: (url: string, opened?: FileSystem.File.Info) => {
          const file = limited.get(url)
          return file === undefined ? Effect.succeed(true) : attachable(file, limit.rules, opened)
        },
      }
    })

    const title = Effect.fn("SessionPrompt.ensureTitle")(function* (input: {
      session: Session.Info
      history: SessionV1.WithParts[]
      providerID: ProviderV2.ID
      modelID: ModelV2.ID
      /** The turn's course binding: the gateway admits a title only for a session the student owns, in its org. */
      courseBinding: ReturnType<typeof courseBindingOf>
    }) {
      if (input.session.parentID) return

      const real = (m: SessionV1.WithParts) =>
        m.info.role === "user" && !m.parts.every((p) => "synthetic" in p && p.synthetic)
      const idx = input.history.findIndex(real)
      if (idx === -1) return
      if (input.history.filter(real).length !== 1) return

      const sync = (title: string) =>
        isJolliProviderId(input.providerID)
          ? syncTitle(input.session, title).pipe(
              Effect.provideService(JolliSession.Service, jolli),
              Effect.provide(FetchHttpClient.layer),
            )
          : Effect.void
      /**
       * ⚠ A TITLE GIVEN BEFORE THE FIRST MESSAGE IS PUSHED HERE, NOT BY THE RENAME. The gateway only
       * creates the conversation on this first turn, so a rename of an empty session had nowhere to
       * land and this is the first moment it can.
       */
      if (!Session.isDefaultTitle(input.session.title)) return yield* sync(input.session.title)

      const context = input.history.slice(0, idx + 1)
      const firstUser = context[idx]
      if (!firstUser || firstUser.info.role !== "user") return
      const firstInfo = firstUser.info

      const subtasks = firstUser.parts.filter((p): p is SessionV1.SubtaskPart => p.type === "subtask")
      const onlySubtasks = subtasks.length > 0 && firstUser.parts.every((p) => p.type === "subtask")

      const ag = yield* agents.get("title")
      if (!ag) return
      const mdl = ag.model
        ? yield* provider.getModel(ag.model.providerID, ag.model.modelID)
        : ((yield* provider.getSmallModel(input.providerID)) ??
          (yield* provider.getModel(input.providerID, input.modelID)))
      const msgs = onlySubtasks
        ? [{ role: "user" as const, content: subtasks.map((p) => p.prompt).join("\n") }]
        : yield* MessageV2.toModelMessagesEffect(context, mdl)
      const text = yield* llm
        .stream({
          agent: ag,
          user: firstInfo,
          system: [],
          small: true,
          tools: {},
          model: mdl,
          sessionID: input.session.id,
          requestKind: "title",
          courseID: input.courseBinding?.courseId,
          courseAssistantID: input.courseBinding?.assistantId,
          retries: 2,
          messages: [{ role: "user", content: "Generate a title for this conversation:\n" }, ...msgs],
        })
        .pipe(
          Stream.filter(LLMEvent.is.textDelta),
          Stream.map((e) => e.text),
          Stream.mkString,
          Effect.orDie,
        )
      const cleaned = text
        .replace(/<think>[\s\S]*?<\/think>\s*/g, "")
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.length > 0)
      if (!cleaned) return
      const t = cleaned.length > 100 ? cleaned.substring(0, 97) + "..." : cleaned
      // ⚠ A NAME GIVEN WHILE THE TITLE WAS BEING WRITTEN STANDS. The title is written beside the first
      // step, which can run long, so the session is read again rather than trusted from when it began.
      const current = yield* sessions.get(input.session.id).pipe(Effect.orDie)
      if (!Session.isDefaultTitle(current.title)) return
      yield* sessions.setTitle({ sessionID: input.session.id, title: t }).pipe(
        Effect.andThen(sync(t)),
        Effect.catchCause((cause) => Effect.logError("failed to generate title", { error: Cause.squash(cause) })),
      )
    })

    /**
     * The text a slash command expanded to and the ranges its arguments landed in, by the id of the subtask
     * part that runs it, from `command` to the child session `handleSubtask` starts.
     *
     * ⚠ A SUBTASK PART CANNOT CARRY THEM, so they are handed over in memory. A subtask with nothing here — a
     * client sent it, or the process restarted before it ran — has its whole prompt declared as the
     * student's: one that checks the command file's own words too is better than one whose arguments go to
     * the model unchecked. Once it runs, the task call that records it carries them, stamped on its prompt
     * argument, for this session's own requests.
     *
     * ⚠ TAKEN BY THE SUBTASK, NOT DROPPED WITH ITS CALLER. The subtask runs on the session's runner, which
     * outlives a caller that goes away; an entry dropped with that caller would leave it nothing to find.
     *
     * ⚠ AND GONE WITH THE RUN OF ITS SESSION. A subtask the run ended without running — the session was
     * cancelled, or the run failed first — would otherwise keep its entry, and a skill's whole body with it,
     * for the life of the process. The run drops what its session still holds here when it ends (`loop`); a
     * later run that picks the subtask up declares its whole prompt, as for one with nothing here.
     */
    const subtaskInput = new Map<
      PartID,
      {
        readonly sessionID: SessionID
        readonly text: string
        readonly ranges: ReadonlyArray<TypedText.Range>
        /** The files that the command and its user name, without those that only its shell commands printed. */
        readonly own: ReadonlySet<string>
      }
    >()

    const handleSubtask = Effect.fn("SessionPrompt.handleSubtask")(function* (input: {
      task: SessionV1.SubtaskPart
      model: Provider.Model
      lastUser: SessionV1.User
      sessionID: SessionID
      session: Session.Info
      msgs: SessionV1.WithParts[]
    }) {
      const { task, model, lastUser, sessionID, session, msgs } = input
      const ctx = yield* InstanceState.context
      const promptOps = yield* ops()
      const { task: taskTool } = yield* registry.named()
      const taskModel = task.model ? yield* getModel(task.model.providerID, task.model.modelID, sessionID) : model
      // The prompt the student asked for, which the child runs and this session records as the task's call: the
      // ranges the command's arguments landed in, or the whole prompt when they were taken on other text.
      const handed = subtaskInput.get(task.id)
      subtaskInput.delete(task.id)
      const ranges = handed?.text === task.prompt ? handed.ranges : undefined
      // Without what `command` handed over it is not known which of a command's text a shell command printed.
      const own = handed?.own ?? (task.command === undefined ? references(task.prompt) : new Set<string>())
      const typed = { text: task.prompt, ...(ranges ? { ranges } : {}) }
      const studentCall = JolliInput.studentCall({
        prompt: { length: task.prompt.length, ...(ranges ? { ranges } : {}) },
      })
      const assistantMessage: SessionV1.Assistant = yield* sessions.updateMessage({
        id: MessageID.ascending(),
        role: "assistant",
        parentID: lastUser.id,
        sessionID,
        mode: task.agent,
        agent: task.agent,
        variant: lastUser.model.variant,
        path: { cwd: ctx.directory, root: ctx.worktree },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: taskModel.id,
        providerID: taskModel.providerID,
        time: { created: Date.now() },
      })
      let part: SessionV1.ToolPart = yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: assistantMessage.id,
        sessionID: assistantMessage.sessionID,
        type: "tool",
        callID: ulid(),
        tool: TaskTool.id,
        state: {
          status: "running",
          input: {
            prompt: task.prompt,
            description: task.description,
            subagent_type: task.agent,
            command: task.command,
          },
          metadata: studentCall,
          time: { start: Date.now() },
        },
      })
      const taskArgs = {
        prompt: task.prompt,
        description: task.description,
        subagent_type: task.agent,
        command: task.command,
      }
      // TaskTool can fail before the child admits its prompt (creating the session, a missing assistant
      // message), so the child counts as carrying the command only once its prompt went through.
      let childCarried = false
      let error: Error | undefined
      // ⚠ THE SUBTASK'S OWN SETTLES DECIDE ITS OUTCOME. A failed run is caught below and never fails this body, so
      // `track` alone would report it completed: the body settles the record as the run ends — interrupted on an
      // interrupt or a cancelled child, failed with any other caught error, completed otherwise — and on an unknown
      // agent. `track` opens the record and installs its settle with no gap between, and that settle — the first
      // wins — covers only an exit before the body's own.
      const result = yield* ToolActivity.track(
        {
          session,
          tool: TaskTool.id,
          args: taskArgs,
          initiator: "user",
          guard: "not_applicable",
          call: { messageID: assistantMessage.id, callID: part.callID },
          providerId: taskModel.providerID,
          modelId: taskModel.id,
        },
        undefined,
        (execution) =>
          Effect.gen(function* () {
            yield* plugin.trigger(
              "tool.execute.before",
              { tool: TaskTool.id, sessionID, callID: part.callID },
              { args: taskArgs },
            )

            const taskAgent = yield* agents.get(task.agent)
            if (!taskAgent) {
              const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
              const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
              const unknown = new NamedError.Unknown({ message: `Agent not found: "${task.agent}".${hint}` })
              yield* events.publish(Session.Event.Error, { sessionID, error: unknown.toObject() })
              // Created running, so never pending: the guard is for the type.
              if (part.state.status === "running") {
                part = yield* sessions.updatePart({
                  ...part,
                  state: {
                    status: "error",
                    error: unknown.data.message,
                    time: { start: part.state.time.start, end: Date.now() },
                    metadata: part.state.metadata,
                    input: part.state.input,
                  },
                } satisfies SessionV1.ToolPart)
              }
              if (execution) yield* execution.settle({ aborted: false, error: unknown })
              throw unknown
            }

            // Count a subtask command once, on the side whose requests reach the Jolli gateway: the child
            // session does the command's work, so it carries the command when it runs on Jolli (TaskTool
            // picks the agent's model over taskModel the same way); otherwise the parent's follow-up does.
            const childCommand = isJolliProviderId((taskAgent.model ?? taskModel).providerID) ? task.command : undefined
            const policy =
              isJolliProviderId(model.providerID) && EgressGuard.ready
                ? yield* egressRules.prepare(bindingOrg(session))
                : undefined
            const childOps: TaskPromptOps = {
              ...promptOps,
              // A plugin that rewrote the prompt moved the text, so the ranges no longer say what the student typed.
              resolvePromptParts: (template, rules) =>
                resolveCommandParts(
                  task.command,
                  template,
                  { chosen: template === task.prompt ? references(template, ranges ?? []) : new Set(), rules },
                  { chosen: own, rules },
                ),
              commandParent: {
                providerID: model.providerID,
                mode: policy?.readMode ?? Effect.succeed("unknown"),
              },
              prompt: (request) =>
                promptOps
                  .prompt(
                    // The child's prompt is the one the student asked for, not one the agent wrote. The ranges
                    // were taken on the text the command expanded to, so a plugin that rewrote it leaves the
                    // whole prompt the student's. Anything else TaskTool sends goes to this session as it was.
                    request.sessionID === sessionID ? request : { ...request, typed },
                  )
                  .pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        if (request.command !== undefined) childCarried = true
                      }),
                    ),
                  ),
            }

            const taskAbort = new AbortController()
            execution?.executedNow()
            const ran = yield* taskTool
              .execute(taskArgs, {
                agent: task.agent,
                messageID: assistantMessage.id,
                sessionID,
                abort: taskAbort.signal,
                callID: part.callID,
                extra: { bypassAgentCheck: true, promptOps: childOps, command: childCommand },
                messages: msgs,
                metadata: (val: { title?: string; metadata?: Record<string, any> }) =>
                  Effect.gen(function* () {
                    // Created running, so never pending: the guard is for the type.
                    if (part.state.status === "pending") return
                    part = yield* sessions.updatePart({
                      ...part,
                      type: "tool",
                      state: {
                        ...part.state,
                        ...val,
                        metadata: { ...(val.metadata ?? part.state.metadata), ...studentCall },
                      },
                    } satisfies SessionV1.ToolPart)
                  }),
                ask: (req) =>
                  ToolActivity.bookAsk(
                    execution,
                    {
                      ...req,
                      sessionID,
                      tool: { messageID: assistantMessage.id, callID: part.callID },
                      ruleset: Effect.map(agents.rules(taskAgent), (rules) =>
                        Permission.merge(rules, session.permission ?? []),
                      ),
                    },
                    permission.ask,
                  ).pipe(Effect.orDie),
              })
              .pipe(
                Effect.catchCause((cause) => {
                  const defect = Cause.squash(cause)
                  error = defect instanceof Error ? defect : new Error(String(defect))
                  return Effect.logError("subtask execution failed", {
                    error,
                    agent: task.agent,
                    description: task.description,
                  })
                }),
                Effect.onInterrupt(() =>
                  Effect.gen(function* () {
                    if (execution) yield* execution.settle({ aborted: true })
                    taskAbort.abort()
                    assistantMessage.finish = "tool-calls"
                    assistantMessage.time.completed = Date.now()
                    yield* sessions.updateMessage(assistantMessage)
                    if (part.state.status === "running") {
                      yield* sessions.updatePart({
                        ...part,
                        state: {
                          status: "error",
                          error: "Cancelled",
                          time: { start: part.state.time.start, end: Date.now() },
                          metadata: part.state.metadata,
                          input: part.state.input,
                        },
                      } satisfies SessionV1.ToolPart)
                    }
                  }),
                ),
              )
            // A cancelled child fails the run with `TaskError.Cancelled`, which settles the record as interrupted.
            if (execution) yield* execution.settle({ aborted: false, error })
            return ran
          }),
      ).pipe(
        Effect.provideService(JolliToolActivity.Service, toolActivity),
        // The catalog the record's `ref` is checked against.
        Effect.provideService(Agent.Service, agents),
      )

      const attachments = result?.attachments?.map((attachment) => ({
        ...attachment,
        id: PartID.ascending(),
        sessionID,
        messageID: assistantMessage.id,
      }))

      yield* plugin.trigger(
        "tool.execute.after",
        { tool: TaskTool.id, sessionID, callID: part.callID, args: taskArgs },
        result,
      )

      assistantMessage.finish = "tool-calls"
      assistantMessage.time.completed = Date.now()
      yield* sessions.updateMessage(assistantMessage)

      if (result && part.state.status === "running") {
        yield* sessions.updatePart({
          ...part,
          state: {
            status: "completed",
            input: part.state.input,
            title: result.title,
            metadata: { ...result.metadata, ...studentCall },
            output: result.output,
            attachments,
            time: { ...part.state.time, end: Date.now() },
          },
        } satisfies SessionV1.ToolPart)
      }

      if (!result) {
        yield* sessions.updatePart({
          ...part,
          state: {
            status: "error",
            error: error ? `Tool execution failed: ${error.message}` : "Tool execution failed",
            time: {
              start: part.state.status === "running" ? part.state.time.start : Date.now(),
              end: Date.now(),
            },
            metadata: part.state.status === "pending" ? undefined : part.state.metadata,
            input: part.state.input,
          },
        } satisfies SessionV1.ToolPart)
      }

      if (!task.command) return

      const summaryUserMsg: SessionV1.User = {
        origin: { type: "agent" },
        id: MessageID.ascending(),
        sessionID,
        role: "user",
        time: { created: Date.now() },
        agent: lastUser.agent,
        model: lastUser.model,
        command: childCarried ? undefined : task.command,
      }
      yield* sessions.updateMessage(summaryUserMsg)
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: summaryUserMsg.id,
        sessionID,
        type: "text",
        text: "Summarize the task tool output above and continue with your task.",
        synthetic: true,
      } satisfies SessionV1.TextPart)
    })

    const storedInput = Effect.fnUntraced(function* (sessionID: SessionID, messageID: MessageID) {
      const row = yield* db
        .select({ sessionID: MessageTable.session_id, eventID: MessageTable.pending_command_event })
        .from(MessageTable)
        .where(eq(MessageTable.id, messageID))
        .get()
        .pipe(Effect.orDie)
      if (!row) return
      if (row.sessionID !== sessionID) return yield* new Session.MessageConflictError({ messageID })
      const message = yield* MessageV2.get({ sessionID, messageID }).pipe(
        Effect.provideService(Database.Service, database),
        Effect.orDie,
      )
      return { message, eventID: row.eventID }
    })

    const existingAdmission = Effect.fnUntraced(
      function* (
        sessionID: SessionID,
        messageID: MessageID,
        kind: "prompt" | "command" | "shell",
        admission?: string,
        resumes = true,
      ) {
        const stored = yield* storedInput(sessionID, messageID)
        if (!stored) return
        const previous = stored.message
        if (previous.info.role !== "user") return yield* new Session.MessageConflictError({ messageID })
        const session = yield* sessions.get(sessionID).pipe(Effect.orDie)
        if (session.revert) {
          const history = yield* sessions.messages({ sessionID }).pipe(Effect.orDie)
          const range = SessionRevert.range(history, session.revert)
          if (range.remove.some((message) => message.info.id === messageID)) {
            // Replaying a shell request or command template can repeat effects already performed before undo.
            if (
              (kind === "shell" && previous.info.admission === undefined) ||
              (kind === "command" && previous.info.admission === admission)
            )
              return yield* new Session.MessageConflictError({ messageID })
            return
          }
          if (
            session.revert.messageID === messageID &&
            previous.parts.some((part) => part.id === session.revert?.partID)
          )
            return yield* new Session.MessageConflictError({ messageID })
        }
        if (admission === undefined || previous.info.admission !== admission)
          return yield* new Session.MessageConflictError({ messageID })
        // A retained retry may resume the model. Remove the undone suffix before it reads history.
        if (session.revert && resumes) yield* revert.cleanup(session)
        return stored
      },
      (effect, sessionID) => cleanupMutex.withLock(sessionID)(effect),
    )

    // Different message IDs can commit the same pending undo. Re-read it under the lock before removing anything.
    const cleanupRevert = Effect.fnUntraced(
      function* (sessionID: SessionID) {
        const session = yield* sessions.get(sessionID).pipe(Effect.orDie)
        yield* revert.cleanup(session)
      },
      (effect, sessionID) => cleanupMutex.withLock(sessionID)(effect),
    )

    const saveUser = Effect.fnUntraced(function* (
      info: SessionV1.User,
      parts: SessionV1.Part[],
      student: boolean,
      eventID?: EventV2.ID,
    ) {
      // Commit all durable parts before notifying listeners. Listeners can reenter through another
      // Effect runtime, so they must never run while admission holds SQLite.
      if (yield* storedInput(info.sessionID, info.id))
        return yield* new Session.MessageConflictError({ messageID: info.id })
      info.origin = student ? { type: "student", id: MessageID.ascending() } : { type: "agent" }
      // Shell setup masks interruption. Protect the write and its admission mark, then allow slow listeners to cancel.
      yield* events
        .batch(
          Effect.gen(function* () {
            yield* sessions.updateMessage(info)
            if (info.origin?.type === "student") {
              const admissions = yield* sessions.admissions
              yield* admissions.record(info.sessionID, info.id, info.origin.id)
            }
            if (eventID)
              yield* db
                .update(MessageTable)
                .set({ pending_command_event: eventID })
                .where(eq(MessageTable.id, info.id))
                .run()
                .pipe(Effect.orDie)
            yield* Effect.forEach(parts, (part) => sessions.updatePart(part), { discard: true })
          }).pipe(Effect.uninterruptible),
        )
        .pipe(Effect.interruptible)
      return { info, parts }
    }, Effect.uninterruptible)

    const shellImpl = Effect.fn("SessionPrompt.shellImpl")(function* (input: ShellInput, ready?: Latch.Latch) {
      // The command is the student's own: a call recorded in their name, whose argument they wrote.
      const studentCommand = JolliInput.studentCall({ command: { length: input.command.length } })
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const markReady = ready ? ready.open.pipe(Effect.asVoid) : Effect.void
          const { msg, part, cwd, session, started } = yield* Effect.gen(function* () {
            const ctx = yield* InstanceState.context
            yield* (yield* trust.get()).check
            const messageID = input.messageID ?? MessageID.ascending()
            yield* admissionMutex.withLock(messageID)(existingAdmission(input.sessionID, messageID, "shell"))
            yield* cleanupRevert(input.sessionID)
            const agent = yield* agents.get(input.agent)
            if (!agent) {
              const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
              const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
              const error = new NamedError.Unknown({ message: `Agent not found: "${input.agent}".${hint}` })
              yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
              throw error
            }
            const model = input.model ?? agent.model ?? (yield* currentModel(input.sessionID))
            const userMsg: SessionV1.User = {
              id: messageID,
              sessionID: input.sessionID,
              time: { created: Date.now() },
              role: "user",
              agent: input.agent,
              model: { providerID: model.providerID, modelID: model.modelID },
            }
            const userPart: SessionV1.Part = {
              type: "text",
              id: PartID.ascending(),
              messageID: userMsg.id,
              sessionID: input.sessionID,
              text: "The following tool was executed by the user",
              synthetic: true,
            }
            yield* admissionMutex.withLock(userMsg.id)(saveUser(userMsg, [userPart], true))

            const msg: SessionV1.Assistant = {
              id: MessageID.ascending(),
              sessionID: input.sessionID,
              parentID: userMsg.id,
              mode: input.agent,
              agent: input.agent,
              cost: 0,
              path: { cwd: ctx.directory, root: ctx.worktree },
              time: { created: Date.now() },
              role: "assistant",
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              modelID: model.modelID,
              providerID: model.providerID,
            }
            yield* sessions.updateMessage(msg)
            const started = Date.now()
            const part: SessionV1.ToolPart = {
              type: "tool",
              id: PartID.ascending(),
              messageID: msg.id,
              sessionID: input.sessionID,
              tool: ShellID.ToolID,
              callID: ulid(),
              state: {
                status: "running",
                time: { start: started },
                input: { command: input.command },
                // A running command's metadata always carries its output so far, which readers rely on.
                metadata: { ...studentCommand, output: "" },
              },
            }
            yield* sessions.updatePart(part)
            const session = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
            return { msg, part, cwd: ctx.directory, session, started }
          }).pipe(Effect.ensuring(markReady))

          // ⚠ THE COMMAND'S OWN SETTLE DECIDES ITS OUTCOME. It runs as `finish` ends and carries the exit code, which
          // `track` cannot see. `track` opens the record and installs its settle with no gap between, and that settle
          // — the first wins — covers only a defect before the command's own. The command text is never reported.
          return yield* ToolActivity.track(
            {
              session,
              tool: ShellID.ToolID,
              args: {},
              initiator: "user",
              guard: "not_applicable",
              call: { messageID: msg.id, callID: part.callID },
              providerId: msg.providerID,
              modelId: msg.modelID,
              startedAt: started,
            },
            undefined,
            (execution) =>
              Effect.gen(function* () {
                const cfg = yield* config.get()
                const sh = Shell.preferred(cfg.shell)
                const args = Shell.args(sh, input.command, cwd)
                let output = ""
                let aborted = false

                const finish = Effect.uninterruptible(
                  Effect.gen(function* () {
                    if (aborted) {
                      output += "\n\n" + ["<metadata>", "User aborted the command", "</metadata>"].join("\n")
                    }
                    const completed = Date.now()
                    if (!msg.time.completed) {
                      msg.time.completed = completed
                      yield* sessions.updateMessage(msg)
                    }
                    if (part.state.status === "running") {
                      part.state = {
                        status: "completed",
                        time: { ...part.state.time, end: completed },
                        input: part.state.input,
                        title: "",
                        metadata: { ...studentCommand, output },
                        output,
                      }
                      yield* sessions.updatePart(part)
                    }
                  }),
                )

                const exit = yield* restore(
                  Effect.gen(function* () {
                    const shellEnv = yield* plugin.trigger(
                      "shell.env",
                      { cwd, sessionID: input.sessionID, callID: part.callID },
                      { env: {} },
                    )
                    const cmd = ChildProcess.make(sh, args, {
                      cwd,
                      extendEnv: true,
                      env: { ...shellEnv.env, TERM: "dumb" },
                      stdin: "ignore",
                      forceKillAfter: "3 seconds",
                    })
                    const handle = yield* spawner.spawn(cmd)
                    execution?.executedNow()
                    yield* Stream.runForEach(Stream.decodeText(handle.all), (chunk) =>
                      Effect.gen(function* () {
                        output += chunk
                        if (part.state.status === "running") {
                          part.state.metadata = { ...studentCommand, output }
                          yield* sessions.updatePart(part)
                        }
                      }),
                    )
                    return yield* handle.exitCode
                  }).pipe(Effect.scoped, Effect.orDie),
                ).pipe(Effect.exit)

                if (Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause) && !Cause.hasDies(exit.cause)) {
                  aborted = true
                }
                yield* finish
                // A failed spawn and a non-zero exit both report failed; only the former leaves `executed` false.
                if (execution)
                  yield* execution.settle({
                    aborted,
                    error: ToolActivity.endOf(exit, undefined).error,
                    shellFailed: !aborted && (Exit.isFailure(exit) || exit.value !== 0),
                  })

                if (Exit.isFailure(exit) && !aborted && !Cause.hasInterruptsOnly(exit.cause)) {
                  return yield* Effect.failCause(exit.cause)
                }

                return { info: msg, parts: [part] }
              }),
          ).pipe(Effect.provideService(JolliToolActivity.Service, toolActivity))
        }),
      ).pipe(Effect.ensuring(flushOnIdle))
    })

    const getModel = Effect.fn("SessionPrompt.getModel")(function* (
      providerID: ProviderV2.ID,
      modelID: ModelV2.ID,
      sessionID: SessionID,
    ) {
      const exit = yield* provider.getModel(providerID, modelID).pipe(Effect.exit)
      if (Exit.isSuccess(exit)) return exit.value
      const err = Cause.squash(exit.cause)
      if (Provider.ModelNotFoundError.isInstance(err)) {
        const hint = err.suggestions?.length ? ` Did you mean: ${err.suggestions.join(", ")}?` : ""
        yield* events.publish(Session.Event.Error, {
          sessionID,
          error: new NamedError.Unknown({
            message: `Model not found: ${err.providerID}/${err.modelID}.${hint}`,
          }).toObject(),
        })
      }
      return yield* Effect.die(err)
    })

    const currentModel = Effect.fnUntraced(function* (sessionID: SessionID) {
      const current = yield* db
        .select({ model: SessionTable.model })
        .from(SessionTable)
        .where(eq(SessionTable.id, sessionID))
        .get()
        .pipe(Effect.orDie)
      if (current?.model) {
        return {
          providerID: ProviderV2.ID.make(current.model.providerID),
          modelID: ModelV2.ID.make(current.model.id),
          ...(current.model.variant && current.model.variant !== "default" ? { variant: current.model.variant } : {}),
        }
      }
      const match = yield* sessions
        .findMessage(sessionID, (m) => m.info.role === "user" && !!m.info.model)
        .pipe(Effect.orDie)
      if (Option.isSome(match) && match.value.info.role === "user") return match.value.info.model
      return yield* provider.defaultModel().pipe(Effect.orDie)
    })

    const createUserMessage = Effect.fn("SessionPrompt.createUserMessage")(function* (
      input: PromptRequest,
      admission: string,
      pendingCommandEvent?: EventV2.ID,
    ) {
      yield* (yield* trust.get()).check
      yield* cleanupRevert(input.sessionID)
      const agentName = input.agent
      const ag = agentName ? yield* agents.get(agentName) : yield* agents.defaultInfo()
      if (!ag) {
        const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
        const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Agent not found: "${agentName}".${hint}` })
        yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
        throw error
      }

      const model = input.model ?? ag.model ?? (yield* currentModel(input.sessionID))
      const same = ag.model && model.providerID === ag.model.providerID && model.modelID === ag.model.modelID
      const full =
        !input.variant && ag.variant && same
          ? yield* provider
              .getModel(model.providerID, model.modelID)
              .pipe(Effect.catchIf(Provider.ModelNotFoundError.isInstance, () => Effect.succeed(undefined)))
          : undefined
      const variant = input.variant ?? (ag.variant && full?.variants?.[ag.variant] ? ag.variant : undefined)

      const info: SessionV1.User = {
        id: input.messageID ?? MessageID.ascending(),
        role: "user",
        admission,
        sessionID: input.sessionID,
        time: { created: Date.now() },
        tools: input.tools,
        agent: ag.name,
        model: {
          providerID: model.providerID,
          modelID: model.modelID,
          variant,
        },
        system: input.system,
        format: input.format,
        command: input.command,
      }

      const current = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
      const selectionModel =
        (input.persistModelSelection === false || (!input.model && ag.model)) && current.model
          ? {
              providerID: current.model.providerID,
              modelID: current.model.id,
              variant: current.model.variant === "default" ? undefined : current.model.variant,
            }
          : info.model
      const updateSelection =
        current.agent !== info.agent ||
        current.model?.providerID !== selectionModel.providerID ||
        current.model?.id !== selectionModel.modelID ||
        (current.model?.variant === "default" ? undefined : current.model?.variant) !== selectionModel.variant
          ? sessions.setAgentModel({
              sessionID: input.sessionID,
              agent: info.agent,
              model: {
                id: selectionModel.modelID,
                providerID: selectionModel.providerID,
                variant: selectionModel.variant ?? "default",
              },
              time: info.time.created,
            })
          : Effect.void
      if (!input.checkTaskProvider) yield* updateSelection

      yield* Effect.addFinalizer(() => instruction.clear(info.id))

      type Draft<T> = T extends SessionV1.Part ? Omit<T, "id"> & { id?: string } : never
      const assign = (part: Draft<SessionV1.Part>): SessionV1.Part => ({
        ...part,
        id: part.id ? PartID.make(part.id) : PartID.ascending(),
      })

      const resolvePart: (part: PromptInput["parts"][number]) => Effect.Effect<Draft<SessionV1.Part>[]> = Effect.fn(
        "SessionPrompt.resolveUserPart",
      )(function* (part) {
        if (part.type === "file") {
          if (part.source?.type === "resource") {
            const { clientName, uri } = part.source
            yield* Effect.logInfo("mcp resource", { clientName, uri, mime: part.mime })
            const pieces: Draft<SessionV1.Part>[] = [
              {
                messageID: info.id,
                sessionID: input.sessionID,
                type: "text",
                synthetic: true,
                text: `Reading MCP resource: ${part.filename} (${uri})`,
              },
            ]
            // Use the same binding for attachments and the model's own resource reads.
            const exit = yield* mcp
              .readResource(clientName, uri, JolliMcpCall.forSession(current, input.sessionID))
              .pipe(Effect.exit)
            if (Exit.isSuccess(exit)) {
              const content = exit.value
              if (!content) throw new Error(`Resource not found: ${clientName}/${uri}`)
              const items = Array.isArray(content.contents) ? content.contents : [content.contents]
              for (const c of items) {
                if (!c || typeof c !== "object") continue
                if ("text" in c && typeof c.text === "string" && c.text) {
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: c.text,
                  })
                } else if ("blob" in c && typeof c.blob === "string" && c.blob) {
                  const mime = "mimeType" in c && typeof c.mimeType === "string" ? c.mimeType : part.mime
                  const filename = "uri" in c && typeof c.uri === "string" ? c.uri : part.filename
                  const size = mcpResourceBase64Size(c.blob)
                  if (!SUPPORTED_MCP_RESOURCE_ATTACHMENT_MIMES.has(mime)) {
                    pieces.push({
                      messageID: info.id,
                      sessionID: input.sessionID,
                      type: "text",
                      synthetic: true,
                      text: `[Binary MCP resource omitted: ${filename ?? uri} (${mime}, ${formatMcpResourceBytes(size)}) is not a supported attachment type]`,
                    })
                    continue
                  }
                  if (size > MAX_MCP_RESOURCE_BLOB_BYTES) {
                    pieces.push({
                      messageID: info.id,
                      sessionID: input.sessionID,
                      type: "text",
                      synthetic: true,
                      text: `[Binary MCP resource omitted: ${filename ?? uri} (${mime}, ${formatMcpResourceBytes(size)}) exceeds ${formatMcpResourceBytes(MAX_MCP_RESOURCE_BLOB_BYTES)}]`,
                    })
                    continue
                  }
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `[Binary MCP resource attached: ${filename ?? uri} (${mime})]`,
                  })
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "file",
                    mime,
                    filename,
                    url: `data:${mime};base64,${c.blob}`,
                  })
                }
              }
            } else {
              const error = Cause.squash(exit.cause)
              yield* Effect.logError("failed to read MCP resource", { error, clientName, uri })
              const message = error instanceof Error ? error.message : String(error)
              pieces.push({
                messageID: info.id,
                sessionID: input.sessionID,
                type: "text",
                synthetic: true,
                text: `Failed to read MCP resource ${part.filename}: ${message}`,
              })
            }
            return pieces
          }
          const url = new URL(part.url)
          switch (url.protocol) {
            case "data:":
              if (part.mime === "text/plain") {
                return [
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify({ filePath: part.filename })}`,
                  },
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: decodeDataUrl(part.url),
                  },
                  { ...part, messageID: info.id, sessionID: input.sessionID },
                ]
              }
              break
            case "file:": {
              yield* Effect.logInfo("file", { mime: part.mime })
              const filepath = fileURLToPath(part.url)
              const mime = (yield* fsys.isDir(filepath)) ? "application/x-directory" : part.mime

              const { read } = yield* registry.named()
              const execRead = (args: Parameters<typeof read.execute>[0], extra?: Tool.Context["extra"]) => {
                const controller = new AbortController()
                return read
                  .execute(args, {
                    sessionID: input.sessionID,
                    abort: controller.signal,
                    agent: input.agent!,
                    messageID: info.id,
                    extra: {
                      bypassCwdCheck: true,
                      accepts: ((opened) =>
                        input.mayAttach?.(part.url, opened) ?? Effect.succeed(true)) satisfies ReadAccepts,
                      ...extra,
                    },
                    messages: [],
                    metadata: () => Effect.void,
                    ask: () => Effect.void,
                  })
                  .pipe(Effect.onInterrupt(() => Effect.sync(() => controller.abort())))
              }

              if (mime === "text/plain") {
                let offset: number | undefined
                let limit: number | undefined
                const range = { start: url.searchParams.get("start"), end: url.searchParams.get("end") }
                if (range.start != null) {
                  const filePathURI = part.url.split("?")[0]
                  let start = parseInt(range.start)
                  let end = range.end ? parseInt(range.end) : undefined
                  if (start === end) {
                    const symbols = yield* lsp.documentSymbol(filePathURI).pipe(Effect.catch(() => Effect.succeed([])))
                    for (const symbol of symbols) {
                      let r: LSP.Range | undefined
                      if ("range" in symbol) r = symbol.range
                      else if ("location" in symbol) r = symbol.location.range
                      if (r?.start?.line && r?.start?.line === start) {
                        start = r.start.line
                        end = r?.end?.line ?? start
                        break
                      }
                    }
                  }
                  offset = Math.max(start, 1)
                  if (end) limit = end - (offset - 1)
                }
                const args = { filePath: filepath, offset, limit }
                const pieces: Draft<SessionV1.Part>[] = [
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify(args)}`,
                  },
                ]
                const exit = yield* provider.getModel(info.model.providerID, info.model.modelID).pipe(
                  Effect.flatMap((mdl) => execRead(args, { model: mdl })),
                  Effect.exit,
                )
                if (Exit.isSuccess(exit)) {
                  const result = exit.value
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: result.output,
                  })
                  if (result.attachments?.length) {
                    pieces.push(
                      ...result.attachments.map((a) => ({
                        ...a,
                        synthetic: true,
                        filename: a.filename ?? part.filename,
                        messageID: info.id,
                        sessionID: input.sessionID,
                      })),
                    )
                  } else {
                    pieces.push({ ...part, mime, messageID: info.id, sessionID: input.sessionID })
                  }
                } else {
                  const error = Cause.squash(exit.cause)
                  yield* Effect.logError("failed to read file", { error, filepath })
                  const message = error instanceof Error ? error.message : String(error)
                  yield* events.publish(Session.Event.Error, {
                    sessionID: input.sessionID,
                    error: new NamedError.Unknown({ message }).toObject(),
                  })
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Read tool failed to read ${filepath} with the following error: ${message}`,
                  })
                }
                return pieces
              }

              if (mime === "application/x-directory") {
                const args = { filePath: filepath }
                const exit = yield* execRead(args).pipe(Effect.exit)
                if (Exit.isFailure(exit)) {
                  const error = Cause.squash(exit.cause)
                  yield* Effect.logError("failed to read directory", { error, filepath })
                  const message = error instanceof Error ? error.message : String(error)
                  yield* events.publish(Session.Event.Error, {
                    sessionID: input.sessionID,
                    error: new NamedError.Unknown({ message }).toObject(),
                  })
                  return [
                    {
                      messageID: info.id,
                      sessionID: input.sessionID,
                      type: "text",
                      synthetic: true,
                      text: `Read tool failed to read ${filepath} with the following error: ${message}`,
                    },
                  ]
                }
                return [
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify(args)}`,
                  },
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: exit.value.output,
                  },
                  { ...part, mime, messageID: info.id, sessionID: input.sessionID },
                ]
              }

              return [
                {
                  messageID: info.id,
                  sessionID: input.sessionID,
                  type: "text",
                  synthetic: true,
                  text: `Called the Read tool with the following input: {"filePath":"${filepath}"}`,
                },
                {
                  id: part.id,
                  messageID: info.id,
                  sessionID: input.sessionID,
                  type: "file",
                  url:
                    `data:${mime};base64,` +
                    Buffer.from(yield* fsys.readFile(filepath).pipe(Effect.catch(Effect.die))).toString("base64"),
                  mime,
                  filename: part.filename!,
                  source: part.source,
                },
              ]
            }
          }
        }

        if (part.type === "agent") {
          const perm = Permission.evaluate("task", part.name, ag.permission)
          const hint = perm.action === "deny" ? " . Invoked by user; guaranteed to exist." : ""
          return [
            { ...part, messageID: info.id, sessionID: input.sessionID },
            {
              messageID: info.id,
              sessionID: input.sessionID,
              type: "text",
              synthetic: true,
              text:
                " Use the above message and context to generate a prompt and call the task tool with subagent: " +
                part.name +
                hint,
            },
          ]
        }

        if (part.type === "text") {
          // Which of the text the student typed is decided here, never by whoever sent the prompt; see
          // `JolliInput`.
          const ranges =
            typeof input.typed === "object" && input.typed.text === part.text ? input.typed.ranges : undefined
          const stamp =
            input.typed === "agent" ? undefined : { length: part.text.length, ...(ranges ? { ranges } : {}) }
          return [
            {
              ...part,
              messageID: info.id,
              sessionID: input.sessionID,
              metadata: JolliInput.stamped(part.metadata, stamp),
            },
          ]
        }

        return [{ ...part, messageID: info.id, sessionID: input.sessionID }]
      })

      const resolvedParts = yield* Effect.forEach(
        input.parts,
        Effect.fnUntraced(function* (part) {
          const pieces = yield* resolvePart(part)
          // The read tool looks at the file that it opened. This is for a directory, which it cannot open like that.
          if (part.type === "file" && input.mayAttach && !(yield* input.mayAttach(part.url))) return []
          return pieces
        }),
        { concurrency: "unbounded" },
      ).pipe(Effect.map((x) => x.flat().map(assign)))

      yield* plugin.trigger(
        "chat.message",
        {
          sessionID: input.sessionID,
          agent: input.agent,
          model: input.model,
          messageID: input.messageID,
          variant: input.variant,
        },
        { message: info, parts: resolvedParts },
      )
      if (input.checkTaskProvider) {
        yield* input.checkTaskProvider(info.model.providerID)
        yield* updateSelection
      }

      const parts = yield* Effect.forEach(resolvedParts, (part) =>
        part.type === "file" && part.mime.startsWith("image/")
          ? image.normalize(part).pipe(
              Effect.catchIf(
                (error) => error instanceof Image.ResizerUnavailableError,
                () => Effect.succeed(part),
              ),
            )
          : Effect.succeed(part),
      )

      const parsed = decodeMessageInfo(info, { errors: "all", propertyOrder: "original" })
      if (Exit.isFailure(parsed)) {
        yield* Effect.logError("invalid user message before save", {
          sessionID: input.sessionID,
          messageID: info.id,
          agent: info.agent,
          model: info.model,
          cause: Cause.pretty(parsed.cause),
        })
      }
      for (const [index, part] of parts.entries()) {
        const p = decodeMessagePart(part, { errors: "all", propertyOrder: "original" })
        if (Exit.isSuccess(p)) continue
        yield* Effect.logError("invalid user part before save", {
          sessionID: input.sessionID,
          messageID: info.id,
          partID: part.id,
          partType: part.type,
          index,
          cause: Cause.pretty(p.cause),
          part,
        })
      }

      return yield* saveUser(info, parts, input.typed !== "agent", pendingCommandEvent)
    }, Effect.scoped)

    const prompt: (
      input: PromptRequest,
    ) => Effect.Effect<SessionV1.WithParts, Image.Error | Session.MessageConflictError> = Effect.fn(
      "SessionPrompt.prompt",
    )(function* (input: PromptRequest) {
      const session = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
      const admission = admissionHash(input)
      const messageID = input.messageID ?? MessageID.ascending()
      const message = yield* admissionMutex.withLock(messageID)(
        Effect.gen(function* () {
          const previous = yield* existingAdmission(input.sessionID, messageID, "prompt", admission, !input.noReply)
          return previous?.message ?? (yield* createUserMessage({ ...input, messageID }, admission))
        }),
      )
      yield* sessions.touch(input.sessionID)

      const permissions: PermissionV1.Rule[] = []
      for (const [t, enabled] of Object.entries(input.tools ?? {})) {
        permissions.push({ permission: t, action: enabled ? "allow" : "deny", pattern: "*" })
      }
      if (permissions.length > 0) {
        session.permission = permissions
        yield* sessions.setPermission({ sessionID: session.id, permission: permissions })
      }

      if (input.noReply === true) return message
      return yield* loop({ sessionID: input.sessionID })
    })

    const lastAssistant = Effect.fnUntraced(function* (sessionID: SessionID) {
      const match = yield* sessions.findMessage(sessionID, (m) => m.info.role !== "user").pipe(Effect.orDie)
      if (Option.isSome(match)) return match.value
      const msgs = yield* sessions.messages({ sessionID, limit: 1 }).pipe(Effect.orDie)
      if (msgs.length > 0) return msgs[0]
      throw new Error("Impossible")
    })

    const runLoop: (sessionID: SessionID) => Effect.Effect<SessionV1.WithParts> = Effect.fn("SessionPrompt.run")(
      function* (sessionID: SessionID) {
        const ctx = yield* InstanceState.context
        let structured: unknown
        let step = 0
        let providerStepIndex = 0
        const session = yield* sessions.get(sessionID).pipe(Effect.orDie)
        const clientAttemptID = randomUUID()
        // As the run ends, the session goes idle: what it captured is sent now rather than on the next timer.
        const attempt = yield* Effect.acquireRelease(
          Effect.sync(() => codingAttemptTracker(sessionID)),
          (tracker) => Effect.sync(() => tracker.clear()).pipe(Effect.andThen(flushOnIdle)),
        )
        const courseBinding = courseBindingOf(session)
        // Reads the org's reporting settings beside the run, never in its way. A binding that does not parse names
        // no org to report to, so it reports nothing, as `ToolActivity.open` records nothing for it.
        const reportedCourse = parseCourseBinding(courseBinding)
        if (reportedCourse) yield* toolActivity.sessionStarted(reportedCourse.org)
        // A course server that failed since the last message gets its chance to come back before the
        // tool list is read; see `CourseServer`.
        if (courseBinding) yield* CourseServer.ensure(scope).pipe(Effect.provideService(MCP.Service, mcp))
        // What a step the Jolli gateway admits does about the title; see the first step below.
        let askTitle: Effect.Effect<void> = Effect.void

        while (true) {
          yield* status.set(sessionID, { type: "busy" })
          yield* Effect.logInfo("loop", { "session.id": sessionID, step })

          let msgs = yield* MessageV2.filterCompactedEffect(sessionID).pipe(
            Effect.provideService(Database.Service, database),
          )

          const { user: lastUser, assistant: lastAssistant, finished: lastFinished, tasks } = MessageV2.latest(msgs)

          if (!lastUser) throw new Error("No user message found in stream. This should never happen.")

          const lastAssistantMsg = msgs.findLast(
            (msg) => msg.info.role === "assistant" && msg.info.id === lastAssistant?.id,
          )
          // Some providers return "stop" even when the assistant message contains
          // tool calls. Keep the loop running so tool results can be sent back to
          // the model, but ignore cleanup-marked interrupted orphans.
          const hasToolCalls =
            lastAssistantMsg?.parts.some(
              (part) => part.type === "tool" && !part.metadata?.providerExecuted && !isOrphanedInterruptedTool(part),
            ) ?? false

          if (
            lastAssistant?.finish &&
            !["tool-calls", "unknown"].includes(lastAssistant.finish) &&
            !hasToolCalls &&
            lastAssistant.parentID === lastUser.id
          ) {
            const orphan = lastAssistantMsg?.parts.find(
              (part): part is SessionV1.ToolPart => part.type === "tool" && isOrphanedInterruptedTool(part),
            )
            if (orphan) {
              yield* Effect.logWarning("loop exit with orphaned interrupted tool", {
                "session.id": sessionID,
                messageID: lastAssistant.id,
                tool: orphan.tool,
                callID: orphan.callID,
              })
            }
            yield* Effect.logInfo("exiting loop", { "session.id": sessionID })
            break
          }

          step++
          if (step === 1) {
            const ask = title({
              session,
              modelID: lastUser.model.modelID,
              providerID: lastUser.model.providerID,
              history: msgs,
              courseBinding,
            }).pipe(Effect.ignore, Effect.forkIn(scope), Effect.asVoid)
            /**
             * ⚠ A JOLLI TITLE WAITS FOR THE GATEWAY TO ADMIT A STEP OF THIS SESSION. The gateway creates
             * the session as it admits its first step and refuses a student's title for one it does not
             * hold yet, so the title is asked for once, as the first admitted step's response begins. A
             * run no step of which is admitted asks for none: the gateway would refuse it. Any other
             * provider is asked at once. Either way the title runs beside the turn, never in its way, and
             * from the history as this first step read it.
             */
            if (isJolliProviderId(lastUser.model.providerID)) askTitle = yield* Effect.cached(ask)
            else yield* ask
          }

          const model = yield* getModel(lastUser.model.providerID, lastUser.model.modelID, sessionID)
          const task = tasks.pop()

          if (task?.type === "subtask") {
            yield* handleSubtask({ task, model, lastUser, sessionID, session, msgs })
            continue
          }

          if (task?.type === "compaction") {
            const result = yield* compaction.process({
              messages: msgs,
              parentID: lastUser.id,
              sessionID,
              auto: task.auto,
              overflow: task.overflow,
            })
            if (result === "stop") break
            continue
          }

          if (
            lastFinished &&
            lastFinished.summary !== true &&
            (yield* compaction.isOverflow({ tokens: lastFinished.tokens, model }))
          ) {
            yield* compaction.create({ sessionID, agent: lastUser.agent, model: lastUser.model, auto: true })
            continue
          }

          const agent = yield* agents.get(lastUser.agent)
          if (!agent) {
            const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
            const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
            const error = new NamedError.Unknown({ message: `Agent not found: "${lastUser.agent}".${hint}` })
            yield* events.publish(Session.Event.Error, { sessionID, error: error.toObject() })
            throw error
          }
          const maxSteps = agent.steps ?? Infinity
          const isLastStep = step >= maxSteps
          msgs = yield* SessionReminders.apply({ messages: msgs, agent, session }).pipe(
            Effect.provideService(RuntimeFlags.Service, flags),
            Effect.provideService(FSUtil.Service, fsys),
            Effect.provideService(Session.Service, sessions),
          )

          const msg: SessionV1.Assistant = {
            id: MessageID.ascending(),
            parentID: lastUser.id,
            role: "assistant",
            mode: agent.name,
            agent: agent.name,
            variant: lastUser.model.variant,
            path: { cwd: ctx.directory, root: ctx.worktree },
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            modelID: model.id,
            providerID: model.providerID,
            time: { created: Date.now() },
            sessionID,
          }
          yield* sessions.updateMessage(msg)

          const finalizeInterruptedAssistant = Effect.gen(function* () {
            if (msg.time.completed) return
            msg.error ??= MessageV2.fromError(new DOMException("Aborted", "AbortError"), {
              providerID: msg.providerID,
              aborted: true,
            })
            msg.time.completed = Date.now()
            yield* sessions.updateMessage(msg)
          })

          const handle = yield* processor
            .create({
              assistantMessage: msg,
              sessionID,
              model,
            })
            .pipe(Effect.onInterrupt(() => finalizeInterruptedAssistant))

          const outcome: "break" | "continue" = yield* Effect.gen(function* () {
            const lastUserMsg = msgs.findLast((m) => m.info.role === "user")
            const bypassAgentCheck = lastUserMsg?.parts.some((p) => p.type === "agent") ?? false
            const promptOps = yield* ops()

            if (step === 1)
              yield* summary.summarize({ sessionID, messageID: lastUser.id }).pipe(Effect.ignore, Effect.forkIn(scope))

            yield* plugin.trigger("experimental.chat.messages.transform", {}, { messages: msgs })

            const [skills, instructions, mcpInstructions] = yield* Effect.all([
              sys.skills(agent, session, step === 1, model.providerID),
              instruction.system().pipe(Effect.orDie),
              sys.mcp(agent, session.permission),
            ])
            const format = lastUser.format ?? { type: "text" as const }
            const prepareForModel = (target: Provider.Model) =>
              Effect.gen(function* () {
                const [resolved, env, modelMsgs] = yield* Effect.all([
                  SessionTools.resolve({
                    agent,
                    session,
                    model: target,
                    processor: handle,
                    bypassAgentCheck,
                    messages: msgs,
                    promptOps,
                  }).pipe(
                    Effect.provideService(JolliSession.Service, jolli),
                    Effect.provideService(JolliEgressRuleStore.Service, egressRules),
                    Effect.provideService(JolliToolActivity.Service, toolActivity),
                    // The catalogs a skill or subagent call's activity `ref` is checked against.
                    Effect.provideService(Agent.Service, agents),
                    Effect.provideService(Skill.Service, skillCatalog),
                    Effect.provideService(Session.Service, sessions),
                    Effect.provideService(Plugin.Service, plugin),
                    Effect.provideService(Permission.Service, permission),
                    Effect.provideService(ToolRegistry.Service, registry),
                    Effect.provideService(MCP.Service, mcp),
                    Effect.provideService(Truncate.Service, truncate),
                    Effect.provideService(RuntimeFlags.Service, flags),
                  ),
                  sys.environment(target),
                  MessageV2.toModelMessagesEffect(msgs, target),
                ])
                if (format.type === "json_schema") {
                  resolved.tools["StructuredOutput"] = resolved.tracked(
                    "StructuredOutput",
                    createStructuredOutputTool({
                      schema: format.schema,
                      onSuccess(output) {
                        structured = output
                      },
                    }),
                  )
                }
                const system = [
                  ...env,
                  ...instructions,
                  ...(mcpInstructions ? [mcpInstructions] : []),
                  ...(skills ? [skills] : []),
                ]
                if (format.type === "json_schema") system.push(STRUCTURED_OUTPUT_SYSTEM_PROMPT)
                const user: SessionV1.User =
                  target.providerID === lastUser.model.providerID && target.id === lastUser.model.modelID
                    ? lastUser
                    : { ...lastUser, model: { providerID: target.providerID, modelID: target.id } }
                return {
                  user,
                  system,
                  messages: [
                    ...modelMsgs,
                    ...(isLastStep ? [{ role: "assistant" as const, content: MAX_STEPS_PROMPT }] : []),
                  ],
                  tools: resolved.tools,
                  mcpToolServers: resolved.mcpToolServers,
                  onEgressAdmitted: resolved.onEgressAdmitted,
                }
              })
            const prepared = yield* prepareForModel(model)
            // The gateway binds a step's data rule grant to its session, or a subagent's to its parent's.
            const orgSession = reportedCourse && {
              session: session.parentID ?? sessionID,
              space: reportedCourse.courseId,
              agent: reportedCourse.assistantId,
            }
            const egress =
              isJolliProviderId(model.providerID) && EgressGuard.ready
                ? yield* egressRules.prepare(bindingOrg(session), orgSession)
                : undefined
            const carried = isJolliProviderId(model.providerID)
              ? revertRequestOf(yield* sessions.get(sessionID).pipe(Effect.orDie))
              : undefined
            if (isJolliProviderId(model.providerID)) {
              attempt.record(
                codingAttemptCancellation(jolli, bindingOrg(session), sessionID, lastUser.id, clientAttemptID),
              )
            }
            const result = yield* handle.process({
              ...prepared,
              agent,
              permission: session.permission,
              sessionID,
              parentSessionID: session.parentID,
              turnID: lastUser.id,
              clientAttemptID,
              stepIndex: providerStepIndex,
              courseID: courseBinding?.courseId,
              courseAssistantID: courseBinding?.assistantId,
              // The org whose table the guard judges this session's calls by, as its tools are judged.
              egressGuard: egress && EgressGuard.declaration(egress.rules, egress.heldOrg),
              readEgressMode: egress?.readMode,
              egressOrg: { session: orgSession, readOrg: egress?.readOrg },
              continuesTurn: continuesTurn(msgs, lastUser.id),
              toolResults: LLMRequestPrep.latestToolCalls(msgs),
              skillMessageIds: SessionCompaction.courseSkillReferences(msgs).map((reference) => reference.messageId),
              model,
              toolChoice: format.type === "json_schema" ? "required" : undefined,
              revert: carried,
              onModelSwitchPrepare: prepareForModel,
              // The gateway now holds this session, so its held tool activity may be sent. A subagent's session
              // is its own: it is known only once a step of its own run is admitted.
              onJolliAdmitted: () => askTitle.pipe(Effect.andThen(toolActivity.gatewayKnown(sessionID))),
              onJolliRevertResponse: carried
                ? (headers) => {
                    const revisions = acknowledgedRevertRevisions(carried, headers)
                    if (revisions.size === 0) return Effect.void
                    return sessions.setMetadata({
                      sessionID,
                      metadata: (metadata) => withoutAcknowledgedReverts({ id: sessionID, metadata }, revisions),
                    })
                  }
                : undefined,
            })
            providerStepIndex++

            if (structured !== undefined) {
              handle.message.structured = structured
              handle.message.finish = handle.message.finish ?? "stop"
              yield* sessions.updateMessage(handle.message)
              return "break" as const
            }

            const finished = handle.message.finish && !["tool-calls", "unknown"].includes(handle.message.finish)
            if (finished && !handle.message.error) {
              // Surface any content-filter finish (e.g. Anthropic stop_reason:
              // refusal) as an error. These turns may have produced no visible
              // output at all — previously the session went idle silently — or
              // partial text that was cut off by the provider's filter.
              if (handle.message.finish === "content-filter") {
                handle.message.error = new SessionV1.ContentFilterError({
                  message: "The response was blocked by the provider's content filter",
                }).toObject()
                yield* sessions.updateMessage(handle.message)
                yield* events.publish(Session.Event.Error, { sessionID, error: handle.message.error })
                return "break" as const
              }
              if (format.type === "json_schema") {
                handle.message.error = new SessionV1.StructuredOutputError({
                  message: "Model did not produce structured output",
                  retries: 0,
                }).toObject()
                yield* sessions.updateMessage(handle.message)
                return "break" as const
              }
            }

            if (result === "stop") return "break" as const
            if (result === "compact") {
              yield* compaction.create({
                sessionID,
                agent: lastUser.agent,
                model: {
                  providerID: handle.message.providerID,
                  modelID: handle.message.modelID,
                },
                auto: true,
                overflow: !handle.message.finish,
              })
            }
            return "continue" as const
          }).pipe(
            Effect.ensuring(instruction.clear(handle.message.id)),
            Effect.onInterrupt(() => finalizeInterruptedAssistant),
          )
          if (outcome === "break") break
          continue
        }

        yield* compaction.prune({ sessionID }).pipe(Effect.ignore, Effect.forkIn(scope))
        const answered = yield* lastAssistant(sessionID)
        // Not for a subagent: the student reads the parent's answer.
        if (courseBinding && !session.parentID && answered.info.role === "assistant") {
          yield* CourseSources.attribute({
            sessionID,
            userMessageID: answered.info.parentID,
            courseBinding,
            // Only where the course shows citations, as the student's catalogue states it.
            citationsShown: JolliCourseGuardrails.ofBinding(courseBinding).pipe(
              Effect.map((guardrails) => guardrails?.showCitations === true),
              Effect.provideService(JolliSession.Service, jolli),
            ),
          }).pipe(
            Effect.timeout("60 seconds"),
            Effect.catchCause((cause) =>
              Effect.logWarning("jolli course answer sources failed", {
                "session.id": sessionID,
                cause: String(cause),
              }),
            ),
            Effect.provideService(Session.Service, sessions),
            Effect.provideService(JolliSession.Service, jolli),
            Effect.provideService(LLM.Service, llm),
            Effect.provideService(Provider.Service, provider),
            Effect.forkIn(scope),
          )
        }
        return answered
      },
      Effect.scoped,
    )

    const loop: (input: LoopInput) => Effect.Effect<SessionV1.WithParts> = Effect.fn("SessionPrompt.loop")(function* (
      input: LoopInput,
    ) {
      return yield* state.ensureRunning(
        input.sessionID,
        lastAssistant(input.sessionID),
        runLoop(input.sessionID).pipe(
          Effect.ensuring(
            Effect.sync(() =>
              [...subtaskInput]
                .filter(([, entry]) => entry.sessionID === input.sessionID)
                .forEach(([id]) => subtaskInput.delete(id)),
            ),
          ),
        ),
      )
    })

    const shell: (
      input: ShellInput,
    ) => Effect.Effect<SessionV1.WithParts, Session.BusyError | Session.MessageConflictError> = Effect.fn(
      "SessionPrompt.shell",
    )(function* (input: ShellInput) {
      const ready = yield* Latch.make()
      return yield* state.startShell(input.sessionID, lastAssistant(input.sessionID), shellImpl(input, ready), ready)
    })

    const createCommandMessage = Effect.fnUntraced(function* (
      input: CommandInput & { messageID: MessageID },
      admission: string,
      eventID: EventV2.ID,
    ) {
      yield* Effect.logInfo("command", {
        "session.id": input.sessionID,
        command: input.command,
        agent: input.agent,
      })
      const cmd = yield* commands.get(input.command)
      if (!cmd) {
        const available = (yield* commands.list()).map((c) => c.name)
        const hint = available.length ? ` Available commands: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Command not found: "${input.command}".${hint}` })
        yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
        throw error
      }
      const agentName = cmd.agent ?? input.agent

      const templateCommand = yield* Effect.promise(async () => cmd.template)
      const substituted = CommandTemplate.substitute(templateCommand, input.arguments)
      const shellCommands = CommandTemplate.shellCommands(substituted)
      const managed = Flag.JOLLICODE_MANAGED_CLI
      if (managed && shellCommands.length > 0) {
        const error = new NamedError.Unknown({
          message: "Managed CLI does not run shell commands embedded in command templates.",
        })
        yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
        throw error
      }
      const untrusted = !managed && (yield* commands.untrusted(input.command))
      if (untrusted && shellCommands.length > 0) {
        const error = new NamedError.Unknown({
          message: `"/${input.command}" comes from this project and runs shell commands that you have not trusted, so it was not started. To review them, run "${Brand.bin} trust" in the project.`,
        })
        yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
        throw error
      }
      const foreign = yield* commands.foreign(input.command)
      if (foreign && shellCommands.length > 0) {
        const error = new NamedError.Unknown({
          message: `"/${input.command}" comes from ${foreign} and contains shell commands. ${Brand.name} does not run those, so it was not started.`,
        })
        yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
        throw error
      }
      const ran =
        shellCommands.length > 0
          ? yield* Effect.gen(function* () {
              const cfg = yield* config.get()
              const sh = Shell.preferred(cfg.shell)
              return yield* Effect.promise(() =>
                Promise.all(
                  shellCommands.map(async (shell) => ({
                    ...shell,
                    output: (await Process.text([shell.command], { shell: sh, nothrow: true })).text,
                  })),
                ),
              )
            })
          : []
      const expand = (source: TypedText.Info) => TypedText.trim(CommandTemplate.withShellOutput(source, ran))
      const expanded = expand(substituted)
      const template = expanded.text
      // With the whole command taken as typed, the ranges leave out just what the shell commands printed. Of a text
      // that somebody else wrote only what the user typed is their own.
      const own = references(template, foreign ? expanded.ranges : expand(TypedText.typed(substituted.text)).ranges)

      const taskModel = yield* Effect.gen(function* () {
        if (cmd.model) return Provider.parseModel(cmd.model)
        if (cmd.agent) {
          const cmdAgent = yield* agents.get(cmd.agent)
          if (cmdAgent?.model) return cmdAgent.model
        }
        if (input.model) return Provider.parseModel(input.model)
        return yield* currentModel(input.sessionID)
      })

      yield* getModel(taskModel.providerID, taskModel.modelID, input.sessionID)

      const agent = agentName ? yield* agents.get(agentName) : yield* agents.defaultInfo()
      if (!agent) {
        const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
        const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Agent not found: "${agentName}".${hint}` })
        yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
        throw error
      }

      const session = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
      const rules = Permission.merge(yield* agents.rules(agent), session.permission ?? [])
      const { parts: templateParts, mayAttach } = yield* resolveCommandParts(
        input.command,
        template,
        { chosen: references(template, expanded.ranges), rules },
        { chosen: own, rules },
      )
      const inputFiles = new Set(
        input.parts?.filter((part) => new URL(part.url).protocol === "file:").map((part) => fileURLToPath(part.url)),
      )
      const uniqueTemplateParts = templateParts.filter(
        (part) => part.type !== "file" || !inputFiles.has(fileURLToPath(part.url)),
      )
      const isSubtask = (agent.mode === "subagent" && cmd.subtask !== false) || cmd.subtask === true
      const subtaskID = PartID.ascending()
      const parts = isSubtask
        ? [
            {
              id: subtaskID,
              type: "subtask" as const,
              agent: agent.name,
              description: cmd.description ?? "",
              command: input.command,
              model: { providerID: taskModel.providerID, modelID: taskModel.modelID },
              prompt: templateParts.find((y) => y.type === "text")?.text ?? "",
            },
          ]
        : [...uniqueTemplateParts, ...(input.parts ?? [])]

      const userAgent = isSubtask ? (input.agent ?? (yield* agents.defaultInfo()).name) : agent.name
      const userModel = isSubtask
        ? input.model
          ? Provider.parseModel(input.model)
          : yield* currentModel(input.sessionID)
        : taskModel

      yield* plugin.trigger(
        "command.execute.before",
        { command: input.command, sessionID: input.sessionID, arguments: input.arguments },
        { parts },
      )

      // Which of the command's text the student typed, for the Jolli gateway's personal-data check: the
      // ranges its arguments landed in — in the message, or in the prompt a subtask's child runs.
      if (isSubtask)
        subtaskInput.set(subtaskID, { sessionID: input.sessionID, text: template, ranges: expanded.ranges, own })
      yield* createUserMessage(
        {
          sessionID: input.sessionID,
          messageID: input.messageID,
          model: userModel,
          agent: userAgent,
          parts,
          variant: input.variant,
          command: input.command,
          persistModelSelection: !cmd.model && !(cmd.agent && agent.model),
          mayAttach,
          typed: { text: template, ranges: expanded.ranges },
        },
        admission,
        eventID,
      ).pipe(
        Effect.onExit((exit) =>
          Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
            ? Effect.sync(() => subtaskInput.delete(subtaskID))
            : Effect.void,
        ),
      )
      return subtaskID
    })

    const command = Effect.fn("SessionPrompt.command")(function* (input: CommandInput) {
      const messageID = input.messageID ?? MessageID.ascending()
      const admission = admissionHash(input)
      const { subtaskID, eventID } = yield* admissionMutex.withLock(messageID)(
        Effect.gen(function* () {
          const previous = yield* existingAdmission(input.sessionID, messageID, "command", admission)
          if (previous) return { subtaskID: undefined, eventID: previous.eventID }
          const eventID = EventV2.ID.create()
          const subtaskID = yield* createCommandMessage({ ...input, messageID }, admission, eventID)
          return { subtaskID, eventID }
        }),
      )
      yield* sessions.touch(input.sessionID)
      const result = yield* loop({ sessionID: input.sessionID }).pipe(
        // Kept when only this caller went away: the subtask still runs on the session's runner and takes it.
        Effect.onExit((exit) =>
          subtaskID === undefined || (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
            ? Effect.void
            : Effect.sync(() => subtaskInput.delete(subtaskID)),
        ),
      )
      if (eventID) {
        // Both the claim and the notification belong to this admission, even if undo reuses the message ID.
        yield* events.batch(
          Effect.gen(function* () {
            const claimed = yield* db
              .update(MessageTable)
              .set({ pending_command_event: null })
              .where(
                and(
                  eq(MessageTable.session_id, input.sessionID),
                  eq(MessageTable.id, messageID),
                  eq(MessageTable.pending_command_event, eventID),
                ),
              )
              .returning({ data: MessageTable.data })
              .get()
              .pipe(Effect.orDie)
            if (!claimed || !("admission" in claimed.data) || claimed.data.admission !== admission) return
            yield* events.publish(
              Command.Event.Executed,
              {
                name: input.command,
                sessionID: input.sessionID,
                arguments: input.arguments,
                messageID: result.info.id,
              },
              { id: eventID },
            )
          }),
        )
      }
      return result
    })

    return Service.of({
      cancel,
      prompt,
      loop,
      shell,
      command,
      resolvePromptParts,
    })
  }),
)

const ModelRef = Schema.Struct({
  providerID: ProviderV2.ID,
  modelID: ModelV2.ID,
})

export const PromptInput = Schema.Struct({
  sessionID: SessionID,
  messageID: Schema.optional(MessageID),
  model: Schema.optional(ModelRef),
  agent: Schema.optional(Schema.String),
  noReply: Schema.optional(Schema.Boolean),
  tools: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)).annotate({
    description:
      "@deprecated tools and permissions have been merged, you can set permissions on the session itself now",
  }),
  format: Schema.optional(SessionV1.Format),
  system: Schema.optional(Schema.String),
  variant: Schema.optional(Schema.String),
  parts: Schema.Array(
    Schema.Union([
      SessionV1.TextPartInput,
      SessionV1.FilePartInput,
      SessionV1.AgentPartInput,
      SessionV1.SubtaskPartInput,
    ]).annotate({ discriminator: "type" }),
  ),
})
export type PromptInput = Schema.Schema.Type<typeof PromptInput>
/**
 * A prompt plus the slash command that produced it. `command` attributes Jolli gateway usage, so it
 * stays off the public PromptInput: only `command` and command subtasks set it.
 *
 * `typed` says which of the prompt's text the student typed, for the Jolli gateway's personal-data check,
 * and stays off PromptInput for the same reason: a client could say anything. Every caller says it, so
 * nothing is the student's by default. `"student"`: every text part is theirs — what a person sent. `"agent"`:
 * none is, because the agent or this program wrote the prompt. Otherwise the part whose text is `text` is
 * the student's only in `ranges`, where a command's arguments landed — or wholly, without them — and any
 * other text part wholly.
 */
export type PromptRequest = PromptInput & {
  readonly command?: string
  readonly persistModelSelection?: boolean
  /** Recheck a delegated model after hooks select the provider the child will actually call. */
  readonly checkTaskProvider?: (providerID: string) => Effect.Effect<void>
  /** Whether a file among the parts may be attached. Without it every one may. */
  readonly mayAttach?: (url: string, opened?: FileSystem.File.Info) => Effect.Effect<boolean>
  readonly typed:
    | "student"
    | "agent"
    | { readonly text: string; readonly ranges?: ReadonlyArray<TypedText.Range> | undefined }
}

export class LoopInput extends Schema.Class<LoopInput>("SessionPrompt.LoopInput")({
  sessionID: SessionID,
}) {}

export const ShellInput = Schema.Struct({
  sessionID: SessionID,
  messageID: Schema.optional(MessageID),
  agent: Schema.String,
  model: Schema.optional(ModelRef),
  command: Schema.String,
})
export type ShellInput = Schema.Schema.Type<typeof ShellInput>

export const CommandInput = Schema.Struct({
  messageID: Schema.optional(MessageID),
  sessionID: SessionID,
  agent: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  arguments: Schema.String,
  command: Schema.String,
  variant: Schema.optional(Schema.String),
  // Inlined (no identifier annotation) to keep the original SDK output — the
  // PromptInput call site below references FilePartInput by ref via the
  // Schema export in message-v2.ts.
  parts: Schema.optional(
    Schema.Array(
      Schema.Union([
        Schema.Struct({
          id: Schema.optional(PartID),
          type: Schema.Literal("file"),
          mime: Schema.String,
          filename: Schema.optional(Schema.String),
          url: Schema.String,
          source: Schema.optional(SessionV1.FilePartSource),
        }),
      ]).annotate({ discriminator: "type" }),
    ),
  ),
})
export type CommandInput = Schema.Schema.Type<typeof CommandInput>

/** @internal Exported for testing */
export function createStructuredOutputTool(input: {
  schema: Record<string, any>
  onSuccess: (output: unknown) => void
}): AITool {
  // Remove $schema property if present (not needed for tool input)
  const { $schema: _, ...toolSchema } = input.schema

  return tool({
    description: STRUCTURED_OUTPUT_DESCRIPTION,
    inputSchema: jsonSchema(toolSchema as JSONSchema7),
    async execute(args) {
      // AI SDK validates args against inputSchema before calling execute()
      input.onSuccess(args)
      return {
        output: "Structured output captured successfully.",
        title: "Structured Output",
        metadata: { valid: true },
      }
    },
    toModelOutput({ output }) {
      return {
        type: "text",
        value: output.output,
      }
    },
  })
}

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [
    SessionStatus.node,
    Session.node,
    Agent.node,
    Provider.node,
    SessionProcessor.node,
    SessionCompaction.node,
    Plugin.node,
    Command.node,
    Config.node,
    InstanceTrust.node,
    Permission.node,
    FSUtil.node,
    MCP.node,
    LSP.node,
    ToolRegistry.node,
    Truncate.node,
    Image.node,
    CrossSpawnSpawner.node,
    Instruction.node,
    SessionRunState.node,
    SessionRevert.node,
    SessionSummary.node,
    SystemPrompt.node,
    Skill.node,
    LLM.node,
    EventV2Bridge.node,
    RuntimeFlags.node,
    Database.node,
    JolliSession.node,
    JolliEgressRuleStore.node,
    JolliToolActivity.node,
  ],
})

export * as SessionPrompt from "./prompt"
