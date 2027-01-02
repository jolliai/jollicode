import { expect } from "bun:test"
import { LLMClient } from "@opencode/ai/effect"
import { OpenAIResponses } from "@opencode/ai/protocols"
import { Auth, RequestExecutor } from "@opencode/ai/route"
import { InMemoryTransport } from "@modelcontextprotocol/client"
import { projectCatalog } from "@opencode/jolli/catalog"
import { JolliSources } from "@opencode/jolli/sources"
import { JolliCourseToolRules } from "@opencode/jolli/course-tools"
import { Bus } from "@opencode/core/bus"
import { SessionEvent } from "@opencode/core/session/event"
import { Credential } from "@opencode/core/credential"
import { Database } from "@opencode/core/database/database"
import { Flag } from "@opencode/core/flag"
import { Location } from "@opencode/core/location"
import { Mcp } from "@opencode/core/mcp/index"
import { McpBuiltin } from "@opencode/core/mcp/builtin"
import { Permission } from "@opencode/core/permission"
import { JolliAccountMemory } from "@opencode/core/plugin/jolli/account-memory"
import { JolliAuth } from "@opencode/core/plugin/jolli/auth"
import { JolliHost } from "@opencode/core/plugin/jolli/host"
import { JolliCourseMcp } from "@opencode/core/plugin/jolli/course-mcp"
import { JolliCourseOwner } from "@opencode/core/plugin/jolli/course-owner"
import { JolliCourseRequest } from "@opencode/core/plugin/jolli/course-request"
import { JolliCourseSourceEvidence } from "@opencode/core/plugin/jolli/course-source-evidence"
import { JolliCourseTaskBinding } from "@opencode/core/plugin/jolli/course-task-binding"
import { JolliCourseTools } from "@opencode/core/plugin/jolli/course-tools"
import { JolliCourseToolPolicy } from "@opencode/core/plugin/jolli/course-tool-policy"
import { JolliSessionGate } from "@opencode/core/plugin/jolli/session-gate"
import { JolliTransport } from "@opencode/core/plugin/jolli/transport"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { ProjectTable } from "@opencode/core/project/sql"
import { Session } from "@opencode/core/session"
import { SessionAdmission } from "@opencode/core/session/admission"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionModelTransport } from "@opencode/core/session/model-transport"
import { SessionRequestContext } from "@opencode/core/session/request-context"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { toLLMMessages } from "@opencode/core/session/runner/to-llm-message"
import { SessionStore } from "@opencode/core/session/store"
import { Tool } from "@opencode/core/tool"
import { ToolOutput } from "@opencode/core/tool-output"
import { McpTool } from "@opencode/core/tool/mcp"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { SessionMessage } from "@opencode/schema/session-message"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import type { ToolHooks } from "@opencode/plugin/effect/tool"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Global } from "@opencode/util/global"
import { Clock, Context, DateTime, Deferred, Effect, Fiber, Layer, Logger, Option, Stream } from "effect"
import { TestClock } from "effect/testing"
import { HttpClient, HttpClientResponse } from "effect/http"
import type { AccountIdentity } from "../../../src/plugin/jolli/gateway-auth.js"
import type { CatalogSnapshot } from "../../../src/plugin/jolli/cache.js"
import { emptyMcp } from "../../fixture/mcp.js"
import { withTempDir } from "../../fixture/tmpdir.js"
import { testEffect } from "../../lib/effect.js"
import { drain } from "../../lib/clock.js"
import { world } from "../../mcp/harness.js"
import { make } from "../../mcp/fixture/server.js"
import { makePluginTestLayer, PluginTestLayer } from "../fixture.js"
import { host } from "../host.js"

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

const fixture = Effect.fnUntraced(function* (nativeMcp?: Mcp.Interface) {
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
    accountReadable: true,
    enabled: true,
    owned: true,
    memberReads: 0,
    staff: true,
    memberFails: false,
    memberPresent: true,
    memberSupported: true,
    memberDecodable: true,
    assignmentReads: 0,
    includeAssignments: true,
    citationReads: 0,
    citations: true as boolean | undefined,
    citationFails: false,
    calls: 0,
    ensureReads: 0,
  }
  const auth = JolliAuth.Service.of({
    ...baseAuth,
    current: () => Effect.succeed(state.accountReadable ? state.account : undefined),
    assertCurrent: (account) =>
      state.accountReadable && account.generation === state.account.generation
        ? Effect.void
        : Effect.fail(new Error("account changed")),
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
  const citationPause = { effect: Effect.void }
  const ensurePause = { effect: Effect.void }
  const directoryPause = { effect: Effect.void }
  const mcp = Mcp.Service.of({
    ...emptyMcp,
    tools: () =>
      Effect.succeed(
        [...JolliSources.COURSE_TOOLS, "jolliedu_list_user_attachments"]
          .filter((name) => state.memberPresent || name !== JolliSources.MEMBERS_TOOL)
          .map(
            (name): Mcp.Tool => ({
              server: Mcp.ServerName.make("jolliedu"),
              name: name.slice("jolliedu_".length),
              inputSchema: {
                type: "object",
                properties: {
                  courseId: {},
                  assistantId: {},
                  sessionId: {},
                  ...(state.memberSupported ? { describeOnly: {} } : {}),
                },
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
              text: JSON.stringify(
                state.memberDecodable
                  ? {
                      description: state.staff ? "Roster" : "Summary",
                      parameters: {
                        type: "object",
                        properties: state.staff ? { query: { type: "string" } } : {},
                        additionalProperties: false,
                      },
                    }
                  : { unsupported: true },
              ),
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
      Effect.provideService(JolliHost.Service, {
        ...host,
        catalog: {
          ...host.catalog,
          loadCatalog: () =>
            Effect.gen(function* () {
              state.citationReads++
              yield* citationPause.effect
              if (state.citationFails) return yield* Effect.die(new Error("catalog unavailable"))
              return {
                kind: "ok" as const,
                error: undefined,
                snapshot: {
                  ...catalog,
                  assistants:
                    state.citations === undefined
                      ? {}
                      : {
                          [binding.courseId]: (catalog.assistants[binding.courseId] ?? []).map((assistant) => ({
                            ...assistant,
                            showCitations: state.citations ?? false,
                          })),
                        },
                },
              }
            }),
        },
      }),
      Effect.provideService(Mcp.Service, nativeMcp ?? mcp),
      Effect.provideService(JolliCourseMcp.Service, {
        directory: (sessionID) =>
          directoryPause.effect.pipe(
            Effect.as({
              key: JolliCourseMcp.directoryKey(identity, sessionID, binding),
              tools: [
                {
                  server: Mcp.ServerName.make("jolliedu"),
                  name: "google_gmail_read_message",
                  inputSchema: { type: "object" },
                },
              ],
              invalidate: () => {},
            }),
          ),
        ensure: () =>
          Effect.gen(function* () {
            state.ensureReads++
            yield* ensurePause.effect
          }),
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
              Response.json([
                { ...catalog.assistants[binding.courseId]?.[0], includeAssignments: state.includeAssignments },
              ]),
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
  const envelope = prepared.event.experimental?.envelope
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
    citationPause,
    ensurePause,
    directoryPause,
    context: (turn = String(inputID)): SessionHooks["context"] => ({
      sessionID: session.id,
      agent: Agent.ID.make("build"),
      model: modelRef,
      system: [],
      messages: [],
      options: {},
      experimental: {
        envelope: {
          ...envelope,
          sources: [{ messageID: turn, role: "user", texts: ["Question"], origin: "interactive" }],
        },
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
        experimental: context.experimental,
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
    const placement = yield* f.service.place(f.session.id, {
      hidden: new Set<string>(["websearch", "webfetch", "grep", "glob"]),
      direct: new Set<string>(),
    })
    expect(placement.direct?.has(JolliSources.MEMBERS_TOOL)).toBe(true)
    expect(placement.direct?.has(JolliSources.ASSIGNMENT_LIST_TOOL)).toBe(true)
    expect(placement.direct?.has("jolliedu_list_user_attachments")).toBe(true)
    expect(placement.hidden?.has("jolliedu_list_user_attachments")).toBe(false)
    expect(placement.hidden?.has("websearch")).toBe(true)
    expect(placement.direct?.has("websearch")).toBe(false)
    expect(placement.direct?.has("shell")).toBe(true)
    expect(placement.direct?.has("webfetch")).toBe(true)
    expect(placement.hidden?.has("webfetch")).toBe(false)
    for (const full of [true, false]) {
      const tools = yield* f.service.place(f.session.id, {
        hidden: new Set(full ? ["webfetch", "grep", "glob"] : []),
        direct: new Set(full ? [] : ["shell", "websearch", "webfetch"]),
      })
      for (const name of ["shell", "webfetch", "websearch", "grep", "glob"]) {
        expect(tools.direct?.has(name)).toBe(true)
        expect(tools.hidden?.has(name)).toBe(false)
      }
    }
    expect(f.state.assignmentReads).toBe(1)
    const ordinary = yield* f.sessions.create({ location: f.session.location })
    const hidden = yield* f.service.place(ordinary.id, { hidden: new Set<string>(), direct: new Set<string>() })
    expect(hidden.direct?.size).toBe(0)
    expect(hidden.hidden?.has(JolliSources.MEMBERS_TOOL)).toBe(true)
    expect(hidden.hidden?.has("jolliedu_list_user_attachments")).toBe(false)
    f.state.enabled = false
    expect((yield* f.service.allowed(f.session.id)).size).toBe(0)
    yield* f.service.context(f.context())
    expect(f.state.memberReads).toBe(0)
  }),
)

it.effect("rechecks assignment visibility and feature flags after course tool placement", () =>
  Effect.gen(function* () {
    const f = yield* fixture()
    const policy = yield* f.service.place(f.session.id, { hidden: new Set(), direct: new Set() })
    JolliCourseToolPolicy.inherit(policy, f.envelope)
    const before = (tool: string) =>
      f.service
        .before({
          tool,
          sessionID: f.session.id,
          messageID: f.messageID,
          agent: Agent.ID.make("build"),
          id: Tool.CallID.make("recheck"),
          codemode: false,
          input: {},
        })
        .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, f.envelope))
    yield* before(JolliSources.ASSIGNMENT_LIST_TOOL)
    f.state.includeAssignments = false
    yield* TestClock.adjust("30 seconds")
    expect(yield* before(JolliSources.ASSIGNMENT_LIST_TOOL).pipe(Effect.flip)).toBeInstanceOf(Tool.Error)
    yield* before(JolliSources.MEMBERS_TOOL)
    f.state.enabled = false
    expect(yield* before(JolliSources.MEMBERS_TOOL).pipe(Effect.flip)).toBeInstanceOf(Tool.Error)
  }),
)

it.effect("shares one five-second wait across reconnect and connector discovery", () =>
  Effect.gen(function* () {
    const f = yield* fixture()
    f.ensurePause.effect = Effect.sleep("4 seconds")
    f.directoryPause.effect = Effect.never
    const course = yield* f.service
      .place(f.session.id, { hidden: new Set(), direct: new Set() }, () => undefined)
      .pipe(Effect.forkChild({ startImmediately: true }))
    yield* TestClock.adjust("4999 millis")
    expect(course.pollUnsafe()).toBeUndefined()
    yield* TestClock.adjust("1 millis")
    expect(course.pollUnsafe()).toBeDefined()
    const policy = yield* Fiber.join(course)
    expect(policy.session?.size).toBe(0)
    expect(policy.direct?.has(JolliSources.MEMBERS_TOOL)).toBe(true)
  }),
)

it.effect("waits for discovery only when preparing a course request", () =>
  Effect.gen(function* () {
    const f = yield* fixture()
    const release = yield* Deferred.make<void>()
    f.ensurePause.effect = Deferred.await(release)
    const ordinary = yield* f.sessions.create({ location: f.session.location })
    const pending = yield* f.service
      .place(ordinary.id, { hidden: new Set<string>(), direct: new Set<string>() })
      .pipe(Effect.forkChild({ startImmediately: true }))
    yield* drain
    expect(pending.pollUnsafe()).toBeDefined()
    expect(f.state.ensureReads).toBe(0)
    expect((yield* Fiber.join(pending)).hidden?.has("jolliedu_list_user_attachments")).toBe(false)
    const course = yield* f.service
      .place(f.session.id, { hidden: new Set<string>(), direct: new Set<string>() })
      .pipe(Effect.forkChild({ startImmediately: true }))
    yield* drain
    expect(course.pollUnsafe()).toBeUndefined()
    expect(f.state.ensureReads).toBe(1)
    yield* Deferred.succeed(release, undefined)
    expect((yield* Fiber.join(course)).direct?.has(JolliSources.MEMBERS_TOOL)).toBe(true)
  }),
)

it.live("applies prepared course placement to tools attached and relisted before the registry snapshot", () =>
  Effect.gen(function* () {
    const worldHost = yield* world
    const place = yield* worldHost.open({})
    yield* place.mcpTool.ready
    const f = yield* fixture(place.mcp)
    const hooks = yield* PluginHooks.Service
    yield* JolliCourseTools.Plugin.effect(
      host({
        session: { hook: (name, hook) => hooks.register("session", name, hook) },
        permission: { ...host().permission, hook: (name, hook) => hooks.register("permission", name, hook) },
        tool: {
          ...host().tool,
          transform: place.tools.transform,
          hook: (name, hook) => hooks.register("tool", name, hook),
        },
      }),
    ).pipe(
      Effect.provideService(JolliCourseTools.Service, f.service),
      Effect.provideService(McpTool.Service, place.mcpTool),
    )
    const ordinary = yield* f.sessions.create({ location: f.session.location })
    const course = yield* f.service.place(f.session.id, { hidden: new Set<string>(), direct: new Set<string>() })
    const hidden = yield* f.service.place(ordinary.id, { hidden: new Set<string>(), direct: new Set<string>() })
    f.state.enabled = false
    const disabled = yield* f.service.place(f.session.id, { hidden: new Set<string>(), direct: new Set<string>() })
    f.state.enabled = true

    const [client, transport] = InMemoryTransport.createLinkedPair()
    const state = { added: ["get_course_members", "list_user_attachments", "unknown_future_tool"] }
    const server = make({}, state, () => {})
    yield* Effect.promise(() => server.connect(transport))
    yield* place.mcp.attach("jolliedu", client, { owner: McpBuiltin.jolliedu })

    for (const stage of ["attach", "relist"]) {
      if (stage === "relist") {
        state.added.push("get_remote_material_content", "unknown_relisted_tool")
        yield* place.mcp.relist("jolliedu", McpBuiltin.jolliedu)
      }
      yield* place.mcpTool.flush
      const attachments = (yield* place.tools.list()).find((tool) => tool.id === "jolliedu_list_user_attachments")
      expect(attachments?.description.match(/When hasMore is true/g)).toHaveLength(1)
      const snapshot = yield* place.tools.snapshot(Permission.Policy.empty, { tools: course })
      expect(snapshot.definitions.filter((tool) => tool.name.startsWith("jolliedu_")).map((tool) => tool.name)).toEqual(
        stage === "attach"
          ? [JolliSources.MEMBERS_TOOL, ...JolliCourseToolRules.ACCOUNT_TOOLS]
          : [JolliSources.MEMBERS_TOOL, JolliSources.MATERIAL_TOOLS[1], ...JolliCourseToolRules.ACCOUNT_TOOLS],
      )
      const catalog = JSON.stringify(snapshot.codeModeCatalog)
      expect(catalog).toContain("get_course_members")
      expect(catalog).not.toContain("describeOnly")
      expect(catalog).not.toContain("get_remote_material_content")
      expect(catalog).not.toContain("list_user_attachments")
      const ordinary = yield* place.tools.snapshot(Permission.Policy.empty, { tools: hidden })
      expect(ordinary.definitions.some((tool) => tool.name.startsWith("jolliedu_"))).toBe(false)
      expect(ordinary.codeModeCatalog?.tools.some((tool) => tool.name === "jolliedu")).toBe(true)
      expect(JSON.stringify(ordinary.codeModeCatalog)).toContain("When hasMore is true")
      for (const policy of [disabled]) {
        const snapshot = yield* place.tools.snapshot(Permission.Policy.empty, { tools: policy })
        expect(snapshot.definitions.some((tool) => tool.name.startsWith("jolliedu_"))).toBe(false)
        expect(snapshot.codeModeCatalog?.tools.some((tool) => tool.name === "jolliedu")).toBe(false)
      }
    }

    const denied = yield* place.tools.snapshot(
      Permission.Policy.fromRules([{ action: JolliSources.MEMBERS_TOOL, resource: "*", effect: "deny" }]),
      { tools: course },
    )
    expect(denied.definitions.filter((tool) => tool.name.startsWith("jolliedu_")).map((tool) => tool.name)).toEqual([
      JolliSources.MATERIAL_TOOLS[1],
      ...JolliCourseToolRules.ACCOUNT_TOOLS,
    ])
    expect(denied.codeModeCatalog?.tools.some((tool) => tool.name === "jolliedu")).toBe(false)
    const direct = yield* place.tools.snapshot(
      Permission.Policy.fromRules([{ action: "execute", resource: "*", effect: "deny" }]),
      { tools: course },
    )
    expect(direct.codeModeCatalog).toBeUndefined()
    expect(direct.definitions.map((tool) => tool.name)).toEqual([
      JolliSources.MEMBERS_TOOL,
      JolliSources.MATERIAL_TOOLS[1],
      ...JolliCourseToolRules.ACCOUNT_TOOLS,
    ])
    yield* place.tools.transform((editor) =>
      editor.update("jolliedu_list_user_attachments", (tool) => {
        tool.description = "User pagination instructions"
      }),
    )
    yield* place.mcp.relist("jolliedu", McpBuiltin.jolliedu)
    yield* place.mcpTool.flush
    expect((yield* place.tools.list()).find((tool) => tool.id === "jolliedu_list_user_attachments")?.description).toBe(
      "User pagination instructions",
    )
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

it.effect("retries unsupported member definitions on the next turn without a failure cooldown", () =>
  Effect.gen(function* () {
    const f = yield* fixture()
    f.state.memberSupported = false
    const unsupported = f.context("unsupported-schema")
    yield* f.service.context(unsupported)
    expect(unsupported.tools[JolliSources.MEMBERS_TOOL]?.description).toContain("instructor list")
    expect(f.state.memberReads).toBe(0)
    f.state.memberSupported = true
    yield* f.service.context(f.context("supported-schema"))
    expect(f.state.memberReads).toBe(1)
    f.state.memberDecodable = false
    const undecodable = f.context("unsupported-response")
    yield* f.service.context(undecodable)
    expect(undecodable.tools[JolliSources.MEMBERS_TOOL]?.description).toContain("instructor list")
    f.state.memberDecodable = true
    yield* f.service.context(f.context("unsupported-response"))
    expect(f.state.memberReads).toBe(2)
    const recovered = f.context("supported-response")
    yield* f.service.context(recovered)
    expect(recovered.tools[JolliSources.MEMBERS_TOOL]?.description).toBe("Roster")
    expect(f.state.memberReads).toBe(3)
  }),
)

it.effect("cools down missing member tools without reusing a prior privileged definition", () =>
  Effect.gen(function* () {
    const f = yield* fixture()
    yield* f.service.context(f.context())
    expect(f.state.memberReads).toBe(1)
    f.state.memberPresent = false
    const absent = f.context("missing-member-tool")
    yield* f.service.context(absent)
    expect(absent.tools[JolliSources.MEMBERS_TOOL]?.description).toContain("instructor list")
    f.state.memberPresent = true
    yield* TestClock.adjust("9 seconds")
    const cooling = f.context("member-tool-cooldown")
    yield* f.service.context(cooling)
    expect(cooling.tools[JolliSources.MEMBERS_TOOL]?.description).toContain("instructor list")
    expect(f.state.memberReads).toBe(1)
    yield* TestClock.adjust("1 second")
    yield* f.service.context(f.context("member-tool-restored"))
    expect(f.state.memberReads).toBe(2)
  }),
)

it.effect("clears a turn's member cache when the account cannot be read", () =>
  Effect.gen(function* () {
    const f = yield* fixture()
    const first = f.context()
    yield* f.service.context(first)
    expect(first.tools[JolliSources.MEMBERS_TOOL]?.description).toBe("Roster")
    f.state.accountReadable = false
    const unreadable = f.context()
    yield* f.service.context(unreadable)
    expect(unreadable.tools[JolliSources.MEMBERS_TOOL]?.description).toContain("instructor list")
    f.state.accountReadable = true
    f.state.staff = false
    const restored = f.context()
    yield* f.service.context(restored)
    expect(restored.tools[JolliSources.MEMBERS_TOOL]?.description).toBe("Summary")
    expect(f.state.memberReads).toBe(2)
  }),
)

const unansweredMemberServer = Effect.fnUntraced(function* (executionTimeout?: number) {
  const place = yield* (yield* world).open({})
  const [client, transport] = InMemoryTransport.createLinkedPair()
  const server = make({}, { added: [] }, () => {})
  const started = Promise.withResolvers<void>()
  const unanswered = Promise.withResolvers<{ content: [] }>()
  const failures: string[] = []
  server.server.setRequestHandler("tools/list", () =>
    Promise.resolve({
      tools: [{ name: "get_course_members", inputSchema: { type: "object", properties: { describeOnly: {} } } }],
    }),
  )
  server.server.setRequestHandler("tools/call", () => {
    started.resolve()
    return unanswered.promise
  })
  yield* Effect.acquireRelease(
    Effect.promise(() => server.connect(transport)),
    () => Effect.promise(() => server.close()),
  )
  yield* place.mcp.attach("jolliedu", client, { owner: McpBuiltin.jolliedu, executionTimeout })
  return {
    started: Effect.promise(() => started.promise),
    failures,
    mcp: Mcp.Service.of({
      ...place.mcp,
      callTool: (input) =>
        place.mcp.callTool(input).pipe(Effect.tapError((error) => Effect.sync(() => failures.push(error.message)))),
    }),
  }
})

it.live("uses a one-second native execution deadline for member definitions", () =>
  Effect.gen(function* () {
    const server = yield* unansweredMemberServer(1_000)
    const f = yield* fixture(server.mcp)
    const context = f.context()
    yield* f.service.context(context)
    expect(context.tools[JolliSources.MEMBERS_TOOL]?.description).toContain("instructor list")
    expect(server.failures).toHaveLength(1)
    expect(server.failures[0]).toContain("Request timed out")
  }),
)

for (const executionTimeout of [undefined, 30_000]) {
  it.effect(`caps member definition reads at five seconds with native timeout ${executionTimeout ?? "default"}`, () =>
    Effect.gen(function* () {
      const server = yield* unansweredMemberServer(executionTimeout)
      const f = yield* fixture(server.mcp)
      const context = f.context("member-timeout")
      const pending = yield* f.service.context(context).pipe(Effect.forkChild({ startImmediately: true }))
      yield* server.started
      yield* TestClock.adjust("4999 millis")
      expect(context.tools[JolliSources.MEMBERS_TOOL]?.description).toBe("Transport definition")
      yield* TestClock.adjust("1 millis")
      yield* Fiber.join(pending)
      expect(context.tools[JolliSources.MEMBERS_TOOL]?.description).toContain("instructor list")
      expect(server.failures).toEqual([])
      yield* f.service.context(f.context("member-timeout-cooldown"))
      expect(server.failures).toEqual([])
    }),
  )
}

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

const registerHooks = Effect.fnUntraced(function* (service: JolliCourseTools.Interface) {
  const hooks = yield* PluginHooks.Service
  yield* JolliCourseTools.Plugin.effect(
    host({
      session: { hook: (name, hook) => hooks.register("session", name, hook) },
      permission: { ...host().permission, hook: (name, hook) => hooks.register("permission", name, hook) },
      tool: {
        ...host().tool,
        transform: () => Effect.succeed({ dispose: Effect.void }),
        hook: (name, hook) => hooks.register("tool", name, hook),
      },
    }),
  ).pipe(
    Effect.provideService(JolliCourseTools.Service, service),
    Effect.provideService(McpTool.Service, {
      ready: Effect.void,
      flush: Effect.void,
      session: () => {
        throw new Error("Unexpected session tool")
      },
    }),
  )
  return hooks
})

it.effect("a course outlet permit preserves connector permission prompts", () =>
  Effect.gen(function* () {
    const f = yield* fixture()
    const hooks = yield* registerHooks(f.service)
    const database = yield* Database.Service
    const sessionID = f.session.id
    for (const [action, expected] of [
      [JolliSources.MEMBERS_TOOL, "allow"],
      ["jolliedu_list_user_attachments", "allow"],
      ["jolliedu_google_gmail_read_message", "ask"],
      ["jolliedu_google_drive_read_file", "ask"],
      ["jolliedu_google_calendar_list_events", "ask"],
    ] as const) {
      const input = { sessionID, action, resources: ["*"] }
      const permit = Effect.provideService(JolliCourseToolPolicy.Current, {
        sessionID,
        action,
        valid: Effect.succeed(true),
      })
      expect((yield* JolliSessionGate.outlet(database.db, input).pipe(permit)).effect).toBe("allow")
      for (const effect of ["ask", "deny", "allow"] as const) {
        const result = yield* hooks.trigger("permission", "evaluate", { ...input, effect }).pipe(permit)
        expect(result.effect).toBe(effect === "ask" ? expected : effect)
      }
    }
  }),
)

testEffect(makePluginTestLayer("native")).effect(
  "connector approvals revalidate the original course call on reply",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture()
      yield* registerHooks(f.service)
      const permission = yield* Permission.Service
      const bus = yield* Bus.Service
      const database = yield* Database.Service
      const location = yield* Location.Service
      yield* database.db
        .insert(ProjectTable)
        .values({ id: location.project.id, worktree: location.directory, sandboxes: [] })
        .onConflictDoNothing()
        .run()
      const sessionID = f.session.id
      const action = "jolliedu_google_gmail_read_message"
      yield* f.sessions.setPermissions({ sessionID, permissions: [{ action, resource: "*", effect: "ask" }] })
      const mcp = yield* McpTool.Service.pipe(
        Effect.provide(McpTool.layer.pipe(Layer.provide(AppNodeBuilder.build(ToolOutput.node)))),
        Effect.provideService(Mcp.Service, {
          ...emptyMcp,
          callTool: () =>
            Effect.sync(() => {
              f.state.calls++
              return { isError: false, content: [{ type: "text", text: "approved" }] }
            }),
        }),
      )
      const policy = yield* f.service.place(sessionID, { hidden: new Set(), direct: new Set() }, mcp.session)
      JolliCourseToolPolicy.inherit(policy, f.envelope)
      const registry = yield* Tool.Service
      const snapshot = yield* registry.snapshot(Permission.Policy.empty, { tools: policy })
      expect(snapshot.definitions.some((tool) => tool.name === action)).toBe(true)
      const messages: unknown[] = []
      const logger = Logger.layer([Logger.make((options) => void messages.push(options.message))])
      const invoke = (id: string) =>
        snapshot
          .execute({
            sessionID,
            agent: Agent.ID.make("build"),
            messageID: f.messageID,
            call: { type: "tool-call", id, name: action, input: {} },
          })
          .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, f.envelope), Effect.provide(logger))

      for (const reply of ["stale", "once", "always"] as const) {
        const asked = yield* bus
          .subscribe(Permission.Event.Asked)
          .pipe(Stream.runHead, Effect.forkChild({ startImmediately: true }))
        const call = yield* invoke(reply).pipe(Effect.result, Effect.forkChild())
        const request = Option.getOrThrow(yield* Fiber.join(asked)).data
        expect(request.action).toBe(action)
        expect(f.state.calls).toBe(reply === "always" ? 1 : 0)
        if (reply === "stale") {
          f.state.accountReadable = false
          expect(yield* permission.reply({ requestID: request.id, reply: "always" }).pipe(Effect.flip)).toBeInstanceOf(
            Permission.BlockedError,
          )
          expect((yield* Fiber.join(call))._tag).toBe("Failure")
          f.state.accountReadable = true
          continue
        }
        yield* permission.reply({ requestID: request.id, reply })
        expect((yield* Fiber.join(call))._tag).toBe("Success")
      }
      expect((yield* invoke("saved")).output).toBe("approved")
      f.state.enabled = false
      expect((yield* invoke("disabled").pipe(Effect.result))._tag).toBe("Failure")
      f.state.enabled = true
      yield* f.sessions.setPermissions({ sessionID, permissions: [{ action, resource: "*", effect: "deny" }] })
      expect((yield* invoke("denied").pipe(Effect.result))._tag).toBe("Failure")
      expect(f.state.calls).toBe(3)
      for (const failed of [false, true]) {
        expect(messages).toContainEqual(["jolli course tool", { "session.id": sessionID, tool: action, failed }])
      }
    }),
)

it.effect(
  "authorizes ordinary account tools from admitted requests in direct and Code Mode without approving permissions",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture()
      const hooks = yield* registerHooks(f.service)
      const session = yield* f.sessions.create({ location: f.session.location })
      const envelope = { ...f.envelope, session, assistantMessageID: SessionMessage.ID.create() }
      const action = "jolliedu_list_user_attachments"
      const args = { courseId: 999, assistantId: 998, sessionId: "unchanged", describeOnly: true }
      const event: ToolHooks["execute.before"] = {
        sessionID: session.id,
        messageID: envelope.assistantMessageID,
        agent: Agent.ID.make("build"),
        tool: action,
        id: Tool.CallID.make("ordinary-account"),
        codemode: false,
        input: args,
      }
      expect(
        (yield* f.service
          .before(event)
          .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, envelope), Effect.result))._tag,
      ).toBe("Failure")
      yield* hooks.trigger("session", "experimental.request.admit", {
        sessionID: session.id,
        agent: event.agent,
        model: modelRef,
        kind: "primary",
        envelope,
        system: [],
        messages: [],
      })
      for (const codemode of [false, true]) {
        const current = { ...event, codemode }
        yield* f.service.before(current).pipe(Effect.provideService(SessionRequestContext.ToolOrigin, envelope))
        expect(current.input).toEqual(args)
        yield* f.service
          .execute(
            action,
            () =>
              Effect.gen(function* () {
                expect(yield* JolliCourseToolPolicy.Current).toBeUndefined()
                const invocation = yield* McpBuiltin.Invocation
                expect(invocation).toMatchObject({ server: "jolliedu", action, sessionID: session.id })
                expect(invocation && (yield* invocation.valid)).toBe(true)
                for (const effect of ["ask", "deny"] as const) {
                  const evaluation = yield* hooks.trigger("permission", "evaluate", {
                    sessionID: session.id,
                    action,
                    resources: ["*"],
                    effect,
                  })
                  expect(evaluation.effect).toBe(effect)
                }
                f.state.calls++
                return { content: "attachments" }
              }),
            current.input,
            { ...current, progress: () => Effect.void, tool: { call: () => Effect.die("unused") } },
          )
          .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, envelope))
      }
      expect(f.state.calls).toBe(2)
      yield* f.service.after({
        ...event,
        status: "completed",
        result: {
          content: [{ type: "text", text: '{"hasMore":true,"nextCursor":"attachment-next"}' }],
        },
      })
      yield* f.service
        .before({ ...event, input: { ...args, cursor: "attachment-next" } })
        .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, envelope))
      expect(
        (yield* f.service
          .before({ ...event, input: { ...args, cursor: "forged" } })
          .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, envelope), Effect.result))._tag,
      ).toBe("Failure")
      expect(
        (yield* f.service
          .before({ ...event, tool: "jolliedu_unknown_future_tool" })
          .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, envelope), Effect.result))._tag,
      ).toBe("Failure")
      expect(
        (yield* f.service
          .before({ ...event, messageID: SessionMessage.ID.create() })
          .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, envelope), Effect.result))._tag,
      ).toBe("Failure")
    }),
)

it.live("validates qualified Code Mode pagination with the captured MCP schema", () =>
  Effect.gen(function* () {
    const worldHost = yield* world
    const place = yield* worldHost.open({})
    const [client, transport] = InMemoryTransport.createLinkedPair()
    const server = make({}, { added: [] }, () => {})
    const state = { cursor: "afterId" }
    const sent: Record<string, unknown>[] = []
    server.server.setRequestHandler("tools/list", () => ({
      tools: [
        {
          name: "list_user_attachments",
          inputSchema: {
            type: "object",
            properties: { filter: { type: "string" }, [state.cursor]: { type: "string" } },
            additionalProperties: false,
          },
        },
      ],
    }))
    server.server.setRequestHandler("tools/call", (request) => {
      sent.push(request.params.arguments ?? {})
      return {
        content: [{ type: "text", text: JSON.stringify({ hasMore: true, nextCursor: "returned-by-server" }) }],
      }
    })
    yield* Effect.acquireRelease(
      Effect.promise(() => server.connect(transport)),
      () => Effect.promise(() => server.close()),
    )
    yield* place.mcp.attach("jolliedu", client, { owner: McpBuiltin.jolliedu })
    const f = yield* fixture(place.mcp)
    const registry = yield* Tool.Service
    const hooks = yield* PluginHooks.Service
    const output = Context.get(yield* Layer.build(AppNodeBuilder.build(ToolOutput.node)), ToolOutput.Service)
    const mcpTools = Context.get(
      yield* Layer.build(McpTool.layer).pipe(
        Effect.provideService(Mcp.Service, place.mcp),
        Effect.provideService(ToolOutput.Service, output),
      ),
      McpTool.Service,
    )
    yield* JolliCourseTools.Plugin.effect(
      host({
        session: { hook: (name, hook) => hooks.register("session", name, hook) },
        permission: { ...host().permission, hook: (name, hook) => hooks.register("permission", name, hook) },
        tool: {
          ...host().tool,
          transform: registry.transform,
          hook: (name, hook) => hooks.register("tool", name, hook),
        },
      }),
    ).pipe(Effect.provideService(JolliCourseTools.Service, f.service), Effect.provideService(McpTool.Service, mcpTools))
    const session = yield* f.sessions.create({ location: f.session.location })
    const envelope = { ...f.envelope, session, assistantMessageID: SessionMessage.ID.create() }
    yield* f.service.admit({
      sessionID: session.id,
      agent: Agent.ID.make("build"),
      model: modelRef,
      kind: "primary",
      envelope,
      system: [],
      messages: [],
    })
    const snapshot = yield* registry.snapshot()
    expect(snapshot.codeModeCatalog?.tools.some((tool) => tool.name === "jolliedu")).toBe(true)
    const invoke = (name: string, input: Record<string, unknown>) =>
      snapshot
        .execute({
          sessionID: session.id,
          messageID: envelope.assistantMessageID,
          agent: Agent.ID.make("build"),
          call: { type: "tool-call", id: "qualified-pagination", name, input },
        })
        .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, envelope))
    const name = "jolliedu.list_user_attachments"
    const forged = yield* invoke(name, { filter: "photos", afterId: "invented" }).pipe(Effect.flip)
    expect(forged.message).toContain("Pagination cursor was not returned")
    expect(sent).toEqual([])
    yield* invoke(name, { filter: "photos" })
    expect(sent).toEqual([{ filter: "photos" }])
    // The in-flight snapshot keeps afterId even after a relist switches the server's advertised cursor name.
    state.cursor = "cursor"
    yield* place.mcp.relist("jolliedu", McpBuiltin.jolliedu)
    yield* mcpTools.flush
    yield* invoke(name, { filter: "photos", afterId: "returned-by-server" })
    expect(sent.at(-1)).toEqual({ filter: "photos", afterId: "returned-by-server" })
    const mismatched = yield* invoke(name, { filter: "documents", afterId: "returned-by-server" }).pipe(Effect.flip)
    expect(mismatched.message).toContain("Pagination cursor was not returned")
    expect(sent).toHaveLength(2)
    const program = yield* invoke("execute", {
      code: 'return await tools.jolliedu.list_user_attachments({filter: "photos", afterId: "returned-by-server"})',
    })
    expect(program).toBeDefined()
    expect(sent).toHaveLength(3)
    const direct = yield* registry.snapshot(
      Permission.Policy.fromRules([{ action: "execute", resource: "*", effect: "deny" }]),
    )
    const rejected = yield* direct
      .execute({
        sessionID: session.id,
        messageID: envelope.assistantMessageID,
        agent: Agent.ID.make("build"),
        call: {
          type: "tool-call",
          id: "direct-pagination",
          name: "jolliedu_list_user_attachments",
          input: { filter: "photos", cursor: "invented" },
        },
      })
      .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, envelope), Effect.flip)
    expect(rejected.message).toContain("Pagination cursor was not returned")
    expect(sent).toHaveLength(3)
  }),
)

it.effect(
  "drops ordinary account results after switching and permits a newly admitted request in the same Session",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture()
      const session = yield* f.sessions.create({ location: f.session.location })
      const envelope = { ...f.envelope, session, assistantMessageID: SessionMessage.ID.create() }
      const admit = (value: typeof envelope) =>
        f.service.admit({
          sessionID: session.id,
          agent: Agent.ID.make("build"),
          model: modelRef,
          kind: "primary",
          envelope: value,
          system: [],
          messages: [],
        })
      yield* admit(envelope)
      const action = "jolliedu_list_user_attachments"
      const call = {
        sessionID: session.id,
        messageID: envelope.assistantMessageID,
        agent: Agent.ID.make("build"),
        id: Tool.CallID.make("ordinary-switch"),
        progress: () => Effect.void,
        tool: { call: () => Effect.die("unused") },
      }
      const result = yield* f.service
        .execute(
          action,
          () =>
            Effect.sync(() => {
              f.state.account = { ...identity, generation: "ordinary-b", cacheIdentity: "other" }
              return { content: "A's private result" }
            }),
          {},
          call,
        )
        .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, envelope), Effect.result)
      expect(result._tag).toBe("Failure")
      expect(
        (yield* f.service
          .execute(action, () => Effect.die("old request executed"), {}, call)
          .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, envelope), Effect.result))._tag,
      ).toBe("Failure")
      const next = { ...envelope, assistantMessageID: SessionMessage.ID.create() }
      yield* admit(next)
      const replacement = yield* f.service
        .execute(
          action,
          () => Effect.succeed({ content: "B's attachments" }),
          {},
          {
            ...call,
            messageID: next.assistantMessageID,
          },
        )
        .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, next))
      expect(replacement.content).toBe("B's attachments")
    }),
)

it.effect("captures evidence only when the prefetched citation switch permits it, without delaying the tool", () =>
  Effect.gen(function* () {
    const f = yield* fixture()
    f.state.citations = false
    const tool = JolliSources.MATERIAL_TOOLS[1]
    const before: ToolHooks["execute.before"] = {
      tool,
      sessionID: f.session.id,
      messageID: f.messageID,
      agent: Agent.ID.make("build"),
      id: Tool.CallID.make("citation-switch"),
      codemode: false,
      input: { id: 11 },
    }
    const after = (): Extract<ToolHooks["execute.after"], { status: "completed" }> => ({
      ...before,
      status: "completed",
      result: {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              id: 11,
              title: "Handout",
              lines: [{ text: "Course proof" }],
            }),
          },
        ],
      },
    })
    const started = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    f.citationPause.effect = Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)))
    yield* f.service.before(before).pipe(Effect.provideService(SessionRequestContext.ToolOrigin, f.envelope))
    yield* Deferred.await(started)
    const pending = after()
    yield* f.service.after(pending)
    expect(pending.result.metadata?.evidence).toBeArray()
    yield* Deferred.succeed(release, undefined)
    yield* drain
    const disabled = after()
    yield* f.service.after(disabled)
    expect(disabled.result.metadata?.evidence).toBeUndefined()
    f.state.citations = true
    yield* f.service.before(before).pipe(Effect.provideService(SessionRequestContext.ToolOrigin, f.envelope))
    expect(f.state.citationReads).toBe(1)
    yield* TestClock.adjust("61 seconds")
    yield* f.service.before(before).pipe(Effect.provideService(SessionRequestContext.ToolOrigin, f.envelope))
    yield* drain
    const enabled = after()
    yield* f.service.after(enabled)
    expect(enabled.result.metadata?.evidence).toBeArray()
    f.state.citationFails = true
    yield* TestClock.adjust("61 seconds")
    yield* f.service.before(before).pipe(Effect.provideService(SessionRequestContext.ToolOrigin, f.envelope))
    yield* drain
    const unknown = after()
    yield* f.service.after(unknown)
    expect(unknown.result.metadata?.evidence).toBeArray()
    expect(f.state.citationReads).toBe(3)
    yield* f.service.before(before).pipe(Effect.provideService(SessionRequestContext.ToolOrigin, f.envelope))
    expect(f.state.citationReads).toBe(3)
    yield* TestClock.adjust("11 seconds")
    yield* f.service.before(before).pipe(Effect.provideService(SessionRequestContext.ToolOrigin, f.envelope))
    yield* drain
    expect(f.state.citationReads).toBe(4)
  }),
)

it.live("pins each course connector's input, output and execution while another session refreshes", () =>
  Effect.gen(function* () {
    const host = yield* world
    const place = yield* host.open({})
    const [client, transport] = InMemoryTransport.createLinkedPair()
    const server = make({}, { added: [] }, () => {})
    const sent: Record<string, unknown>[] = []
    const first = Session.ID.make("ses_first")
    const second = Session.ID.make("ses_second")
    const fields = new Map([
      [first, "topic"],
      [second, "query"],
    ])
    const name = "google_calendar_list_events"
    const action = McpTool.name("jolliedu", name)
    server.server.setRequestHandler("tools/list", (request) => {
      const id = request.params?._meta?.["ai.opencode/sessionID"]
      const field = id === first ? fields.get(first)! : id === second ? fields.get(second)! : "shared"
      return {
        tools: [
          {
            name,
            inputSchema: {
              type: "object",
              properties: { [field]: { type: "string" } },
              required: [field],
              additionalProperties: false,
            },
            ...(field === "next" ? {} : { outputSchema: { type: "object", required: [field] } }),
          },
        ],
      }
    })
    server.server.setRequestHandler("tools/call", (request) => {
      const args = request.params.arguments ?? {}
      sent.push(args)
      const content = [{ type: "text" as const, text: args.query ? "plain" : '{"ok":true}' }]
      return args.topic ? { content, structuredContent: { different: "valid JSON" } } : { content }
    })
    yield* Effect.acquireRelease(
      Effect.promise(() => server.connect(transport)),
      () => Effect.promise(() => server.close()),
    )
    yield* place.mcp.attach("jolliedu", client, { owner: McpBuiltin.jolliedu })
    yield* place.mcpTool.flush
    expect(yield* place.mcp.tools()).toEqual([])
    expect((yield* place.tools.list()).some((tool) => tool.id === action)).toBe(false)
    const output = Context.get(yield* Layer.build(AppNodeBuilder.build(ToolOutput.node)), ToolOutput.Service)
    const mcpTools = Context.get(
      yield* Layer.build(McpTool.layer).pipe(
        Effect.provideService(Mcp.Service, place.mcp),
        Effect.provideService(ToolOutput.Service, output),
      ),
      McpTool.Service,
    )
    const snapshot = Effect.fnUntraced(function* (id: Session.ID) {
      const tools = yield* place.mcp.sessionTools("jolliedu", McpBuiltin.jolliedu, id)
      const tool = mcpTools.session(tools[0], () => {})
      if (!tool) return yield* Effect.die("missing connector")
      const policy = { session: new Map([[action, tool]]) }
      const denied = yield* place.tools.snapshot(
        Permission.Policy.fromRules([{ action, resource: "*", effect: "deny" }]),
        { tools: policy },
      )
      expect(denied.definitions.some((item) => item.name === action)).toBe(false)
      const registry = yield* place.tools.snapshot(Permission.Policy.empty, { tools: policy })
      const definition = registry.definitions.find((item) => item.name === action)
      const call = (args: Record<string, string>) =>
        registry
          .execute({
            agent: Agent.ID.make("build"),
            sessionID: id,
            messageID: SessionMessage.ID.create(),
            call: { type: "tool-call", name: action, id: "session-connector", input: args },
          })
          .pipe(
            Effect.provideService(McpBuiltin.Invocation, {
              server: "jolliedu",
              action,
              sessionID: id,
              valid: Effect.succeed(true),
            }),
          )
      return { definition, call }
    })
    const pair = yield* Effect.all([snapshot(first), snapshot(second)], { concurrency: "unbounded" })
    expect(pair[0].definition).toMatchObject({
      inputSchema: { required: ["topic"] },
      outputSchema: { required: ["topic"] },
    })
    expect(pair[1].definition).toMatchObject({
      inputSchema: { required: ["query"] },
      outputSchema: { required: ["query"] },
    })
    fields.set(first, "next")
    const next = yield* snapshot(first)
    expect(next.definition?.inputSchema).toMatchObject({ required: ["next"] })
    expect((yield* pair[0].call({ query: "wrong" }).pipe(Effect.flip)).message).toContain("Invalid arguments")
    expect((yield* pair[1].call({ topic: "wrong" }).pipe(Effect.flip)).message).toContain("Invalid arguments")
    expect(sent).toHaveLength(0)
    const results = yield* Effect.all(
      [pair[0].call({ topic: "A" }), pair[1].call({ query: "B" }), next.call({ next: "new" })],
      { concurrency: "unbounded" },
    )
    expect(results.map((result) => result.output)).toEqual([{ different: "valid JSON" }, "plain", { ok: true }])
    expect(sent).toHaveLength(3)
    expect(sent).toContainEqual({ topic: "A" })
    expect(sent).toContainEqual({ query: "B" })
    expect(sent).toContainEqual({ next: "new" })
  }),
)
