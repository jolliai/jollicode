import { describe, expect } from "bun:test"
import { providerIdFor } from "@opencode/jolli/gateway-config"
import { revertBatch, settledRevisions } from "@opencode/jolli/reverted-from"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Model } from "@opencode/core/model"
import { JolliRevertQueue } from "@opencode/core/plugin/jolli/revert-queue"
import { JolliRevertAckTable, JolliRevertPendingTable, JolliRevertStagedTable } from "@opencode/core/plugin/jolli/sql"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { Event } from "@opencode/schema/event"
import { Money } from "@opencode/schema/money"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { asc, eq } from "drizzle-orm"
import { Effect, Exit, Layer, Scope } from "effect"
import { tempGlobalLayer } from "../../fixture/global"
import { it, testEffect } from "../../lib/effect.js"

const nodes = LayerNode.group([
  Database.node,
  Bus.node,
  SessionProjector.node,
  JolliRevertQueue.node,
  SessionInbox.node,
  SessionStore.node,
])
const projected = testEffect(AppNodeBuilder.build(nodes, [Bus.node.replace(Bus.configured({ persist: true }))]))

const binding = { courseId: "shared:math:7", assistantId: "shared:math:8" }
const jolli = { id: Model.ID.make("grant"), providerID: Provider.ID.make(providerIdFor("openai")) }
const other = { id: Model.ID.make("gpt"), providerID: Provider.ID.make("openai") }
const id = (value: string) => SessionMessage.ID.make(value)
const zero = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }

const seed = (sessionID: Session.ID, metadata: (typeof SessionTable.$inferInsert)["metadata"] = { jolli: binding }) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: sessionID,
        directory: "/project",
        title: "test",
        version: "test",
        metadata,
      })
      .run()
    return db
  })

/** A delivered student prompt, through the native inbox projection. */
const prompt = (sessionID: Session.ID, messageID: string) =>
  Effect.gen(function* () {
    const inbox = yield* SessionInbox.Service
    const bus = yield* Bus.Service
    yield* inbox.admit({
      id: id(messageID),
      sessionID,
      item: { type: "user", payload: { text: messageID }, delivery: "steer" },
    })
    yield* bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID: id(messageID) })
  })

/** One provider step, ended normally or failed, through the native step projection. */
const reply = (
  sessionID: Session.ID,
  messageID: string,
  outcome: "stop" | "failed" = "stop",
  model: { id: Model.ID; providerID: Provider.ID } = jolli,
) =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const assistantMessageID = id(messageID)
    yield* bus.publish(SessionEvent.Step.Started, {
      sessionID,
      assistantMessageID,
      agent: Agent.defaultID,
      model,
      started: 0,
    })
    if (outcome === "stop")
      yield* bus.publish(SessionEvent.Step.Ended, {
        sessionID,
        assistantMessageID,
        finish: "stop",
        cost: Money.USD.zero,
        tokens: zero,
      })
    if (outcome === "failed")
      yield* bus.publish(SessionEvent.Step.Failed, {
        sessionID,
        assistantMessageID,
        error: { type: "provider", message: "Gateway unavailable" },
      })
  })

const revert = (sessionID: Session.ID, messageID: string) =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    yield* bus.publish(SessionEvent.RevertEvent.Staged, { sessionID, revert: { messageID: id(messageID), files: [] } })
    return yield* bus.publish(SessionEvent.RevertEvent.Committed, { sessionID, to: id(messageID) })
  })

const queued = (sessionID: Session.ID) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    return yield* JolliRevertQueue.pending(db, sessionID)
  })

const names = (markers: ReadonlyArray<{ readonly anchors: ReadonlyArray<{ readonly from: string }> }>) =>
  markers.map((marker) => marker.anchors.map((anchor) => anchor.from))

describe("Jolli undo queue", () => {
  projected.effect("commits a staged cut as one marker revisioned by its durable event", () =>
    Effect.gen(function* () {
      const sessionID = Session.ID.make("ses_revert_commit")
      const db = yield* seed(sessionID)
      const bus = yield* Bus.Service
      yield* prompt(sessionID, "msg_u1")
      yield* reply(sessionID, "msg_a1")
      yield* prompt(sessionID, "msg_u2")
      yield* reply(sessionID, "msg_a2")

      yield* bus.publish(SessionEvent.RevertEvent.Staged, {
        sessionID,
        revert: { messageID: id("msg_u2"), files: [] },
      })
      // Anchors are taken at staging, from the stored provider and finish of each removed reply.
      expect(yield* db.select().from(JolliRevertStagedTable).all()).toEqual([
        {
          session_id: sessionID,
          boundary: "msg_u2",
          anchors: [{ from: "msg_u2" }, { from: "msg_a2", sourceTurnId: "msg_u2" }],
        },
      ])
      const committed = yield* bus.publish(SessionEvent.RevertEvent.Committed, { sessionID, to: id("msg_u2") })

      expect(yield* queued(sessionID)).toEqual([
        { revision: committed.id, anchors: [{ from: "msg_u2" }, { from: "msg_a2", sourceTurnId: "msg_u2" }] },
      ])
      expect(yield* db.select().from(JolliRevertStagedTable).all()).toEqual([])
      expect(
        (yield* db
          .select({ id: SessionMessageTable.id })
          .from(SessionMessageTable)
          .orderBy(asc(SessionMessageTable.seq))
          .all()).map((row) => String(row.id)),
      ).toEqual(["msg_u1", "msg_a1"])
    }),
  )

  projected.effect("queues consecutive reverts in commit order and keeps each revision until its own receipt", () =>
    Effect.gen(function* () {
      const sessionID = Session.ID.make("ses_revert_consecutive")
      const db = yield* seed(sessionID)
      yield* prompt(sessionID, "msg_u1")
      yield* reply(sessionID, "msg_a1")
      yield* prompt(sessionID, "msg_u2")
      yield* reply(sessionID, "msg_a2")
      const first = yield* revert(sessionID, "msg_u2")
      // The student's next prompt fails at the provider before the second undo.
      yield* prompt(sessionID, "msg_u3")
      yield* reply(sessionID, "msg_a3", "failed")
      const second = yield* revert(sessionID, "msg_u3")
      // An earlier cut, at an assistant reply, removes that reply itself.
      const third = yield* revert(sessionID, "msg_a1")

      const all = yield* queued(sessionID)
      expect(all.map((marker) => marker.revision)).toEqual([first.id, second.id, third.id])
      expect(names(all)).toEqual([["msg_u2", "msg_a2"], ["msg_u3", "msg_a3"], ["msg_a1"]])
      expect(all[2].anchors).toEqual([{ from: "msg_a1", sourceTurnId: "msg_u1" }])

      // The first request carried two markers; its reply settles one applied and one missing, and names the
      // third, which it never carried.
      const sent = revertBatch(all.slice(0, 2))
      if (!sent) return yield* Effect.die("Expected a batch")
      const settled = settledRevisions(
        sent,
        {
          "x-jolli-revert-results": encodeURIComponent(
            JSON.stringify([
              { revision: first.id, status: "applied" },
              { revision: second.id, status: "missing" },
              { revision: third.id, status: "applied" },
            ]),
          ),
        },
        false,
      )
      yield* JolliRevertQueue.acknowledge(db, sessionID, settled)
      expect((yield* queued(sessionID)).map((marker) => marker.revision)).toEqual([third.id])
    }),
  )

  projected.effect("queues nothing for a cleared revert, an ordinary session or a cut without Jolli turns", () =>
    Effect.gen(function* () {
      const course = Session.ID.make("ses_revert_cleared")
      yield* seed(course)
      const bus = yield* Bus.Service
      yield* prompt(course, "msg_c1")
      yield* reply(course, "msg_ca1")
      yield* bus.publish(SessionEvent.RevertEvent.Staged, { sessionID: course, revert: { messageID: id("msg_c1") } })
      yield* bus.publish(SessionEvent.RevertEvent.Cleared, { sessionID: course })
      yield* prompt(course, "msg_c2")
      yield* reply(course, "msg_ca2", "stop", other)
      yield* revert(course, "msg_c2")
      expect(yield* queued(course)).toEqual([])

      const ordinary = Session.ID.make("ses_revert_ordinary")
      yield* seed(ordinary, null)
      yield* prompt(ordinary, "msg_o1")
      yield* reply(ordinary, "msg_oa1")
      yield* revert(ordinary, "msg_o1")
      expect(yield* queued(ordinary)).toEqual([])
    }),
  )

  projected.effect("replaying the revert events neither adds a marker nor resurrects a settled one", () =>
    Effect.gen(function* () {
      const sessionID = Session.ID.make("ses_revert_replay")
      const db = yield* seed(sessionID)
      const bus = yield* Bus.Service
      yield* prompt(sessionID, "msg_u1")
      yield* reply(sessionID, "msg_a1")
      const staged = {
        id: Event.ID.make("evt_revert_replay_staged"),
        created: 1,
        aggregateID: sessionID,
        seq: 0,
        type: Bus.versionedType(SessionEvent.RevertEvent.Staged.type, SessionEvent.RevertEvent.Staged.durable.version),
        data: { sessionID, revert: { messageID: "msg_u1", files: [] } },
      }
      const committed = {
        id: Event.ID.make("evt_revert_replay_committed"),
        created: 2,
        aggregateID: sessionID,
        seq: 1,
        type: Bus.versionedType(
          SessionEvent.RevertEvent.Committed.type,
          SessionEvent.RevertEvent.Committed.durable.version,
        ),
        data: { sessionID, to: "msg_u1" },
      }
      const rows = yield* db.select().from(SessionMessageTable).all()
      yield* bus.remove(sessionID)
      yield* bus.replay(staged)
      yield* bus.replay(committed)
      expect(yield* queued(sessionID)).toEqual([
        { revision: committed.id, anchors: [{ from: "msg_u1" }, { from: "msg_a1", sourceTurnId: "msg_u1" }] },
      ])
      yield* JolliRevertQueue.acknowledge(db, sessionID, new Set([committed.id]))
      // Settling drops the marker; the acknowledgement stays behind as its tombstone.
      expect(yield* db.select().from(JolliRevertPendingTable).all()).toEqual([])
      expect(yield* db.select().from(JolliRevertAckTable).all()).toEqual([
        { session_id: sessionID, revision: committed.id },
      ])

      // Rebuild the projection from the same log over the restored history.
      yield* bus.remove(sessionID)
      yield* db.insert(SessionMessageTable).values(rows).run()
      yield* bus.replay(staged)
      yield* bus.replay(committed)
      expect(yield* db.select().from(JolliRevertPendingTable).all()).toHaveLength(1)
      expect(yield* queued(sessionID)).toEqual([])
    }),
  )

  projected.effect("a fork inherits neither the queue nor its acknowledgements", () =>
    Effect.gen(function* () {
      const sessionID = Session.ID.make("ses_revert_parent")
      const childID = Session.ID.make("ses_revert_child")
      const db = yield* seed(sessionID)
      const bus = yield* Bus.Service
      yield* prompt(sessionID, "msg_u1")
      yield* reply(sessionID, "msg_a1")
      yield* prompt(sessionID, "msg_u2")
      yield* reply(sessionID, "msg_a2")
      yield* revert(sessionID, "msg_u2")
      yield* bus.publish(SessionEvent.Forked, {
        sessionID: childID,
        parentID: sessionID,
        boundary: { type: "through", messageID: id("msg_a1") },
      })
      expect(yield* queued(sessionID)).toHaveLength(1)
      expect(yield* queued(childID)).toEqual([])
      // The child's own undo, at its copy of the reply, starts its own queue.
      const copied = yield* db
        .select({ id: SessionMessageTable.id })
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, childID))
        .orderBy(asc(SessionMessageTable.seq))
        .all()
      expect(copied).toHaveLength(2)
      yield* revert(childID, copied[1].id)
      expect(names(yield* queued(childID))).toEqual([[copied[1].id]])
      expect(names(yield* queued(sessionID))).toEqual([["msg_u2", "msg_a2"]])
    }),
  )

  projected.effect("copied history cannot crowd the fork's own exchange out of an undo", () =>
    Effect.gen(function* () {
      const parentID = Session.ID.make("ses_original")
      const sessionID = Session.ID.make("ses_fork")
      const db = yield* seed(parentID)
      const bus = yield* Bus.Service
      for (const i of [1, 2, 3, 4]) {
        yield* prompt(parentID, `msg_u${i}`)
        yield* reply(parentID, `msg_a${i}`)
      }
      yield* bus.publish(SessionEvent.Forked, {
        sessionID,
        parentID,
        boundary: { type: "through", messageID: id("msg_a4") },
      })
      const first = yield* db
        .select({ id: SessionMessageTable.id })
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, sessionID))
        .orderBy(asc(SessionMessageTable.seq))
        .get()
      yield* prompt(sessionID, "msg_u5")
      yield* reply(sessionID, "msg_a5")
      yield* revert(sessionID, first!.id)
      expect(names(yield* queued(sessionID))).toEqual([["msg_u5", "msg_a5"]])
    }),
  )

  projected.effect("a metadata update leaves the queue alone", () =>
    Effect.gen(function* () {
      const sessionID = Session.ID.make("ses_revert_metadata")
      yield* seed(sessionID)
      const bus = yield* Bus.Service
      yield* prompt(sessionID, "msg_u1")
      yield* reply(sessionID, "msg_a1")
      yield* revert(sessionID, "msg_u1")
      yield* bus.publish(SessionEvent.MetadataUpdated, { sessionID, metadata: { display: "renamed" } })
      expect(names(yield* queued(sessionID))).toEqual([["msg_u1", "msg_a1"]])
    }),
  )

  it.live("keeps unsettled undos across a restart of the services", () =>
    Effect.gen(function* () {
      const database = yield* Layer.build(Database.layer().pipe(Layer.provide(tempGlobalLayer)))
      const server = (scope: Scope.Scope) =>
        Layer.buildWithScope(
          AppNodeBuilder.build(nodes, [
            Bus.node.replace(Bus.configured({ persist: true })),
            Database.node.replace(Layer.succeedContext(database)),
          ]),
          scope,
        )
      const sessionID = Session.ID.make("ses_revert_restart")
      const first = yield* Scope.make()
      const committed = yield* Effect.gen(function* () {
        yield* seed(sessionID)
        yield* prompt(sessionID, "msg_u1")
        yield* reply(sessionID, "msg_a1")
        return yield* revert(sessionID, "msg_u1")
      }).pipe(Effect.provide(yield* server(first)))
      yield* Scope.close(first, Exit.void)

      const second = yield* Scope.make()
      const restored = yield* queued(sessionID).pipe(Effect.provide(yield* server(second)))
      expect(restored.map((marker) => marker.revision)).toEqual([committed.id])
      yield* Scope.close(second, Exit.void)
    }),
  )
})
