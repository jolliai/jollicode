import { describe, expect, test } from "bun:test"
import { Effect, Stream } from "effect"
import path from "node:path"
import { eq } from "drizzle-orm"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { JolliEgressState } from "@opencode/core/plugin/jolli/egress-state"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Money } from "@opencode/schema/money"
import { SessionCommandCompletion } from "@opencode/core/session/command-completion"
import { EventTable } from "@opencode/core/event/sql"
import { Event } from "@opencode/schema/event"
import { Project } from "@opencode/schema/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Tool } from "@opencode/schema/tool"
import { SessionAdmission } from "@opencode/core/session/admission"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionAdmissionTable, SessionInboxTable, SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { testEffect } from "./lib/effect"
import { tmpdir } from "./fixture/tmpdir"

const application = (filename?: string, persist = true) =>
  AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, SessionProjector.node, SessionInbox.node]), [
    Bus.node.replace(Bus.configured({ persist })),
    ...(filename ? [Database.node.replace(Database.configured({ path: filename }))] : []),
  ])
const it = testEffect(application())
const sessionID = Session.ID.make("ses_admission_test")
const seed = Effect.gen(function* () {
  const database = yield* Database.Service
  yield* database.db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .run()
  yield* database.db
    .insert(SessionTable)
    .values({ id: sessionID, project_id: Project.ID.global, slug: "admission", directory: "/project", version: "test" })
    .run()
  return database.db
})
const item = (text: string) => ({ type: "user" as const, payload: { text }, delivery: "steer" as const })

describe("native admission provenance", () => {
  it.effect("records local host event provenance atomically without granting it to replay", () =>
    Effect.gen(function* () {
      const db = yield* seed
      const bus = yield* Bus.Service
      const options = SessionAdmission.automation(db, sessionID)
      const command = {
        sessionID,
        messageID: SessionMessage.ID.fromEvent(options.id),
        name: "review",
        text: "Host continuation",
      }
      const local = yield* SessionAdmission.withInteractiveCommand(
        command,
        SessionAdmission.withExpandedCommand(
          command,
          { text: command.text, ranges: [[0, command.text.length]] },
          bus.publish(SessionEvent.Synthetic, { sessionID, text: command.text }, options),
        ),
      )
      expect(yield* SessionAdmission.snapshot(sessionID)).toEqual([
        { messageID: SessionMessage.ID.fromEvent(local.id), sequence: 1, origin: "automation" },
      ])
      const imported = Event.ID.create()
      yield* bus.replay({
        id: imported,
        type: Bus.versionedType(SessionEvent.Synthetic.type, SessionEvent.Synthetic.durable.version),
        aggregateID: sessionID,
        seq: 1,
        data: { sessionID, text: "Imported continuation", origin: "automation" },
      })
      expect(
        (yield* db
          .select()
          .from(SessionMessageTable)
          .where(eq(SessionMessageTable.id, SessionMessage.ID.fromEvent(imported)))
          .get())?.admission_seq,
      ).toBeNull()
      const failed = Event.ID.create()
      yield* bus
        .publish(
          SessionEvent.Synthetic,
          { sessionID, text: "Rolled back continuation" },
          SessionAdmission.automation(db, sessionID, { id: failed, commit: () => Effect.die("Rollback host notice") }),
        )
        .pipe(Effect.exit)
      expect(
        yield* db
          .select()
          .from(SessionMessageTable)
          .where(eq(SessionMessageTable.id, SessionMessage.ID.fromEvent(failed)))
          .get(),
      ).toBeUndefined()
      expect(yield* SessionAdmission.snapshot(sessionID)).toHaveLength(1)
    }),
  )
  it.effect("uses host capabilities, excludes pending input, and does not upgrade a first admission on retry", () =>
    Effect.gen(function* () {
      const db = yield* seed
      const inbox = yield* SessionInbox.Service
      const student = SessionMessage.ID.make("msg_student")
      const automation = SessionMessage.ID.make("msg_automation")
      const forged = SessionMessage.ID.make("msg_forged")
      yield* SessionAdmission.withOrigin(
        "interactive",
        student,
        inbox.admit({ sessionID, id: student, item: item("student") }),
      )
      yield* SessionAdmission.withOrigin(
        "automation",
        automation,
        inbox.admit({ sessionID, id: automation, item: item("automation") }),
      )
      yield* inbox.admit({
        sessionID,
        id: forged,
        item: {
          ...item("original"),
          payload: { text: "original", metadata: { origin: "interactive", admission: { sequence: 1000 } } },
        },
      })
      yield* SessionAdmission.withOrigin(
        "interactive",
        forged,
        inbox.admit({ sessionID, id: forged, item: item("changed retry") }),
      )
      expect(yield* SessionAdmission.snapshot(sessionID)).toEqual([])
      expect(yield* db.select().from(SessionAdmissionTable).all()).toHaveLength(3)
      yield* inbox.promote(sessionID, "input")
      expect(yield* SessionAdmission.snapshot(sessionID)).toEqual([
        { messageID: student, sequence: 1, origin: "interactive" },
        { messageID: automation, sequence: 2, origin: "automation" },
        { messageID: forged, sequence: 3, origin: "unknown" },
      ])
      expect(
        yield* SessionAdmission.snapshot(sessionID, [forged, student, SessionMessage.ID.make("msg_missing")]),
      ).toEqual([
        { messageID: student, sequence: 1, origin: "interactive" },
        { messageID: forged, sequence: 3, origin: "unknown" },
      ])
      expect(yield* SessionAdmission.snapshot(sessionID, [])).toEqual([])
      expect(yield* db.select().from(SessionInboxTable).all()).toEqual([])
      expect(yield* SessionInbox.find(db, forged)).toBeUndefined()
      expect(
        (yield* db.select().from(SessionMessageTable).where(eq(SessionMessageTable.id, forged)).get())?.data,
      ).toMatchObject({ text: "original" })
    }),
  )

  it.effect("replay cannot mint interactive provenance even inside a trusted caller's scope", () =>
    Effect.gen(function* () {
      yield* seed
      const bus = yield* Bus.Service
      const inbox = yield* SessionInbox.Service
      const id = SessionMessage.ID.make("msg_replayed")
      const command = { sessionID, messageID: id, name: "review", text: "imported" }
      yield* SessionAdmission.withInteractiveCommand(
        command,
        SessionAdmission.withExpandedCommand(
          command,
          { text: "imported", ranges: [[0, 8]] },
          bus.replay({
            id: Event.ID.create(),
            type: Bus.versionedType(SessionEvent.InboxEnqueued.type, SessionEvent.InboxEnqueued.durable.version),
            aggregateID: sessionID,
            seq: 0,
            data: {
              sessionID,
              inboxID: id,
              item: item("imported"),
              origin: "interactive",
              admission_seq: 1234,
              command: { name: "review", ranges: [[0, 8]] },
            },
          }),
        ),
      )
      yield* inbox.promote(sessionID, "input")
      expect(yield* SessionAdmission.snapshot(sessionID)).toEqual([{ messageID: id, sequence: 1, origin: "import" }])
    }),
  )

  it.effect("requires the signed session, command and arguments before recording command provenance", () =>
    Effect.gen(function* () {
      yield* seed
      const inbox = yield* SessionInbox.Service
      const id = SessionMessage.ID.make("msg_wrong_command")
      const signed = { sessionID, messageID: id, name: "review", text: "original" }
      yield* SessionAdmission.withInteractiveCommand(
        signed,
        SessionAdmission.withExpandedCommand(
          { ...signed, text: "replacement" },
          { text: "Review replacement", ranges: [[7, 18]] },
          inbox.admit({ sessionID, id, item: item("Review replacement") }),
        ),
      )
      yield* inbox.promote(sessionID, "input")
      expect(yield* SessionAdmission.snapshot(sessionID)).toEqual([{ messageID: id, sequence: 1, origin: "unknown" }])
    }),
  )

  it.effect("does not leak a trusted input capability to background admissions with other IDs", () =>
    Effect.gen(function* () {
      yield* seed
      const inbox = yield* SessionInbox.Service
      const student = SessionMessage.ID.make("msg_bound_student")
      const background = SessionMessage.ID.make("msg_background")
      yield* SessionAdmission.withOrigin(
        "interactive",
        student,
        Effect.gen(function* () {
          yield* inbox.admit({ sessionID, id: student, item: item("student") })
          yield* inbox.admit({ sessionID, id: background, item: item("background") })
        }),
      )
      yield* inbox.promote(sessionID, "input")
      expect(yield* SessionAdmission.snapshot(sessionID)).toEqual([
        { messageID: student, sequence: 1, origin: "interactive" },
        { messageID: background, sequence: 2, origin: "unknown" },
      ])
    }),
  )

  it.effect("rolls admission facts back with the native Inbox event transaction", () =>
    Effect.gen(function* () {
      const db = yield* seed
      const bus = yield* Bus.Service
      const inbox = yield* SessionInbox.Service
      yield* bus.project(SessionEvent.InboxEnqueued, () => Effect.die("reject after native projector"))
      const result = yield* SessionAdmission.withOrigin(
        "interactive",
        SessionMessage.ID.make("msg_rollback"),
        inbox.admit({ sessionID, id: SessionMessage.ID.make("msg_rollback"), item: item("rollback") }),
      ).pipe(Effect.exit)
      expect(result._tag).toBe("Failure")
      expect(yield* db.select().from(SessionAdmissionTable).all()).toEqual([])
      expect(yield* db.select().from(SessionInboxTable).all()).toEqual([])
      expect(yield* Bus.latestSequence(db, sessionID)).toBe(-1)
    }),
  )

  it.effect("rolls promotion and its native mapping back together", () =>
    Effect.gen(function* () {
      const db = yield* seed
      const bus = yield* Bus.Service
      const inbox = yield* SessionInbox.Service
      const id = SessionMessage.ID.make("msg_promotion_rollback")
      yield* SessionAdmission.withOrigin("interactive", id, inbox.admit({ sessionID, id, item: item("pending") }))
      yield* bus.project(SessionEvent.InboxDelivered, () => Effect.die("reject delivery"))
      expect((yield* inbox.promote(sessionID, "input").pipe(Effect.exit))._tag).toBe("Failure")
      expect(yield* SessionAdmission.snapshot(sessionID)).toEqual([])
      expect(yield* SessionInbox.find(db, id)).toMatchObject({ id })
      expect(yield* db.select().from(SessionAdmissionTable).all()).toHaveLength(1)
      expect(yield* db.select().from(SessionMessageTable).all()).toEqual([])
    }),
  )

  it.effect("forks only copied visible mappings and retains the original sequence after deleting the parent", () =>
    Effect.gen(function* () {
      const db = yield* seed
      const bus = yield* Bus.Service
      const inbox = yield* SessionInbox.Service
      const state = JolliEgressState.make(yield* Database.Service)
      const first = SessionMessage.ID.make("msg_first")
      const after = SessionMessage.ID.make("msg_after")
      const pending = SessionMessage.ID.make("msg_pending")
      yield* SessionAdmission.withOrigin(
        "interactive",
        first,
        inbox.admit({ sessionID, id: first, item: item("first") }),
      )
      yield* inbox.promote(sessionID, "input")
      yield* SessionAdmission.withOrigin(
        "interactive",
        after,
        inbox.admit({ sessionID, id: after, item: item("after") }),
      )
      yield* inbox.promote(sessionID, "input")
      yield* SessionAdmission.withOrigin(
        "interactive",
        pending,
        inbox.admit({ sessionID, id: pending, item: item("pending") }),
      )
      const child = Session.ID.make("ses_admission_fork")
      yield* bus.publish(SessionEvent.Forked, {
        sessionID: child,
        parentID: sessionID,
        boundary: { type: "before", messageID: after },
      })
      expect(yield* SessionAdmission.snapshot(child)).toEqual([
        { messageID: expect.any(String), sequence: 1, origin: "interactive" },
      ])
      expect(yield* state.lineage(child)).toEqual([{ sessionID, fork: true }])
      expect(yield* db.select().from(SessionAdmissionTable).all()).toHaveLength(3)
      yield* db.delete(SessionTable).where(eq(SessionTable.id, sessionID)).run()
      expect(yield* state.lineage(child)).toBeUndefined()
      expect(yield* SessionAdmission.snapshot(child)).toEqual([
        { messageID: expect.any(String), sequence: 1, origin: "interactive" },
      ])
      yield* db
        .insert(SessionTable)
        .values({
          id: sessionID,
          project_id: Project.ID.global,
          slug: "replacement",
          directory: "/project",
          version: "test",
        })
        .run()
      expect(yield* state.lineage(child)).toBeUndefined()
    }),
  )

  it.effect("does not recreate trusted provenance when a cancelled input ID is reused", () =>
    Effect.gen(function* () {
      const db = yield* seed
      const inbox = yield* SessionInbox.Service
      const id = SessionMessage.ID.make("msg_cancelled_reuse")
      yield* SessionAdmission.withOrigin("interactive", id, inbox.admit({ sessionID, id, item: item("cancelled") }))
      yield* inbox.cancel({ sessionID, id })
      yield* SessionAdmission.withOrigin("interactive", id, inbox.admit({ sessionID, id, item: item("reused") }))
      yield* inbox.promote(sessionID, "input")
      expect(yield* SessionAdmission.snapshot(sessionID)).toEqual([{ messageID: id, sequence: 2, origin: "unknown" }])
      expect(yield* db.select().from(SessionAdmissionTable).all()).toHaveLength(2)
    }),
  )
})

test("native admission facts survive reopening and never reuse a deleted Session's sequence", async () => {
  await using directory = await tmpdir()
  const filename = path.join(directory.path, "admissions.db")
  const first = SessionMessage.ID.make("msg_before_restart")
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* seed
      const inbox = yield* SessionInbox.Service
      yield* SessionAdmission.withOrigin(
        "interactive",
        first,
        inbox.admit({ sessionID, id: first, item: item("first") }),
      )
      yield* inbox.promote(sessionID, "input")
    }).pipe(Effect.provide(application(filename)), Effect.scoped),
  )

  await Effect.runPromise(
    Effect.gen(function* () {
      expect(yield* SessionAdmission.snapshot(sessionID)).toEqual([
        { messageID: first, sequence: 1, origin: "interactive" },
      ])
      const database = yield* Database.Service
      yield* database.db.delete(SessionTable).where(eq(SessionTable.id, sessionID)).run()
      yield* database.db
        .insert(SessionTable)
        .values({
          id: sessionID,
          project_id: Project.ID.global,
          slug: "recreated",
          directory: "/project",
          version: "test",
        })
        .run()
      const inbox = yield* SessionInbox.Service
      const second = SessionMessage.ID.make("msg_after_restart")
      yield* SessionAdmission.withOrigin(
        "interactive",
        second,
        inbox.admit({ sessionID, id: second, item: item("second") }),
      )
      yield* inbox.promote(sessionID, "input")
      expect(yield* SessionAdmission.snapshot(sessionID)).toEqual([
        { messageID: second, sequence: 2, origin: "interactive" },
      ])
      expect(yield* database.db.select().from(SessionAdmissionTable).all()).toHaveLength(2)
    }).pipe(Effect.provide(application(filename)), Effect.scoped),
  )
})

test("a pending delegation survives reopening and loses authority with its source session", async () => {
  await using directory = await tmpdir()
  const filename = path.join(directory.path, "delegation.db")
  const child = Session.ID.make("ses_admission_delegated")
  const messageID = SessionMessage.ID.make("msg_delegated")
  const delegation = {
    parentSessionID: sessionID,
    assistantMessageID: SessionMessage.ID.make("msg_parent_assistant"),
    toolCallID: Tool.CallID.make("call_delegation"),
  }
  await Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* seed
      yield* db
        .insert(SessionTable)
        .values({
          id: child,
          parent_id: sessionID,
          source_session_id: sessionID,
          project_id: Project.ID.global,
          slug: "child",
          directory: "/project",
          version: "test",
        })
        .run()
      const inbox = yield* SessionInbox.Service
      yield* SessionAdmission.withDelegation(
        { sessionID: child, messageID, delegation },
        inbox.admit({ sessionID: child, id: messageID, item: item("delegated prompt") }),
      )
      expect(yield* SessionAdmission.delegations(db, child)).toEqual([])
    }).pipe(Effect.provide(application(filename)), Effect.scoped),
  )

  await Effect.runPromise(
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const inbox = yield* SessionInbox.Service
      const bus = yield* Bus.Service
      yield* inbox.promote(child, "input")
      const copy = Session.ID.make("ses_admission_delegated_fork")
      yield* bus.publish(SessionEvent.Forked, {
        sessionID: copy,
        parentID: child,
        boundary: { type: "through", messageID },
      })
      expect(yield* SessionAdmission.snapshot(child)).toEqual([{ messageID, sequence: 1, origin: "agent" }])
      expect(yield* SessionAdmission.delegations(db, child)).toEqual([{ messageID, sequence: 1, proof: delegation }])
      expect(yield* SessionAdmission.delegations(db, copy)).toEqual([])
      yield* db.delete(SessionTable).where(eq(SessionTable.id, sessionID)).run()
      expect(yield* SessionAdmission.delegations(db, child)).toEqual([])
    }).pipe(Effect.provide(application(filename)), Effect.scoped),
  )
})

test("failed completion rolls back with the final step and can be claimed after reopening SQLite", async () => {
  await using directory = await tmpdir()
  const filename = path.join(directory.path, "command.db")
  const messageID = SessionMessage.ID.create()
  const assistantMessageID = SessionMessage.ID.create()
  const invocation = { sessionID, messageID, name: "review" }
  const step = {
    sessionID,
    assistantMessageID,
    finish: "stop" as const,
    cost: Money.USD.zero,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  }
  await Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* seed
      const bus = yield* Bus.Service
      const inbox = yield* SessionInbox.Service
      yield* SessionCommandCompletion.reserve(db, invocation)
      yield* inbox
        .admit({ sessionID, id: messageID, item: item("one") })
        .pipe(Effect.provideService(SessionCommandCompletion.Current, invocation))
      yield* inbox.promote(sessionID, "input")
      yield* bus.publish(SessionEvent.Step.Started, {
        sessionID,
        assistantMessageID,
        agent: Agent.ID.make("build"),
        model: Model.Ref.parse("test/fixture"),
        started: 0,
      })
      const before = yield* Bus.latestSequence(db, sessionID)
      // The event is inserted after the conditional claim. Fail persistence to exercise both rollbacks.
      yield* db.run(`CREATE TEMP TRIGGER reject_command_completion BEFORE INSERT ON event
        WHEN NEW.type = 'experimental.session.command.completed.1'
        BEGIN SELECT RAISE(ABORT, 'injected completion failure'); END`)
      expect((yield* SessionCommandCompletion.finishStep(db, bus, step, true).pipe(Effect.exit))._tag).toBe("Failure")
      expect(yield* Bus.latestSequence(db, sessionID)).toBe(before)
      expect((yield* SessionCommandCompletion.get(db, messageID))?.completed_message_id).toBeNull()
    }).pipe(Effect.provide(application(filename, false)), Effect.scoped),
  )

  await Effect.runPromise(
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const bus = yield* Bus.Service
      expect(yield* SessionCommandCompletion.reserve(db, invocation)).toBeUndefined()
      yield* SessionCommandCompletion.finishStep(db, bus, step, true)
      expect((yield* SessionCommandCompletion.get(db, messageID))?.completed_message_id).toBe(assistantMessageID)
      const records = yield* db.select().from(EventTable).orderBy(EventTable.seq).all()
      expect(records.map((row) => row.type)).toEqual([
        "session.step.ended.1",
        "experimental.session.command.completed.1",
      ])
      expect(records[1]?.data).toEqual({ ...invocation, assistantMessageID })
    }).pipe(Effect.provide(application(filename, false)), Effect.scoped),
  )

  await Effect.runPromise(
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const events = yield* Stream.runCollect(bus.log({ aggregateID: sessionID, follow: false }))
      expect(events.filter((event) => event.type === "experimental.session.command.completed")).toMatchObject([
        { data: { ...invocation, assistantMessageID } },
      ])
    }).pipe(Effect.provide(application(filename, false)), Effect.scoped),
  )
})
