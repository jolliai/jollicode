import { expect, test } from "bun:test"
import { projectAssignment } from "@opencode/jolli/assignment"
import { Credential } from "@opencode/schema/credential"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import type { StudentAssignment } from "@opencode/core/plugin/jolli/api"
import { JolliCourseAssignmentTurnIn } from "@opencode/core/plugin/jolli/course-assignment-turn-in"
import type { AccountIdentity } from "@opencode/core/plugin/jolli/gateway-auth"

const identity: AccountIdentity = {
  cacheIdentity: "sign-in",
  generation: "generation",
  deployment: "https://auth.jolli.ai",
  subject: "student-a",
  connection: { type: "credential", id: Credential.ID.make("cred_test"), label: "Student", method: "oauth" },
  source: "stored",
}

const NOW = Date.parse("2026-10-22T12:00:00Z")

const selection = { courseId: "7", assignmentId: "40" }

// An assignment whose only task is handed in, so it can be turned in.
function assignment(submittedAt: string, turnedInAt: string | null = null): StudentAssignment {
  return {
    id: 40,
    courseId: 7,
    title: "Lab 4: Linked lists",
    description: "",
    opensAt: null,
    dueAt: "2026-10-24T23:59:00Z",
    stopAtDue: true,
    status: "published",
    progress: { state: "in_progress", partsSubmitted: 1, partsTotal: 1, turnedInAt },
    authorName: "Prof. Okafor",
    parts: [
      {
        id: 42,
        kind: "agent",
        assistantId: 13,
        assistantName: "CS 310 Lab Assistant",
        assistantBlurb: "Helps with the lab",
        assistantStatus: "live",
        turnIn: { transcript: true, summary: false, reflection: false },
        reflectionPrompt: null,
        workedIn: "jolli_code",
        attempts: [],
        submission: { attemptId: 1, submittedAt },
        owed: true,
      },
    ],
  }
}

const read = (value: StudentAssignment) => ({
  identity,
  assignment: value,
  projected: projectAssignment({ id: "7", code: "CS 310" }, value, new Map(), NOW),
})

// The turn-in service over a gateway whose assignment the test sets, counting what is sent.
function fixture() {
  const gateway = { current: assignment("2026-10-21T10:00:00Z"), sent: 0 }

  const make = JolliCourseAssignmentTurnIn.make({
    enabled: Effect.succeed(true),
    read: () => Effect.succeed(read(gateway.current)),
    isCurrent: () => Effect.succeed(true),
    send: () =>
      Effect.sync(() => {
        gateway.sent += 1
        gateway.current = assignment("2026-10-21T10:00:00Z", "2026-10-22T12:30:00Z")

        return gateway.current
      }),
  })

  return { gateway, make }
}

const confirmationOf = (status: { readonly status: string; readonly confirmationID?: string }) => {
  if (status.status !== "ready" || !status.confirmationID) throw new Error(`Not ready to turn in: ${status.status}`)

  return status.confirmationID
}

test("reading the same assignment again keeps the confirmation the dialog shows, and turning in still sends once", async () => {
  const setup = fixture()

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const turnIn = yield* setup.make
      const shown = confirmationOf(yield* turnIn.status(selection, read(setup.gateway.current)))
      // The task header's poll reads the same assignment while the dialog's preview is open.
      const polled = confirmationOf(yield* turnIn.status(selection, read(setup.gateway.current)))
      const answer = yield* turnIn.reply({ ...selection, confirmationID: shown, decision: "confirm" })

      return { shown, polled, answer }
    }),
  )

  expect(result.polled).toBe(result.shown)
  expect(result.answer).toMatchObject({ status: "submitted" })
  expect(setup.gateway.sent).toBe(1)
})

test("a changed assignment gets a new confirmation, and the old one is refused without sending", async () => {
  const setup = fixture()

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const turnIn = yield* setup.make
      const shown = confirmationOf(yield* turnIn.status(selection, read(setup.gateway.current)))
      // The task was handed in again meanwhile: what the student reviewed is no longer what would be sent.
      setup.gateway.current = assignment("2026-10-22T09:00:00Z")
      const changed = confirmationOf(yield* turnIn.status(selection, read(setup.gateway.current)))
      const stale = yield* turnIn.reply({ ...selection, confirmationID: shown, decision: "confirm" })

      return { shown, changed, stale }
    }),
  )

  expect(result.changed).not.toBe(result.shown)
  expect(result.stale).toMatchObject({ status: "blocked" })
  expect(setup.gateway.sent).toBe(0)
})

// The whole assignment's turn-in confirms its own snapshot, apart from any task's hand-in preview: who handed a task in
// for the group is part of it, and what a task's hand-in shared into the group chat is not.
test("a group's task handed in again by a classmate refuses the turn-in confirmed before it", async () => {
  const group = {
    id: 3,
    name: "Team 3",
    members: [
      { id: 1, name: "Ana" },
      { id: 2, name: "Ben" },
    ],
    checksTurnInMembers: true as const,
  }
  const handedInBy = (submittedBy: number, othersSession?: true): StudentAssignment => {
    const base = assignment("2026-10-21T10:00:00Z")
    return {
      ...base,
      group,
      parts: base.parts.map((part) =>
        "assistantId" in part
          ? {
              ...part,
              submission: {
                attemptId: 1,
                submittedAt: "2026-10-21T10:00:00Z",
                submittedBy,
                ...(othersSession ? { othersSession } : {}),
              },
            }
          : part,
      ),
    }
  }
  const setup = fixture()
  setup.gateway.current = handedInBy(1)

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const turnIn = yield* setup.make
      const shown = yield* turnIn.status(selection, read(setup.gateway.current))
      setup.gateway.current = handedInBy(2, true)
      const stale = yield* turnIn.reply({ ...selection, confirmationID: confirmationOf(shown), decision: "confirm" })

      return { shown, stale }
    }),
  )

  expect(result.shown).toMatchObject({ status: "ready", lines: expect.arrayContaining(["Group: Team 3"]) })
  expect(result.stale).toMatchObject({ status: "blocked" })
  expect(setup.gateway.sent).toBe(0)
})

test("polling keeps a preview's confirmation, but not past ten minutes from when it was first handed out", async () => {
  const setup = fixture()

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const turnIn = yield* setup.make
      const shown = confirmationOf(yield* turnIn.status(selection, read(setup.gateway.current)))

      // The task header polls every 30 seconds while the preview stays open for eleven minutes.
      yield* Effect.forEach(Array.from({ length: 22 }), () =>
        TestClock.adjust("30 seconds").pipe(Effect.andThen(turnIn.status(selection, read(setup.gateway.current)))),
      )
      const after = confirmationOf(yield* turnIn.status(selection, read(setup.gateway.current)))
      const stale = yield* turnIn.reply({ ...selection, confirmationID: shown, decision: "confirm" })

      return { shown, after, stale }
    }).pipe(Effect.provide(TestClock.layer())),
  )

  expect(result.after).not.toBe(result.shown)
  expect(result.stale).toMatchObject({ status: "blocked" })
  expect(setup.gateway.sent).toBe(0)
})

// A task that takes several chats is submitted by the turn-in itself, with the chats as they were handed in.
function severalChats(
  chats: { attemptId: number; throughSeq: number; newerMessages?: number; title?: string }[],
): StudentAssignment {
  const base = assignment("2026-10-21T10:00:00Z")
  const part = base.parts[0]
  if (!part || !("assistantId" in part)) throw new Error("Expected an agent part")
  return {
    ...base,
    progress: { ...base.progress, partsSubmitted: 0 },
    parts: [
      {
        ...part,
        submission: null,
        chatsHandedIn: "several",
        handedInChats: chats.map((chat) => ({
          handedInAt: "2026-10-21T16:10:00Z",
          title: "Fix insert",
          messageCount: 42,
          newerMessages: 0,
          ...chat,
        })),
      },
    ],
  }
}

test("a task that takes several chats is listed with its chats, and what is written since keeps the confirmation", async () => {
  const setup = fixture()
  setup.gateway.current = severalChats([{ attemptId: 2, throughSeq: 20 }])

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const turnIn = yield* setup.make
      const first = yield* turnIn.status(selection, read(setup.gateway.current))
      // The student writes on in the chat, which is renamed: nothing of what the turn-in submits has moved.
      setup.gateway.current = severalChats([{ attemptId: 2, throughSeq: 20, newerMessages: 6, title: "Fix delete" }])
      const written = yield* turnIn.status(selection, read(setup.gateway.current))

      return { first, written }
    }),
  )

  expect(result.first).toMatchObject({ status: "ready" })
  if (result.first.status !== "ready") throw new Error("Expected a turn-in ready to confirm")
  expect(result.first.lines).toContain(
    "Task 1 · CS 310 Lab Assistant · submitted with this turn-in, 1 chat as handed in:",
  )
  expect(confirmationOf(result.written)).toBe(confirmationOf(result.first))
  // The confirmation stands, and what it shows now is how much of the chat stays out.
  if (result.written.status !== "ready") throw new Error("Expected a turn-in ready to confirm")
  expect(result.written.lines).toContainEqual(
    expect.stringMatching(/^“Fix delete” · .+ · 6 newer messages are left out unless you hand it in again$/),
  )
})

test("another chat begun, not handed in, is shown as left out and keeps the confirmation", async () => {
  const setup = fixture()
  const value = severalChats([{ attemptId: 2, throughSeq: 20 }])
  const part = value.parts[0]
  if (!part || !("assistantId" in part)) throw new Error("Expected an agent part")
  setup.gateway.current = value

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const turnIn = yield* setup.make
      const first = yield* turnIn.status(selection, read(setup.gateway.current))
      const begun = { id: 7, conversationId: "ses_begun", countedAt: "2026-10-21T17:00:00Z" }
      setup.gateway.current = { ...value, parts: [{ ...part, attempts: [...part.attempts, begun] }] }
      const second = yield* turnIn.status(selection, read(setup.gateway.current))
      const answer = yield* turnIn.reply({ ...selection, confirmationID: confirmationOf(first), decision: "confirm" })

      return { first, second, answer }
    }),
  )

  expect(confirmationOf(result.second)).toBe(confirmationOf(result.first))
  if (result.first.status !== "ready" || result.second.status !== "ready")
    throw new Error("Expected a turn-in ready to confirm")
  const leftOut = "1 chat of yours isn't handed in, so it's left out"
  expect(result.first.lines).not.toContain(leftOut)
  expect(result.second.lines).toContain(leftOut)
  expect(setup.gateway.sent).toBe(1)
})

test("a chat handed in again, or one more handed in, asks the student to review the turn-in again", async () => {
  const setup = fixture()
  setup.gateway.current = severalChats([{ attemptId: 2, throughSeq: 20 }])

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const turnIn = yield* setup.make
      const shown = confirmationOf(yield* turnIn.status(selection, read(setup.gateway.current)))
      setup.gateway.current = severalChats([{ attemptId: 2, throughSeq: 31 }])
      const again = confirmationOf(yield* turnIn.status(selection, read(setup.gateway.current)))
      setup.gateway.current = severalChats([
        { attemptId: 2, throughSeq: 31 },
        { attemptId: 3, throughSeq: 8 },
      ])
      const more = confirmationOf(yield* turnIn.status(selection, read(setup.gateway.current)))
      const stale = yield* turnIn.reply({ ...selection, confirmationID: shown, decision: "confirm" })

      return { shown, again, more, stale }
    }),
  )

  expect(result.again).not.toBe(result.shown)
  expect(result.more).not.toBe(result.again)
  expect(result.stale).toMatchObject({ status: "blocked" })
  expect(setup.gateway.sent).toBe(0)
})

test("a task that takes several chats and asks for a reflection is submitted from its own session first", async () => {
  const setup = fixture()
  const value = severalChats([{ attemptId: 2, throughSeq: 20 }])
  const part = value.parts[0]
  if (!part || !("assistantId" in part)) throw new Error("Expected an agent part")
  setup.gateway.current = {
    ...value,
    parts: [{ ...part, turnIn: { transcript: true, summary: false, reflection: true } }],
  }

  const status = await Effect.runPromise(
    Effect.gen(function* () {
      const turnIn = yield* setup.make
      return yield* turnIn.status(selection, read(setup.gateway.current))
    }),
  )

  expect(status).toMatchObject({ status: "blocked" })
  if (status.status !== "blocked") throw new Error("Expected a blocked turn-in")
  expect(status.message).toContain("Submit these from their own sessions first, since each asks for your reflection")
})
