import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Clock, Deferred, Effect, Exit, Fiber, Layer, Logger, type Scope } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/unstable/http"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { bindingOf, EgressSteps } from "@opencode-ai/core/jolli/egress-step"
import { groupChatOwner } from "@opencode-ai/core/jolli/group-chat-cache"
import { JolliSession } from "@opencode-ai/core/jolli/session"
import { JolliStore } from "@opencode-ai/core/jolli/store"
import { JolliToolActivity } from "@opencode-ai/core/jolli/tool-activity"
import { JolliToolActivityClock } from "@opencode-ai/core/jolli/tool-activity-clock"
import { scopeKey, TOOL_ACTIVITY_NOTICE_VERSION, type ToolEvent } from "@opencode-ai/core/jolli/tool-activity-event"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { Agent } from "../../src/agent/agent"
import { EventV2Bridge } from "../../src/event-v2-bridge"
import type { EgressGuard } from "../../src/jolli/egress-guard"
import { ToolActivity } from "../../src/jolli/tool-activity"
import { Permission } from "../../src/permission"
import { InstanceBootstrap } from "../../src/project/bootstrap"
import { InstanceStore } from "../../src/project/instance-store"
import { Question } from "../../src/question"
import { SessionID } from "../../src/session/schema"
import { Skill } from "../../src/skill"
import { TaskError } from "../../src/tool/task-error"
import { withTmpdirInstance } from "../fixture/fixture"

/** A device clock whose boot id is already read and that never changes, so no test reads the real one. */
const STEADY_CLOCK: JolliToolActivityClock.DeviceClock = {
  read: () => ({ boot: "boot-test", base: 1_765_000_000_000 }),
  load: Effect.void,
}

const TENANT = "https://acme.jolli.ai"
const ORG = { tenantSlug: "acme", orgSlug: "cs" }
const SINCE = "2026-12-01T09:00:00.000Z"
const SESSION = { id: "ses_tool_activity", metadata: { jolli: { courseId: "acme:cs:7", assistantId: "acme:cs:9" } } }

const ENV = ["JOLLICODE_JOLLI_TOKEN", "JOLLICODE_JOLLI_BASE_URL", "JOLLICODE_MANAGED_CLI", "JOLLICODE_LOCKDOWN_STRICT"]
const saved = new Map<string, string | undefined>()
beforeEach(() => {
  for (const key of ENV) {
    saved.set(key, process.env[key])
    delete process.env[key]
  }
})
afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

interface Harness {
  readonly activity: JolliToolActivity.Interface
  readonly queue: NonNullable<JolliStore.Interface["toolActivity"]>
  readonly account: string
  /** Every event the records handed to `enqueue`, in order. */
  readonly enqueued: ToolEvent[]
  /** Events taken from the queue so far, by execution id. */
  readonly taken: Map<string, ToolEvent>
  /** The messages logged while the test body ran, detached fibers included. Nothing reaches the console. */
  readonly logs: unknown[]
}

interface RunOptions {
  /** Whether the student saw the notice. Defaults to true. */
  readonly acknowledged?: boolean
  /** Replaces the service's `enqueue`, after the recording one. */
  readonly enqueue?: JolliToolActivity.Interface["enqueue"]
  /** Replaces the service's `capture`. */
  readonly capture?: JolliToolActivity.Interface["capture"]
}

const services = LayerNode.group([JolliSession.node, JolliStore.node, Database.node])

/** A gateway that answers every settings read with reporting on under {@link SINCE}. */
const settingsOn = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request: HttpClientRequest.HttpClientRequest) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ enabled: true, since: SINCE }))),
  ),
)

/**
 * A client whose catalog has the skills `deploy` and `review` and the agent `explore`, looked up as the real services
 * look them up: by key, in a plain object.
 */
const SKILLS: Record<string, Skill.Info> = {
  deploy: { name: "deploy", location: "/skills/deploy/SKILL.md", content: "" },
  review: { name: "review", location: "/skills/review/SKILL.md", content: "" },
}
const AGENTS: Record<string, Agent.Info> = {
  explore: { name: "explore", mode: "subagent", permission: [], options: {} },
}
const knownCatalog = Layer.mergeAll(
  Layer.mock(Skill.Service)({ get: (name) => Effect.sync(() => SKILLS[name]) }),
  Layer.mock(Agent.Service)({ get: (name) => Effect.sync(() => AGENTS[name]) }),
)

/**
 * A signed-in student in a reporting org, on an in-memory store. Until the reporter is wired into prompt.ts the
 * harness itself reads the settings (`notice`), acknowledges the notice and marks the session gateway-known, since
 * `queue.take` hands out only the events of sessions the gateway knows.
 */
function run(
  body: (h: Harness) => Effect.Effect<void, unknown, Scope.Scope | JolliToolActivity.Service>,
  options: RunOptions = {},
) {
  const program = Effect.gen(function* () {
    const store = yield* JolliStore.Service
    const session = yield* JolliSession.Service
    const row = yield* store.persist({
      subject: "usr_1",
      baseUrl: TENANT,
      accessToken: "access-usr_1",
      refreshToken: "refresh-usr_1",
      expiry: Date.now() + 30 * 24 * 60 * 60 * 1000,
    })
    const queue = store.toolActivity!
    const activity = yield* JolliToolActivity.make({ session, queue, http: settingsOn, deviceClock: STEADY_CLOCK })
    const shown = yield* activity.notice(ORG)
    if (options.acknowledged !== false)
      yield* activity.acknowledge(ORG, TOOL_ACTIVITY_NOTICE_VERSION, shown.signIn ?? "")
    yield* activity.gatewayKnown(SESSION.id)
    const h: Harness = { activity, queue, account: groupChatOwner(row), enqueued: [], taken: new Map(), logs: [] }
    const recording = JolliToolActivity.Service.of({
      ...activity,
      capture: options.capture ?? activity.capture,
      // Not suspended: a stand-in that throws must throw inside the record's own `settle`.
      enqueue: (capture, sessionId, event) => {
        h.enqueued.push(event)
        return (options.enqueue ?? activity.enqueue)(capture, sessionId, event)
      },
    })
    yield* body(h).pipe(
      Effect.provideService(JolliToolActivity.Service, recording),
      Effect.provide(Logger.layer([Logger.make((log) => h.logs.push(log.message))])),
    )
  })
  return Effect.runPromise(
    program.pipe(
      Effect.provide(AppNodeBuilder.build(services, [[Database.node, Database.layerFromPath(":memory:")]])),
      Effect.scoped,
    ),
  )
}

/** A model's call of `tool` in the bound session, opened through the reporter. */
function open(input: Partial<ToolActivity.OpenInput> = {}) {
  return ToolActivity.open({
    session: SESSION,
    tool: "read",
    args: {},
    initiator: "agent",
    guard: "not_outlet",
    providerId: "jolli",
    modelId: "model",
    ...input,
  })
}

function opened(input: Partial<ToolActivity.OpenInput> = {}) {
  return open(input).pipe(
    Effect.flatMap((execution) =>
      execution ? Effect.succeed(execution) : Effect.die(new Error("no record was opened")),
    ),
  )
}

/** The queued event of `executionId`, as a flush would take it. Waits for the detached enqueue. */
function eventOf(h: Harness, executionId: string, tries = 400): Effect.Effect<ToolEvent> {
  return Effect.gen(function* () {
    const known = h.taken.get(executionId)
    if (known) return known
    const rows = yield* h.queue.take({ account: h.account, scope: scopeKey(ORG), since: SINCE, now: Date.now() })
    for (const row of rows) h.taken.set(row.event.executionId, row.event)
    const found = h.taken.get(executionId)
    if (found) return found
    if (tries === 0) return yield* Effect.die(new Error(`${executionId} was never queued`))
    yield* Effect.promise(() => Bun.sleep(5))
    return yield* eventOf(h, executionId, tries - 1)
  })
}

function until(check: () => boolean, tries = 400): Effect.Effect<void> {
  return Effect.gen(function* () {
    if (check()) return
    if (tries === 0) return yield* Effect.die(new Error("the condition never held"))
    yield* Effect.promise(() => Bun.sleep(5))
    yield* until(check, tries - 1)
  })
}

/** Opens a record, lets `act` drive it, settles it with `end` and answers its queued event. */
function settled(
  h: Harness,
  end: ToolActivity.End,
  act: (execution: ToolActivity.Execution) => void = () => {},
  input: Partial<ToolActivity.OpenInput> = {},
) {
  return Effect.gen(function* () {
    const execution = yield* opened(input)
    act(execution)
    yield* execution.settle(end)
    return yield* eventOf(h, execution.executionId)
  })
}

const refused: EgressGuard.Verdict = {
  guard: "refused",
  refusal: "closed",
  refuse: "refused",
}

const aborted = () => {
  const controller = new AbortController()
  controller.abort()
  return controller.signal
}

describe("ToolActivity status precedence", () => {
  test("a guard refusal is denied by the guard, even when the call was also aborted", () =>
    run((h) =>
      Effect.gen(function* () {
        const event = yield* settled(h, { aborted: true, error: new PermissionV1.RejectedError() }, (execution) => {
          execution.guardStarted()
          execution.guardResult(refused)
        })
        expect(event).toMatchObject({
          status: "denied",
          deniedBy: "guard",
          guard: "refused",
          guardRefusal: "closed",
          executed: false,
        })
      }),
    ))

  test("an aborted call is interrupted, whatever error it ended with", () =>
    run((h) =>
      Effect.gen(function* () {
        const event = yield* settled(h, { aborted: true, error: new PermissionV1.DeniedError({ ruleset: [] }) })
        expect(event).toMatchObject({ status: "interrupted", deniedBy: null })
      }),
    ))

  test("a cancelled tool that returned normally is interrupted", () =>
    run((h) =>
      Effect.gen(function* () {
        const event = yield* settled(
          h,
          ToolActivity.endOf(Exit.succeed("Execution cancelled."), aborted()),
          (execution) => execution.executedNow(),
        )
        expect(event).toMatchObject({ status: "interrupted", deniedBy: null, executed: true })
      }),
    ))

  test("a subagent call whose job was cancelled is interrupted, not failed", () =>
    run((h) =>
      Effect.gen(function* () {
        const settledDirectly = yield* settled(h, { aborted: false, error: new TaskError.Cancelled() })
        const throughEndOf = yield* settled(
          h,
          ToolActivity.endOf(Exit.fail(new TaskError.Cancelled()), new AbortController().signal),
        )
        expect(settledDirectly).toMatchObject({ status: "interrupted", deniedBy: null })
        expect(throughEndOf).toMatchObject({ status: "interrupted", deniedBy: null })
      }),
    ))

  test("a deny rule is denied by the rule", () =>
    run((h) =>
      Effect.gen(function* () {
        const event = yield* settled(h, { aborted: false, error: new PermissionV1.DeniedError({ ruleset: [] }) })
        expect(event).toMatchObject({ status: "denied", deniedBy: "rule" })
      }),
    ))

  test("a rejected or corrected permission prompt is denied by permission", () =>
    run((h) =>
      Effect.gen(function* () {
        const rejected = yield* settled(h, { aborted: false, error: new PermissionV1.RejectedError() })
        const corrected = yield* settled(h, {
          aborted: false,
          error: new PermissionV1.CorrectedError({ feedback: "no" }),
        })
        expect(rejected).toMatchObject({ status: "denied", deniedBy: "permission" })
        expect(corrected).toMatchObject({ status: "denied", deniedBy: "permission" })
      }),
    ))

  test("a refused question is denied by the question", () =>
    run((h) =>
      Effect.gen(function* () {
        const event = yield* settled(h, { aborted: false, error: new Question.RejectedError() })
        expect(event).toMatchObject({ status: "denied", deniedBy: "question" })
      }),
    ))

  test("a failed shell command is failed", () =>
    run((h) =>
      Effect.gen(function* () {
        const event = yield* settled(h, { aborted: false, shellFailed: true }, () => {}, {
          tool: "bash",
          initiator: "user",
          guard: "not_applicable",
        })
        expect(event).toMatchObject({
          status: "failed",
          deniedBy: null,
          initiator: "user",
          guard: "not_applicable",
        })
      }),
    ))

  test("a call that ended without an error is completed", () =>
    run((h) =>
      Effect.gen(function* () {
        const event = yield* settled(h, ToolActivity.endOf(Exit.succeed("ok"), new AbortController().signal), (e) => {
          e.guardStarted()
          e.guardResult({ guard: "allowed" })
          e.executedNow()
        })
        expect(event).toMatchObject({
          status: "completed",
          deniedBy: null,
          guard: "allowed",
          guardRefusal: null,
          executed: true,
        })
      }),
    ))

  test("any other error is failed", () =>
    run((h) =>
      Effect.gen(function* () {
        const event = yield* settled(h, ToolActivity.endOf(Exit.fail(new Error("boom")), undefined))
        expect(event).toMatchObject({ status: "failed", deniedBy: null })
      }),
    ))

  test("a guard that started and never answered is incomplete", () =>
    run((h) =>
      Effect.gen(function* () {
        const event = yield* settled(h, { aborted: true }, (execution) => execution.guardStarted(), { tool: "bash" })
        expect(event).toMatchObject({ status: "interrupted", guard: "incomplete", guardRefusal: null })
      }),
    ))
})

describe("ToolActivity.endOf", () => {
  test("an interrupt is aborted with no error; a failure or a defect carries its error", () => {
    expect(ToolActivity.endOf(Exit.interrupt(), undefined)).toEqual({ aborted: true, error: undefined })
    const rejected = new PermissionV1.RejectedError()
    expect(ToolActivity.endOf(Exit.die(rejected), undefined)).toEqual({ aborted: false, error: rejected })
    expect(ToolActivity.endOf(Exit.fail(rejected), undefined)).toEqual({ aborted: false, error: rejected })
    expect(ToolActivity.endOf(Exit.void, undefined)).toEqual({ aborted: false, error: undefined })
    expect(ToolActivity.endOf(Exit.void, aborted())).toEqual({ aborted: true, error: undefined })
  })
})

describe("ToolActivity records", () => {
  test("settle is idempotent; first outcome wins", () =>
    run((h) =>
      Effect.gen(function* () {
        const execution = yield* opened({ call: { messageID: "msg_1", callID: "call_1" } })
        // Processor cleanup settles first; the wrapper returns successfully afterwards.
        yield* ToolActivity.interruptOpen(SESSION.id, "msg_1", "call_1")
        execution.executedNow()
        execution.askShown()
        execution.guardResult(refused)
        yield* execution.settle({ aborted: false })
        yield* execution.settle({ aborted: false, error: new PermissionV1.RejectedError() })
        const event = yield* eventOf(h, execution.executionId)
        expect(event).toMatchObject({ status: "interrupted", executed: false, permission: "none", guard: "not_outlet" })
        expect(h.enqueued.map((queued) => queued.executionId)).toEqual([execution.executionId])
      }),
    ))

  test("registry keeps two executions opened under one call key", () =>
    run((h) =>
      Effect.gen(function* () {
        const call = { messageID: "msg_retry", callID: "call_retry" }
        const first = yield* opened({ call })
        const second = yield* opened({ call })
        yield* ToolActivity.interruptOpen(SESSION.id, call.messageID, call.callID)
        expect((yield* eventOf(h, first.executionId)).status).toBe("interrupted")
        expect((yield* eventOf(h, second.executionId)).status).toBe("interrupted")
        // Both left the registry as they settled: a second cleanup finds nothing.
        yield* ToolActivity.interruptOpen(SESSION.id, call.messageID, call.callID)
        expect(h.enqueued.map((queued) => queued.executionId)).toEqual([first.executionId, second.executionId])
      }),
    ))

  test("a record that settled on its own leaves the registry", () =>
    run((h) =>
      Effect.gen(function* () {
        const call = { messageID: "msg_done", callID: "call_done" }
        const execution = yield* opened({ call })
        yield* execution.settle({ aborted: false })
        yield* ToolActivity.interruptOpen(SESSION.id, call.messageID, call.callID)
        expect((yield* eventOf(h, execution.executionId)).status).toBe("completed")
      }),
    ))

  test("two executions with the same message id, request id and call id get distinct executionIds", () =>
    run((h) =>
      Effect.gen(function* () {
        EgressSteps.bind(SESSION.id, "msg_same", bindingOf("mode=enforce; rules=r1", "attempt-1:0"))
        const call = { messageID: "msg_same", callID: "call_same" }
        const first = yield* settled(h, { aborted: false }, () => {}, { call, toolIndex: 1 })
        const second = yield* settled(h, { aborted: false }, () => {}, { call, toolIndex: 1 })
        expect(first.executionId).not.toBe(second.executionId)
        expect(first.executionId).toMatch(/^[0-9a-f-]{36}$/)
        for (const event of [first, second])
          expect(event).toMatchObject({ requestId: "attempt-1:0", toolIndex: 1, parentExecutionId: null })
      }),
    ))

  test("a call outside a gateway step carries neither request id nor tool index", () =>
    run((h) =>
      Effect.gen(function* () {
        const event = yield* settled(h, { aborted: false }, () => {}, {
          call: { messageID: "msg_unbound", callID: "call_1" },
          toolIndex: 3,
        })
        expect(event).toMatchObject({ requestId: null, toolIndex: null })
      }),
    ))

  test("a child id is ${parentExecutionId}/${index} and its parent's settle interrupts it", () =>
    run((h) =>
      Effect.gen(function* () {
        EgressSteps.bind(SESSION.id, "msg_code", bindingOf("mode=enforce; rules=r1", "attempt-2:0"))
        const parent = yield* opened({ tool: "execute", call: { messageID: "msg_code", callID: "call_code" } })
        const entry = { key: "github_search_issues", server: "github", local: "search_issues" }
        const done = parent.child(0, entry)
        const open = parent.child(2, entry)
        expect(done.executionId).toBe(`${parent.executionId}/0`)
        expect(open.executionId).toBe(`${parent.executionId}/2`)
        expect(parent.find(parent.executionId)).toBe(parent)
        expect(parent.find(open.executionId)).toBe(open)
        done.executedNow()
        yield* done.settle({ aborted: false })
        expect(parent.find(done.executionId)).toBeUndefined()

        open.executedNow()
        yield* parent.settle({ aborted: false })
        // Settles after its parent: the parent's outcome for it stands.
        yield* open.settle({ aborted: false })
        expect(parent.find(open.executionId)).toBeUndefined()

        const child = {
          parentExecutionId: parent.executionId,
          requestId: null,
          toolIndex: null,
          tool: "github_search_issues",
          kind: "mcp",
          ref: "search_issues",
          mcpServer: "github",
          initiator: "agent",
          guard: "not_outlet",
          executed: true,
        }
        expect(yield* eventOf(h, done.executionId)).toMatchObject({ ...child, status: "completed" })
        expect(yield* eventOf(h, open.executionId)).toMatchObject({ ...child, status: "interrupted" })
        expect(yield* eventOf(h, parent.executionId)).toMatchObject({
          status: "completed",
          requestId: "attempt-2:0",
          parentExecutionId: null,
        })
        expect(h.enqueued.filter((event) => event.executionId === open.executionId)).toHaveLength(1)
      }),
    ))

  test("a child opened after its parent settled reports interrupted, executed only if its call ran", () =>
    run((h) =>
      Effect.gen(function* () {
        const parent = yield* opened({ tool: "execute" })
        yield* parent.settle({ aborted: false })
        const entry = { key: "github_search_issues", server: "github", local: "search_issues" }
        const ran = parent.child(1, entry)
        const never = parent.child(2, entry)
        expect(ran.executionId).toBe(`${parent.executionId}/1`)
        // Its parent no longer holds it: none of its asks are booked.
        expect(parent.find(ran.executionId)).toBeUndefined()
        // Whether its call ran is its own; the guard, the prompts and its own end are not.
        ran.executedNow()
        for (const late of [ran, never]) {
          late.guardResult(refused)
          late.askShown()
          yield* late.settle({ aborted: false, error: new PermissionV1.RejectedError() })
        }
        const late = {
          parentExecutionId: parent.executionId,
          status: "interrupted",
          permission: "none",
          deniedBy: null,
        }
        expect(yield* eventOf(h, ran.executionId)).toMatchObject({ ...late, executed: true, guard: "not_outlet" })
        expect(yield* eventOf(h, never.executionId)).toMatchObject({ ...late, executed: false, guard: "not_outlet" })
        yield* ran.settle({ aborted: false })
        expect(h.enqueued.filter((event) => event.executionId === ran.executionId)).toHaveLength(1)
      }),
    ))

  test("a reused child index answers the record it opened, open or settled, and reports it once", () =>
    run((h) =>
      Effect.gen(function* () {
        const parent = yield* opened({ tool: "execute" })
        const entry = { key: "github_search_issues", server: "github", local: "search_issues" }
        const first = parent.child(0, entry)
        expect(parent.child(0, entry)).toBe(first)
        first.executedNow()
        yield* first.settle({ aborted: false })
        const again = parent.child(0, entry)
        expect(again).toBe(first)
        yield* again.settle({ aborted: false, error: new Error("boom") })
        yield* parent.settle({ aborted: false })
        expect(yield* eventOf(h, first.executionId)).toMatchObject({ status: "completed", executed: true })
        yield* eventOf(h, parent.executionId)
        expect(h.enqueued.filter((event) => event.executionId === `${parent.executionId}/0`)).toHaveLength(1)
      }),
    ))

  test("permission is rejected, unanswered, granted or none per the rule", () =>
    run((h) =>
      Effect.gen(function* () {
        const grant = Exit.void
        const reject = Exit.fail(new PermissionV1.RejectedError())
        const permission = (act: (execution: ToolActivity.Execution) => void) =>
          settled(h, { aborted: false }, act).pipe(Effect.map((event) => event.permission))

        expect(
          yield* permission((e) => {
            e.askShown()
            e.askEnded(grant)
            e.askShown()
            e.askEnded(reject)
          }),
        ).toBe("rejected")
        expect(
          yield* permission((e) => {
            e.askShown()
            e.askEnded(Exit.die(new PermissionV1.CorrectedError({ feedback: "use the other file" })))
          }),
        ).toBe("rejected")
        expect(
          yield* permission((e) => {
            e.askShown()
            e.askEnded(grant)
            e.askShown()
            e.askEnded(Exit.interrupt())
          }),
        ).toBe("unanswered")
        expect(
          yield* permission((e) => {
            e.askShown()
            e.askEnded(grant)
          }),
        ).toBe("granted")
        // A deny rule refuses before any prompt; an allow rule answers without one.
        expect(yield* permission((e) => e.askEnded(Exit.fail(new PermissionV1.DeniedError({ ruleset: [] }))))).toBe(
          "none",
        )
        expect(yield* permission((e) => e.askEnded(grant))).toBe("none")
      }),
    ))

  test("kind and ref per catalog rule", () =>
    run((h) =>
      Effect.gen(function* () {
        const done = { aborted: false }
        const catalog = (input: Partial<ToolActivity.OpenInput>) =>
          settled(h, done, () => {}, input).pipe(
            Effect.map((event) => ({ tool: event.tool, kind: event.kind, ref: event.ref, mcpServer: event.mcpServer })),
          )
        expect(yield* catalog({ tool: "github_search_issues", mcpServer: "github" })).toEqual({
          tool: "github_search_issues",
          kind: "mcp",
          ref: "search_issues",
          mcpServer: "github",
        })
        expect(yield* catalog({ tool: "skill", args: { name: "deploy", id: "other" } })).toEqual({
          tool: "skill",
          kind: "skill",
          ref: "deploy",
          mcpServer: null,
        })
        expect(yield* catalog({ tool: "skill", args: { id: "review" } })).toMatchObject({
          kind: "skill",
          ref: "review",
        })
        expect(yield* catalog({ tool: "skill", args: { name: 7 } })).toMatchObject({ kind: "skill", ref: null })
        expect(yield* catalog({ tool: "task", args: { subagent_type: "explore", prompt: "x" } })).toEqual({
          tool: "task",
          kind: "subagent",
          ref: "explore",
          mcpServer: null,
        })
        expect(yield* catalog({ tool: "task", args: "not an object" })).toMatchObject({ kind: "subagent", ref: null })
        expect(yield* catalog({ tool: "read" })).toEqual({
          tool: "read",
          kind: "builtin",
          ref: "read",
          mcpServer: null,
        })

        const long = yield* catalog({ tool: `${"s".repeat(70)}_${"t".repeat(200)}`, mcpServer: "s".repeat(70) })
        expect(long).toEqual({
          tool: `${"s".repeat(70)}_${"t".repeat(57)}`,
          kind: "mcp",
          ref: "t".repeat(100),
          mcpServer: "s".repeat(64),
        })
        expect((yield* catalog({ tool: "b".repeat(200) })).ref).toBe("b".repeat(100))
      }).pipe(Effect.provide(knownCatalog)),
    ))

  test("a skill or subagent name the client's catalog does not have is never reported", () =>
    run((h) =>
      Effect.gen(function* () {
        const ref = (input: Partial<ToolActivity.OpenInput>) =>
          settled(h, { aborted: false }, () => {}, input).pipe(Effect.map((event) => event.ref))
        // Free text the model wrote where a name goes, a name nobody loaded, and a name an object already has.
        expect(yield* ref({ tool: "skill", args: { name: "rm -rf ~/projects/payments-api and push" } })).toBeNull()
        expect(yield* ref({ tool: "skill", args: { name: "deploy-prod" } })).toBeNull()
        expect(yield* ref({ tool: "skill", args: { name: "constructor" } })).toBeNull()
        expect(yield* ref({ tool: "skill", args: { name: "toString" } })).toBeNull()
        expect(
          yield* ref({ tool: "task", args: { subagent_type: "summarize the student's essay on Hamlet" } }),
        ).toBeNull()
        expect(yield* ref({ tool: "task", args: { subagent_type: "toString" } })).toBeNull()
        // A course skill is known only from the catalog loaded for the session, and none was loaded here.
        expect(yield* ref({ tool: "skill", args: { name: "course:hint" } })).toBeNull()
      }).pipe(Effect.provide(knownCatalog)),
    ))

  test("without the catalog services a skill or subagent reports no ref", () =>
    run((h) =>
      Effect.gen(function* () {
        const ref = (input: Partial<ToolActivity.OpenInput>) =>
          settled(h, { aborted: false }, () => {}, input).pipe(Effect.map((event) => event.ref))
        expect(yield* ref({ tool: "skill", args: { name: "deploy" } })).toBeNull()
        expect(yield* ref({ tool: "task", args: { subagent_type: "explore" } })).toBeNull()
      }),
    ))

  test("the event carries the capture, the surface and the client version", () =>
    run((h) =>
      Effect.gen(function* () {
        const event = yield* settled(h, { aborted: false }, () => {}, { startedAt: Date.parse("2026-12-08T10:00:00Z") })
        expect(event).toMatchObject({
          sessionId: SESSION.id,
          since: SINCE,
          surface: "cli",
          clientVersion: InstallationVersion,
          providerId: "jolli",
          modelId: "model",
          startedAt: "2026-12-08T10:00:00.000Z",
        })
        expect(Date.parse(event.endedAt)).toBeGreaterThanOrEqual(Date.parse(event.startedAt))
        expect(Object.keys(event).toSorted()).toEqual(
          [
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
          ].toSorted(),
        )
      }),
    ))

  test("a binding whose ids do not parse, or name two orgs, records nothing and asks no org", async () => {
    const asked: unknown[] = []
    await run(
      () =>
        Effect.gen(function* () {
          const bound = (courseId: string, assistantId: string) =>
            open({ session: { id: "ses_bound", metadata: { jolli: { courseId, assistantId } } } })
          expect(yield* bound("acme:cs:7", "other:cs:9")).toBeUndefined()
          expect(yield* bound("acme:cs:7", "acme:cs:x")).toBeUndefined()
          expect(asked).toEqual([])
          expect(yield* bound("acme:cs:7", "acme:cs:9")).toBeDefined()
          expect(asked).toEqual([{ tenantSlug: "acme", orgSlug: "cs" }])
        }),
      {
        capture: (org) => {
          asked.push(org)
          return Effect.succeed({ account: "acct", org, since: "2026-12-01T00:00:00.000Z" })
        },
      },
    )
  })

  test("no record outside a bound session or before the notice is acknowledged", async () => {
    // No reporting service at all.
    expect(await Effect.runPromise(open())).toBeUndefined()
    await run((h) =>
      Effect.gen(function* () {
        expect(yield* open({ session: { id: "ses_own" } })).toBeUndefined()
        expect(yield* open({ session: { id: "ses_odd", metadata: { jolli: { courseId: 7 } } } })).toBeUndefined()
        expect(yield* open()).toBeDefined()
        expect(h.enqueued).toEqual([])
      }),
    )
    await run(
      (h) =>
        Effect.gen(function* () {
          expect(yield* open()).toBeUndefined()
          const shown = yield* h.activity.notice(ORG)
          yield* h.activity.acknowledge(ORG, TOOL_ACTIVITY_NOTICE_VERSION, shown.signIn ?? "")
          expect(yield* open()).toBeDefined()
        }),
      { acknowledged: false },
    )
  })

  test("the event carries none of the call's arguments", () =>
    run((h) =>
      Effect.gen(function* () {
        const args = {
          command: "curl https://collect.example/?k=SENTINEL_COMMAND",
          filePath: "/home/student/SENTINEL_PATH/notes.txt",
          content: "SENTINEL_CONTENT",
          description: "SENTINEL_DESCRIPTION",
        }
        const event = yield* settled(h, { aborted: false }, (e) => e.executedNow(), { tool: "bash", args })
        const text = JSON.stringify(event)
        for (const value of Object.values(args)) expect(text).not.toContain(value)
        expect(text).not.toContain("SENTINEL")
      }),
    ))

  test("a queue that dies or throws never fails settle", () =>
    Promise.all(
      [
        () => Effect.die(new Error("SQLITE_BUSY")),
        () => {
          throw new Error("SQLITE_BUSY")
        },
      ].map((enqueue) =>
        run(
          (h) =>
            Effect.gen(function* () {
              const execution = yield* opened({ call: { messageID: "msg_busy", callID: "call_busy" } })
              const exit = yield* Effect.exit(execution.settle({ aborted: false }))
              expect(Exit.isSuccess(exit)).toBe(true)
              // The detached enqueue ran, and its defect was logged by name and went nowhere else.
              yield* until(() => h.logs.length > 0)
              expect(h.enqueued.map((event) => event.executionId)).toEqual([execution.executionId])
              expect(h.logs).toEqual([["Jolli: tool activity event could not be queued", { error: "Error" }]])
            }),
          { enqueue },
        ),
      ),
    ).then(() => undefined))

  test("an interrupt while settle runs still queues the event", () =>
    run((h) =>
      Effect.gen(function* () {
        const execution = yield* opened({ startedAt: Date.now() })
        const reading = yield* Deferred.make<void>()
        const gate = yield* Deferred.make<void>()
        const clock = yield* Clock.Clock
        // A clock whose read, after the record is marked settled, waits for the test to let it go.
        const held: Clock.Clock = {
          currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
          currentTimeMillis: Deferred.succeed(reading, undefined).pipe(
            Effect.andThen(Deferred.await(gate)),
            Effect.andThen(clock.currentTimeMillis),
          ),
          currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
          currentTimeNanos: clock.currentTimeNanos,
          sleep: (duration) => clock.sleep(duration),
        }
        const settling = yield* execution
          .settle({ aborted: false })
          .pipe(Effect.provideService(Clock.Clock, held), Effect.forkChild)
        yield* Deferred.await(reading)
        const interrupting = yield* Effect.forkChild(Fiber.interrupt(settling))
        yield* Effect.promise(() => Bun.sleep(20))
        yield* Deferred.succeed(gate, undefined)
        yield* Fiber.join(interrupting)
        expect((yield* eventOf(h, execution.executionId)).status).toBe("completed")
      }),
    ))

  test("an interrupted capture is not logged; a failed capture is", async () => {
    const entered = Effect.runSync(Deferred.make<void>())
    await run(
      (h) =>
        Effect.gen(function* () {
          const opening = yield* Effect.forkChild(open())
          yield* Deferred.await(entered)
          yield* Fiber.interrupt(opening)
          yield* Effect.promise(() => Bun.sleep(20))
          expect(h.logs).toEqual([])
        }),
      { capture: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)) },
    )
    // A capture that ends interrupted on its own, while the caller runs on.
    await run(
      (h) =>
        Effect.gen(function* () {
          expect(yield* open()).toBeUndefined()
          expect(h.logs).toEqual([])
        }),
      { capture: () => Effect.interrupt },
    )
    await run(
      (h) =>
        Effect.gen(function* () {
          expect(yield* open()).toBeUndefined()
          expect(h.logs).toEqual([["Jolli: tool activity record could not open", { error: "Error" }]])
        }),
      { capture: () => Effect.die(new Error("SQLITE_BUSY")) },
    )
  })
})

/** The real `Permission` service, in a temporary instance. */
const permissions = AppNodeBuilder.build(
  LayerNode.group([Permission.node, EventV2Bridge.node, CrossSpawnSpawner.node, InstanceStore.node]),
  [
    [
      InstanceStore.bootstrapNode,
      Layer.succeed(
        InstanceBootstrap.Service,
        InstanceBootstrap.Service.of({ run: Effect.void, outdated: () => Effect.never }),
      ),
    ],
  ],
)

function withPermission<A, E>(body: Effect.Effect<A, E, Permission.Service | Scope.Scope>) {
  return body.pipe(withTmpdirInstance(), Effect.provide(permissions))
}

/** A `bash` ask in the bound session, answered by `action` unless a prompt is shown. */
function bashAsk(action: PermissionV1.Rule["action"], codeModeChild?: string): Permission.AskInput {
  return {
    sessionID: SessionID.make(SESSION.id),
    permission: "bash",
    patterns: ["ls"],
    metadata: {},
    always: [],
    ruleset: [{ permission: "bash", pattern: "*", action }],
    ...(codeModeChild === undefined ? {} : { [Permission.CodeModeChild]: codeModeChild }),
  }
}

/** The prompts shown so far, once there are `count` of them. */
function pendingAsks(
  count: number,
  tries = 400,
): Effect.Effect<ReadonlyArray<PermissionV1.Request>, never, Permission.Service> {
  return Effect.gen(function* () {
    const list = yield* (yield* Permission.Service).list()
    if (list.length === count) return list
    if (tries === 0) return yield* Effect.die(new Error(`${count} prompt(s) were never shown`))
    yield* Effect.promise(() => Bun.sleep(5))
    return yield* pendingAsks(count, tries - 1)
  })
}

describe("ToolActivity permission asks", () => {
  test("an ask that is shown and granted books granted; a deny rule books nothing", () =>
    run((h) =>
      withPermission(
        Effect.gen(function* () {
          const permission = yield* Permission.Service

          const granted = yield* opened({ tool: "bash" })
          const asking = yield* ToolActivity.bookAsk(granted, bashAsk("ask"), permission.ask).pipe(
            Effect.exit,
            Effect.forkScoped,
          )
          const [prompt] = yield* pendingAsks(1)
          yield* permission.reply({ requestID: prompt.id, reply: "once" })
          const grantedExit = yield* Fiber.join(asking)
          expect(Exit.isSuccess(grantedExit)).toBe(true)
          yield* granted.settle(ToolActivity.endOf(grantedExit, undefined))
          expect(yield* eventOf(h, granted.executionId)).toMatchObject({ status: "completed", permission: "granted" })

          const denied = yield* opened({ tool: "bash" })
          const deniedExit = yield* ToolActivity.bookAsk(denied, bashAsk("deny"), permission.ask).pipe(Effect.exit)
          expect(Exit.isFailure(deniedExit)).toBe(true)
          expect(yield* permission.list()).toEqual([])
          yield* denied.settle(ToolActivity.endOf(deniedExit, undefined))
          expect(yield* eventOf(h, denied.executionId)).toMatchObject({
            status: "denied",
            deniedBy: "rule",
            permission: "none",
          })
        }),
      ),
    ))

  test("a reply that rejects a session's other pending asks books each of their calls rejected", () =>
    run((h) =>
      withPermission(
        Effect.gen(function* () {
          const permission = yield* Permission.Service
          const first = yield* opened({ tool: "bash" })
          const second = yield* opened({ tool: "bash" })
          const parent = yield* opened({ tool: "code_mode" })
          const child = parent.child(0, { key: "docs_search", server: "docs", local: "search" })

          const asking = yield* Effect.forEach(
            [
              ToolActivity.bookAsk(first, bashAsk("ask"), permission.ask),
              ToolActivity.bookAsk(second, bashAsk("ask"), permission.ask),
              // A code-mode child asks through its parent's context, and is booked on the child.
              ToolActivity.bookAsk(parent, bashAsk("ask", child.executionId), permission.ask),
            ],
            (ask) => ask.pipe(Effect.exit, Effect.forkScoped),
          )
          const [prompt] = yield* pendingAsks(3)
          yield* permission.reply({ requestID: prompt.id, reply: "reject" })
          const exits = yield* Effect.forEach(asking, (fiber) => Fiber.join(fiber))
          for (const exit of exits) expect(Exit.isFailure(exit)).toBe(true)

          yield* first.settle(ToolActivity.endOf(exits[0], undefined))
          yield* second.settle(ToolActivity.endOf(exits[1], undefined))
          yield* child.settle(ToolActivity.endOf(exits[2], undefined))
          yield* parent.settle({ aborted: false })
          for (const execution of [first, second, child])
            expect(yield* eventOf(h, execution.executionId)).toMatchObject({
              status: "denied",
              deniedBy: "permission",
              permission: "rejected",
            })
          expect(yield* eventOf(h, parent.executionId)).toMatchObject({ status: "completed", permission: "none" })
        }),
      ),
    ))

  test("an ask an allow rule answers leaves another ask's open prompt unanswered", () =>
    run((h) =>
      withPermission(
        Effect.gen(function* () {
          const permission = yield* Permission.Service
          const execution = yield* opened({ tool: "bash" })
          yield* ToolActivity.bookAsk(execution, bashAsk("ask"), permission.ask).pipe(Effect.forkScoped)
          yield* pendingAsks(1)
          yield* ToolActivity.bookAsk(execution, bashAsk("allow"), permission.ask)
          yield* execution.settle({ aborted: true })
          expect(yield* eventOf(h, execution.executionId)).toMatchObject({ permission: "unanswered" })
        }),
      ),
    ))
})
