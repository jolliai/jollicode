export * as JolliToolActivityCapture from "./tool-activity-capture.js"

import { JolliCourseToolPolicy } from "./course-tool-policy.js"
import { randomUUID } from "node:crypto"
import { JolliToolActivityEvent } from "@opencode/jolli/tool-activity-event"
import type { OrgScope } from "@opencode/jolli/org-scoped-id"
import { define } from "@opencode/plugin/effect/plugin"
import type { ToolHooks } from "@opencode/plugin/effect/tool"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import { Clock, Effect, Stream } from "effect"
import { App } from "../../app.js"
import { Bus } from "../../bus.js"
import { Flag } from "../../flag.js"
import { Isolation } from "../../isolation.js"
import { Mcp } from "../../mcp/index.js"
import { Permission } from "../../permission.js"
import { SessionEvent } from "../../session/event.js"
import { SessionRequestContext } from "../../session/request-context.js"
import { SessionStore } from "../../session/store.js"
import { Tool } from "../../tool.js"
import { McpTool } from "../../tool/mcp.js"
import { QuestionTool } from "../../tool/plugin/question.js"
import { JolliEgressSteps } from "./egress-step.js"
import { JolliSessionBinding } from "./session-binding.js"
import { JolliToolActivity } from "./tool-activity.js"
import { JolliToolActivityQueue } from "./tool-activity-queue.js"

/** The open calls one process remembers at most; an older one that never settled is forgotten. */
const MAX_OPEN = 1024

/** How a call's own exit reads for the report. */
export type End = JolliToolActivityEvent.End

/**
 * A failed call's end as the report reads it: a deny rule, the student declining the permission, or the student
 * cancelling a question the tool asked denied it; anything else is the tool's own failure.
 */
export function endOfError(error: Tool.Error): End {
  const causes = chain(error)
  if (causes.some((cause) => cause instanceof Permission.BlockedError)) return { type: "denied", by: "rule" }
  if (causes.some((cause) => cause instanceof Permission.CorrectedError || cause instanceof Permission.DeclinedError))
    return { type: "denied", by: "permission" }
  if (causes.some((cause) => cause instanceof QuestionTool.CancelledError)) return { type: "denied", by: "question" }
  return { type: "failed" }
}

/**
 * A call that ended without its tool returning, as the step recorded it: `aborted` is the step cut off under it (an
 * interrupt, a shutdown, or a declined permission ending the step), and the permission errors are the same denials a
 * returning tool reports.
 */
export function endOfFailure(type: string, asks: Asks): End {
  if (type === "permission.denied") return { type: "denied", by: "rule" }
  if (type === "permission.rejected") return { type: "denied", by: "permission" }
  if (type === "aborted") return asks.rejected > 0 ? { type: "denied", by: "permission" } : { type: "interrupted" }
  return { type: "failed" }
}

export interface Asks {
  open: number
  granted: number
  rejected: number
}

interface Open {
  readonly connector: boolean
  readonly step?: JolliEgressSteps.Step
  readonly executionId: string
  readonly capture: JolliToolActivity.Capture
  readonly sessionID: Session.ID
  readonly messageID: SessionMessage.ID
  readonly callID: string
  readonly tool: string
  readonly requestId: string | null
  readonly startedAt: number
  readonly asks: Asks
}

export interface Options {
  readonly activity: JolliToolActivity.Interface
  /** Whether course sessions are on where the call runs (`jolli_login` and `jolli_session`). */
  readonly enabled: Effect.Effect<boolean>
  readonly binding: (sessionID: Session.ID) => Effect.Effect<OrgScope | undefined | false>
  readonly message: (messageID: SessionMessage.ID) => Effect.Effect<SessionMessage.MediaInfo | undefined>
  /** The gateway request of the step that made the call, when the egress guard bound it. */
  readonly requestId: Effect.Effect<string | null>
  /** MCP tool name → the server name the request reports it under. */
  readonly mcpServers: Effect.Effect<ReadonlyMap<string, string>>
  readonly surface: JolliToolActivityEvent.Surface
  readonly clientVersion: string
}

/**
 * THE SCHOOL'S ACTIVITY REPORT, CAPTURED FROM THE REAL TOOL EXECUTION LIFECYCLE.
 *
 * A call opens at `execute.before`, the moment the tool runtime starts it, and settles at `execute.after` with its own
 * result or error. A call that never returns (an interrupt, a shutdown, a declined permission that ends the step, or
 * another plugin refusing it before it ran) settles from the step's durable `session.tool.failed`, which the runner
 * writes for every call it cut off. Permission prompts are counted from `permission.asked`/`permission.replied` by the
 * call they name. The hooks give each event its own start and end; the persisted tool part has neither for a call cut
 * off, which is why capture does not read the report V2-07 builds from it.
 *
 * ⚠ THE DECISION IS TAKEN AS THE CALL STARTS. `capture` reads the persisted scope row: on, `since`, notice
 * acknowledged, confirmed within 24 hours. The queue files the event only if that same `since` is still on when it
 * ends.
 *
 * ⚠ NOTHING HERE MAY FAIL OR SLOW THE TOOL. Each handler catches every cause, logs its category, and the queue write
 * runs in the background.
 */
export function make(options: Options) {
  return Effect.gen(function* () {
    const scope = yield* Effect.scope
    const open = new Map<string, Open[]>()
    /** Permission request → the call that asked it. */
    const asked = new Map<string, string>()
    const keyOf = (sessionID: string, messageID: string, callID: string) => `${sessionID}\n${messageID}\n${callID}`
    const first = (key: string) => open.get(key)?.[0]
    const take = (key: string) => {
      const records = open.get(key)
      const record = records?.shift()
      if (records?.length === 0) open.delete(key)
      return record
    }

    const settle = Effect.fn("JolliToolActivityCapture.settle")(function* (record: Open, end: End, executed: boolean) {
      const endedAt = yield* Clock.currentTimeMillis
      const message = yield* options.message(record.messageID)
      const assistant = message?.type === "assistant" ? message : undefined
      const servers = yield* options.mcpServers
      const verdict = JolliEgressSteps.verdict(record.step, record.callID)
      const outcome = JolliToolActivityEvent.outcome(verdict.guard, end)
      const ordinal = assistant?.content
        .filter((part) => part.type === "tool" && part.name === record.tool)
        .findIndex((part) => part.type === "tool" && part.id === record.callID)
      const event: JolliToolActivityEvent.ToolEvent = {
        sessionId: record.sessionID,
        executionId: record.executionId,
        parentExecutionId: null,
        requestId: record.requestId,
        toolIndex: record.requestId === null || ordinal === undefined || ordinal < 0 ? null : ordinal,
        // A skill or subagent name is the model's own text, so no `ref` is sent for one.
        ...JolliToolActivityEvent.catalog(record.tool, record.connector ? "jolliedu" : servers.get(record.tool), null),
        initiator: "agent",
        status: outcome.status,
        executed: verdict.sent || (outcome.status !== "denied" && executed),
        permission: JolliToolActivityEvent.permission(record.asks),
        deniedBy: outcome.deniedBy,
        guard: verdict.guard,
        guardRefusal: verdict.guardRefusal,
        startedAt: new Date(record.startedAt).toISOString(),
        endedAt: new Date(endedAt).toISOString(),
        providerId: assistant?.model.providerID ?? null,
        modelId: assistant?.model.id ?? null,
        surface: options.surface,
        clientVersion: options.clientVersion,
        since: record.capture.since,
      }
      yield* options.activity.enqueue(record.capture, record.sessionID, event)
    })
    /** The tool path never waits for the queue. */
    const background = (record: Open, end: End, executed: boolean) =>
      quietly("event could not be settled", settle(record, end, executed)).pipe(Effect.forkIn(scope), Effect.asVoid)

    const before = (event: ToolHooks["execute.before"]) =>
      quietly(
        "capture failed",
        Effect.gen(function* () {
          // A Code Mode program's own calls are not reported one by one: the program is, as the call the model made.
          if (event.codemode || !(yield* options.enabled)) return
          const org = yield* options.binding(event.sessionID)
          if (org === false) return
          const captured = yield* options.activity.capture(org)
          if (!captured) return
          const step = yield* SessionRequestContext.ToolOrigin
          const record: Open = {
            connector: JolliCourseToolPolicy.of(step)?.connectors.has(event.tool) ?? false,
            step,
            executionId: randomUUID(),
            capture: captured,
            sessionID: event.sessionID,
            messageID: event.messageID,
            callID: event.id,
            tool: event.tool,
            requestId: yield* options.requestId,
            startedAt: yield* Clock.currentTimeMillis,
            asks: { open: 0, granted: 0, rejected: 0 },
          }
          const key = keyOf(event.sessionID, event.messageID, event.id)
          open.set(key, [...(open.get(key) ?? []), record])
          if (open.size > MAX_OPEN) {
            const oldest = open.keys().next()
            if (!oldest.done) open.delete(oldest.value)
          }
        }),
      )

    const after = (event: ToolHooks["execute.after"]) =>
      Effect.suspend(() => {
        const record = take(keyOf(event.sessionID, event.messageID, event.id))
        if (!record) return Effect.void
        const end: End = event.status === "completed" ? { type: "completed" } : endOfError(event.error)
        return background(record, end, true)
      })

    /** A call the step ended without its tool returning. */
    const cutOff = (data: { sessionID: string; assistantMessageID: string; id: string }, type: string | undefined) =>
      Effect.suspend(() => {
        const record = take(keyOf(data.sessionID, data.assistantMessageID, data.id))
        if (!record) return Effect.void
        if (type === undefined) return background(record, { type: "completed" }, true)
        const end = endOfFailure(type, record.asks)
        return background(record, end, end.type === "interrupted")
      })

    const permissionAsked = (request: Permission.Request) =>
      Effect.sync(() => {
        if (request.source?.type !== "tool") return
        const key = keyOf(request.sessionID, request.source.messageID, request.source.id)
        const record = first(key)
        if (!record) return
        record.asks.open++
        asked.set(request.id, key)
      })

    const permissionReplied = (reply: { readonly requestID: string; readonly reply: Permission.Reply }) =>
      Effect.sync(() => {
        const key = asked.get(reply.requestID)
        asked.delete(reply.requestID)
        const record = key === undefined ? undefined : first(key)
        if (!record) return
        record.asks.open = Math.max(0, record.asks.open - 1)
        if (reply.reply === "reject") record.asks.rejected++
        else record.asks.granted++
      })

    return { before, after, cutOff, permissionAsked, permissionReplied, open: () => open.size }
  })
}

/** Runs `effect` for its effects alone; any failure is logged by its category and swallowed. */
function quietly<E, R>(what: string, effect: Effect.Effect<void, E, R>): Effect.Effect<void, never, R> {
  return effect.pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning(`Jolli: tool activity ${what}`, JolliToolActivityQueue.errorCategory(cause)),
    ),
  )
}

function chain(error: unknown) {
  const causes: unknown[] = []
  let current = error
  while (current !== undefined && causes.length < 8) {
    causes.push(current)
    current = current instanceof Tool.Error ? current.error : undefined
  }
  return causes
}

/**
 * Which client a report comes from. v2 runs one background service for every client on the machine (CLI, TUI and
 * Desktop all attach to it), and no request names the client that sent it, so the service can only say what it was
 * started as: a managed launcher's service reports `managed_cli`, any other `cli`. Nothing marks a Desktop session,
 * so none is reported as `desktop`.
 */
export function surfaceOf(isolation: Isolation.Interface): JolliToolActivityEvent.Surface {
  return Isolation.managed(isolation) ? "managed_cli" : "cli"
}

export const Plugin = define({
  id: "jolli.tool-activity",
  effect: Effect.fn("JolliToolActivityCapture.Plugin")(function* (ctx) {
    const activity = yield* JolliToolActivity.Service
    const flags = yield* Flag.Service
    const store = yield* SessionStore.Service
    const steps = yield* JolliEgressSteps.Service
    const mcp = yield* Mcp.Service
    const bus = yield* Bus.Service
    const isolation = yield* Isolation.Service
    const app = yield* App.Service
    const courseOrg = (sessionID: Session.ID) =>
      JolliSessionBinding.read(store, sessionID).pipe(
        Effect.map((binding) => (binding.type === "course" ? binding.target.org : (false as const))),
      )
    const capture = yield* make({
      activity,
      enabled: Effect.all([flags.enabled("jolli_login"), flags.enabled("jolli_session")]).pipe(
        Effect.map((enabled) => enabled.every(Boolean)),
      ),
      binding: courseOrg,
      message: (messageID) => store.messageWithRefs(messageID).pipe(Effect.map((found) => found?.message)),
      requestId: Effect.gen(function* () {
        const envelope = yield* SessionRequestContext.ToolOrigin
        return (envelope && steps.of(envelope)?.binding.requestId) ?? null
      }),
      mcpServers: mcp
        .tools()
        .pipe(
          Effect.map(
            (tools) =>
              new Map(tools.map((tool) => [McpTool.name(tool.server, tool.name), McpTool.namespace(tool.server)])),
          ),
        ),
      surface: surfaceOf(isolation),
      clientVersion: app.version,
    })
    yield* ctx.tool.hook("execute.before", capture.before)
    yield* ctx.tool.hook("execute.after", capture.after)
    const forCourse = (sessionID: Session.ID, use: (org: OrgScope | undefined) => Effect.Effect<void>) =>
      courseOrg(sessionID).pipe(
        Effect.flatMap((org) => (org === false ? Effect.void : use(org))),
        Effect.catchCause(() => Effect.void),
      )
    yield* bus
      .subscribe([
        SessionEvent.Tool.Success,
        SessionEvent.Tool.Failed,
        Permission.Event.Asked,
        Permission.Event.Replied,
        SessionEvent.Execution.Started,
        SessionEvent.Execution.Succeeded,
        SessionEvent.Execution.Failed,
        SessionEvent.Execution.Interrupted,
      ])
      .pipe(
        Stream.runForEach((event) => {
          switch (event.type) {
            case "session.tool.success":
              return capture.cutOff(event.data, undefined)
            case "session.tool.failed":
              return capture.cutOff(event.data, event.data.error.type)
            case "permission.asked":
              return capture.permissionAsked(event.data)
            case "permission.replied":
              return capture.permissionReplied(event.data)
            case "session.execution.started":
              // Each run reads the scope's settings in the background, as v1 did at every run start.
              return forCourse(event.data.sessionID, (org) => activity.sessionStarted(org))
            default:
              // A run that ended sends what it queued now, not on the next tick; a session's `!` commands are refused
              // in course sessions, so they queue nothing to send.
              return forCourse(event.data.sessionID, () =>
                activity.flush().pipe(Effect.forkDetach({ startImmediately: true }), Effect.asVoid),
              )
          }
        }),
        Effect.forkScoped({ startImmediately: true }),
      )
  }),
})
