/**
 * ONE EXECUTION RECORD PER TOOL CALL, FROM THE MOMENT A WRAPPER TAKES THE CALL UP TO ITS END.
 *
 * A record is opened only in a course-bound session whose org reports tool activity (`JolliToolActivity.capture`),
 * and the capture — account, org scope and `since` — is stamped as it opens, not as it settles. Settling builds the
 * school's metadata-only event and queues it in the background: the tool path never waits for reporting, and
 * nothing reporting does can fail or interrupt the tool.
 *
 * ⚠ THE FIRST SETTLE WINS. Processor cleanup settles a call whose wrapper never returned as interrupted; when the
 * wrapper returns later its settle is ignored. A parent's settle interrupts every child still open, and a child that
 * settles after it stays interrupted. A child opened after its parent settled is interrupted too, whatever it does.
 *
 * ⚠ ONE CALL KEY CAN HOLD TWO RECORDS. A model-switch retry reuses the assistant message and the call ids, and two
 * identical parallel calls can share a key, so the registry keeps every open record under it and
 * {@link interruptOpen} settles them all. Each keeps its own `executionId`, which is minted here and never derived
 * from a message, call or request id.
 *
 * ⚠ METADATA ONLY. The call's arguments are read for one thing — a skill's name or a subagent's type, as `ref` —
 * and never stored, and even that is reported only when it names a skill or an agent this client knows.
 */
export * as ToolActivity from "./tool-activity"

import { randomUUID } from "node:crypto"
import { Cause, Clock, Effect, Exit, Option } from "effect"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { CourseSkillName } from "@opencode-ai/schema/course-skill-name"
import { courseBindingOf } from "@opencode-ai/core/jolli/binding"
import { EgressSteps } from "@opencode-ai/core/jolli/egress-step"
import { parseCourseBinding } from "@opencode-ai/core/jolli/org-scoped-id"
import { JolliSession } from "@opencode-ai/core/jolli/session"
import { JolliSkills } from "@opencode-ai/core/jolli/skills"
import { JolliToolActivity } from "@opencode-ai/core/jolli/tool-activity"
import type {
  DeniedBy,
  Guard,
  GuardRefusal,
  Initiator,
  Kind,
  Permission,
  Status,
  ToolEvent,
} from "@opencode-ai/core/jolli/tool-activity-event"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { Agent } from "@/agent/agent"
import { AskShown, CodeModeChild, rejectedAtShutdown, type AskInput } from "@/permission"
import { Question } from "@/question"
import { Skill } from "@/skill"
import { TaskError } from "@/tool/task-error"
import type { EgressGuard } from "./egress-guard"

/** The longest `ref`, `tool` and `mcpServer` an event carries. */
const MAX_REF = 100
const MAX_TOOL = 128
const MAX_SERVER = 64

export interface OpenInput {
  readonly session: { readonly id: string; readonly metadata?: Record<string, unknown> }
  readonly tool: string
  readonly args: unknown
  /** The sanitized MCP server the tool belongs to; makes the kind `mcp`. */
  readonly mcpServer?: string
  readonly initiator: Initiator
  readonly guard: "not_outlet" | "not_applicable"
  /** The assistant message and call the record is filed under, for processor cleanup. */
  readonly call?: { readonly messageID: string; readonly callID: string }
  /** The call's per-name ordinal in its gateway step (`codingToolIndex`). */
  readonly toolIndex?: number
  readonly providerId: string
  readonly modelId: string
  readonly startedAt?: number
}

export interface Execution {
  readonly executionId: string
  /** The device guard started checking the call: until its verdict, the guard is `incomplete`. */
  readonly guardStarted: () => void
  readonly guardResult: (verdict: EgressGuard.Verdict) => void
  /** The tool's own code is about to run. */
  readonly executedNow: () => void
  /** A permission prompt was shown for this call. */
  readonly askShown: () => void
  /** A permission ask of this call ended; books the prompt {@link askShown} counted, if one was shown. */
  readonly askEnded: (exit: Exit.Exit<void, unknown>) => void
  /**
   * Opens the record of a code-mode child at the interpreter's 0-based call `index`. An index opens one record: asked
   * again, it answers the record it already opened, open or settled. A child opened after this record settled reports
   * interrupted whatever it ends with, as soon as it is settled: its caller must settle it. `startedAt` defaults to
   * the wall clock.
   */
  readonly child: (
    index: number,
    entry: { key: string; server: string; local: string },
    startedAt?: number,
  ) => Execution
  /** This record, or one of its children still open, by id. */
  readonly find: (executionId: string) => Execution | undefined
  /** Ends the record and queues its event. Only the first call counts. */
  readonly settle: (end: End) => Effect.Effect<void>
}

/** How a call ended. */
export interface End {
  readonly aborted: boolean
  readonly error?: unknown
  /** User shell: the spawn failed or the exit code was not zero. */
  readonly shellFailed?: boolean
}

/** Open records by `${sessionID}\n${messageID}\n${callID}`. A record leaves as it settles. */
const registry = new Map<string, Set<Execution>>()

/** Every record opened in this process, so that a value read back out of a tool's context can be told for one. */
const records = new WeakSet<object>()

/**
 * The call's record a tool context carries in `extra.toolActivity`, for code mode to open its children under, or
 * `undefined` when it carries none.
 */
export function fromExtra(extra: { readonly [key: string]: unknown } | undefined): Execution | undefined {
  const value = extra?.toolActivity
  return isExecution(value) ? value : undefined
}

function isExecution(value: unknown): value is Execution {
  return typeof value === "object" && value !== null && records.has(value)
}

/**
 * The call's record, or `undefined` when nothing is reported for it: no `JolliToolActivity` service, a session not
 * bound to a course or bound by ids that do not parse, or an org scope that does not capture right now. Never fails.
 */
export const open = Effect.fn("ToolActivity.open")(
  function* (input: OpenInput) {
    const service = yield* Effect.serviceOption(JolliToolActivity.Service)
    if (Option.isNone(service)) return undefined
    // ⚠ A BINDING THAT DOES NOT PARSE REPORTS NOTHING. Its org is unknown, and reading it as the home org would
    // send the session's calls to another school.
    const bound = parseCourseBinding(courseBindingOf(input.session))
    if (!bound) return undefined
    const capture = yield* service.value.capture(bound.org)
    if (!capture) return undefined
    const requestId = input.call ? (EgressSteps.of(input.session.id, input.call.messageID)?.requestId ?? null) : null
    return record({
      service: service.value,
      capture,
      sessionId: input.session.id,
      executionId: randomUUID(),
      parentExecutionId: null,
      requestId,
      toolIndex: requestId === null ? null : (input.toolIndex ?? null),
      ...catalog(input.tool, input.mcpServer, yield* catalogRef(input)),
      initiator: input.initiator,
      guard: input.guard,
      providerId: input.providerId,
      modelId: input.modelId,
      startedAt: input.startedAt ?? (yield* Clock.currentTimeMillis),
      key: input.call ? keyOf(input.session.id, input.call.messageID, input.call.callID) : undefined,
    })
  },
  Effect.catchCause((cause) =>
    // An interrupt is the caller's own, not a failure to report: the call it was for never started.
    Cause.hasInterruptsOnly(cause)
      ? Effect.succeed(undefined)
      : Effect.logWarning("Jolli: tool activity record could not open", { error: errorName(Cause.squash(cause)) }).pipe(
          Effect.as(undefined),
        ),
  ),
)

/**
 * Runs a wrapper's `body` under the call's record: opens it, hands it to `body` (`undefined` when nothing is
 * reported) and settles it through {@link endOf} as `body` exits, however it exits.
 *
 * ⚠ NO GAP BETWEEN OPENING AND THE SETTLE. The record is in the registry as soon as it opens, so opening and
 * installing its settle run as one uninterruptible step; only `body` can be interrupted. An interrupt that arrives
 * meanwhile interrupts `body` as it starts, and the record settles as interrupted.
 */
export function track<A, E, R>(
  input: OpenInput,
  signal: AbortSignal | undefined,
  body: (execution: Execution | undefined) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return Effect.uninterruptibleMask((restore) =>
    open(input).pipe(
      Effect.flatMap((execution) =>
        restore(body(execution)).pipe(
          Effect.onExit((exit) => (execution ? execution.settle(endOf(exit, signal)) : Effect.void)),
        ),
      ),
    ),
  )
}

/** How a wrapper's exit ends its record: aborted when the call's signal fired, whatever the tool returned. */
export function endOf(exit: Exit.Exit<unknown, unknown>, signal: AbortSignal | undefined): End {
  const interrupted = Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
  return {
    aborted: signal?.aborted === true || interrupted,
    error: Exit.isFailure(exit) && !interrupted ? Cause.squash(exit.cause) : undefined,
  }
}

/** Settles every record still open under the call as interrupted: its wrapper never returned. */
export function interruptOpen(sessionID: string, messageID: string, callID: string): Effect.Effect<void> {
  return Effect.suspend(() =>
    Effect.forEach([...(registry.get(keyOf(sessionID, messageID, callID)) ?? [])], (open) =>
      open.settle({ aborted: true }),
    ),
  ).pipe(Effect.asVoid)
}

/**
 * Runs one permission ask through `ask` and books its prompt on the call that asked: the code-mode child named by
 * {@link CodeModeChild} when there is one, else `execution` itself. Nothing is booked without a record, or for a
 * child that is no longer open.
 *
 * ⚠ ONE ASK, ONE PAIR. The record counts prompts, not asks, so `askShown` and `askEnded` must belong to the same ask:
 * `askShown` runs from {@link AskShown}, synchronously as the prompt is shown, and `askEnded` runs on this ask's own
 * exit — and only when this ask showed a prompt. A reply that settles a session's other pending asks ends each of them
 * through its own exit here.
 */
export function bookAsk<E, R>(
  execution: Execution | undefined,
  input: AskInput,
  ask: (input: AskInput) => Effect.Effect<void, E, R>,
): Effect.Effect<void, E, R> {
  return Effect.suspend(() => {
    const child = input[CodeModeChild]
    const target = child === undefined ? execution : execution?.find(child)
    if (!target) return ask(input)
    const prompt = { shown: false }
    return ask({
      ...input,
      [AskShown]: () => {
        prompt.shown = true
        target.askShown()
      },
    }).pipe(
      Effect.onExit((exit) =>
        Effect.sync(() => {
          if (prompt.shown) target.askEnded(exit)
        }),
      ),
    )
  })
}

interface RecordInput {
  readonly service: JolliToolActivity.Interface
  readonly capture: JolliToolActivity.Capture
  readonly sessionId: string
  readonly executionId: string
  readonly parentExecutionId: string | null
  readonly requestId: string | null
  readonly toolIndex: number | null
  readonly tool: string
  readonly kind: Kind
  readonly ref: string | null
  readonly mcpServer: string | null
  readonly initiator: Initiator
  readonly guard: Guard
  readonly providerId: string | null
  readonly modelId: string | null
  readonly startedAt: number
  /** The registry key; none for a child, which its parent holds. */
  readonly key: string | undefined
  readonly closed?: () => void
  /**
   * A child opened after its parent settled: it reports interrupted, and only {@link Execution.executedNow} counts —
   * whether the call ran is a fact, not an outcome the parent's settle already decided.
   */
  readonly orphaned?: boolean
}

function record(input: RecordInput): Execution {
  const state = {
    settled: false,
    executed: false,
    guard: input.guard,
    guardRefusal: null as GuardRefusal | null,
    asks: { open: 0, granted: 0, rejected: 0 },
  }
  /** The children still open, by id. */
  const children = new Map<string, Execution>()
  /** Every child ever opened, by id, so an index never opens a second record. */
  const opened = new Map<string, Execution>()
  const frozen = () => state.settled || input.orphaned === true

  const execution: Execution = {
    executionId: input.executionId,
    guardStarted: () => {
      if (frozen()) return
      state.guard = "incomplete"
    },
    guardResult: (verdict) => {
      if (frozen()) return
      state.guard = verdict.guard
      state.guardRefusal = verdict.guard === "refused" ? verdict.refusal : null
    },
    executedNow: () => {
      // An orphan still records that its call ran: its status is the parent's, but `executed` is its own.
      if (state.settled) return
      state.executed = true
    },
    askShown: () => {
      if (frozen()) return
      state.asks.open += 1
    },
    askEnded: (exit) => {
      if (frozen() || state.asks.open === 0) return
      if (Exit.isSuccess(exit)) {
        state.asks.open -= 1
        state.asks.granted += 1
        return
      }
      // An interrupt leaves the prompt open: the call ends with it unanswered.
      if (Cause.hasInterruptsOnly(exit.cause)) return
      const error = Cause.squash(exit.cause)
      // So does a shutdown, which rejects every ask still open although nobody refused it.
      if (rejectedAtShutdown(error)) return
      // A deny rule refuses before any prompt is shown, so there is nothing to book.
      if (!refusedAsk(error)) return
      state.asks.open -= 1
      state.asks.rejected += 1
    },
    child: (index, entry, startedAt) => {
      const id = `${input.executionId}/${index}`
      // ⚠ ONE RECORD PER INDEX: a second one would share the first's `executionId`, and the first would be orphaned.
      const known = opened.get(id)
      if (known) return known
      const child = record({
        service: input.service,
        capture: input.capture,
        sessionId: input.sessionId,
        executionId: id,
        parentExecutionId: input.executionId,
        // Children never pair with a gateway row: the gateway saw only the parent's call.
        requestId: null,
        toolIndex: null,
        tool: clip(entry.key, MAX_TOOL),
        kind: "mcp",
        ref: clip(entry.local, MAX_REF),
        mcpServer: clip(entry.server, MAX_SERVER),
        initiator: "agent",
        guard: "not_outlet",
        providerId: input.providerId,
        modelId: input.modelId,
        startedAt: startedAt ?? Date.now(),
        key: undefined,
        closed: () => children.delete(id),
        // The parent's outcome stands for a child it can no longer interrupt.
        orphaned: frozen(),
      })
      opened.set(id, child)
      if (!frozen()) children.set(id, child)
      return child
    },
    find: (executionId) => (executionId === input.executionId ? execution : children.get(executionId)),
    // ⚠ UNINTERRUPTIBLE FROM MARKING THE RECORD SETTLED TO FORKING ITS ENQUEUE. An interrupt in between would lose
    // the event for good: every later settle is ignored, and the record has left the registry.
    settle: (end) =>
      Effect.suspend(() => {
        if (state.settled) return Effect.void
        state.settled = true
        if (input.key) forget(input.key, execution)
        input.closed?.()
        const open = [...children.values()]
        children.clear()
        return Effect.gen(function* () {
          yield* Effect.forEach(open, (child) => child.settle({ aborted: true }), { discard: true })
          const endedAt = yield* Clock.currentTimeMillis
          const event = eventOf(input, state, input.orphaned ? { aborted: true } : end, endedAt)
          // ⚠ DETACHED, AND EVERY CAUSE CAUGHT: the queue dies on `SQLITE_BUSY`, and the tool must not see it.
          yield* Effect.suspend(() => input.service.enqueue(input.capture, input.sessionId, event)).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Jolli: tool activity event could not be queued", {
                error: errorName(Cause.squash(cause)),
              }),
            ),
            Effect.forkDetach,
          )
        })
      }).pipe(Effect.uninterruptible),
  }
  records.add(execution)
  if (input.key) remember(input.key, execution)
  return execution
}

function eventOf(
  input: RecordInput,
  state: {
    readonly executed: boolean
    readonly guard: Guard
    readonly guardRefusal: GuardRefusal | null
    readonly asks: { readonly open: number; readonly granted: number; readonly rejected: number }
  },
  end: End,
  endedAt: number,
): ToolEvent {
  const outcome = outcomeOf(state.guard, end)
  return {
    sessionId: input.sessionId,
    executionId: input.executionId,
    parentExecutionId: input.parentExecutionId,
    requestId: input.requestId,
    toolIndex: input.toolIndex,
    tool: input.tool,
    kind: input.kind,
    ref: input.ref,
    mcpServer: input.mcpServer,
    initiator: input.initiator,
    status: outcome.status,
    executed: state.executed,
    permission: permissionOf(state.asks),
    deniedBy: outcome.deniedBy,
    guard: state.guard,
    guardRefusal: state.guard === "refused" ? state.guardRefusal : null,
    startedAt: new Date(input.startedAt).toISOString(),
    endedAt: new Date(Math.max(endedAt, input.startedAt)).toISOString(),
    providerId: input.providerId,
    modelId: input.modelId,
    surface: JolliToolActivity.surfaceOf(),
    clientVersion: InstallationVersion,
    since: input.capture.since,
  }
}

/** The call's status, by the first row that matches. */
function outcomeOf(guard: Guard, end: End): { readonly status: Status; readonly deniedBy: DeniedBy | null } {
  if (guard === "refused") return { status: "denied", deniedBy: "guard" }
  // A subagent's cancelled job fails its task call before the cancel's interrupt or abort reaches the call.
  // A shutdown fails the asks and questions still open with the same error as a refusal; the call was cut short, not
  // refused.
  if (
    end.aborted ||
    end.error instanceof TaskError.Cancelled ||
    rejectedAtShutdown(end.error) ||
    Question.rejectedAtShutdown(end.error)
  )
    return { status: "interrupted", deniedBy: null }
  if (end.error instanceof PermissionV1.DeniedError) return { status: "denied", deniedBy: "rule" }
  if (refusedAsk(end.error)) return { status: "denied", deniedBy: "permission" }
  if (end.error instanceof Question.RejectedError) return { status: "denied", deniedBy: "question" }
  if (end.shellFailed) return { status: "failed", deniedBy: null }
  if (end.error === undefined) return { status: "completed", deniedBy: null }
  return { status: "failed", deniedBy: null }
}

/** Refused by the user, or because nobody was there who could answer. */
function refusedAsk(error: unknown) {
  return (
    error instanceof PermissionV1.RejectedError ||
    error instanceof PermissionV1.CorrectedError ||
    error instanceof PermissionV1.UnansweredError
  )
}

function permissionOf(asks: {
  readonly open: number
  readonly granted: number
  readonly rejected: number
}): Permission {
  if (asks.rejected > 0) return "rejected"
  if (asks.open > 0) return "unanswered"
  if (asks.granted > 0) return "granted"
  return "none"
}

/** The tool's kind and what it names, by the catalog's rule: a skill or a subagent names `ref`, from {@link catalogRef}. */
function catalog(tool: string, mcpServer: string | undefined, ref: string | null) {
  const of = (kind: Kind, named: string | null) => ({
    tool: clip(tool, MAX_TOOL),
    kind,
    ref: named === null ? null : clip(named, MAX_REF),
    mcpServer: mcpServer === undefined ? null : clip(mcpServer, MAX_SERVER),
  })
  if (mcpServer !== undefined) return of("mcp", tool.slice(mcpServer.length + 1))
  if (tool === "skill") return of("skill", ref)
  if (tool === "task") return of("subagent", ref)
  return of("builtin", tool)
}

/**
 * The skill or subagent a `skill` or `task` call names, when this client's own catalog has it; `null` otherwise.
 *
 * ⚠ NEVER THE MODEL'S TEXT AS SUCH. The model writes the name it calls, and it can write anything there: what it
 * wrote leaves the machine only when it is the name of a skill this client has loaded — a local skill, or a course
 * skill in the catalog last loaded for the session — or of an agent it knows. The lookup reads what is already
 * loaded, never the network, and a lookup that cannot answer reports `null`.
 */
function catalogRef(input: OpenInput): Effect.Effect<string | null> {
  const named = (field: string) => {
    const args = input.args
    if (typeof args !== "object" || args === null || !(field in args)) return undefined
    const value: unknown = Reflect.get(args, field)
    return typeof value === "string" ? value : undefined
  }
  return Effect.gen(function* () {
    if (input.mcpServer !== undefined) return null
    if (input.tool === "skill") {
      const name = named("name") ?? named("id")
      if (name === undefined) return null
      return (yield* knownSkill(input.session, name)) ? name : null
    }
    if (input.tool !== "task") return null
    const name = named("subagent_type")
    if (name === undefined) return null
    const agents = yield* Effect.serviceOption(Agent.Service)
    if (Option.isNone(agents)) return null
    return isNamed(yield* agents.value.get(name), name) ? name : null
  }).pipe(Effect.catchCause(() => Effect.succeed(null)))
}

/** Whether `name` is a skill this client has loaded for `session`. */
function knownSkill(session: OpenInput["session"], name: string) {
  return Effect.gen(function* () {
    if (CourseSkillName.isCourse(name)) {
      const jolli = yield* Effect.serviceOption(JolliSession.Service)
      return Option.isSome(jolli) && (yield* JolliSkills.known(jolli.value, session, name))
    }
    const skills = yield* Effect.serviceOption(Skill.Service)
    if (Option.isNone(skills)) return false
    return isNamed(yield* skills.value.get(name), name)
  })
}

/**
 * Whether a catalog lookup found the entry `name` names. The catalogs are plain objects looked up by key, so a name
 * like `toString` finds a function that carries that name too: only an entry object counts.
 */
function isNamed(entry: unknown, name: string) {
  return typeof entry === "object" && entry !== null && Reflect.get(entry, "name") === name
}

function clip(value: string, max: number) {
  return value.slice(0, max)
}

function keyOf(sessionID: string, messageID: string, callID: string) {
  return `${sessionID}\n${messageID}\n${callID}`
}

function remember(key: string, execution: Execution) {
  const open = registry.get(key) ?? new Set<Execution>()
  open.add(execution)
  registry.set(key, open)
}

function forget(key: string, execution: Execution) {
  const open = registry.get(key)
  if (!open) return
  open.delete(execution)
  if (open.size === 0) registry.delete(key)
}

/** The error's name alone: a cause can carry a request, and a request a credential. */
export function errorName(error: unknown) {
  if (typeof error === "object" && error !== null && "_tag" in error && typeof error._tag === "string")
    return error._tag
  if (error instanceof Error) return error.name
  return "unknown"
}
