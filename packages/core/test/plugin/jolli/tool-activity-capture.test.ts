import { AbsolutePath } from "@opencode/core/schema"
import { describe, expect } from "bun:test"
import { Context, Deferred, Effect, Layer, Scope } from "effect"
import { TestClock } from "effect/testing"
import { HttpClient, HttpClientResponse } from "effect/http"
import type { JolliToolActivityEvent } from "@opencode/jolli/tool-activity-event"
import { Agent } from "@opencode/schema/agent"
import { SessionMessage } from "@opencode/schema/session-message"
import { Tool as ToolSchema } from "@opencode/schema/tool"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Database } from "../../../src/database/database.js"
import { Permission } from "../../../src/permission.js"
import { Tool } from "../../../src/tool.js"
import { QuestionTool } from "../../../src/tool/plugin/question.js"
import type { AccountIdentity } from "../../../src/plugin/jolli/gateway-auth.js"
import { SessionRequestContext } from "../../../src/session/request-context.js"
import { JolliCourseToolPolicy } from "../../../src/plugin/jolli/course-tool-policy.js"
import { JolliToolActivity } from "../../../src/plugin/jolli/tool-activity.js"
import { JolliToolActivityCapture } from "../../../src/plugin/jolli/tool-activity-capture.js"
import { JolliToolActivityQueue } from "../../../src/plugin/jolli/tool-activity-queue.js"
import { Isolation } from "../../../src/isolation.js"
import { Bus } from "../../../src/bus.js"
import { Flag } from "../../../src/flag.js"
import { Location } from "../../../src/location.js"
import { Session } from "../../../src/session.js"
import { SessionEvent } from "../../../src/session/event.js"
import { it, testEffect } from "../../lib/effect.js"
import { JolliEgressSteps } from "../../../src/plugin/jolli/egress-step.js"
import { PluginHooks } from "../../../src/plugin/hooks.js"
import { makePluginTestLayer } from "../fixture.js"
import { host } from "../host.js"

const T0 = Date.parse("2026-12-07T12:00:00.000Z")
const ORG = { tenantSlug: "acme", orgSlug: "cs" }
const SESSION = Session.ID.make("ses_capture")
const MESSAGE = SessionMessage.ID.make("msg_capture")
const AGENT = Agent.ID.make("build")

const student: AccountIdentity = {
  generation: "generation-1",
  deployment: "https://auth.jolli.ai",
  tenant: "https://acme.jolli.ai",
  cacheIdentity: "cache-1",
  subject: "usr_1",
  connection: { type: "credential", id: "crd_1" as never, label: "Jolli", method: "oauth" },
  source: "stored",
}

/** The gateway: settings on, and every upload recorded as the bytes it carried. */
function gateway() {
  const posts: { text: string; events: JolliToolActivityEvent.ToolEvent[] }[] = []
  const layer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        if (request.method === "GET")
          return HttpClientResponse.fromWeb(request, Response.json({ enabled: true, since: "s1" }))
        const text = request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : ""
        posts.push({ text, events: JSON.parse(text).events })
        return HttpClientResponse.fromWeb(
          request,
          Response.json({ accepted: 1, duplicates: 0, rejected: {}, since: "s1" }),
        )
      }),
    ),
  )
  return { posts, layer }
}

/** The assistant message whose tool parts order the calls, as the runner persisted it. */
const assistant = (calls: ReadonlyArray<readonly [id: string, name: string]>) =>
  ({
    type: "assistant",
    model: { providerID: "jolli-anthropic", id: "claude-sonnet" },
    content: calls.map(([id, name]) => ({ type: "tool", id, name, state: { status: "running" } })),
  }) as unknown as SessionMessage.MediaInfo

interface Fixture {
  readonly capture: Effect.Success<ReturnType<typeof JolliToolActivityCapture.make>>
  readonly activity: JolliToolActivity.Interface
  readonly posts: ReturnType<typeof gateway>["posts"]
  readonly queued: () => Effect.Effect<ReadonlyArray<string>>
}

function setup(
  database: Database.Interface,
  options: {
    readonly bound?: boolean
    readonly calls?: ReadonlyArray<readonly [string, string]>
    readonly binding?: JolliToolActivityCapture.Options["binding"]
  } = {},
) {
  return Effect.gen(function* () {
    const fake = gateway()
    const activity = yield* JolliToolActivity.make({
      auth: {
        current: () => Effect.succeed(student),
        request: (scope) =>
          Effect.succeed({
            identity: student,
            request: {
              origin: "https://acme.jolli.ai",
              token: "access",
              identity: "cache-1",
              ...(scope ? { scope } : {}),
            },
          }),
        refused: () => Effect.succeed(undefined),
      },
      queue: JolliToolActivityQueue.make(database),
      http: fake.layer,
      deviceClock: { read: () => ({ boot: "boot", base: 0 }), load: Effect.void },
    })
    const shown = yield* activity.notice(ORG)
    yield* activity.acknowledge(ORG, shown.version, shown.signIn!)
    yield* activity.gatewayKnown(SESSION)
    const capture = yield* JolliToolActivityCapture.make({
      activity,
      enabled: Effect.succeed(true),
      binding: options.binding ?? (() => Effect.succeed(options.bound === false ? (false as const) : ORG)),
      message: () => Effect.succeed(assistant(options.calls ?? [["call_1", "bash"]])),
      requestId: Effect.succeed("req-gateway-1"),
      mcpServers: Effect.succeed(new Map([["github_search_code", "github"]])),
      surface: "cli",
      clientVersion: "2.4.3",
    })
    const queue = JolliToolActivityQueue.make(database)
    const queued = () =>
      queue
        .take({
          account: JolliToolActivityQueue.accountKey(student),
          scope: "acme:cs",
          since: "s1",
          now: Number.MAX_SAFE_INTEGER - 1,
        })
        .pipe(Effect.map((rows) => rows.map((row) => row.event.executionId)))
    return { capture, activity, posts: fake.posts, queued } satisfies Fixture
  })
}

const before = (id = "call_1", tool = "bash", input: unknown = {}) => ({
  tool,
  codemode: false,
  sessionID: SESSION,
  agent: AGENT,
  messageID: MESSAGE,
  id: ToolSchema.CallID.make(id),
  input,
})

const completed = (id = "call_1", tool = "bash", input: unknown = {}, text = "ok") => ({
  ...before(id, tool, input),
  status: "completed" as const,
  result: { content: [{ type: "text" as const, text }] },
})

const failed = (error: Tool.Error, id = "call_1", tool = "bash") => ({
  ...before(id, tool),
  status: "error" as const,
  error,
})

/** Waits, in real time, for the background settle to have queued `count` events, then sends them. */
const sent = (fixture: Fixture, count: number) =>
  Effect.gen(function* () {
    for (let tries = 0; tries < 400 && fixture.posts.flatMap((post) => post.events).length < count; tries++) {
      yield* fixture.activity.flush()
      yield* TestClock.withLive(Effect.sleep("5 millis"))
    }
    return fixture.posts.flatMap((post) => post.events)
  })

const at = <A, E>(body: (database: Database.Interface) => Effect.Effect<A, E, Scope.Scope>) =>
  TestClock.setTime(T0).pipe(
    Effect.andThen(
      Effect.gen(function* () {
        return yield* body(yield* Database.Service)
      }).pipe(
        Effect.provide(Database.layer({ path: ":memory:" })),
        Effect.provideService(Global.Service, Global.make({})),
      ),
    ),
  )

describe("capture from the tool execution lifecycle", () => {
  it.effect(
    "a call is reported from its start to its end with metadata only: no command, path, content or message",
    () =>
      at((database) =>
        Effect.gen(function* () {
          const fixture = yield* setup(database, {
            calls: [
              ["call_0", "bash"],
              ["call_1", "bash"],
            ],
          })
          const input = { command: "cat /home/student/secret.txt && rm -rf build", description: "Show the secret" }
          yield* fixture.capture.before(before("call_1", "bash", input))
          yield* TestClock.adjust("1500 millis")
          yield* fixture.capture.after(completed("call_1", "bash", input, "TOP SECRET FILE CONTENT"))
          const [event] = yield* sent(fixture, 1)
          expect(event).toMatchObject({
            sessionId: SESSION,
            parentExecutionId: null,
            requestId: "req-gateway-1",
            // The second `bash` of its step.
            toolIndex: 1,
            tool: "bash",
            kind: "builtin",
            ref: "bash",
            mcpServer: null,
            initiator: "agent",
            status: "completed",
            executed: true,
            permission: "none",
            deniedBy: null,
            guard: "not_applicable",
            startedAt: "2026-12-07T12:00:00.000Z",
            endedAt: "2026-12-07T12:00:01.500Z",
            providerId: "jolli-anthropic",
            modelId: "claude-sonnet",
            surface: "cli",
            clientVersion: "2.4.3",
            since: "s1",
          })
          // Its own id, never the call's.
          expect(event.executionId).toMatch(/^[0-9a-f-]{36}$/)
          const wire = fixture.posts.map((post) => post.text).join("\n")
          for (const secret of [
            "secret.txt",
            "rm -rf",
            "cat ",
            "TOP SECRET",
            "Show the secret",
            "/home/student",
            "call_1",
          ])
            expect(wire).not.toContain(secret)
        }),
      ),
  )

  it.effect("denials and failures are told apart by the error the tool returned", () =>
    at((database) =>
      Effect.gen(function* () {
        const fixture = yield* setup(database, {
          calls: [
            ["rule", "bash"],
            ["declined", "bash"],
            ["question", "question"],
            ["broken", "bash"],
          ],
        })
        const error = (cause: unknown) => new Tool.Error({ message: "refused", error: cause })
        const cases = [
          ["rule", "bash", error(new Permission.BlockedError({ rules: [], permission: "bash", resources: [] }))],
          ["declined", "bash", error(new Permission.CorrectedError({ feedback: "not now" }))],
          ["question", "question", error(new QuestionTool.CancelledError({}))],
          ["broken", "bash", new Tool.Error({ message: "exit 1" })],
        ] as const
        for (const [id, tool, cause] of cases) {
          yield* fixture.capture.before(before(id, tool))
          yield* fixture.capture.after(failed(cause, id, tool))
        }
        const events = yield* sent(fixture, 4)
        expect(events.map((event) => [event.tool, event.status, event.deniedBy, event.executed])).toEqual([
          ["bash", "denied", "rule", false],
          ["bash", "denied", "permission", false],
          ["question", "denied", "question", false],
          ["bash", "failed", null, true],
        ])
      }),
    ),
  )

  it.effect(
    "a call the step cut off settles from its failure event: interrupted, declined, or refused before it ran",
    () =>
      at((database) =>
        Effect.gen(function* () {
          const fixture = yield* setup(database, {
            calls: [
              ["running", "bash"],
              ["asked", "bash"],
              ["refused", "bash"],
            ],
          })
          const data = (id: string) => ({ sessionID: SESSION, assistantMessageID: MESSAGE, id })
          // Interrupted while it ran, with a prompt it was granted.
          yield* fixture.capture.before(before("running"))
          yield* fixture.capture.permissionAsked({
            id: Permission.ID.make("per_1"),
            sessionID: SESSION,
            action: "bash",
            resources: [],
            source: { type: "tool", messageID: MESSAGE, id: "running" },
          })
          yield* fixture.capture.permissionReplied({ requestID: "per_1", reply: "once" })
          yield* fixture.capture.cutOff(data("running"), "aborted")
          // A plain decline ends the step: the call never ran.
          yield* fixture.capture.before(before("asked"))
          yield* fixture.capture.permissionAsked({
            id: Permission.ID.make("per_2"),
            sessionID: SESSION,
            action: "bash",
            resources: [],
            source: { type: "tool", messageID: MESSAGE, id: "asked" },
          })
          yield* fixture.capture.permissionReplied({ requestID: "per_2", reply: "reject" })
          yield* fixture.capture.cutOff(data("asked"), "aborted")
          // Another plugin refused it before it ran.
          yield* fixture.capture.before(before("refused"))
          yield* fixture.capture.cutOff(data("refused"), "tool.execution")
          // A terminal event for a call already settled by its own end changes nothing.
          yield* fixture.capture.cutOff(data("running"), "aborted")
          const events = yield* sent(fixture, 3)
          expect(events.map((event) => [event.status, event.deniedBy, event.permission, event.executed])).toEqual([
            ["interrupted", null, "granted", true],
            ["denied", "permission", "rejected", false],
            ["failed", null, "none", false],
          ])
          expect(fixture.capture.open()).toBe(0)
        }),
      ),
  )

  it.effect("a prompt left open when the call is cut off is unanswered", () =>
    at((database) =>
      Effect.gen(function* () {
        const fixture = yield* setup(database)
        yield* fixture.capture.before(before())
        yield* fixture.capture.permissionAsked({
          id: Permission.ID.make("per_3"),
          sessionID: SESSION,
          action: "bash",
          resources: [],
          source: { type: "tool", messageID: MESSAGE, id: "call_1" },
        })
        yield* fixture.capture.cutOff({ sessionID: SESSION, assistantMessageID: MESSAGE, id: "call_1" }, "aborted")
        expect((yield* sent(fixture, 1)).map((event) => [event.status, event.permission])).toEqual([
          ["interrupted", "unanswered"],
        ])
      }),
    ),
  )

  it.effect("an MCP call names its server and its own name", () =>
    at((database) =>
      Effect.gen(function* () {
        const fixture = yield* setup(database, { calls: [["call_1", "github_search_code"]] })
        yield* fixture.capture.before(before("call_1", "github_search_code"))
        yield* fixture.capture.after(completed("call_1", "github_search_code"))
        expect((yield* sent(fixture, 1))[0]).toMatchObject({ kind: "mcp", mcpServer: "github", ref: "search_code" })
      }),
    ),
  )

  it.effect("records the first request as executed when a webfetch redirect is refused", () =>
    at((database) =>
      Effect.gen(function* () {
        const fixture = yield* setup(database, {
          calls: [
            ["first", "webfetch"],
            ["redirect", "webfetch"],
            ["rule", "webfetch"],
          ],
        })
        const envelope = {
          kind: "primary" as const,
          requestID: "request",
          step: 0,
          attempt: 0,
          session: { id: SESSION, location: { directory: AbsolutePath.make(process.cwd()) } },
          sources: [],
        }
        for (const id of ["first", "redirect", "rule"]) {
          yield* fixture.capture
            .before(before(id, "webfetch"))
            .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, envelope))
          JolliEgressSteps.record(envelope, id, "not_outlet")
          if (id !== "first") JolliEgressSteps.markSent(envelope, id)
          if (id === "rule") {
            const cause = new Permission.BlockedError({ rules: [], permission: "webfetch", resources: [] })
            yield* fixture.capture.after(failed(new Tool.Error({ message: "denied", error: cause }), id, "webfetch"))
            continue
          }
          JolliEgressSteps.record(envelope, id, "refused", "closed")
          yield* fixture.capture.after(failed(new Tool.Error({ message: "refused" }), id, "webfetch"))
        }
        expect((yield* sent(fixture, 3)).map((event) => [event.status, event.deniedBy, event.executed])).toEqual([
          ["denied", "guard", false],
          ["denied", "guard", true],
          ["denied", "rule", true],
        ])
      }),
    ),
  )

  it.effect("uses the step directory to attribute connectors even after execution leaves that step", () =>
    at((database) =>
      Effect.gen(function* () {
        const tool = "jolliedu_google_calendar_list_events"
        const fixture = yield* setup(database, { calls: [["call_1", tool]] })
        const envelope = {
          kind: "primary" as const,
          requestID: "request",
          step: 0,
          attempt: 0,
          session: { id: SESSION, location: { directory: AbsolutePath.make(process.cwd()) } },
          sources: [],
        }
        JolliCourseToolPolicy.remember(envelope, { allowed: new Set([tool]), connectors: new Set([tool]) })
        yield* fixture.capture
          .before(before("call_1", tool))
          .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, envelope))
        yield* fixture.capture.after(completed("call_1", tool))
        expect((yield* sent(fixture, 1))[0]).toMatchObject({
          kind: "mcp",
          mcpServer: "jolliedu",
          ref: "google_calendar_list_events",
        })
      }),
    ),
  )

  it.effect("ordinary sessions and Code Mode's own calls are not captured", () =>
    at((database) =>
      Effect.gen(function* () {
        const ordinary = yield* setup(database, { bound: false })
        yield* ordinary.capture.before(before("ordinary"))
        yield* ordinary.capture.after(completed("ordinary"))
        yield* ordinary.capture.before({ ...before("child"), codemode: true })
        expect(ordinary.capture.open()).toBe(0)
        expect(yield* ordinary.queued()).toEqual([])
      }),
    ),
  )

  it.effect("a hook whose dependencies fail never fails the tool", () =>
    at((database) =>
      Effect.gen(function* () {
        const fixture = yield* setup(database, {
          binding: () => Effect.die(Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" })),
        })
        yield* fixture.capture.before(before())
        yield* fixture.capture.after(completed())
        expect(fixture.capture.open()).toBe(0)
      }),
    ),
  )
})

const withPlugin = testEffect(
  makePluginTestLayer(undefined, undefined, [Isolation.node.replace(Isolation.testLayer(true))]),
)

/**
 * The registered plugin as the host starts it, over the real session store and bus, with the Jolli flags the test
 * switches and an activity service that records what it is asked. `done` settles once `expected` calls are recorded.
 */
const registered = Effect.fnUntraced(function* (expected: number) {
  const location = yield* Location.Service
  const sessions = yield* Session.Service
  const flags = yield* Flag.Service
  const on = new Set<string>()
  const calls: string[] = []
  const done = yield* Deferred.make<void>()
  const record = (call: string) =>
    Effect.sync(() => calls.push(call)).pipe(
      Effect.andThen((count) => (count === expected ? Deferred.succeed(done, undefined) : Effect.void)),
      Effect.asVoid,
    )
  const hooks = yield* PluginHooks.Service
  yield* JolliToolActivityCapture.Plugin.effect(
    host({ tool: { ...host().tool, hook: (name, hook) => hooks.register("tool", name, hook) } }),
  ).pipe(
    Effect.provideService(
      JolliEgressSteps.Service,
      Context.get(yield* Layer.build(LayerNode.compile(JolliEgressSteps.node)), JolliEgressSteps.Service),
    ),
    Effect.provideService(Flag.Service, { ...flags, enabled: (key) => Effect.sync(() => on.has(key)) }),
    Effect.provideService(
      JolliToolActivity.Service,
      JolliToolActivity.Service.of({
        capture: (org) => record(`capture ${org?.orgSlug}`).pipe(Effect.as({ account: "account", org, since: "s1" })),
        enqueue: (_capture, sessionId, event) => record(`enqueue ${sessionId} ${event.status} ${event.deniedBy}`),
        sessionStarted: (org) => record(`sessionStarted ${org?.orgSlug}`),
        flush: () => record("flush"),
        gatewayKnown: () => Effect.die("unused gatewayKnown"),
        notice: () => Effect.die("unused notice"),
        acknowledge: () => Effect.die("unused acknowledge"),
      }),
    ),
  )
  const course = yield* sessions.create({
    location: { directory: location.directory },
    metadata: { jolli: { courseId: "shared:math:7", assistantId: "shared:math:8" } },
  })
  const ordinary = yield* sessions.create({ location: { directory: location.directory } })
  const call = (sessionID: Session.ID, id: string) => ({ ...before(id), sessionID })
  const start = (sessionID: Session.ID, id: string) => hooks.trigger("tool", "execute.before", call(sessionID, id))
  const run = (sessionID: Session.ID, id: string) =>
    Effect.gen(function* () {
      yield* start(sessionID, id)
      yield* hooks.trigger("tool", "execute.after", {
        ...call(sessionID, id),
        status: "completed",
        result: { content: [] },
      })
    })
  return { on, calls, done, course, ordinary, start, run }
})

describe("the registered capture plugin", () => {
  withPlugin.effect("captures a course session's calls only while both jolli_login and jolli_session are on", () =>
    Effect.gen(function* () {
      const plugin = yield* registered(2)
      for (const flags of [[], ["jolli_login"], ["jolli_session"]]) {
        plugin.on.clear()
        for (const flag of flags) plugin.on.add(flag)
        yield* plugin.run(plugin.course.id, `off_${flags.join("_")}`)
      }
      expect(plugin.calls).toEqual([])
      plugin.on.add("jolli_login")
      plugin.on.add("jolli_session")
      yield* plugin.run(plugin.ordinary.id, "ordinary")
      yield* plugin.run(plugin.course.id, "course")
      yield* Deferred.await(plugin.done)
      expect(plugin.calls).toEqual(["capture math", `enqueue ${plugin.course.id} completed null`])
    }),
  )

  withPlugin.effect(
    "settles a course call its step cut off, starts and flushes course runs, and ignores ordinary sessions' runs",
    () =>
      Effect.gen(function* () {
        const bus = yield* Bus.Service
        const plugin = yield* registered(8)
        plugin.on.add("jolli_login")
        plugin.on.add("jolli_session")
        const runs = (sessionID: Session.ID) =>
          Effect.gen(function* () {
            yield* bus.publish(SessionEvent.Execution.Started, { sessionID })
            yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID })
            yield* bus.publish(SessionEvent.Execution.Failed, { sessionID, error: { type: "provider", message: "x" } })
            yield* bus.publish(SessionEvent.Execution.Interrupted, { sessionID, reason: "user" })
          })
        yield* runs(plugin.ordinary.id)
        yield* plugin.start(plugin.course.id, "returned")
        yield* plugin.start(plugin.course.id, "declined")
        const data = (id: string) => ({ sessionID: plugin.course.id, assistantMessageID: MESSAGE, id })
        yield* bus.publish(SessionEvent.Tool.Success, {
          ...data("returned"),
          content: [{ type: "text", text: "ok" }],
          executed: true,
        })
        yield* bus.publish(SessionEvent.Tool.Failed, {
          ...data("declined"),
          error: { type: "permission.rejected", message: "declined" },
          executed: false,
        })
        yield* runs(plugin.course.id)
        yield* Deferred.await(plugin.done)
        expect(plugin.calls.toSorted()).toEqual([
          "capture math",
          "capture math",
          `enqueue ${plugin.course.id} completed null`,
          `enqueue ${plugin.course.id} denied permission`,
          "flush",
          "flush",
          "flush",
          "sessionStarted math",
        ])
      }),
  )
})

describe("surface", () => {
  it.effect("a managed launcher's service reports managed_cli, any other cli; no service claims desktop", () =>
    Effect.sync(() => {
      const isolation = (reasons: readonly string[]): Isolation.Interface => ({
        active: () => true,
        reason: () => reasons,
        requireOnRestart: Effect.void,
      })
      expect(JolliToolActivityCapture.surfaceOf(isolation(["managed-launcher"]))).toBe("managed_cli")
      expect(JolliToolActivityCapture.surfaceOf(isolation(["release-build"]))).toBe("cli")
    }),
  )
})
