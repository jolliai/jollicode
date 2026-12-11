import { expect } from "bun:test"
import { LLMClient } from "@opencode/ai/effect"
import { OpenAIResponses } from "@opencode/ai/protocols"
import { Auth, RequestExecutor } from "@opencode/ai/route"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Credential } from "@opencode/core/credential"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Flag } from "@opencode/core/flag"
import { Location } from "@opencode/core/location"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { JolliSessionGate } from "@opencode/core/plugin/jolli/session-gate"
import { JolliAuth } from "@opencode/core/plugin/jolli/auth"
import { JolliCourseOwner } from "@opencode/core/plugin/jolli/course-owner"
import { JolliCourseRequest } from "@opencode/core/plugin/jolli/course-request"
import { JolliCourseSourceEvidence } from "@opencode/core/plugin/jolli/course-source-evidence"
import { JolliCourseSources } from "@opencode/core/plugin/jolli/course-sources"
import { JolliCourseToolReturns } from "@opencode/core/plugin/jolli/course-tool-returns"
import { markOverflowReplay } from "@opencode/core/plugin/jolli/course-turn"
import { JolliTransport } from "@opencode/core/plugin/jolli/transport"
import { Session } from "@opencode/core/session"
import { SessionAdmission } from "@opencode/core/session/admission"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionModelTransport } from "@opencode/core/session/model-transport"
import { SessionRunner } from "@opencode/core/session/runner/index"
import { SessionRunnerLLM } from "@opencode/core/session/runner/llm"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { toLLMMessages } from "@opencode/core/session/runner/to-llm-message"
import { SessionStore } from "@opencode/core/session/store"
import { Snapshot } from "@opencode/core/snapshot"
import { JolliSources } from "@opencode/jolli/sources"
import { Model } from "@opencode/schema/model"
import { Money } from "@opencode/schema/money"
import { SessionMessage } from "@opencode/schema/session-message"
import { Tool } from "@opencode/schema/tool"
import { Hash } from "@opencode/util/hash"
import { Context, Deferred, Effect, Fiber, Layer, Stream } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import type { CatalogSnapshot } from "../../../src/plugin/jolli/cache.js"
import { testEffect } from "../../lib/effect.js"
import { eventually } from "../../lib/eventually.js"
import { PluginTestLayer } from "../fixture.js"

const it = testEffect(PluginTestLayer)
const tenant = "https://school.jolli.ai"
const binding = { courseId: "shared:math:7", assistantId: "shared:math:8" }
const identity = {
  generation: "sources-test",
  deployment: "https://auth.jolli.ai",
  tenant,
  cacheIdentity: "student",
  connection: { type: "credential", id: Credential.ID.make("cred_course_sources"), label: "Student", method: "oauth" },
  source: "stored",
} as const
const account = { identity, request: { origin: tenant, token: "fixture", identity: identity.cacheIdentity } }
const auth = JolliAuth.Service.of({
  current: () => Effect.succeed(identity),
  assertCurrent: () => Effect.void,
  localRequest: () => Effect.succeed(account),
  request: () => Effect.succeed(account),
  refused: () => Effect.succeed(undefined),
  refresh: Effect.succeed,
})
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
  models: [
    {
      id: "grant",
      name: "upstream",
      protocol: "openai",
      category: null,
      description: null,
      isActive: true,
    },
  ],
}

const scenarios = {
  queue: "writes A's citations once when their response is held and queued B fails in the runner",
  steer: "excludes A's unfinished answer and tool evidence after B steers the turn",
  compacted: "attributes a resumed answer using the evidence visible after its checkpoint",
  "before-checkpoint": "keeps the settled answer and evidence hidden by ordinary compaction",
  overflow: "excludes answers and evidence outside the overflow replay window",
  delegated: "attributes a foreground child's evidence only when the parent returned its exact result",
  mixed: "attributes course evidence following an image in the model-visible tool result",
  legacy: "attributes bounded v1 metadata only when its tool result reached the model",
  "delegated-empty":
    "records an empty result when a foreground child drew on nothing, so clients can tell none from pending",
  "delegated-failed": "records nothing when the child's sources cannot be read, but still settles the turn",
}

for (const delivery of Object.keys(scenarios) as ReadonlyArray<keyof typeof scenarios>) {
  it.live(scenarios[delivery], () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const store = yield* SessionStore.Service
      const database = yield* Database.Service
      const delegates = delivery === "delegated" || delivery === "delegated-empty" || delivery === "delegated-failed"
      // Reading the child fails only in the scenario that tests a failed child lookup.
      const unreadable: { child?: string } = {}
      const flag = yield* Flag.Service
      const flags = { ...flag, enabled: () => Effect.succeed(true) }
      const plugin = yield* Plugin.Service
      yield* JolliSessionGate.register(yield* PluginHost.make(plugin, "jolli.course-sources.admission.test")).pipe(
        Effect.provideService(Flag.Service, flags),
      )
      const owners = yield* JolliCourseOwner.Service
      const location = yield* Location.Service
      const bus = yield* Bus.Service
      const inbox = yield* SessionInbox.Service
      const session = yield* sessions.create({ location, metadata: { jolli: binding } })
      const sessionID = session.id
      const agent = Agent.ID.make("build")
      const add = (id: SessionMessage.ID, text: string, delivery: "steer" | "queue") =>
        SessionAdmission.withOrigin(
          "interactive",
          id,
          inbox.admit({
            sessionID,
            id,
            item: { type: "user", payload: { text }, delivery },
          }),
        )
      const first = SessionMessage.ID.create()
      const next = SessionMessage.ID.create()
      yield* add(first, "Question A", "steer")
      yield* inbox.promote(sessionID, "input")
      yield* add(next, "Question B", delivery === "steer" ? "steer" : "queue")
      const model = {
        ...SessionRunnerModel.resolved(
          OpenAIResponses.route
            .with({ endpoint: { baseURL: `${tenant}/api/v1` }, auth: Auth.none })
            .model({ id: "upstream" }),
          {
            capabilities: { tools: true, input: ["text"], output: ["text"] },
            cost: [],
            limit: { context: 20_000, output: 4_000 },
            transport: "http",
          },
        ),
        ref: Model.Ref.parse("jolli-openai/grant"),
        http: JolliTransport.middleware(auth, identity, {
          course: (request, baseURL) =>
            JolliCourseRequest.prepare(request, baseURL, {
              database: database.db,
              identity,
              store,
              owners,
              flags,
              host: { load: () => Effect.succeed({ identity, catalog, generation: "fixture" }) },
            }),
        }),
      }
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const calls: string[] = []
      const primaryTurns: string[] = []
      const http = HttpClient.make((request) =>
        Effect.gen(function* () {
          const kind = request.headers["x-jolli-request-kind"]
          const turn = request.headers["x-jolli-turn-id"]
          if (delivery === "queue" && turn) {
            primaryTurns.push(turn)
            if (turn === next) {
              yield* Deferred.await(started)
              return HttpClientResponse.fromWeb(request, new Response("B failed", { status: 403 }))
            }
            expect(turn).toBe(first)
          }
          if (kind === "course_sources") {
            expect(request.headers["x-org-slug"]).toBe("math")
            expect(request.headers["x-jolli-turn-id"]).toBeUndefined()
            expect(request.headers["x-jolli-input-text"]).toBeUndefined()
            if (request.body._tag !== "Uint8Array") return yield* Effect.die("Expected encoded source request")
            const body = new TextDecoder().decode(request.body.body)
            expect(body).toContain("Course handout")
            expect(body).toContain("Answer A")
            expect(body).not.toContain("Question B")
            calls.push(kind)
            yield* Deferred.succeed(started, undefined)
            yield* Deferred.await(release)
          }
          const events = [{ type: "response.created", response: { id: "resp_fixture" } }]
          const text = kind === "course_sources" ? '{"usedSourceRefs":["s1"]}' : delivery === "steer" ? "Answer B" : ""
          const item = {
            type: "message",
            id: "msg_fixture",
            role: "assistant",
            content: [{ type: "output_text", text }],
          }
          const body = text
            ? [
                ...events,
                { type: "response.output_item.added", output_index: 0, item },
                { type: "response.output_text.delta", item_id: item.id, delta: item.content[0].text },
                { type: "response.output_item.done", output_index: 0, item },
                { type: "response.completed", response: { id: "resp_fixture", output: [item] } },
              ]
            : [...events, { type: "response.completed", response: { id: "resp_fixture", output: [] } }]
          return HttpClientResponse.fromWeb(
            request,
            new Response(body.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
              headers: { "content-type": "text/event-stream" },
            }),
          )
        }),
      )
      const llm = yield* LLMClient.Service.pipe(
        Effect.provide(
          LLMClient.layer.pipe(
            Layer.provide(RequestExecutor.layer),
            Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
          ),
          { local: true },
        ),
      )
      const requests = yield* SessionModelRequest.Service.pipe(
        Effect.provide(SessionModelRequest.layer),
        Effect.provideService(SessionModelTransport.Service, {
          bind: () => ({ execute: () => Effect.die("Course requests use HTTP") }),
          close: () => Effect.void,
          closeAll: Effect.void,
        }),
      )
      const sources = Context.get(
        yield* Layer.build(JolliCourseSources.layer).pipe(
          Effect.provideService(Flag.Service, flags),
          Effect.provideService(JolliAuth.Service, auth),
          Effect.provideService(SessionModelRequest.Service, requests),
          Effect.provideService(LLMClient.Service, llm),
          Effect.provideService(SessionStore.Service, {
            ...store,
            get: (id) => (id === unreadable.child ? Effect.die("Child session unreadable") : store.get(id)),
          }),
        ),
        JolliCourseSources.Service,
      )
      const execution = { id: "fixture" }
      const toolMessage = SessionMessage.ID.create()
      const id = Tool.CallID.make("course-material")
      const material = JolliSources.MATERIAL_TOOLS[1]
      const handout = JSON.stringify({
        id: 11,
        title: "Course handout",
        lines: [{ text: "Area is length times width.".repeat(delivery === "legacy" ? 2500 : 1) }],
      })
      const settlement = {
        cost: Money.USD.zero,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      }
      const returned = { answer: "Area is length times width." }
      const result = JSON.stringify(returned)
      const hidesEvidence = delivery === "before-checkpoint" || delivery === "overflow"
      if (delivery === "compacted" || delegates || hidesEvidence) {
        const initial = yield* requests.primary({
          session,
          model,
          agent,
          execution,
          step: 1,
          assistantMessageID: toolMessage,
          system: [],
          messages: toLLMMessages(yield* store.context(sessionID), model.ref),
        })
        yield* llm.stream(initial.request, initial.options).pipe(Stream.runDrain)
        if (delegates) {
          const child = yield* sessions.create({ parentID: sessionID })
          if (delivery === "delegated-failed") unreadable.child = child.id
          const inputID = SessionMessage.ID.create()
          const answerID = SessionMessage.ID.create()
          const childID = Tool.CallID.make("child-course-material")
          yield* SessionAdmission.withDelegation(
            {
              sessionID: child.id,
              messageID: inputID,
              delegation: { parentSessionID: sessionID, assistantMessageID: toolMessage, toolCallID: id },
            },
            inbox.admit({
              sessionID: child.id,
              id: inputID,
              item: { type: "user", payload: { text: "Find the formula" }, delivery: "steer" },
            }),
          )
          yield* inbox.promote(child.id, "input")
          const childStep = { sessionID: child.id, assistantMessageID: answerID }
          yield* bus.publishAll([
            [SessionEvent.Step.Started, { ...childStep, agent, model: model.ref, started: 1 }],
            // The child that drew on nothing answers without reading a course material.
            ...(delivery === "delegated-empty"
              ? []
              : ([
                  [SessionEvent.Tool.Input.Started, { ...childStep, id: childID, name: material }],
                  [SessionEvent.Tool.Called, { ...childStep, id: childID, input: { id: 11 }, executed: false }],
                  [
                    SessionEvent.Tool.Success,
                    { ...childStep, id: childID, executed: false, content: [{ type: "text", text: handout }] },
                  ],
                ] as const)),
            [SessionEvent.Text.Started, { ...childStep, ordinal: 1 }],
            [SessionEvent.Text.Ended, { ...childStep, ordinal: 1, text: returned.answer }],
            [SessionEvent.Step.Ended, { ...childStep, finish: "stop", ...settlement }],
          ])
          const envelope = initial.event.experimental?.envelope
          if (!envelope) return yield* Effect.die("Expected an accepted request envelope")
          const span = { childSessionID: child.id, inputID, answerID }
          const capture = JolliCourseToolReturns.capture(envelope, id, identity)
          capture?.note(span, null)
          capture?.finish(null, "Logs without a returned result")
          expect(
            JolliCourseToolReturns.find(
              sessionID,
              { id, messageID: toolMessage, hash: Hash.sha256("Logs without a returned result") },
              identity,
            ),
          ).toEqual([])
          capture?.note(span, returned.answer)
          const key = { id, messageID: toolMessage, hash: Hash.sha256(result) }
          capture?.finish({ answer: "A value that never returned" }, result)
          expect(JolliCourseToolReturns.find(sessionID, key, identity)).toEqual([])
          capture?.finish(returned, result)
          expect(JolliCourseToolReturns.find(sessionID, { ...key, hash: Hash.sha256("changed") }, identity)).toEqual([])
          expect(JolliCourseToolReturns.find(sessionID, key, { ...identity, generation: "changed" })).toEqual([])
          expect(JolliCourseToolReturns.find(sessionID, key, identity)).toEqual([span])
        }
      }
      const checkpoint = () =>
        bus.publishAll([
          [SessionEvent.Compaction.Started, { sessionID, reason: "manual" }],
          [
            SessionEvent.Compaction.Ended,
            { sessionID, reason: "manual", model: model.ref, text: "Earlier exercise summarized" },
          ],
        ])
      if (delivery === "compacted") yield* checkpoint()

      const tool = delegates ? "execute" : material
      yield* bus.publishAll([
        [
          SessionEvent.Step.Started,
          { sessionID, assistantMessageID: toolMessage, agent, model: model.ref, started: 1 },
        ],
        [SessionEvent.Tool.Input.Started, { sessionID, assistantMessageID: toolMessage, id, name: tool }],
        [
          SessionEvent.Tool.Called,
          { sessionID, assistantMessageID: toolMessage, id, input: { id: 11 }, executed: false },
        ],
        [
          SessionEvent.Tool.Success,
          {
            sessionID,
            assistantMessageID: toolMessage,
            id,
            executed: false,
            content: [
              ...(delivery === "mixed"
                ? [
                    {
                      type: "file" as const,
                      uri: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6N0AAAAASUVORK5CYII=",
                      mime: "image/png",
                    },
                  ]
                : []),
              {
                type: "text",
                text: delegates ? result : delivery === "legacy" ? handout.slice(0, 50 * 1024) : handout,
              },
            ],
            ...(delivery === "legacy"
              ? {
                  metadata: {
                    evidence: JolliSources.evidenceOf(material, { content: [{ type: "text", text: handout }] }),
                  },
                }
              : {}),
          },
        ],
        [SessionEvent.Text.Started, { sessionID, assistantMessageID: toolMessage, ordinal: 1 }],
        [SessionEvent.Text.Ended, { sessionID, assistantMessageID: toolMessage, ordinal: 1, text: "Answer A" }],
        [SessionEvent.Step.Ended, { sessionID, assistantMessageID: toolMessage, finish: "tool-calls", ...settlement }],
      ])
      if (hidesEvidence) {
        yield* checkpoint()
        if (delivery === "overflow") {
          const message = (yield* store.context(sessionID))[0]
          const boundary = message && (yield* SessionHistory.completedCheckpointSeq(database.db, sessionID, message.id))
          if (!boundary) return yield* Effect.die("Expected a completed replay checkpoint")
          markOverflowReplay(execution, boundary.seq)
        }
      }
      if (delivery === "queue") {
        const hooks = yield* PluginHooks.Service
        const agents = yield* Agent.Service
        yield* agents.transform((editor) => editor.update(agent, (info) => void (info.mode = "primary")))
        yield* database.db.run("CREATE TEMP TABLE course_source_writes (key TEXT NOT NULL)")
        for (const operation of ["INSERT", "UPDATE"]) {
          yield* database.db.run(`CREATE TEMP TRIGGER course_sources_after_${operation} AFTER ${operation} ON kv
            WHEN NEW.key LIKE 'jolli:course-sources:%'
            BEGIN INSERT INTO course_source_writes VALUES (NEW.key); END`)
        }
        const runner = Context.get(
          yield* Layer.build(
            AppNodeBuilder.build(SessionRunnerLLM.node, [
              Agent.node.replace(Layer.succeed(Agent.Service, agents)),
              Database.node.replace(Layer.succeed(Database.Service, database)),
              Bus.node.replace(Layer.succeed(Bus.Service, bus)),
              Flag.node.replace(
                Layer.succeed(Flag.Service, {
                  ...flag,
                  enabled: (key) => Effect.succeed(key === "jolli_login" || key === "jolli_session"),
                }),
              ),
              Location.node.replace(Layer.succeed(Location.Service, location)),
              Plugin.node.replace(Layer.succeed(Plugin.Service, plugin)),
              PluginHooks.node.replace(Layer.succeed(PluginHooks.Service, hooks)),
              LayerNodePlatform.llmClient.replace(Layer.succeed(LLMClient.Service, llm)),
              SessionInbox.node.replace(Layer.succeed(SessionInbox.Service, inbox)),
              SessionModelRequest.node.replace(Layer.succeed(SessionModelRequest.Service, requests)),
              SessionRunnerModel.node.mock({
                select: () =>
                  Effect.succeed({ info: Model.Info.default(model.ref.providerID, model.ref.id), variant: undefined }),
                resolve: () => Effect.succeed(model),
              }),
              SessionStore.node.replace(Layer.succeed(SessionStore.Service, store)),
              JolliCourseSources.node.replace(Layer.succeed(JolliCourseSources.Service, sources)),
              Snapshot.node.replace(Snapshot.noopLayer),
            ]),
          ),
          SessionRunner.Service,
        )
        const run = yield* runner
          .drain({ sessionID, at: { _tag: "Continue", step: 2 } })
          .pipe(Effect.exit, Effect.forkChild)
        yield* Deferred.await(started).pipe(
          Effect.raceFirst(
            Fiber.join(run).pipe(
              Effect.flatMap((outcome) =>
                Deferred.isDone(started).pipe(Effect.flatMap((sent) => (sent ? Effect.void : Effect.die(outcome)))),
              ),
            ),
          ),
          Effect.timeout("10 seconds"),
        )
        const outcome = yield* Fiber.join(run).pipe(Effect.timeout("10 seconds"))
        expect(outcome).toMatchObject({ _tag: "Failure" })
        expect(primaryTurns).toEqual([first, next])
        const messages = yield* store.messages({ sessionID })
        expect(messages.some((message) => message.id === next)).toBe(true)
        const failed = messages.find((message) => message.type === "assistant" && message.error)
        if (failed?.type !== "assistant") return yield* Effect.die("Expected the runner to persist B's failure")
        expect(failed.error?.message).toContain("403")
        const answerA = { sessionID, messageID: toolMessage, part: 1 }
        const answerB = { sessionID, messageID: failed.id, part: 0 }
        expect(yield* sources.get(answerA)).toEqual([])
        expect(yield* database.db.all("SELECT key FROM course_source_writes")).toEqual([])
        yield* Deferred.succeed(release, undefined)
        expect(yield* eventually(sources.get(answerA), (result) => result.length > 0)).toEqual([
          { kind: "material", materialId: "11", title: "Course handout" },
        ])
        expect(yield* sources.get(answerB)).toEqual([])
        expect(calls).toEqual(["course_sources"])
        expect(yield* database.db.all("SELECT key FROM course_source_writes")).toHaveLength(1)
        return
      }
      if (delivery === "steer") yield* inbox.promote(sessionID, "steer")
      const assistantMessageID = SessionMessage.ID.create()
      const history = yield* store.context(sessionID)
      const transcript = SessionModelRequest.baseTranscript({
        agent: Agent.Info.default(agent),
        initial: [],
        model,
        tools: { definitions: [], execute: () => Effect.die("No tools in this fixture") },
        messages: history,
      })
      const prepared = yield* requests.primary({
        session,
        model,
        agent,
        execution,
        step: 2,
        checkpoint: transcript.checkpoint,
        assistantMessageID,
        system: [],
        messages: transcript.messages,
      })
      yield* llm.stream(prepared.request, prepared.options).pipe(Stream.runDrain)
      const envelope = prepared.event.experimental?.envelope
      if (!envelope) return yield* Effect.die("Expected a primary request envelope")
      expect(JolliCourseRequest.acceptedForSources(envelope)?.identity).toEqual(identity)
      yield* bus.publish(SessionEvent.Step.Started, {
        sessionID,
        assistantMessageID,
        agent,
        model: model.ref,
        started: 2,
      })
      if (delivery === "steer") {
        yield* bus.publish(SessionEvent.Text.Started, { sessionID, assistantMessageID, ordinal: 0 })
        yield* bus.publish(SessionEvent.Text.Ended, { sessionID, assistantMessageID, ordinal: 0, text: "Answer B" })
      }
      yield* bus.publish(SessionEvent.Step.Ended, { sessionID, assistantMessageID, finish: "stop", ...settlement })
      const answer = yield* store.messageWithRefs(assistantMessageID)
      expect(answer?.message.type).toBe("assistant")
      if (answer?.message.type !== "assistant") return yield* Effect.die("Expected assistant")
      const evidence = JolliCourseSourceEvidence.collect({
        turnID: delivery === "steer" ? next : first,
        checkpointID: transcript.checkpoint?.id,
        history,
        request: prepared.request,
        final: answer.message,
      })
      if (delivery === "legacy")
        expect(
          JolliCourseSourceEvidence.collect({
            turnID: first,
            history,
            request: {
              ...prepared.request,
              messages: prepared.request.messages.filter(
                (message) => !message.content.some((part) => part.type === "tool-result"),
              ),
            },
            final: answer.message,
          }),
        ).toBeUndefined()
      if (delivery === "delegated-empty" || delivery === "delegated-failed") {
        const settled = yield* Stream.fromPubSub(sources.settled).pipe(
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild({ startImmediately: true }),
        )
        yield* sources.completed({ envelope, model, agent, request: prepared.request, history })
        expect(Array.from(yield* Fiber.join(settled).pipe(Effect.timeout("4 seconds")))).toEqual([
          { sessionID, messageID: assistantMessageID },
        ])
        // Nothing to judge, so no selection request either way.
        expect(calls).toEqual([])
        expect(yield* sources.answers({ sessionID, messageIDs: [assistantMessageID] })).toEqual([
          {
            messageID: assistantMessageID,
            answer: delivery === "delegated-empty" ? { messageID: toolMessage, part: 1, sources: [] } : null,
          },
        ])
        return
      }
      const complete = sources.completed({
        envelope,
        model,
        agent,
        request: prepared.request,
        history,
      })
      yield* complete
      if (delivery === "overflow") {
        expect(evidence).toBeUndefined()
        expect(yield* sources.get({ sessionID, messageID: toolMessage, part: 1 })).toEqual([])
        expect(calls).toEqual([])
        return
      }
      if (delivery === "steer") {
        expect(evidence).toMatchObject({ messageID: assistantMessageID, part: 0, evidence: [], calls: [] })
        expect(yield* sources.get({ sessionID, messageID: toolMessage, part: 1 })).toEqual([])
        expect(
          yield* eventually(sources.answers({ sessionID, messageIDs: [assistantMessageID] }), (entries) =>
            entries.some((entry) => entry.answer !== null),
          ),
        ).toEqual([{ messageID: assistantMessageID, answer: { messageID: assistantMessageID, part: 0, sources: [] } }])
        expect(calls).toEqual([])
        return
      }
      if (!hidesEvidence) expect(evidence).toMatchObject({ messageID: toolMessage, part: 1, text: "Answer A" })
      yield* Deferred.await(started).pipe(Effect.timeout("4 seconds"))
      yield* complete
      yield* inbox.promote(sessionID, "input")
      expect((yield* store.messages({ sessionID })).some((message) => message.id === next)).toBe(true)
      const failed = SessionMessage.ID.create()
      yield* bus.publishAll([
        [SessionEvent.Step.Started, { sessionID, assistantMessageID: failed, agent, model: model.ref, started: 3 }],
        [
          SessionEvent.Step.Failed,
          { sessionID, assistantMessageID: failed, error: { type: "provider.failure", message: "B failed" } },
        ],
      ])
      const settled = yield* Stream.fromPubSub(sources.settled).pipe(
        Stream.take(1),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      )
      yield* Deferred.succeed(release, undefined)
      expect(
        yield* eventually(sources.get({ sessionID, messageID: toolMessage, part: 1 }), (result) => result.length > 0),
      ).toEqual([{ kind: "material", materialId: "11", title: "Course handout" }])
      // The turn's last step wrote no text: clients ask with its terminal message and find the earlier answer.
      expect(Array.from(yield* Fiber.join(settled))).toEqual([{ sessionID, messageID: assistantMessageID }])
      const found = {
        messageID: toolMessage,
        part: 1,
        sources: [{ kind: "material" as const, materialId: "11", title: "Course handout" }],
      }
      // One call reads every footer of the transcript.
      expect(yield* sources.answers({ sessionID, messageIDs: [assistantMessageID, toolMessage, failed] })).toEqual([
        { messageID: assistantMessageID, answer: found },
        { messageID: toolMessage, answer: found },
        { messageID: failed, answer: null },
      ])
      expect(yield* sources.get({ sessionID, messageID: failed, part: 0 })).toEqual([])
      expect(calls).toEqual(["course_sources"])
    }),
  )
}
