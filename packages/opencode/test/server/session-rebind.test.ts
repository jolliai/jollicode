import { describe, expect, test } from "bun:test"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { SessionInput } from "@opencode-ai/core/session/input"
import { SessionMessage } from "@opencode-ai/core/session/message"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { Prompt } from "@opencode-ai/core/session/prompt"
import { EventV2Bridge } from "@/event-v2-bridge"
import { MessageID } from "@/session/schema"
import { Session } from "@/session/session"
import { Effect, Result } from "effect"
import { HttpApiError } from "effect/unstable/httpapi"
import {
  applySessionUpdate,
  preserveBinding,
  refuseBindingOutsideStart,
  refuseRebindingAfterFirstMessage,
} from "../../src/server/routes/instance/httpapi/handlers/session"
import { testEffect } from "../lib/effect"

const it = testEffect(
  LayerNode.compile(LayerNode.group([Database.node, EventV2Bridge.node, Session.node, SessionProjector.node])),
)

const bound = (courseId: string, assistantId: string, sharing = { staff: false, everyone: false }) => ({
  jolli: { courseId, assistantId, sharing },
})

/**
 * ⚠ THE PROBE ANSWERS "HAS IT STARTED", NOT "WHAT WAS SAID LAST". An earlier guard asked for one
 * message and checked its ROLE, which pages from newest-first and so saw the assistant's reply in
 * every steady-state conversation — the check passed and the lock never engaged on a single
 * session it was meant to protect. There is no role here any more because there is nothing a role
 * could correctly decide.
 */
const started = () => Effect.succeed(true)
const noMessages = () => Effect.succeed(false)
const unreadable = () => Effect.fail(new Error("storage is down")) as Effect.Effect<boolean, unknown>
/**
 * ⚠ THE SHAPE THE REAL CALLER ACTUALLY PRODUCES. `MessageV2.exists` reads the database through
 * `Effect.orDie`, so a database that will not answer is a DEFECT rather than a typed failure — and
 * a guard that caught only failures let it past, killing the request instead of refusing the write.
 */
const broken = () => Effect.die(new Error("the database is gone")) as Effect.Effect<boolean, unknown>

const run = (
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown>,
  hasMessages: () => Effect.Effect<boolean, unknown> = started,
  sessionID = "ses_1",
) => Effect.runPromise(Effect.exit(refuseRebindingAfterFirstMessage(before, after, hasMessages, sessionID)))

const refused = async (...args: Parameters<typeof run>) => (await run(...args))._tag === "Failure"

describe("refuseRebindingAfterFirstMessage", () => {
  test("refuses a course change once a user message exists", async () => {
    expect(await refused(bound("7", "12"), bound("8", "20"))).toBe(true)
  })

  test("refuses an assistant change too", async () => {
    expect(await refused(bound("7", "12"), bound("7", "13"))).toBe(true)
  })

  /**
   * ⚠ THE REGRESSION THIS FILE EXISTS FOR. Visibility lives in the same `jolli` object and IS the
   * student's to change on a live session. Comparing the object wholesale refused every privacy
   * toggle after the first message — the one part of a binding this lock must not cover.
   */
  test("allows a visibility change on a session that has started", async () => {
    expect(await refused(bound("7", "12"), bound("7", "12", { staff: true, everyone: false }))).toBe(false)
  })

  test("allows an identical rewrite, so an idempotent retry is not an error", async () => {
    expect(await refused(bound("7", "12"), bound("7", "12"))).toBe(false)
  })

  // Metadata is a bag shared with other features; they write to live sessions all the time.
  test("ignores writes that do not touch the binding", async () => {
    expect(await refused({ ...bound("7", "12"), other: 1 }, { ...bound("7", "12"), other: 2 })).toBe(false)
  })

  /**
   * ⚠ THE LINE IS THE FIRST MESSAGE, NOT THE SESSION'S EXISTENCE. A session the CLI created and
   * left, or one a crash left half-made, is still bindable.
   */
  test("allows binding a session that has not been spoken to", async () => {
    expect(await refused(bound("7", "12"), bound("8", "20"), noMessages)).toBe(false)
    expect(await refused(undefined, bound("7", "12"), noMessages)).toBe(false)
    expect(await refused({}, bound("7", "12"), noMessages)).toBe(false)
  })

  // The regression: an answered session is the normal case, and it must still be locked.
  test("stays locked on a session that has any message at all", async () => {
    expect(await refused(bound("7", "12"), bound("8", "20"), started)).toBe(true)
  })

  // A lock that cannot read its own precondition must refuse, not wave things through.
  test("refuses when the messages cannot be read", async () => {
    expect(await refused(bound("7", "12"), bound("8", "20"), unreadable)).toBe(true)
  })

  test("refuses with BadRequest when the read DIES rather than fails", async () => {
    const exit = await run(bound("7", "12"), bound("8", "20"), broken)
    expect(exit._tag).toBe("Failure")
    if (exit._tag === "Failure") {
      // Not merely "did not succeed": an escaping defect is a 500, and the lock's own 400 is gone.
      expect(String(exit.cause)).toContain(HttpApiError.BadRequest.name ?? "BadRequest")
      expect(String(exit.cause)).not.toContain("the database is gone")
    }
  })

  /**
   * ⚠ A SESSION THAT STARTED UNBOUND IS NOT A FREE-FOR-ALL, and an earlier cut of this guard
   * returned early whenever there was no previous binding. The TUI and `opencode run` create
   * sessions with no metadata at all, so a conversation can run to completion unbound and then be
   * handed a course — which re-scopes a finished transcript under terms that did not apply while
   * it was being written. That is the same harm as a rewrite, so it gets the same answer.
   */
  test("refuses a FIRST binding once the session has started", async () => {
    expect(await refused(undefined, bound("7", "12"))).toBe(true)
    expect(await refused({}, bound("7", "12"))).toBe(true)
    expect(await refused({ other: 1 }, { ...bound("7", "12"), other: 1 })).toBe(true)
  })

  // Neither side bound is not a binding change, so an ordinary metadata write stays free.
  test("lets an unbound session take unrelated metadata while started", async () => {
    expect(await refused({}, { other: 1 })).toBe(false)
    expect(await refused(undefined, {})).toBe(false)
  })

  /**
   * A binding shaped wrong is no binding, so writing a real one over it is a first bind — which is
   * refused on a started session for the reason above, and allowed before it starts.
   */
  test("malformed existing metadata counts as unbound", async () => {
    expect(await refused({ jolli: "nonsense" }, bound("7", "12"), noMessages)).toBe(false)
    expect(await refused({ jolli: { courseId: 7 } }, bound("7", "12"), noMessages)).toBe(false)
    expect(await refused({ jolli: "nonsense" }, bound("7", "12"))).toBe(true)
  })

  /**
   * ⚠ START BINDS THE CONVERSATION ON THE GATEWAY BEFORE ANY MESSAGE, AND THE OPENER IS NOT ONE.
   * Rebinding such a session locally would get every later turn refused as a binding conflict.
   */
  // A fork copies the opener but not the gateway's conversation, so it is not started by it.
  test("an opener copied from the session a fork came from does not lock the fork", async () => {
    const opened = { ...bound("7", "12"), jolliOpener: { sessionID: "ses_1", text: "Hi." } }
    expect(await refused(opened, bound("8", "20"), noMessages, "ses_2")).toBe(false)
    expect(await refused(opened, bound("8", "20"), noMessages, "ses_1")).toBe(true)
  })

  test("a session started with an opener is locked before its first message", async () => {
    const opened = { ...bound("7", "12"), jolliOpener: { sessionID: "ses_1", text: "Hi." } }
    expect(await refused(opened, { ...bound("8", "20"), jolliOpener: opened.jolliOpener }, noMessages)).toBe(true)
    expect(await refused(opened, bound("7", "13"), noMessages)).toBe(true)
    // Visibility and an identical rewrite stay free, as they do on any started session.
    expect(
      await refused(
        opened,
        { ...opened, jolli: { ...opened.jolli, sharing: { staff: true, everyone: false } } },
        noMessages,
      ),
    ).toBe(false)
    expect(await refused(opened, opened, noMessages)).toBe(false)
  })

  /** ⚠ THE GATEWAY BINDS THE CONVERSATION WHETHER OR NOT IT ANSWERED WITH AN OPENER. */
  test("a session started without an opener is locked before its first message too", async () => {
    const opened = { ...bound("7", "12"), jolliOpener: { sessionID: "ses_1" } }
    expect(await refused(opened, bound("8", "20"), noMessages)).toBe(true)
    expect(await refused(opened, bound("8", "20"), noMessages, "ses_2")).toBe(false)
  })

  // Dropping the binding entirely is still a rebind, and still refused once started.
  test("refuses removing the binding from a started session", async () => {
    expect(await refused(bound("7", "12"), {})).toBe(true)
  })

  test("fails with BadRequest rather than dying", async () => {
    const exit = await run(bound("7", "12"), bound("8", "20"))
    expect(exit._tag).toBe("Failure")
    if (exit._tag === "Failure") {
      expect(String(exit.cause)).toContain(HttpApiError.BadRequest.name ?? "BadRequest")
    }
  })
})

describe("refuseBindingOutsideStart", () => {
  // Assistant 12 speaks first; 13 waits to be spoken to; anything else the catalogue cannot say.
  const opens = (binding: { assistantId: string }) =>
    Effect.succeed(binding.assistantId === "12" ? true : binding.assistantId === "13" ? false : undefined)
  const refused = async (before: Record<string, unknown> | undefined, after: Record<string, unknown> | undefined) =>
    (await Effect.runPromise(Effect.exit(refuseBindingOutsideStart(before, after, opens))))._tag === "Failure"

  test("refuses creating a session bound to an assistant that speaks first", async () => {
    expect(await refused(undefined, bound("7", "12"))).toBe(true)
    expect(await refused(undefined, bound("7", "13"))).toBe(false)
  })

  test("refuses binding an unbound session to one, or moving a session onto one", async () => {
    expect(await refused({}, bound("7", "12"))).toBe(true)
    expect(await refused(bound("7", "13"), bound("7", "12"))).toBe(true)
  })

  /**
   * ⚠ ONLY A NEW BINDING IS JUDGED. A Start-made session and one bound before its assistant was
   * switched to speak first both rewrite the binding they have — a visibility toggle — and must pass.
   */
  test("lets a session keep the binding it already has", async () => {
    const opened = { ...bound("7", "12"), jolliOpener: { sessionID: "ses_1" } }
    expect(
      await refused(opened, { ...opened, jolli: { ...opened.jolli, sharing: { staff: true, everyone: false } } }),
    ).toBe(false)
    expect(await refused(bound("7", "12"), bound("7", "12"))).toBe(false)
  })

  /**
   * ⚠ A BINDING EVERY READER WOULD TAKE AS NONE. Stored, its turns would reach the gateway naming no
   * course and run outside the course's rules.
   */
  test("refuses a new binding that names no course: a malformed id, or a pair naming two orgs", async () => {
    for (const [courseId, assistantId] of [
      ["abc", "13"],
      ["0", "13"],
      ["7", "1.5"],
      ["acme:12", "acme:main:13"],
      ["acme:main:7", "beta:north:13"],
      ["acme:main:7", "13"],
    ])
      expect(await refused(undefined, bound(courseId, assistantId))).toBe(true)
    expect(await refused(undefined, bound("acme:main:7", "acme:main:13"))).toBe(false)
  })

  test("permits what the catalogue cannot judge, and anything unbound", async () => {
    expect(await refused(undefined, bound("7", "99"))).toBe(false)
    expect(await refused(undefined, undefined)).toBe(false)
    expect(await refused(bound("7", "12"), {})).toBe(false)
  })
})

describe("applySessionUpdate", () => {
  it.instance("rejects the whole PATCH if the first V1 message commits during the catalogue read", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const events = yield* EventV2Bridge.Service
      const chat = yield* sessions.create({ title: "Original", metadata: bound("7", "12") })
      const result = yield* applySessionUpdate(
        sessions,
        events,
        chat.id,
        {
          title: "Changed",
          metadata: bound("8", "20"),
          permission: [{ permission: "edit", pattern: "*", action: "allow" }],
        },
        () =>
          Effect.gen(function* () {
            yield* sessions.updateMessage({
              id: MessageID.ascending(),
              sessionID: chat.id,
              role: "user",
              agent: "build",
              model: { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test") },
              time: { created: Date.now() },
            })
            return false
          }),
      ).pipe(Effect.result)
      expect(Result.isFailure(result) && result.failure instanceof HttpApiError.BadRequest).toBe(true)
      expect(yield* sessions.hasMessages({ sessionID: chat.id })).toBe(true)
      const current = yield* sessions.get(chat.id)
      expect(current.title).toBe(chat.title)
      expect(current.metadata).toEqual(chat.metadata)
      expect(current.permission).toEqual(chat.permission)
    }),
  )

  it.instance("refuses a stale binding after a concurrent update and a durable V2 prompt admission", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const events = yield* EventV2Bridge.Service
      const { db } = yield* Database.Service
      const chat = yield* sessions.create({ metadata: bound("7", "12") })
      const latestMetadata = bound("8", "20")
      const result = yield* applySessionUpdate(sessions, events, chat.id, { metadata: bound("7", "12") }, () =>
        Effect.gen(function* () {
          yield* applySessionUpdate(sessions, events, chat.id, { metadata: latestMetadata }, () =>
            Effect.succeed(false),
          ).pipe(Effect.orDie)
          yield* SessionInput.admit(db, events, {
            id: SessionMessage.ID.create(),
            sessionID: chat.id,
            prompt: Prompt.make({ text: "First message" }),
            delivery: "steer",
          })
          return false
        }),
      ).pipe(Effect.result)
      expect(Result.isFailure(result) && result.failure instanceof HttpApiError.BadRequest).toBe(true)
      expect((yield* sessions.get(chat.id)).metadata).toEqual(latestMetadata)
    }),
  )
})

describe("preserveBinding", () => {
  /**
   * ⚠ `setMetadata` REPLACES THE WHOLE BAG, so a feature writing its own key would unbind every
   * session it touched. Re-attaching the existing binding is what lets the guard's own comment —
   * "metadata is a shared bag" — actually be true.
   */
  test("an unrelated write keeps the binding it never mentioned", () => {
    expect(preserveBinding(bound("7", "12"), { somethingElse: 1 })).toEqual({
      somethingElse: 1,
      jolli: bound("7", "12").jolli,
    })
  })

  test("a write that carries a binding is left alone, so the guard can judge it", () => {
    expect(preserveBinding(bound("7", "12"), bound("8", "20"))).toEqual(bound("8", "20"))
  })

  /**
   * ⚠ THE OPENER IS SEPARATE FROM `jolli` BECAUSE A VISIBILITY TOGGLE REWRITES THAT WHOLE OBJECT, and
   * it must survive that write — and every other one that does not mention it.
   */
  test("the opener survives a write that rewrites the binding or never mentions it", () => {
    const opener = { sessionID: "ses_1", text: "Hi." }
    const before = { ...bound("7", "12"), jolliOpener: opener }
    expect(preserveBinding(before, bound("7", "12", { staff: true, everyone: false }))).toEqual({
      ...bound("7", "12", { staff: true, everyone: false }),
      jolliOpener: opener,
    })
    expect(preserveBinding(before, { other: 1 })).toEqual({ other: 1, ...before })
  })

  // Only the start route writes it, from the gateway's answer; a client cannot put words on screen.
  test("a write cannot replace, remove or invent the opener", () => {
    const opener = { sessionID: "ses_1", text: "Hi." }
    const before = { ...bound("7", "12"), jolliOpener: opener }
    expect(
      preserveBinding(before, { ...bound("7", "12"), jolliOpener: { sessionID: "ses_1", text: "Forged." } }),
    ).toEqual(before)
    expect(preserveBinding(before, { ...bound("7", "12"), jolliOpener: undefined })).toEqual(before)
    expect(preserveBinding(bound("7", "12"), { ...bound("7", "12"), jolliOpener: opener })).toEqual(bound("7", "12"))
  })

  // A task's record is the start route's too: one a client could write would offer the hand-in tools.
  test("a write cannot replace, remove or invent a task's record", () => {
    const task = { sessionID: "ses_1", assignmentId: "40", partId: "41", startHead: "9f0c1aa" }
    const before = { ...bound("7", "12"), jolliTask: task }
    expect(preserveBinding(before, { ...bound("7", "12"), jolliTask: { ...task, partId: "42" } })).toEqual(before)
    expect(preserveBinding(before, { other: 1 })).toEqual({ other: 1, ...before })
    expect(preserveBinding(bound("7", "12"), { ...bound("7", "12"), jolliTask: task })).toEqual(bound("7", "12"))
  })

  // Where an undo cut the conversation is recorded locally; dropped, the gateway would keep the undone rows.
  test("a write cannot replace, remove or invent where an undo cut the conversation", () => {
    const undo = { sessionID: "ses_1", from: "msg_2", after: "msg_1" }
    const before = { ...bound("7", "12"), jolliRevertedFrom: undo }
    expect(preserveBinding(before, bound("7", "12", { staff: true, everyone: false }))).toEqual({
      ...bound("7", "12", { staff: true, everyone: false }),
      jolliRevertedFrom: undo,
    })
    expect(preserveBinding(before, { ...bound("7", "12"), jolliRevertedFrom: { ...undo, from: "msg_1" } })).toEqual(
      before,
    )
    expect(preserveBinding(bound("7", "12"), { ...bound("7", "12"), jolliRevertedFrom: undo })).toEqual(
      bound("7", "12"),
    )
  })

  test("an unbound session gains nothing", () => {
    expect(preserveBinding(undefined, { a: 1 })).toEqual({ a: 1 })
    expect(preserveBinding({}, { a: 1 })).toEqual({ a: 1 })
  })
})
