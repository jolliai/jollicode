import assert from "node:assert/strict"
import path from "node:path"
import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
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

export async function probe() {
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
    steps.bind("probe", "step", {
      mode: "shadow",
      rules: prepared.rules.revision,
      key: undefined,
      requestId: "probe:0",
    })
    assert.equal(steps.of("probe", "step")?.rules, declaration.rules)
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
    return server
  })
  const server = await Effect.runPromise(
    program.pipe(Effect.provide(nodes), Effect.provide(FetchHttpClient.layer), Effect.scoped),
  )
  await assert.rejects(() => fetch(server.url))
  console.log("Compiled Jolli HTTP, SQLite, crypto and scope checks passed")
}
