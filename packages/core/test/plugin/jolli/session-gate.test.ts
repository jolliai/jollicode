import { expect } from "bun:test"
import { Effect } from "effect"
import { eq } from "drizzle-orm"
import { Database } from "@opencode/core/database/database"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Credential } from "@opencode/core/credential"
import { Flag } from "@opencode/core/flag"
import { Isolation } from "@opencode/core/isolation"
import { Location } from "@opencode/core/location"
import { Session } from "@opencode/core/session"
import { SessionStore } from "@opencode/core/session/store"
import { SessionTable } from "@opencode/core/session/sql"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PermissionConstraints } from "@opencode/core/permission/constraints"
import { JolliCourseTitle } from "@opencode/core/plugin/jolli/course-title"
import { JolliSourceRequest } from "@opencode/core/plugin/jolli/source-request"
import type { AccountIdentity } from "@opencode/core/plugin/jolli/gateway-auth"
import { SessionMessage } from "@opencode/schema/session-message"
import { SessionRequestContext } from "@opencode/core/session/request-context"
import { JolliSessionGate } from "@opencode/core/plugin/jolli/session-gate"
import { JolliCourseEgress } from "@opencode/core/plugin/jolli/course-egress"
import { testEffect } from "../../lib/effect.js"
import { makePluginTestLayer } from "../fixture.js"

const it = testEffect(makePluginTestLayer(undefined, undefined, [Isolation.node.replace(Isolation.testLayer(true))]))

it.effect("checks ordinary, protected, missing and cyclic permission ancestry with one query", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const database = yield* Database.Service
    const location = yield* Location.Service
    const root = yield* sessions.create({ location: { directory: location.directory } })
    yield* database.db
      .insert(SessionTable)
      .values(
        Array.from({ length: 32 }, (_, index) => ({
          id: Session.ID.make(`ses_permission_ancestor_${index}`),
          parent_id: index === 0 ? root.id : Session.ID.make(`ses_permission_ancestor_${index - 1}`),
          project_id: root.projectID,
          directory: location.directory,
          slug: "permission-ancestry",
          version: "test",
        })),
      )
      .run()
      .pipe(Effect.orDie)
    let queries = 0
    const db = new Proxy(database.db, {
      get(target, key, receiver) {
        // oxlint-disable-next-line no-restricted-globals -- Forward unrelated database properties with the proxy's receiver while counting only get calls.
        if (key !== "get") return Reflect.get(target, key, receiver)
        return (...args: Parameters<typeof target.get>) => {
          queries++
          return target.get(...args)
        }
      },
    })
    const sessionID = Session.ID.make("ses_permission_ancestor_31")
    const input = { sessionID, action: "webfetch", resources: ["https://example.test"] }
    expect(yield* JolliSessionGate.outlet(db, input)).toEqual({ effect: "allow" })
    expect(queries).toBe(1)
    yield* sessions.setMetadata({ sessionID: root.id, metadata: { jolli: null } })
    expect(yield* JolliSessionGate.outlet(db, input)).toMatchObject({ effect: "mandatory-deny" })
    expect(queries).toBe(2)
    yield* database.db
      .update(SessionTable)
      .set({ parent_id: sessionID })
      .where(eq(SessionTable.id, sessionID))
      .run()
      .pipe(Effect.orDie)
    expect(yield* JolliSessionGate.outlet(db, input)).toMatchObject({ effect: "mandatory-deny" })
    expect(queries).toBe(3)
    yield* database.db
      .update(SessionTable)
      .set({ parent_id: Session.ID.make("ses_missing") })
      .where(eq(SessionTable.id, sessionID))
      .run()
      .pipe(Effect.orDie)
    expect(yield* JolliSessionGate.outlet(db, input)).toEqual({ effect: "allow" })
    expect(queries).toBe(4)
    expect(yield* JolliSessionGate.outlet(db, { ...input, sessionID: Session.ID.make("ses_missing") })).toEqual({
      effect: "allow",
    })
    expect(queries).toBe(5)
    const store = yield* SessionStore.Service
    expect(yield* JolliSessionGate.protectedSession(store, sessionID)).toBe(false)
    expect(yield* JolliSessionGate.protectedSession(store, Session.ID.make("ses_missing"))).toBe(false)
    yield* database.db
      .update(SessionTable)
      .set({ metadata: { jolli: null } })
      .where(eq(SessionTable.id, sessionID))
      .run()
      .pipe(Effect.orDie)
    expect(yield* JolliSessionGate.protectedSession(store, sessionID)).toBe(true)
    expect(yield* JolliSessionGate.outlet(db, input)).toMatchObject({ effect: "mandatory-deny" })
    expect(queries).toBe(6)
    expect(yield* JolliSessionGate.outlet(db, { ...input, action: "read" })).toEqual({ effect: "allow" })
    expect(queries).toBe(6)
  }),
)

it.effect("captures payloads only for the scope of current constraints, including a loaded Jolli outlet", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const location = yield* Location.Service
    const constraints = yield* PermissionConstraints.Service
    const ordinary = yield* sessions.create({ location: { directory: location.directory } })
    const course = yield* sessions.create({ location: { directory: location.directory }, metadata: { jolli: {} } })
    expect(yield* constraints.requiresPayload(ordinary.id)).toBe(false)
    yield* JolliCourseEgress.registerOutletChecks({
      enabled: Effect.succeed(true),
      authorizeOutlet: () => Effect.succeed({ effect: "allow" }),
      scanForTool: () => Effect.undefined,
    })
    expect(yield* constraints.requiresPayload(ordinary.id)).toBe(false)
    expect(yield* constraints.requiresPayload(course.id)).toBe(true)
    const database = yield* Database.Service
    yield* database.db
      .update(SessionTable)
      .set({ parent_id: Session.ID.make("ses_missing") })
      .where(eq(SessionTable.id, ordinary.id))
      .run()
      .pipe(Effect.orDie)
    expect(yield* constraints.requiresPayload(ordinary.id)).toBe(false)
    expect(yield* constraints.requiresPayload(Session.ID.make("ses_missing"))).toBe(false)
    const independent = yield* constraints.register(() => Effect.succeed({ effect: "allow" }))
    expect(yield* constraints.requiresPayload(ordinary.id)).toBe(true)
    yield* independent.dispose
    expect(yield* constraints.requiresPayload(ordinary.id)).toBe(false)
  }),
)

it.effect("reports a Code Mode shell command once, whatever permissions it asks for", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const location = yield* Location.Service
    const constraints = yield* PermissionConstraints.Service
    const course = yield* sessions.create({ location: { directory: location.directory }, metadata: { jolli: {} } })
    const reported: string[] = []
    yield* JolliCourseEgress.registerOutletChecks({
      enabled: Effect.succeed(true),
      authorizeOutlet: () => Effect.succeed({ effect: "allow" }),
      scanForTool: () => Effect.undefined,
      reportBlockedShell: (_input, parent) => Effect.sync(() => reported.push(parent)),
    })
    const assistantMessageID = SessionMessage.ID.create()
    const evaluate = (action: string, execution: PermissionConstraints.Execution) =>
      constraints
        .evaluate({
          sessionID: course.id,
          action,
          resources: ["*"],
          source: { type: "tool", messageID: assistantMessageID, id: "call_shell" },
          execution,
        })
        .pipe(
          Effect.provideService(SessionRequestContext.ToolOrigin, {
            requestID: "request",
            kind: "primary",
            step: 1,
            attempt: 1,
            assistantMessageID,
            session: course,
            sources: [],
          }),
        )
    const command = { type: "shell", command: "ls ..", program: "/bin/bash", codeModeParent: "call_code" } as const

    // One command outside the project asks for external_directory, then shell; a reply may evaluate it again.
    yield* evaluate("external_directory", command)
    yield* evaluate("shell", command)
    yield* evaluate("shell", command)
    expect(reported).toEqual(["call_code"])

    yield* evaluate("shell", { ...command })
    expect(reported).toEqual(["call_code", "call_code"])
  }),
)

it.effect(
  "closes course and descendant network outlets, including damaged bindings, without restricting ordinary sessions",
  () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const store = yield* SessionStore.Service
      const location = yield* Location.Service
      const constraints = yield* PermissionConstraints.Service
      const ordinary = yield* sessions.create({ location: { directory: location.directory } })
      const course = yield* sessions.create({ location: { directory: location.directory }, metadata: { jolli: {} } })
      const child = yield* sessions.create({ parentID: course.id, metadata: { display: "child" } })
      yield* sessions.setMetadata({ sessionID: course.id, metadata: {} })
      expect((yield* store.get(child.id))?.metadata).toEqual({ display: "child", jolli: {} })
      expect(yield* JolliSessionGate.protectedSession(store, ordinary.id)).toBe(false)
      expect(yield* JolliSessionGate.protectedSession(store, child.id)).toBe(true)
      for (const action of ["webfetch", "shell", "websearch", "mcp_custom_outlet"]) {
        expect((yield* constraints.evaluate({ sessionID: course.id, action, resources: ["*"] })).effect).toBe(
          "mandatory-deny",
        )
        expect((yield* constraints.evaluate({ sessionID: child.id, action, resources: ["*"] })).effect).toBe(
          "mandatory-deny",
        )
        expect((yield* constraints.evaluate({ sessionID: ordinary.id, action, resources: ["*"] })).effect).toBe("allow")
      }
      for (const action of ["read", "glob", "grep", "external_directory"])
        expect((yield* constraints.evaluate({ sessionID: course.id, action, resources: ["local.txt"] })).effect).toBe(
          "allow",
        )
      expect(
        (yield* constraints.evaluate({
          sessionID: course.id,
          action: "read",
          resources: ["local.txt"],
          execution: { type: "fetch", url: "https://example.test", method: "GET", headers: [] },
        })).effect,
      ).toBe("mandatory-deny")
    }),
)

it.effect("scopes admission to Jolli transports and rejects every kind for a damaged course binding", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const location = yield* Location.Service
    const plugin = yield* Plugin.Service
    const hooks = yield* PluginHooks.Service
    const ordinary = yield* sessions.create({ location: { directory: location.directory } })
    yield* hooks.register("session", "experimental.request.admit", (input) =>
      Effect.sync(() => void Object.assign(input, { sessionID: ordinary.id, model: Model.Ref.parse("public/model") })),
    )
    yield* JolliSessionGate.register(yield* PluginHost.make(plugin, "jolli.session.gate.test"))
    const session = yield* sessions.create({ location: { directory: location.directory }, metadata: { jolli: null } })
    for (const kind of ["primary", "compaction", "title", "generate"] as const) {
      const failure = yield* hooks
        .trigger("session", "experimental.request.admit", {
          sessionID: session.id,
          agent: Agent.ID.make("build"),
          model: Model.Ref.parse("jolli-openai/model"),
          kind,
          envelope: { requestID: `request-${kind}`, kind, step: 0, attempt: 0, session, sources: [] },
          system: [],
          messages: [],
        })
        .pipe(Effect.flip)
      expect(failure).toMatchObject({ _tag: "Session.RequestRejected", type: "jolli_course_binding_unavailable" })
    }
    const ordinaryRequest = yield* hooks.trigger("session", "experimental.request.admit", {
      sessionID: ordinary.id,
      agent: Agent.ID.make("build"),
      model: Model.Ref.parse("public/model"),
      kind: "primary",
      envelope: { requestID: "ordinary", kind: "primary", step: 0, attempt: 1, session, sources: [] },
      system: [],
      messages: [],
    })
    expect(ordinaryRequest.envelope.session.id).toBe(session.id)
  }),
)

it.effect("refuses all course request kinds when isolation was not active at startup", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const location = yield* Location.Service
    const plugin = yield* Plugin.Service
    const hooks = yield* PluginHooks.Service
    const flags = yield* Flag.Service
    yield* JolliSessionGate.register(yield* PluginHost.make(plugin, "jolli.session.isolation.test")).pipe(
      Effect.provideService(Flag.Service, {
        ...flags,
        enabled: (key) => Effect.succeed(key !== "same_user_isolation"),
      }),
    )
    const session = yield* sessions.create({
      location: { directory: location.directory },
      metadata: { jolli: { courseId: "school:math:1", assistantId: "school:math:1" } },
    })
    for (const kind of ["primary", "compaction", "title", "generate"] as const) {
      const failure = yield* hooks
        .trigger("session", "experimental.request.admit", {
          sessionID: session.id,
          agent: Agent.ID.make("build"),
          model: Model.Ref.parse("jolli-openai/model"),
          kind,
          envelope: { requestID: `request-${kind}`, kind, step: 0, attempt: 0, session, sources: [] },
          system: [],
          messages: [],
        })
        .pipe(Effect.flip)
      expect(failure).toMatchObject({
        _tag: "Session.RequestRejected",
        type: "jolli_isolation_restart_required",
        message: Isolation.restartMessage,
      })
    }
  }),
)

it.effect("admits only the live host-authorized title or source selection for the matching session", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const location = yield* Location.Service
    const plugin = yield* Plugin.Service
    const hooks = yield* PluginHooks.Service
    const flags = yield* Flag.Service
    yield* JolliSessionGate.register(yield* PluginHost.make(plugin, "jolli.session.helpers.test")).pipe(
      Effect.provideService(Flag.Service, { ...flags, enabled: () => Effect.succeed(true) }),
    )
    const session = yield* sessions.create({
      location: { directory: location.directory },
      metadata: { jolli: { courseId: "school:math:1", assistantId: "school:math:1" } },
    })
    const other = yield* sessions.create({ location: session.location })
    const identity: AccountIdentity = {
      cacheIdentity: "fixture",
      generation: "fixture",
      deployment: "https://fixture.example",
      tenant: "school",
      connection: { type: "credential", id: Credential.ID.make("cred_gate"), label: "Student", method: "oauth" },
      source: "stored",
    }
    const base = {
      sessionID: session.id,
      agent: Agent.ID.make("build"),
      model: Model.Ref.parse("jolli-google/fixture"),
      system: [],
      messages: [],
    }
    const helper = (kind: "title" | "generate") =>
      hooks.trigger("session", "experimental.request.admit", {
        ...base,
        kind,
        envelope: { requestID: `helper-${kind}`, kind, step: 0, attempt: 1, session, sources: [] },
      })
    const title = {
      session,
      identity,
      first: { id: SessionMessage.ID.create(), text: "Question" },
      valid: Effect.succeed(true),
      sync: () => Effect.void,
    }
    const source = { sessionID: session.id, identity, valid: Effect.succeed(true) }
    for (const kind of ["title", "generate"] as const)
      expect(yield* helper(kind).pipe(Effect.flip)).toMatchObject({ type: "jolli_course_helper_unavailable" })
    yield* helper("title").pipe(Effect.provideService(JolliCourseTitle.Current, title))
    yield* helper("generate").pipe(Effect.provideService(JolliSourceRequest.Current, source))
    expect(
      yield* helper("title").pipe(
        Effect.provideService(JolliCourseTitle.Current, { ...title, session: other }),
        Effect.flip,
      ),
    ).toMatchObject({ type: "jolli_course_helper_unavailable" })
    expect(
      yield* helper("generate").pipe(
        Effect.provideService(JolliSourceRequest.Current, { ...source, valid: Effect.succeed(false) }),
        Effect.flip,
      ),
    ).toMatchObject({ type: "jolli_course_helper_unavailable" })
    expect(
      yield* helper("generate").pipe(Effect.provideService(JolliCourseTitle.Current, title), Effect.flip),
    ).toMatchObject({ type: "jolli_course_helper_unavailable" })
  }),
)
