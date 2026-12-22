import { expect, test } from "bun:test"
import path from "node:path"
import { eq } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import type { RefusalKind } from "@opencode-ai/core/jolli/egress-marker"
import { JolliEgressRuleStore } from "@opencode-ai/core/jolli/egress-rule-store"
import { EgressSteps } from "@opencode-ai/core/jolli/egress-step"
import { JOLLI_PROVIDER_IDS } from "@opencode-ai/core/jolli/gateway-config"
import { ModelV2 } from "@opencode-ai/core/model"
import { Npm } from "@opencode-ai/core/npm"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { SessionEgressTable } from "@opencode-ai/core/session/sql"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EgressGuard } from "@/jolli/egress-guard"
import { InstanceBootstrap } from "@/project/bootstrap-service"
import { InstanceStore } from "@/project/instance-store"
import { SessionPrompt } from "@/session/prompt"
import { MessageID, SessionID } from "@/session/schema"
import { Session } from "@/session/session"
import { NpmTest } from "../fake/npm"
import { provideInstance, tmpdir } from "../fixture/fixture"

const model = { providerID: ProviderV2.ID.make(JOLLI_PROVIDER_IDS[0]), modelID: ModelV2.ID.make("test") }
const marker = "LinenPaperTile963"

/** A refusal of `kind`, whatever its tag and body. */
function refusedAs(kind: RefusalKind) {
  return {
    guard: "refused" as const,
    refusal: kind,
    refuse: expect.stringMatching(new RegExp(`^\\[jolli-egress-guard:${kind}:`)),
  }
}

const admit = (sessionID: SessionID, typed: "student" | "agent", text: string) =>
  SessionPrompt.Service.use((prompt) =>
    prompt.prompt({ sessionID, agent: "build", model, typed, parts: [{ type: "text", text }], noReply: true }),
  )

const step = Effect.fnUntraced(function* (sessionID: SessionID) {
  const sessions = yield* Session.Service
  const admissions = yield* sessions.admissions
  const messages = yield* sessions.messages({ sessionID })
  const studentAdmission = yield* EgressGuard.admissionsForStep(sessionID, messages)
  const assistantMessageID = MessageID.ascending()
  EgressSteps.bind(sessionID, assistantMessageID, {
    mode: "enforce",
    rules: JolliEgressRuleStore.bundled().revision,
    requestId: "fixture",
    key: new Uint8Array(32),
  })
  return {
    seen: admissions.markSeen(sessionID, studentAdmission.visible),
    check: (query: string) =>
      EgressGuard.check({
        sessionID,
        assistantMessageID,
        messages,
        studentAdmission,
        providerID: model.providerID,
        tool: "websearch",
        args: { query },
        toolIndex: 0,
        org: undefined,
      }),
  }
})

test("a refusal survives reopening SQLite until a new student message is visible to the provider", async () => {
  await using dir = await tmpdir()
  const services = LayerNode.group([
    SessionProjector.node,
    SessionPrompt.node,
    Session.node,
    JolliEgressRuleStore.node,
    InstanceStore.node,
    Database.node,
  ])
  const run = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      SessionPrompt.Service | Session.Service | JolliEgressRuleStore.Service | Database.Service
    >,
  ) =>
    Effect.runPromise(
      effect.pipe(
        provideInstance(dir.path),
        Effect.provide(
          LayerNode.compile(services, [
            [Database.node, Database.layerFromPath(path.join(dir.path, "session.db"))],
            [Npm.node, NpmTest.noop],
            [
              InstanceStore.bootstrapNode,
              Layer.succeed(InstanceBootstrap.Service, { run: Effect.void, outdated: () => Effect.never }),
            ],
            [RuntimeFlags.node, RuntimeFlags.layer({ experimentalEventSystem: true })],
          ]),
        ),
        Effect.scoped,
      ),
    )

  const { root, child } = await run(
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const root = (yield* sessions.create({ title: "Root" })).id
      const child = (yield* sessions.create({ title: "Child", parentID: root })).id
      yield* admit(root, "student", "Review the notes")
      yield* admit(root, "agent", `API_KEY=${marker}`)
      const parent = yield* step(root)
      yield* parent.seen
      expect(yield* parent.check(marker)).toEqual(refusedAs("refused"))
      return { root, child }
    }),
  )

  // The first graph, including its database connection, has been disposed.
  await run(
    Effect.gen(function* () {
      const database = yield* Database.Service
      const stored = yield* database.db
        .select()
        .from(SessionEgressTable)
        .where(eq(SessionEgressTable.session_id, root))
        .get()
      expect(stored?.closed).toBeGreaterThan(0)
      const previous = yield* step(root)
      const oldChild = yield* step(child)
      expect(yield* previous.check("geometry")).toEqual(refusedAs("closed"))
      expect(yield* oldChild.check("geometry")).toEqual(refusedAs("closed"))
      yield* admit(root, "student", "Continue the review")
      const beforeResponse = yield* step(child)
      expect(yield* beforeResponse.check("geometry")).toEqual(refusedAs("closed"))

      const next = yield* step(root)
      yield* next.seen
      expect(yield* next.check("geometry")).toEqual({ guard: "allowed" })
      const newChild = yield* step(child)
      expect(yield* newChild.check("geometry")).toEqual({ guard: "allowed" })
      expect(yield* previous.check("geometry")).toEqual(refusedAs("closed"))
      expect(yield* oldChild.check("geometry")).toEqual(refusedAs("closed"))
    }),
  )
}, 30_000)
