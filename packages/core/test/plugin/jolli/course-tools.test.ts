import { expect } from "bun:test"
import { LLMClient } from "@opencode/ai/effect"
import { OpenAIResponses } from "@opencode/ai/protocols"
import { Auth, RequestExecutor } from "@opencode/ai/route"
import { projectCatalog } from "@opencode/jolli/catalog"
import { JolliSources } from "@opencode/jolli/sources"
import { Bus } from "@opencode/core/bus"
import { SessionEvent } from "@opencode/core/session/event"
import { Credential } from "@opencode/core/credential"
import { Database } from "@opencode/core/database/database"
import { Flag } from "@opencode/core/flag"
import { Location } from "@opencode/core/location"
import { Mcp } from "@opencode/core/mcp/index"
import { JolliAccountMemory } from "@opencode/core/plugin/jolli/account-memory"
import { JolliAuth } from "@opencode/core/plugin/jolli/auth"
import { JolliHost } from "@opencode/core/plugin/jolli/host"
import { JolliCourseMcp } from "@opencode/core/plugin/jolli/course-mcp"
import { JolliCourseOwner } from "@opencode/core/plugin/jolli/course-owner"
import { JolliCourseRequest } from "@opencode/core/plugin/jolli/course-request"
import { JolliCourseSourceEvidence } from "@opencode/core/plugin/jolli/course-source-evidence"
import { JolliCourseTaskBinding } from "@opencode/core/plugin/jolli/course-task-binding"
import { JolliCourseTools } from "@opencode/core/plugin/jolli/course-tools"
import { JolliSessionGate } from "@opencode/core/plugin/jolli/session-gate"
import { JolliTransport } from "@opencode/core/plugin/jolli/transport"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Session } from "@opencode/core/session"
import { SessionAdmission } from "@opencode/core/session/admission"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionModelTransport } from "@opencode/core/session/model-transport"
import { SessionRequestContext } from "@opencode/core/session/request-context"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { toLLMMessages } from "@opencode/core/session/runner/to-llm-message"
import { SessionStore } from "@opencode/core/session/store"
import { ToolOutput } from "@opencode/core/tool-output"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { SessionMessage } from "@opencode/schema/session-message"
import { Tool } from "@opencode/schema/tool"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import type { ToolHooks } from "@opencode/plugin/effect/tool"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Global } from "@opencode/util/global"
import { Clock, Context, DateTime, Deferred, Effect, Fiber, Layer } from "effect"
import { TestClock } from "effect/testing"
import { HttpClient, HttpClientResponse } from "effect/http"
import type { AccountIdentity } from "../../../src/plugin/jolli/gateway-auth.js"
import type { CatalogSnapshot } from "../../../src/plugin/jolli/cache.js"
import { emptyMcp } from "../../fixture/mcp.js"
import { withTempDir } from "../../fixture/tmpdir.js"
import { testEffect } from "../../lib/effect.js"
import { PluginTestLayer } from "../fixture.js"

const it = testEffect(PluginTestLayer)
const binding = { courseId: "shared:math:7", assistantId: "shared:math:8" }
const identity: AccountIdentity = {
  generation: "course-tools",
  cacheIdentity: "student",
  deployment: "https://auth.jolli.ai",
  tenant: "https://school.jolli.ai",
  source: "stored",
  connection: { type: "credential", id: Credential.ID.make("cred_course_tools"), label: "Student", method: "oauth" },
}
const modelRef = Model.Ref.parse("jolli-openai/grant")
const catalog: CatalogSnapshot = {
  home: { tenantSlug: "school", orgSlug: "home" },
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
        showCitations: true,
        modelId: "grant",
        allowedModelIds: ["grant"],
      },
    ],
  },
  models: [{ id: "grant", name: "upstream", protocol: "openai", category: null, description: null, isActive: true }],
}

const fixture = Effect.fnUntraced(function* () {
  const sessions = yield* Session.Service
  const store = yield* SessionStore.Service
  const owners = yield* JolliCourseOwner.Service
  const host = yield* JolliHost.Service
  const memory = Context.get(
    yield* Layer.build(AppNodeBuilder.build(JolliAccountMemory.node)),
    JolliAccountMemory.Service,
  )
  const baseAuth = yield* JolliAuth.Service
  const baseFlags = yield* Flag.Service
  const state = {
    account: identity,
    enabled: true,
    owned: true,
    memberReads: 0,
    staff: true,
    memberFails: false,
    assignmentReads: 0,
    calls: 0,
  }
  const auth = JolliAuth.Service.of({
    ...baseAuth,
    current: () => Effect.succeed(state.account),
    assertCurrent: (account) =>
      account.generation === state.account.generation ? Effect.void : Effect.fail(new Error("account changed")),
    localRequest: () =>
      Effect.succeed({
        identity: state.account,
        request: { origin: identity.tenant ?? "", token: "fixture", identity: state.account.cacheIdentity },
      }),
    request: () =>
      Effect.succeed({
        identity: state.account,
        request: { origin: identity.tenant ?? "", token: "fixture", identity: state.account.cacheIdentity },
      }),
  })
  const flags = { ...baseFlags, enabled: () => Effect.succeed(state.enabled) }
  const memberPause = { effect: Effect.void }
  const mcp = Mcp.Service.of({
    ...emptyMcp,
    tools: () =>
      Effect.succeed(
        [...JolliSources.COURSE_TOOLS, "jolliedu_list_user_attachments"].map(
          (name): Mcp.Tool => ({
            server: Mcp.ServerName.make("jolliedu"),
            name: name.slice("jolliedu_".length),
            inputSchema: {
              type: "object",
              properties: { courseId: {}, assistantId: {}, sessionId: {}, describeOnly: {} },
            },
          }),
        ),
      ),
    callTool: (input) =>
      Effect.gen(function* () {
        state.memberReads++
        yield* memberPause.effect
        expect(input.args).toMatchObject({ courseId: 7, assistantId: 8, describeOnly: true })
        return {
          isError: state.memberFails,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                description: state.staff ? "Roster" : "Summary",
                parameters: {
                  type: "object",
                  properties: state.staff ? { query: { type: "string" } } : {},
                  additionalProperties: false,
                },
              }),
            },
          ],
        }
      }),
  })
  const service = Context.get(
    yield* Layer.build(JolliCourseTools.layer).pipe(
      Effect.provideService(JolliAuth.Service, auth),
      Effect.provideService(JolliAccountMemory.Service, memory),
      Effect.provideService(Flag.Service, flags),
      Effect.provideService(Mcp.Service, mcp),
      Effect.provideService(JolliCourseMcp.Service, {
        ensure: () => Effect.void,
        owned: Effect.sync(() => state.owned),
        relist: Effect.void,
      }),
      Effect.provideService(JolliCourseTaskBinding.Service, () => Effect.undefined),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.sync(() => {
            state.assignmentReads++
            return HttpClientResponse.fromWeb(
              request,
              Response.json([{ ...catalog.assistants[binding.courseId]?.[0], includeAssignments: true }]),
            )
          }),
        ),
      ),
    ),
    JolliCourseTools.Service,
  )
  const location = yield* Location.Service
  const session = yield* sessions.create({ location: { directory: location.directory }, metadata: { jolli: binding } })
  const inputID = SessionMessage.ID.create()
  const inbox = yield* SessionInbox.Service
  yield* SessionAdmission.withOrigin(
    "interactive",
    inputID,
    inbox.admit({
      sessionID: session.id,
      id: inputID,
      item: { type: "user", payload: { text: "Read course materials" }, delivery: "steer" },
    }),
  )
  yield* inbox.promote(session.id, "input")
  const requests = yield* SessionModelRequest.Service.pipe(
    Effect.provide(SessionModelRequest.layer, { local: true }),
    Effect.provideService(SessionModelTransport.Service, {
      bind: () => ({ execute: () => Effect.die("HTTP only") }),
      close: () => Effect.void,
      closeAll: Effect.void,
    }),
  )
  const database = yield* Database.Service
  const prepared = yield* requests.primary({
    session,
    agent: Agent.ID.make("build"),
    assistantMessageID: SessionMessage.ID.create(),
    execution: { id: "course-tools" },
    system: [],
    messages: toLLMMessages(yield* store.context(session.id), modelRef),
    model: {
      ...SessionRunnerModel.resolved(
        OpenAIResponses.route
          .with({ endpoint: { baseURL: `${identity.tenant}/api/v1` }, auth: Auth.none })
          .model({ id: "upstream" }),
        {
          capabilities: { tools: true, input: ["text"], output: ["text"] },
          cost: [],
          limit: { context: 20_000, output: 4_000 },
          transport: "http",
        },
      ),
      ref: modelRef,
      http: JolliTransport.middleware(auth, identity, {
        course: (request, baseURL) =>
          JolliCourseRequest.prepare(request, baseURL, {
            database: database.db,
            identity,
            store,
            owners,
            flags,
            host: { load: () => Effect.succeed({ identity, generation: "fixture", catalog }) },
          }),
      }),
    },
  })
  const llm = yield* LLMClient.Service.pipe(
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
                  new Response(
                    [
                      { type: "response.created", response: { id: "resp_fixture" } },
                      {
                        type: "response.completed",
                        response: {
                          id: "resp_fixture",
                          output: [],
                          usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
                        },
                      },
                    ]
                      .map((event) => `data: ${JSON.stringify(event)}\n\n`)
                      .join(""),
                    { headers: { "content-type": "text/event-stream" } },
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
      { local: true },
    ),
  )
  yield* llm.generate(prepared.request, prepared.options)
  const envelope = prepared.event.envelope
  if (!envelope || !envelope.assistantMessageID) return yield* Effect.die("Expected accepted primary envelope")
  expect(JolliCourseRequest.accepted(envelope)).toEqual(identity)
  return {
    service,
    state,
    sessions,
    store,
    session,
    envelope,
    messageID: envelope.assistantMessageID,
    inputID,
    auth,
    host,
    memory,
    memberPause,
    context: (turn = String(inputID)): SessionHooks["context"] => ({
      sessionID: session.id,
      agent: Agent.ID.make("build"),
      model: modelRef,
      system: [],
      messages: [],
      options: {},
      envelope: {
        ...envelope,
        sources: [{ messageID: turn, role: "user", texts: ["Question"], origin: "interactive" }],
      },
      tools: {
        [JolliSources.MEMBERS_TOOL]: {
          description: "Transport definition",
          input: {
            type: "object",
            properties: { courseId: {}, assistantId: {}, sessionId: {}, describeOnly: {}, query: {} },
            required: ["courseId", "assistantId"],
          },
        },
      },
    }),
  }
})

it.effect("records assistant_closed from the native retry hook only for the request's unchanged account", () =>
  Effect.gen(function* () {
    const f = yield* fixture()
    const hooks = yield* PluginHooks.Service
    yield* hooks.register("session", "retry", f.service.retry)
    const context = f.context()
    yield* f.service.context(context)
    const retry = (code: string) =>
      hooks.trigger("session", "retry", {
        sessionID: f.session.id,
        agent: Agent.ID.make("build"),
        model: modelRef,
        envelope: context.envelope,
        error: { type: "api", message: "refused", response: { body: JSON.stringify({ code }) } },
        attempt: 1,
        decision: { retry: false },
      })
    const projected = projectCatalog(catalog, "2026-12-04")
    yield* retry("assistant_not_open")
    expect(f.memory.closedAssistants.apply(projected).assistants[0]?.endsAt).not.toBe(new Date(0).toISOString())
    f.state.account = { ...identity, generation: "new-account" }
    yield* retry("assistant_closed")
    expect(f.memory.closedAssistants.apply(projected).assistants[0]?.endsAt).not.toBe(new Date(0).toISOString())
    f.state.account = identity
    yield* retry("assistant_closed")
    expect(f.memory.closedAssistants.apply(projected).assistants[0]?.endsAt).toBe(new Date(0).toISOString())
  }),
)

it.effect("offers only the allowed direct course tools and fails closed with flags disabled", () =>
  Effect.gen(function* () {
    const f = yield* fixture()
    const placement = { hidden: new Set<string>(), direct: new Set<string>() }
    yield* f.service.place(f.session.id, placement)
    expect(placement.direct.has(JolliSources.MEMBERS_TOOL)).toBe(true)
    expect(placement.direct.has(JolliSources.ASSIGNMENT_LIST_TOOL)).toBe(true)
    expect(placement.hidden.has("jolliedu_list_user_attachments")).toBe(true)
    expect(f.state.assignmentReads).toBe(1)
    const ordinary = yield* f.sessions.create({ location: f.session.location })
    const hidden = { hidden: new Set<string>(), direct: new Set<string>() }
    yield* f.service.place(ordinary.id, hidden)
    expect(hidden.direct.size).toBe(0)
    expect(hidden.hidden.has(JolliSources.MEMBERS_TOOL)).toBe(true)
    f.state.enabled = false
    expect((yield* f.service.allowed(f.session.id)).size).toBe(0)
    yield* f.service.context(f.context())
    expect(f.state.memberReads).toBe(0)
  }),
)

it.effect("pins member definitions per asker turn and account, including failed fallbacks", () =>
  Effect.gen(function* () {
    const f = yield* fixture()
    const first = f.context()
    yield* f.service.context(first)
    expect(first.tools[JolliSources.MEMBERS_TOOL]?.input).toMatchObject({ properties: { query: { type: "string" } } })
    f.state.staff = false
    const same = f.context()
    yield* f.service.context(same)
    expect(same.tools).toEqual(first.tools)
    expect(f.state.memberReads).toBe(1)
    const next = f.context("next-turn")
    yield* f.service.context(next)
    expect(next.tools[JolliSources.MEMBERS_TOOL]?.input).toMatchObject({ properties: {} })
    expect(f.state.memberReads).toBe(2)
    f.state.memberFails = true
    const failed = f.context("failed-turn")
    yield* f.service.context(failed)
    expect(failed.tools[JolliSources.MEMBERS_TOOL]?.description).toContain("instructor list")
    f.state.memberFails = false
    yield* TestClock.adjust("5 seconds")
    yield* f.service.context(f.context("cooldown-first-turn"))
    yield* TestClock.adjust("4 seconds")
    yield* f.service.context(f.context("cooldown-last-turn"))
    expect(f.state.memberReads).toBe(3)
    yield* TestClock.adjust("2 seconds")
    yield* f.service.context(f.context("cooldown-last-turn"))
    expect(f.state.memberReads).toBe(3)
    yield* f.service.context(f.context("recovered-turn"))
    expect(f.state.memberReads).toBe(4)
  }),
)

it.effect("drops an in-flight member definition on reauthorization and reads anew for the replacement credential", () =>
  Effect.gen(function* () {
    const f = yield* fixture()
    const started = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    f.memberPause.effect = Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)))
    const context = f.context("before-reauthorization")
    const pending = yield* f.service.context(context).pipe(Effect.forkChild({ startImmediately: true }))
    yield* Deferred.await(started)
    f.state.account = {
      ...identity,
      connection: { type: "credential", id: Credential.ID.make("cred_new_members"), label: "Student", method: "oauth" },
    }
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(pending)
    expect(context.tools[JolliSources.MEMBERS_TOOL]?.description).toContain("instructor list")
    f.memberPause.effect = Effect.void
    const next = f.context("after-reauthorization")
    yield* f.service.context(next)
    expect(next.tools[JolliSources.MEMBERS_TOOL]?.description).toBe("Roster")
    expect(f.state.memberReads).toBe(2)
  }),
)

it.effect("injects captured binding parameters, permits the native outlet, and rejects stale executions", () =>
  Effect.gen(function* () {
    const f = yield* fixture()
    const database = yield* Database.Service
    const event: ToolHooks["execute.before"] = {
      tool: JolliSources.MEMBERS_TOOL,
      codemode: false,
      sessionID: f.session.id,
      messageID: f.messageID,
      agent: Agent.ID.make("build"),
      id: Tool.CallID.make("call_fixture"),
      input: { courseId: 999, assistantId: 999, sessionId: "foreign", describeOnly: true },
      info: {
        name: "get_course_members",
        input: { type: "object", properties: { sessionId: {} } },
        description: "Members",
        execute: () => Effect.succeed({ content: "unused" }),
      },
    }
    expect((yield* f.service.before(event).pipe(Effect.flip))._tag).toBe("Tool.Error")
    yield* f.service.before(event).pipe(Effect.provideService(SessionRequestContext.ToolOrigin, f.envelope))
    expect(event.input).toEqual({ courseId: 7, assistantId: 8, sessionId: f.session.id })
    const call = { ...event, progress: () => Effect.void, tool: { call: () => Effect.die("no nested calls") } }
    yield* f.service
      .execute(
        event.tool,
        () =>
          Effect.gen(function* () {
            expect(
              (yield* JolliSessionGate.outlet(database.db, {
                sessionID: f.session.id,
                action: event.tool,
                resources: ["*"],
              })).effect,
            ).toBe("allow")
            expect(
              (yield* JolliSessionGate.outlet(database.db, {
                sessionID: f.session.id,
                action: "jolliedu_list_user_attachments",
                resources: ["*"],
              })).effect,
            ).toBe("mandatory-deny")
            f.state.calls++
            return { content: "ok" }
          }),
        event.input,
        call,
      )
      .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, f.envelope))
    expect(f.state.calls).toBe(1)
    f.state.account = {
      ...identity,
      connection: {
        type: "credential",
        id: Credential.ID.make("cred_reauthorized"),
        label: "Student",
        method: "oauth",
      },
    }
    expect(
      (yield* f.service
        .before(event)
        .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, f.envelope), Effect.flip))._tag,
    ).toBe("Tool.Error")
    expect(
      (yield* JolliSessionGate.outlet(database.db, { sessionID: f.session.id, action: event.tool, resources: ["*"] }))
        .effect,
    ).toBe("mandatory-deny")
  }),
)

it.effect("discards a result if the credential changes while the executor consumes its body", () =>
  Effect.gen(function* () {
    const f = yield* fixture()
    const started = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const fiber = yield* f.service
      .execute(
        JolliSources.MEMBERS_TOOL,
        () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined)
            yield* Deferred.await(release)
            return { content: "private result" }
          }),
        {},
        {
          sessionID: f.session.id,
          messageID: f.messageID,
          agent: Agent.ID.make("build"),
          id: Tool.CallID.make("late"),
          progress: () => Effect.void,
          tool: { call: () => Effect.die("unused") },
        },
      )
      .pipe(
        Effect.provideService(SessionRequestContext.ToolOrigin, f.envelope),
        Effect.result,
        Effect.forkChild({ startImmediately: true }),
      )
    yield* Deferred.await(started)
    f.state.account = { ...identity, generation: "switched", cacheIdentity: "other" }
    yield* Deferred.succeed(release, undefined)
    expect((yield* Fiber.join(fiber))._tag).toBe("Failure")
  }),
)

it.live("preserves mixed image and text evidence through truncation and rejects mismatched call metadata", () =>
  withTempDir((tmp) =>
    Effect.gen(function* () {
      const f = yield* fixture()
      const tool = JolliSources.MATERIAL_TOOLS[1]
      const event: ToolHooks["execute.after"] = {
        tool,
        codemode: false,
        sessionID: f.session.id,
        messageID: f.messageID,
        agent: Agent.ID.make("build"),
        id: Tool.CallID.make("large"),
        input: {},
        status: "completed",
        result: {
          content: [
            {
              type: "file",
              uri: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6N0AAAAASUVORK5CYII=",
              mime: "image/png",
            },
            {
              type: "text",
              text: JSON.stringify({
                id: 11,
                title: "Course handout",
                lines: [{ text: "Area is length times width. ".repeat(2500) }],
              }),
            },
          ],
        },
      }
      yield* f.service.after(event)
      const layer = AppNodeBuilder.build(ToolOutput.node, [Global.node.replace(Global.layerWith({ data: tmp.path }))])
      const output = Context.get(yield* Layer.build(layer), ToolOutput.Service)
      const content = event.result.content
      if (!Array.isArray(content)) return yield* Effect.die("Expected text content")
      const bounded = yield* output.truncate({ content, metadata: event.result.metadata })
      expect(bounded.metadata?.truncated).toBe(true)
      const first = bounded.content[0]
      if (!first) return yield* Effect.die("Expected preview")
      const part: SessionMessage.AssistantTool = {
        type: "tool",
        name: tool,
        id: event.id,
        time: { created: DateTime.makeUnsafe(yield* Clock.currentTimeMillis) },
        state: {
          status: "completed",
          input: {},
          content: [first, ...bounded.content.slice(1)],
          metadata: bounded.metadata,
        },
      }
      expect(JolliSources.turnCandidates(JolliCourseSourceEvidence.toolEvidence(part))).toHaveLength(1)
      expect(
        JolliSources.turnCandidates(JolliCourseSourceEvidence.toolEvidence({ ...part, id: "another-call" })),
      ).toHaveLength(0)
    }),
  ),
)

it.live("keeps image and resource-only results valid through after, truncation and native publication", () =>
  withTempDir((tmp) =>
    Effect.gen(function* () {
      const f = yield* fixture()
      const bus = yield* Bus.Service
      const output = Context.get(
        yield* Layer.build(
          AppNodeBuilder.build(ToolOutput.node, [Global.node.replace(Global.layerWith({ data: tmp.path }))]),
        ),
        ToolOutput.Service,
      )
      const messageID = SessionMessage.ID.create()
      yield* bus.publish(SessionEvent.Step.Started, {
        sessionID: f.session.id,
        assistantMessageID: messageID,
        agent: Agent.ID.make("build"),
        model: modelRef,
        started: 0,
      })
      for (const mime of ["image/png", "application/pdf"]) {
        const event: ToolHooks["execute.after"] = {
          tool: JolliSources.MATERIAL_TOOLS[1],
          sessionID: f.session.id,
          messageID,
          agent: Agent.ID.make("build"),
          codemode: false,
          id: Tool.CallID.make(`file-${mime}`),
          input: {},
          status: "completed",
          result: { content: [{ type: "file", uri: `data:${mime};base64,eA==`, mime }] },
        }
        yield* f.service.after(event)
        expect(event.result.metadata).toBeUndefined()
        const content = event.result.content
        if (!Array.isArray(content)) return yield* Effect.die("Expected file content")
        const bounded = yield* output.truncate({ content, metadata: event.result.metadata })
        const first = bounded.content[0]
        if (!first) return yield* Effect.die("Expected a file")
        const call = {
          sessionID: f.session.id,
          assistantMessageID: messageID,
          id: event.id,
          name: event.tool,
          executed: false,
        }
        yield* bus.publish(SessionEvent.Tool.Input.Started, call)
        yield* bus.publish(SessionEvent.Tool.Called, { ...call, input: {} })
        yield* bus.publish(SessionEvent.Tool.Success, {
          ...call,
          content: [first, ...bounded.content.slice(1)],
          metadata: bounded.metadata,
        })
      }
      const stored = yield* f.store.messageWithRefs(messageID)
      expect(stored?.message.type).toBe("assistant")
      if (stored?.message.type !== "assistant") return
      const parts = stored.message.content.filter((part) => part.type === "tool")
      expect(parts).toHaveLength(2)
      parts.forEach((part) => {
        expect(part.state.status).toBe("completed")
        expect(JolliCourseSourceEvidence.toolEvidence(part)).toEqual([])
      })
    }),
  ),
)
