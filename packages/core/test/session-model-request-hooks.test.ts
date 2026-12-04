import { describe, expect } from "bun:test"
import { Message, ToolDefinition } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/protocols"
import { Agent } from "@opencode/schema/agent"
import { Money } from "@opencode/schema/money"
import { SessionRequest } from "@opencode/schema/session-request"
import { SessionMessage } from "@opencode/schema/session-message"
import { Session } from "@opencode/schema/session"
import type { SessionRequestEnvelope, SessionRequestKind } from "@opencode/plugin/effect/session"
import { Database } from "@opencode/core/database/database"
import { ProjectTable } from "@opencode/core/project/sql"
import { SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { SessionAdmission } from "@opencode/core/session/admission"
import { SessionInbox } from "@opencode/core/session/inbox"
import { Location } from "@opencode/core/location"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { PluginPromise } from "@opencode/core/plugin/promise"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionRequestContext } from "@opencode/core/session/request-context"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionModelTransport } from "@opencode/core/session/model-transport"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { DateTime, Deferred, Effect, Result, Stream } from "effect"
import { HttpClientRequest, HttpClientResponse } from "effect/http"
import { eq } from "drizzle-orm"
import { testEffect } from "./lib/effect"
import { PluginTestLayer } from "./plugin/fixture"

const it = testEffect(PluginTestLayer)

const KINDS: ReadonlyArray<SessionRequestKind> = ["primary", "compaction", "title", "generate"]

const session = Session.Info.make({
  id: Session.ID.make("ses_hook_kind"),
  projectID: Project.ID.global,
  cost: Money.USD.zero,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
  location: Location.Ref.make({ directory: AbsolutePath.make("/project") }),
})
const model = SessionRunnerModel.resolved(OpenAIChat.route.model({ id: "gpt-5.5", provider: "test" }), {
  capabilities: { tools: true, input: ["text"], output: ["text"] },
  cost: [],
  limit: { context: 200_000, output: 32_000 },
})
const transport = SessionModelTransport.Service.of({
  bind: () => ({ execute: () => Effect.die("unused WebSocket execution") }),
  close: () => Effect.void,
  closeAll: Effect.void,
})

describe("SessionModelRequest HTTP hooks", () => {
  it.effect("checks live course ancestry without loading every Session projection", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const store = yield* SessionStore.Service
      yield* database.db
        .insert(ProjectTable)
        .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)
      const root = Session.ID.make("ses_root")
      const cycle = Session.ID.make("ses_cycle")
      yield* database.db
        .insert(SessionTable)
        .values(
          [
            { id: root },
            ...Array.from({ length: 32 }, (_, index) => ({
              id: Session.ID.make(`ses_ancestor_${index}`),
              parent_id: index === 31 ? root : Session.ID.make(`ses_ancestor_${index + 1}`),
            })),
            { id: session.id, parent_id: Session.ID.make("ses_ancestor_0") },
            { id: cycle, parent_id: cycle },
          ].map((row) => ({
            ...row,
            project_id: Project.ID.global,
            directory: "/project",
            slug: "ancestry",
            version: "test",
          })),
        )
        .run()
        .pipe(Effect.orDie)
      let reads = 0
      const requests = yield* SessionModelRequest.Service.pipe(
        Effect.provide(SessionModelRequest.layer),
        Effect.provideService(SessionStore.Service, {
          ...store,
          get: (id) => store.get(id).pipe(Effect.tap(() => Effect.sync(() => reads++))),
        }),
      )
      const input = { session, agent: Agent.ID.make("build"), model, system: [], messages: [] }
      yield* requests.primary(input)
      yield* database.db
        .update(SessionTable)
        .set({ metadata: { jolli: {} } })
        .where(eq(SessionTable.id, root))
        .run()
        .pipe(Effect.orDie)
      expect(yield* requests.primary(input).pipe(Effect.result)).toMatchObject({
        _tag: "Failure",
        failure: { error: { type: "jolli_course_transport_required" } },
      })
      expect(
        yield* requests.primary({ ...input, session: { ...session, id: cycle } }).pipe(Effect.result),
      ).toMatchObject({
        _tag: "Failure",
        failure: { error: { type: "jolli_course_transport_required" } },
      })
      yield* database.db
        .update(SessionTable)
        .set({ parent_id: Session.ID.make("ses_missing") })
        .where(eq(SessionTable.id, session.id))
        .run()
        .pipe(Effect.orDie)
      yield* requests.primary(input)
      expect(reads).toBe(0)
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.effect("rejects every model request kind before execution and stops later admission callbacks", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      const seen: string[] = []
      yield* hooks.register("session", "experimental.request.admit", (event) => {
        seen.push(event.kind)
        return Effect.fail(new SessionRequest.RejectedError({ type: "course.blocked", message: "Course is blocked" }))
      })
      yield* hooks.register("session", "experimental.request.admit", () =>
        Effect.die("A rejection cannot be overridden"),
      )
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
      for (const kind of KINDS) {
        const rejected = yield* Effect.result(
          Effect.gen(function* () {
            yield* requests[kind]({ session, agent: Agent.ID.make("build"), model, system: [], messages: [] })
          }),
        )
        expect(Result.isFailure(rejected)).toBe(true)
        if (Result.isFailure(rejected))
          expect(rejected.failure.error).toEqual({ type: "course.blocked", message: "Course is blocked" })
      }
      expect(seen).toEqual([...KINDS])
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.live("preserves a Promise admission rejection as a typed request refusal", () =>
    Effect.gen(function* () {
      const plugins = yield* Plugin.Service
      yield* PluginPromise.fromPromise({
        id: "request-admission-rejection",
        async setup(ctx) {
          await ctx.session.hook("experimental.request.admit", () => {
            throw new SessionRequest.RejectedError({ type: "request.rejected", message: "Blocked by policy" })
          })
        },
      }).effect(yield* PluginHost.make(plugins, "test"))
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
      const rejected = yield* Effect.result(
        requests.primary({ session, agent: Agent.ID.make("build"), model, system: [], messages: [] }),
      )
      expect(Result.isFailure(rejected)).toBe(true)
      if (Result.isFailure(rejected))
        expect(rejected.failure.error).toEqual({ type: "request.rejected", message: "Blocked by policy" })
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.effect("does not require provider admission for a title supplied by a hook", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("session", "title", (event) =>
        Effect.sync(() => {
          event.result = "Local title"
        }),
      )
      yield* hooks.register("session", "experimental.request.admit", () => Effect.die("No provider request is sent"))
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
      const prepared = yield* requests.title({
        session,
        agent: Agent.ID.make("build"),
        model,
        system: [],
        messages: [],
      })
      expect(prepared.event.result).toBe("Local title")
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.effect("binds all helper kinds to private HTTP middleware without public HTTP hooks", () =>
    Effect.gen(function* () {
      const seen: string[] = []
      const privateModel = {
        ...model,
        http: (request: HttpClientRequest.HttpClientRequest, handler: Parameters<NonNullable<typeof model.http>>[1]) =>
          Effect.gen(function* () {
            const current = yield* SessionRequestContext.Current
            if (!current) throw new Error("Missing native HTTP request context")
            seen.push(current.envelope.kind)
            expect(current.bodyReplaced).toBe(false)
            return yield* handler(request)
          }),
      }
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
      for (const kind of KINDS) {
        const prepared = yield* requests[kind]({
          session,
          agent: Agent.ID.make("build"),
          model: privateModel,
          system: [],
          messages: [],
        })
        if (!prepared.options.http) throw new Error("Missing private HTTP middleware")
        yield* prepared.options.http(HttpClientRequest.post("https://example.test"), (request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response("{}"))),
        )
      }
      expect(seen).toEqual([...KINDS])
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.effect("re-admits host rewrites and binds their actual request to a fresh transport envelope", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      const admitted: SessionRequestEnvelope[] = []
      yield* hooks.register("session", "experimental.request.admit", (event) =>
        Effect.sync(() => {
          admitted.push(event.envelope)
        }),
      )
      const sent: SessionRequestContext.Snapshot[] = []
      const privateModel = {
        ...model,
        http: (request: HttpClientRequest.HttpClientRequest, handler: Parameters<NonNullable<typeof model.http>>[1]) =>
          Effect.gen(function* () {
            const current = yield* SessionRequestContext.Current
            if (!current) throw new Error("Missing request context")
            sent.push(current)
            return yield* handler(request)
          }),
      }
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
      const prepared = yield* requests.generate({
        session,
        agent: Agent.ID.make("build"),
        model: privateModel,
        system: [],
        messages: [Message.user("original")],
      })
      const rewritten = { ...prepared.request, messages: [Message.user("host rewrite")] }
      const options = yield* prepared.optionsFor(rewritten)
      if (!options.http) throw new Error("Missing HTTP middleware")
      yield* options.http(HttpClientRequest.post("https://example.test"), (request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, new Response("{}"))),
      )
      expect(admitted).toHaveLength(2)
      expect(admitted[0]?.requestID).not.toBe(admitted[1]?.requestID)
      expect(sent[0]?.request).toBe(rewritten)
      expect(sent[0]?.envelope).toBe(admitted[1])
      yield* hooks.register("session", "experimental.request.admit", () =>
        Effect.fail(new SessionRequest.RejectedError({ type: "rewrite.blocked", message: "Rewrite was refused" })),
      )
      const rejected = yield* Effect.result(
        prepared.optionsFor({ ...prepared.request, messages: [Message.user("refused rewrite")] }),
      )
      expect(Result.isFailure(rejected)).toBe(true)
      expect(sent).toHaveLength(1)
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.effect("keeps pre-hook sources when external HTTP and admission hooks register after preparation", () =>
    Effect.gen(function* () {
      const plugin = yield* Plugin.Service
      const builtin = yield* PluginHost.make(plugin, "builtin-late-envelope", false)
      yield* builtin.session.hook("context", (event) =>
        Effect.sync(() => {
          event.messages[0] = Message.user("rewritten by the context hook")
        }),
      )
      yield* builtin.session.hook("http.request", (event) =>
        Effect.sync(() => event.request.headers.set("x-builtin-http", "ran")),
      )

      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
      const input = { session, agent: Agent.ID.make("build"), model, system: [] }
      const forHttp = yield* requests.primary({ ...input, messages: [Message.user("original HTTP text")] })
      const forAdmission = yield* requests.primary({ ...input, messages: [Message.user("original admission text")] })
      expect(forHttp.event.experimental?.envelope).toBeUndefined()
      expect(forAdmission.event.experimental?.envelope).toBeUndefined()
      expect(forHttp.request.messages).toEqual([Message.user("rewritten by the context hook")])

      const external = yield* PluginHost.make(plugin, "external-late-envelope")
      const httpSources: Array<SessionRequestEnvelope["sources"] | undefined> = []
      yield* external.session.hook("http.request", (event) =>
        Effect.sync(() => {
          httpSources.push(event.experimental?.envelope?.sources)
        }),
      )
      if (!forHttp.options.http) return yield* Effect.die("Missing built-in HTTP hook wrapper")
      yield* forHttp.options.http(HttpClientRequest.post("https://example.test"), (request) =>
        Effect.sync(() => {
          expect(request.headers["x-builtin-http"]).toBe("ran")
          return HttpClientResponse.fromWeb(request, new Response("{}"))
        }),
      )

      const admittedSources: SessionRequestEnvelope["sources"][] = []
      const rewritten = { ...forAdmission.request, messages: [Message.user("refused host rewrite")] }
      yield* external.session.hook("experimental.request.admit", (event) => {
        admittedSources.push(event.envelope.sources)
        expect(event.messages).toEqual(rewritten.messages)
        return Effect.fail(
          new SessionRequest.RejectedError({ type: "rewrite.blocked", message: "Rewrite was refused" }),
        )
      })
      const refusal = yield* forAdmission.optionsFor(rewritten).pipe(Effect.result)
      expect(refusal).toMatchObject({ _tag: "Failure", failure: { error: { type: "rewrite.blocked" } } })
      expect(httpSources).toMatchObject([[{ role: "user", texts: ["original HTTP text"] }]])
      expect(admittedSources).toMatchObject([[{ role: "user", texts: ["original admission text"] }]])
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.effect("loads live course eligibility and matching native provenance in one query", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      yield* database.db
        .insert(ProjectTable)
        .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)
      yield* database.db
        .insert(SessionTable)
        .values({
          id: session.id,
          project_id: Project.ID.global,
          directory: "/project",
          slug: "envelope",
          version: "test",
        })
        .run()
        .pipe(Effect.orDie)
      const inbox = yield* SessionInbox.Service
      const included = SessionMessage.ID.make("msg_included")
      const excluded = SessionMessage.ID.make("msg_excluded")
      for (const id of [included, excluded])
        yield* SessionAdmission.withOrigin(
          "interactive",
          id,
          inbox.admit({ sessionID: session.id, id, item: { type: "user", payload: { text: id }, delivery: "steer" } }),
        )
      yield* inbox.promote(session.id, "input")
      const pending = SessionMessage.ID.make("msg_pending")
      yield* SessionAdmission.withOrigin(
        "interactive",
        pending,
        inbox.admit({
          sessionID: session.id,
          id: pending,
          item: { type: "user", payload: { text: "still pending" }, delivery: "steer" },
        }),
      )
      let selects = 0
      let guardReads = 0
      const db = new Proxy(database.db, {
        get(target, key, receiver) {
          if (key === "select")
            return (...args: Parameters<typeof target.select>) => {
              selects++
              return target.select(...args)
            }
          if (key === "get")
            return (...args: Parameters<typeof target.get>) => {
              guardReads++
              return target.get(...args)
            }
          // oxlint-disable-next-line no-restricted-globals -- Forward properties unrelated to the counted database operations.
          return Reflect.get(target, key, receiver)
        },
      })
      const requests = yield* SessionModelRequest.Service.pipe(
        Effect.provide(SessionModelRequest.layer),
        Effect.provideService(Database.Service, { db }),
      )
      const input = {
        session,
        agent: Agent.ID.make("build"),
        model,
        system: [],
        messages: [
          Message.make({ id: included, role: "user", content: included }),
          Message.make({ id: excluded, role: "assistant", content: "assistant output" }),
          Message.make({ id: pending, role: "user", content: "still pending" }),
          Message.make({ id: "context-summary", role: "user", content: "host context" }),
        ],
      }
      const plugin = yield* Plugin.Service
      const builtin = yield* PluginHost.make(plugin, "builtin", false)
      yield* builtin.session.hook("model.request", (event) =>
        Effect.sync(() => {
          event.headers["x-builtin-model"] = "ran"
        }),
      )
      yield* builtin.session.hook("http.request", (event) =>
        Effect.sync(() => event.request.headers.set("x-builtin-http", "ran")),
      )
      const ordinary = yield* requests.primary(input)
      expect(ordinary.event.experimental?.envelope).toBeUndefined()
      expect(ordinary.request.headers?.["x-builtin-model"]).toBe("ran")
      if (!ordinary.options.http) return yield* Effect.die("Missing HTTP hook wrapper")
      yield* ordinary.options.http(HttpClientRequest.post("https://example.test"), (request) =>
        Effect.sync(() => {
          expect(request.headers["x-builtin-http"]).toBe("ran")
          return HttpClientResponse.fromWeb(request, new Response("{}"))
        }),
      )
      expect(selects).toBe(0)
      expect(guardReads).toBe(1)

      const hooks = yield* PluginHooks.Service
      yield* hooks.register("session", "context", () => Effect.void)
      const prepared = yield* requests.primary(input)
      expect(selects).toBe(1)
      expect(guardReads).toBe(1)
      expect(prepared.event.experimental?.envelope?.sources).toEqual([
        { messageID: included, role: "user", texts: [included], origin: "interactive", sequence: 1 },
        { messageID: excluded, role: "assistant", texts: ["assistant output"], origin: "unknown", sequence: undefined },
        { messageID: pending, role: "user", texts: ["still pending"], origin: "unknown", sequence: undefined },
        { messageID: "context-summary", role: "user", texts: ["host context"], origin: "unknown", sequence: undefined },
      ])
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  for (const adapter of ["Effect", "Promise"] as const)
    it.live(`keeps one detached immutable envelope through ${adapter} hooks and private transport`, () =>
      Effect.gen(function* () {
        const hooks = yield* PluginHooks.Service
        const seen: SessionRequestEnvelope[] = []
        const source = { ...session, metadata: { course: { id: "original" } } }
        const observe = (event: { readonly experimental?: { readonly envelope?: SessionRequestEnvelope } }) => {
          const experimental = event.experimental
          if (!experimental?.envelope) throw new Error("Missing native envelope")
          expect(event).not.toHaveProperty("envelope")
          expect(Object.getOwnPropertyDescriptor(event, "experimental")?.writable).toBe(false)
          expect(Object.getOwnPropertyDescriptor(experimental, "envelope")?.writable).toBe(false)
          expect(() => Object.assign(event, { experimental: { ...experimental } })).toThrow()
          expect(() =>
            Object.assign(experimental, { envelope: { ...experimental.envelope, requestID: "forged" } }),
          ).toThrow()
          // Lock only the host identity, so another experimental field remains usable by its owner.
          Object.assign(experimental, { future: "retained" })
          expect(experimental).toHaveProperty("future", "retained")
          seen.push(experimental.envelope)
        }
        if (adapter === "Effect") {
          yield* hooks.register("session", "context", (event) =>
            Effect.sync(() => {
              observe(event)
              event.messages = [Message.user("plugin rewrite")]
            }),
          )
          yield* hooks.register("session", "model.request", (event) => Effect.sync(() => observe(event)))
          yield* hooks.register("session", "http.request", (event) => Effect.sync(() => observe(event)))
          yield* hooks.register("session", "http.response", (event) => Effect.sync(() => observe(event)))
          yield* hooks.register("session", "retry", (event) => Effect.sync(() => observe(event)))
        }
        if (adapter === "Promise") {
          const plugins = yield* Plugin.Service
          yield* PluginPromise.fromPromise({
            id: "experimental-envelope",
            async setup(ctx) {
              await ctx.session.hook("context", (event) => {
                observe(event)
                event.messages = [Message.user("plugin rewrite")]
              })
              await ctx.session.hook("model.request", observe)
              await ctx.session.hook("http.request", observe)
              await ctx.session.hook("http.response", observe)
              await ctx.session.hook("retry", observe)
            },
          }).effect(yield* PluginHost.make(plugins, "test"))
        }
        yield* hooks.register("session", "experimental.request.admit", (event) =>
          Effect.sync(() => {
            seen.push(event.envelope)
            expect(Object.getOwnPropertyDescriptor(event, "envelope")?.writable).toBe(false)
            expect(event.messages[0]?.content).toEqual([Message.text("plugin rewrite")])
          }),
        )
        const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
        const prepared = yield* requests.primary({
          session: source,
          agent: Agent.ID.make("build"),
          model: {
            ...model,
            http: (request, handler) =>
              Effect.gen(function* () {
                const current = yield* SessionRequestContext.Current
                if (!current) throw new Error("Missing private request context")
                seen.push(current.envelope)
                expect(current.bodyReplaced).toBe(false)
                expect(current.request.messages[0]?.content).toEqual([Message.text("plugin rewrite")])
                return yield* handler(request)
              }),
          },
          step: 4,
          attempt: 2,
          assistantMessageID: SessionMessage.ID.make("msg_assistant"),
          system: [],
          messages: [Message.make({ role: "user", id: "msg_source", content: "student text" })],
        })
        source.metadata.course.id = "changed later"
        if (!prepared.options.http) throw new Error("Missing private HTTP middleware")
        yield* prepared.options.http(HttpClientRequest.post("https://example.test"), (request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response("{}"))),
        )
        yield* prepared.retry({
          sessionID: session.id,
          agent: Agent.ID.make("build"),
          model: model.ref,
          error: { type: "test", message: "Retry fixture" },
          attempt: 3,
          decision: { retry: false },
        })
        expect(seen).toHaveLength(7)
        expect(seen.every((item) => item === seen[0])).toBe(true)
        expect(seen[0]).toMatchObject({
          step: 4,
          attempt: 2,
          assistantMessageID: "msg_assistant",
          session: { metadata: { course: { id: "original" } } },
          sources: [{ messageID: "msg_source", role: "user", texts: ["student text"], origin: "unknown" }],
        })
        expect(Object.isFrozen(seen[0])).toBe(true)
        expect(Object.isFrozen(seen[0]?.sources[0]?.texts)).toBe(true)
        expect(Object.isFrozen(seen[0]?.session.metadata?.course)).toBe(true)
        expect(yield* SessionRequestContext.Current).toBeUndefined()
      }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
    )

  it.effect("keeps parallel primary and helper transport scopes distinct after public HTTP rewrites", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("session", "http.request", (event) =>
        Effect.sync(() => {
          if (event.kind === "compaction")
            event.request = new Request(event.request.url, { method: "POST", body: "replacement" })
        }),
      )
      const arrived = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const seen: Array<{ kind: SessionRequestKind; sessionID: string; bodyReplaced: boolean; requestID: string }> = []
      const privateModel = {
        ...model,
        http: (request: HttpClientRequest.HttpClientRequest, handler: Parameters<NonNullable<typeof model.http>>[1]) =>
          Effect.gen(function* () {
            const current = yield* SessionRequestContext.Current
            if (!current) throw new Error("Missing request context")
            seen.push({
              kind: current.envelope.kind,
              sessionID: current.envelope.session.id,
              bodyReplaced: current.bodyReplaced,
              requestID: current.envelope.requestID,
            })
            if (current.envelope.kind === "primary") {
              yield* Deferred.succeed(arrived, undefined)
              yield* Deferred.await(release)
            }
            if (current.envelope.kind === "compaction") yield* Deferred.succeed(release, undefined)
            expect(yield* SessionRequestContext.Current).toBe(current)
            return yield* handler(request)
          }),
      }
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
      const primary = yield* requests.primary({
        session,
        agent: Agent.ID.make("build"),
        model: privateModel,
        system: [],
        messages: [],
      })
      const helper = yield* requests.compaction({
        session: { ...session, id: Session.ID.make("ses_helper") },
        agent: Agent.ID.make("build"),
        model: privateModel,
        system: [],
        messages: [],
      })
      const send = (prepared: SessionModelRequest.Prepared) => {
        if (!prepared.options.http) throw new Error("Missing HTTP middleware")
        return prepared.options.http(HttpClientRequest.post("https://example.test"), (request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response("{}"))),
        )
      }
      yield* Effect.all([send(primary), Deferred.await(arrived).pipe(Effect.andThen(send(helper)))], {
        concurrency: "unbounded",
      })
      expect(seen.map(({ requestID, ...item }) => item)).toEqual([
        { kind: "primary", sessionID: session.id, bodyReplaced: false },
        { kind: "compaction", sessionID: "ses_helper", bodyReplaced: true },
      ])
      expect(new Set(seen.map((item) => item.requestID)).size).toBe(2)
      expect(yield* SessionRequestContext.Current).toBeUndefined()
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.effect("passes declared freeform formats through for the AI package to match against the model", () =>
    Effect.gen(function* () {
      const inputSchema = { type: "object", properties: { value: { type: "string" } }, required: ["value"] }
      const formats = [
        { type: "text" },
        { type: "regex", pattern: "[0-9]+" },
        { type: "lark", grammar: 'start: "x"' },
      ] as const
      const tools = {
        definitions: formats.map(
          (freeform) => new ToolDefinition({ name: freeform.type, description: "", inputSchema, freeform }),
        ),
        execute: () => Effect.die("unused tool execution"),
      }
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
      const cases: Array<typeof model.capabilities.freeform> = [undefined, [], ["text", "lark"], ["regex"]]
      for (const supported of cases) {
        const prepared = yield* requests.primary({
          session,
          agent: Agent.ID.make("build"),
          model: { ...model, capabilities: { ...model.capabilities, freeform: supported } },
          system: [],
          messages: [],
          tools,
        })
        expect(
          prepared.request.tools.map((tool) => tool.type === "tool" && [tool.name, tool.inputSchema, tool.freeform]),
        ).toEqual(formats.map((format) => [format.type, inputSchema, format]))
      }
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.effect("tags every Session request kind on http.request and http.response", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      const seen: Array<{ hook: string; kind: SessionRequestKind; agent: Agent.ID }> = []
      yield* hooks.register("session", "http.request", (event) =>
        Effect.sync(() => {
          seen.push({ hook: "request", kind: event.kind, agent: event.agent })
        }),
      )
      yield* hooks.register("session", "http.response", (event) =>
        Effect.sync(() => {
          seen.push({ hook: "response", kind: event.kind, agent: event.agent })
        }),
      )
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))

      for (const kind of KINDS) {
        const prepared = yield* requests[kind]({
          session,
          agent: Agent.ID.make("build"),
          model,
          system: [],
          messages: [],
        })
        const http = prepared.options.http
        if (!http) throw new Error(`Expected HTTP middleware for ${kind}`)
        yield* http(HttpClientRequest.post("https://example.test/v1/chat/completions"), (request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response("{}", { status: 200 }))),
        )
      }

      expect(seen).toEqual(
        KINDS.flatMap((kind) => [
          { hook: "request", kind, agent: Agent.ID.make("build") },
          { hook: "response", kind, agent: Agent.ID.make("build") },
        ]),
      )
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.effect("sends a kept request's original body and a replaced request's new body", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      let replace = false
      yield* hooks.register("session", "http.request", (event) =>
        Effect.sync(() => {
          if (replace) {
            event.request = new Request(event.request.url, { method: "POST", body: '{"replaced":true}' })
            return
          }
          event.request.headers.set("x-plugin", "kept")
        }),
      )
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
      const prepared = yield* requests.primary({
        session,
        agent: Agent.ID.make("build"),
        model,
        system: [],
        messages: [],
      })
      const http = prepared.options.http
      if (!http) throw new Error("Expected HTTP middleware")
      const original = HttpClientRequest.post("https://example.test/v1/chat/completions").pipe(
        HttpClientRequest.bodyText('{"messages":[]}', "application/json"),
      )
      const send = () => {
        const sent: HttpClientRequest.HttpClientRequest[] = []
        return http(original, (request) =>
          Effect.sync(() => {
            sent.push(request)
            return HttpClientResponse.fromWeb(request, new Response("{}", { status: 200 }))
          }),
        ).pipe(Effect.map(() => sent[0]!))
      }

      const kept = yield* send()
      expect(kept.body).toBe(original.body)
      expect(kept.headers["x-plugin"]).toBe("kept")

      replace = true
      const replaced = yield* send()
      expect(replaced.body._tag).toBe("Uint8Array")
      if (replaced.body._tag !== "Uint8Array") return
      expect(new TextDecoder().decode(replaced.body.body)).toBe('{"replaced":true}')
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.effect("keeps hook edits to a tool schema out of later requests", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("session", "context", (event) =>
        Effect.sync(() => {
          const input = event.tools.lookup!.input as { required: string[] }
          input.required.push("extra")
        }),
      )
      const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
      const inputSchema = { type: "object", properties: { id: { type: "string" } }, required: ["id"] }
      const tools = {
        definitions: [new ToolDefinition({ name: "lookup", description: "Lookup", inputSchema })],
        execute: () => Effect.die("unused tool execution"),
      }

      const required = yield* Effect.forEach([1, 2], () =>
        requests.primary({ session, agent: Agent.ID.make("build"), model, system: [], messages: [], tools }).pipe(
          Effect.map((prepared) => {
            const tool = prepared.request.tools[0]
            return tool?.type === "tool" ? tool.inputSchema.required : undefined
          }),
        ),
      )

      expect(required).toEqual([
        ["id", "extra"],
        ["id", "extra"],
      ])
      expect(inputSchema.required).toEqual(["id"])
    }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
  )

  it.effect("offers the WebSocket executor alongside HTTP hooks and routes the WebSocket hooks", () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      const seen: string[] = []
      yield* hooks.register("session", "http.request", () => Effect.sync(() => void seen.push("http.request")))
      yield* hooks.register("session", "experimental.ws.handshake", (event) =>
        Effect.sync(() => {
          expect(event.envelope?.kind).toBe("primary")
          seen.push(`handshake:${event.kind}:${event.url}`)
          event.headers.authorization = "Bearer minted"
          delete event.headers["api-key"]
        }),
      )
      yield* hooks.register("session", "experimental.ws.send", (event) =>
        Effect.sync(() => {
          expect(event.envelope?.kind).toBe("primary")
          seen.push(`send:${event.kind}:${event.frame}`)
          event.frame = `${event.frame}+plugin`
        }),
      )
      yield* hooks.register("session", "experimental.ws.receive", (event) =>
        Effect.sync(() => {
          expect(event.envelope?.kind).toBe("primary")
          seen.push(`receive:${event.kind}:${event.frame}`)
          event.frame = event.frame.toUpperCase()
        }),
      )
      const bound: Array<{ url: string; headers: Record<string, string> }> = []
      const frames: string[] = []
      const websocketTransport = SessionModelTransport.Service.of({
        bind: (_sessionID, interceptor) => ({
          execute: () =>
            Effect.gen(function* () {
              if (!interceptor?.handshake || !interceptor.send || !interceptor.receive)
                throw new Error("Expected a full WebSocket interceptor")
              bound.push(
                yield* interceptor.handshake({ url: "wss://example.test/v1/responses", headers: { "api-key": "k" } }),
              )
              frames.push(yield* interceptor.send("create"))
              frames.push(yield* interceptor.receive("created"))
              return { frames: Stream.empty, complete: Effect.void }
            }),
        }),
        close: () => Effect.void,
        closeAll: Effect.void,
      })
      const requests = yield* SessionModelRequest.Service.pipe(
        Effect.provide(SessionModelRequest.layer),
        Effect.provideService(SessionModelTransport.Service, websocketTransport),
      )
      const prepared = yield* requests.primary({
        session,
        agent: Agent.ID.make("build"),
        model: SessionRunnerModel.resolved(OpenAIChat.route.model({ id: "gpt-5.5", provider: "test" }), {
          capabilities: { tools: true, input: ["text"], output: ["text"] },
          cost: [],
          limit: { context: 200_000, output: 32_000 },
          transport: "websocket",
        }),
        system: [],
        messages: [],
        webSocket: "session",
      })

      expect(prepared.options.http).toBeDefined()
      expect(prepared.options.webSocket).toBeDefined()
      yield* prepared.options.webSocket!.execute({} as never)
      expect(bound).toEqual([{ url: "wss://example.test/v1/responses", headers: { authorization: "Bearer minted" } }])
      expect(frames).toEqual(["create+plugin", "CREATED"])
      expect(seen).toEqual([
        "handshake:primary:wss://example.test/v1/responses",
        "send:primary:create",
        "receive:primary:created",
      ])
    }),
  )
})
