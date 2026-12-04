import assert from "node:assert/strict"
import path from "node:path"
import { OpenCode } from "@opencode/client/promise"
import { Session, SessionSchema } from "../../core/src/session.js"
import { SessionCommandCompletion } from "../../core/src/session/command-completion.js"
import { SessionFeedback } from "../../core/src/session/feedback.js"
import { Form } from "../../core/src/form.js"
import { LocationServiceMap } from "../../core/src/location-service-map.js"
import { SessionAdmission } from "../../core/src/session/admission.js"
import { SessionExecution } from "../../core/src/session/execution.js"
import { SessionInbox } from "../../core/src/session/inbox.js"
import { ServerFetch } from "@opencode/server/fetch"
import { InteractivePrompt } from "@opencode/server/interactive-prompt"
import { Context, Effect, Layer, Redacted } from "effect"
import { FetchHttpClient, HttpEffect, HttpRouter } from "effect/http"
import { Database } from "../../core/src/database/database.js"
import { fetchEgressMode } from "../../core/src/plugin/jolli/api.js"
import { JolliEgressRuleStore } from "../../core/src/plugin/jolli/egress-rule-store.js"
import { JolliEgressSteps } from "../../core/src/plugin/jolli/egress-step.js"
import { JolliGroupChatCache } from "../../core/src/plugin/jolli/group-chat-cache.js"
import { JolliLegacyCredential } from "../../core/src/plugin/jolli/legacy-credential.js"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { make } from "../../core/src/plugin/jolli/cache.js"
import { jolliInputTextHash } from "../../core/src/plugin/jolli/coding-hash.js"
import { refusalTag } from "../../core/src/plugin/jolli/egress-marker.js"
import { Jolli } from "@opencode/schema/jolli"
import { Location } from "@opencode/schema/location"
import { AbsolutePath } from "@opencode/schema/schema"
import { SessionMessage } from "@opencode/schema/session-message"
import { verifyGroupFeed } from "./jolli-group-feed-probe.js"

export async function probe() {
  await verifyGroupFeed()
  const directory = process.cwd()
  const database = Database.layer({ path: path.join(directory, "probe.db") }).pipe(
    // Use an isolated Global even when the compiled executable is run independently.
    Layer.provide(Global.layerWith({ data: directory })),
  )
  const nodes = LayerNode.compile(
    LayerNode.group([JolliGroupChatCache.node, JolliLegacyCredential.node, JolliEgressSteps.node]),
    { replacements: [Database.node.replace(database)] },
  )
  const program = Effect.gen(function* () {
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          fetch: (request) => {
            if (new URL(request.url).pathname !== "/api/jollicode/egress/mode")
              return new Response(null, { status: 404 })
            assert.equal(request.headers.get("authorization"), "Bearer probe-token")
            return Response.json({ mode: "shadow" })
          },
        }),
      ),
      (server) => Effect.promise(() => server.stop(true)),
    )
    const request = { origin: server.url.origin, token: "probe-token", identity: "fixture-account" }
    const cache = yield* make({ directory, lockDirectory: path.join(directory, "locks") })
    const store = yield* JolliEgressRuleStore.make({ cache, request: () => Effect.succeed(request) })
    const credential = yield* JolliLegacyCredential.Service
    const groups = yield* JolliGroupChatCache.Service
    const steps = yield* JolliEgressSteps.Service
    assert.equal(yield* credential.active(), undefined)
    assert.equal((yield* fetchEgressMode(request)).mode, "shadow")
    const prepared = yield* store.prepare(undefined)
    assert.ok(prepared, "Expected the bundled egress rules to be available")
    assert.equal(yield* prepared.readMode, "shadow")
    assert.ok(yield* JolliEgressRuleStore.verifyBundledVectors())
    assert.equal((yield* store.current(undefined))?.revision, "5439284b3e87f0cd")
    const declaration = JolliEgressRuleStore.declaration(prepared.rules)
    assert.ok(declaration)
    assert.equal(declaration.rules, prepared.rules.revision)
    const step = {
      session: { id: SessionSchema.ID.make("ses_probe"), location: { directory: AbsolutePath.make(directory) } },
      assistantMessageID: SessionMessage.ID.make("msg_probe"),
      requestID: "probe",
    }
    steps.bind(step, {
      binding: { mode: "shadow", rules: prepared.rules.revision, key: undefined, requestId: "probe:0" },
      through: 1,
      ancestors: [],
      current: Effect.succeed(true),
    })
    assert.equal(steps.of(step)?.binding.rules, declaration.rules)
    assert.equal(jolliInputTextHash("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
    assert.equal(
      refusalTag(new Uint8Array(32).fill(1), { requestId: "req-1:0", toolName: "webfetch", toolIndex: 0 }),
      "8nIumsMTkP0Z5Y8ZjMAWGw",
    )
    const chat: Jolli.GroupChat = {
      id: Jolli.GroupChatID.make("sample:course:probe-chat"),
      viewerId: 1,
      title: "Compiled probe",
      courseId: "1",
      access: "participant",
      processing: false,
      group: { participants: [], formerPeople: [], aliases: [] },
      messages: [],
    }
    yield* Effect.promise(() => groups.put("fixture-account", chat, groups.version("fixture-account", chat.id)))
    assert.deepEqual((yield* Effect.promise(() => groups.get("fixture-account", chat.id)))?.chat, chat)
    yield* sessionRoutes(directory)
    return server
  })
  const server = await Effect.runPromise(
    program.pipe(Effect.provide(nodes), Effect.provide(FetchHttpClient.layer), Effect.scoped),
  )
  await assert.rejects(() => fetch(server.url))
  console.log("Compiled Jolli HTTP, SQLite, crypto and scope checks passed")
}

const sessionRoutes = Effect.fn("CompiledJolliProbe.sessionRoutes")(function* (directory: string) {
  const { context } = yield* ServerFetch.makeWithContext(
    {
      app: { version: "probe" },
      database: { path: path.join(directory, "session-probe.db") },
      fs: { filewatcher: false },
      models: { fetch: false },
    },
    { overrides: [SessionExecution.node.replace(SessionExecution.noopLayer)] },
  )
  const key = Redacted.make("compiled-probe-local-key")
  const handler = Context.get(context, HttpRouter.HttpRouter)
    .asHttpEffect()
    .pipe(Effect.provideService(InteractivePrompt.Key, key), HttpEffect.toWebHandlerWith(context))
  const listener = yield* Effect.acquireRelease(
    Effect.sync(() => Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => handler(request) })),
    (listener) => Effect.promise(() => listener.stop(true)),
  )
  const client = OpenCode.make({
    baseUrl: listener.url.origin,
    fetch: Object.assign(
      (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const url = new URL(String(input))
        const headers = new Headers(init?.headers)
        if (/\/(?:prompt|command|form\/[^/]+\/reply)$/.test(url.pathname) && typeof init?.body === "string") {
          headers.set(InteractivePrompt.header, InteractivePrompt.sign(key, url.pathname, init.body))
        }
        return fetch(input, { ...init, headers, redirect: "error" })
      },
      { preconnect: fetch.preconnect },
    ),
  })
  const sessions = Context.get(context, Session.Service)
  const location = Location.Ref.make({ directory: AbsolutePath.make(directory) })
  const course = yield* sessions.create({
    location,
    metadata: { jolli: { courseId: "sample:course:1", assistantId: "sample:course:2" } },
  })
  const id = SessionMessage.ID.create()
  yield* Effect.promise(() =>
    client.session.prompt({ sessionID: course.id, id, text: "Compiled student prompt", resume: false }),
  )
  const command = SessionMessage.ID.create()
  for (const text of ["original", "retry"]) {
    yield* Effect.promise(() =>
      client.session.command({
        sessionID: course.id,
        name: "init",
        text,
        experimental: { messageID: command },
      }),
    )
  }
  const db = Context.get(context, Database.Service).db
  assert.equal((yield* SessionCommandCompletion.get(db, command))?.dispatched, true)
  const locations = Context.get(context, LocationServiceMap.Service)
  const forms = yield* Form.Service.pipe(Effect.provide(locations.get(course.location)))
  const form = yield* forms.create({
    sessionID: course.id,
    title: "Compiled question",
    fields: [{ key: "answer", type: "string" }],
  })
  yield* Effect.promise(() =>
    client.session.form.reply({ sessionID: course.id, formID: form.id, answer: { answer: "学生 🧪" } }),
  )
  assert.equal(SessionFeedback.isInteractive(yield* forms.state(form.id)), true)
  const prompts = (yield* sessions.inbox(course.id)).filter((item) => item.type === "user")
  assert.deepEqual(new Set(prompts.map((item) => item.id)), new Set([id, command]))
  assert.match(prompts.find((item) => item.id === command)?.payload.text ?? "", /original/)
  const inbox = yield* SessionInbox.make().pipe(Effect.provideContext(context))
  yield* inbox.promote(course.id, "input")
  const provenance = yield* SessionAdmission.snapshot(course.id).pipe(Effect.provideContext(context))
  assert.equal(provenance.find((item) => item.messageID === id)?.origin, "interactive")
  const submitted = provenance.find((item) => item.messageID === command)
  assert.equal(submitted?.origin, "interactive")
  assert.ok(submitted && "command" in submitted && submitted.command.name === "init")
  assert.equal(
    yield* Effect.promise(async () => {
      const response = await fetch(new URL(`/api/session/${course.id}/shell`, listener.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"command":"exit 0"}',
      })
      await response.arrayBuffer()
      return response.status
    }),
    503,
  )
  console.log("Compiled generated Client and Server course admission checks passed")
})
