import type { HandedInProject } from "@opencode/jolli/gateway-wire"
import { describe, expect, test } from "bun:test"
import { ASKING_LEFT_OUT, projectAssignment, type turnInHandIn } from "@opencode/jolli/assignment"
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
  const gateway = {
    current: assignment("2026-10-21T10:00:00Z"),
    sent: 0,
    // The chats each send named, by task.
    handIns: new Array<ReturnType<typeof turnInHandIn>>(),
  }

  const makeWith = (options: Partial<Parameters<typeof JolliCourseAssignmentTurnIn.make>[0]>) =>
    JolliCourseAssignmentTurnIn.make({
      enabled: Effect.succeed(true),
      read: () => Effect.succeed(read(gateway.current)),
      isCurrent: () => Effect.succeed(true),
      send: (_selection, _read, handIn) =>
        Effect.sync(() => {
          gateway.sent += 1
          gateway.handIns.push(handIn)
          gateway.current = assignment("2026-10-21T10:00:00Z", "2026-10-22T12:30:00Z")

          return gateway.current
        }),
      ...options,
    })

  return { gateway, make: makeWith({}), makeWith }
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

test("asked again after a declined approval, the assistant's turn-in has its whole ten minutes", async () => {
  const setup = fixture()

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const turnIn = yield* setup.make
      const asked = () => turnIn.status(selection, { ...read(setup.gateway.current), askedFrom: "ses_asking" })
      // The student declines this one: the permission is refused, and nothing answers the confirmation.
      yield* asked()
      yield* TestClock.adjust("9 minutes")
      const again = confirmationOf(yield* asked())
      yield* TestClock.adjust("5 minutes")

      return yield* turnIn.reply({ ...selection, confirmationID: again, decision: "confirm" })
    }).pipe(Effect.provide(TestClock.layer())),
  )

  expect(result).toMatchObject({ status: "submitted" })
  expect(setup.gateway.sent).toBe(1)
})

test("a confirmation given too late, or for a changed assignment, says what the tool words it as and sends nothing", async () => {
  const setup = fixture()
  const words = { reopen: "Ask to turn it in again.", check: "Ask again to see." }

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const turnIn = yield* setup.makeWith({ words })
      const asked = () => Effect.map(turnIn.status(selection, read(setup.gateway.current)), confirmationOf)
      const late = yield* asked()
      yield* TestClock.adjust("11 minutes")
      const expired = yield* turnIn.reply({ ...selection, confirmationID: late, decision: "confirm" })
      const shown = yield* asked()
      setup.gateway.current = assignment("2026-10-22T09:00:00Z")
      const stale = yield* turnIn.reply({ ...selection, confirmationID: shown, decision: "confirm" })

      return { expired, stale }
    }).pipe(Effect.provide(TestClock.layer())),
  )

  expect(result).toEqual({
    expired: { status: "blocked", message: words.reopen },
    stale: { status: "blocked", message: words.reopen },
  })
  expect(setup.gateway.sent).toBe(0)
})

test("a turn-in whose answer and re-read are both lost says so, never that nothing was turned in", async () => {
  const setup = fixture()

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const turnIn = yield* setup.makeWith({
        read: () => Effect.sync(() => (setup.gateway.sent ? undefined : read(setup.gateway.current))),
        send: () =>
          Effect.sync(() => {
            setup.gateway.sent += 1
            return undefined
          }),
      })
      const shown = confirmationOf(yield* turnIn.status(selection, read(setup.gateway.current)))

      return yield* turnIn.reply({ ...selection, confirmationID: shown, decision: "confirm" })
    }),
  )

  expect(result).toEqual({
    status: "blocked",
    message: "Couldn't confirm whether the assignment was turned in. Open the assignment again to see where it stands.",
  })
  expect(setup.gateway.sent).toBe(1)
})

test("of two task sessions that ask at once, the one approved second is told the assignment is turned in", async () => {
  const setup = fixture()

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const turnIn = yield* setup.make
      const ask = (askedFrom: string) =>
        Effect.map(turnIn.status(selection, { ...read(setup.gateway.current), askedFrom }), confirmationOf)
      const first = yield* ask("ses_a")
      const second = yield* ask("ses_b")

      return yield* Effect.all(
        [first, second].map((confirmationID) => turnIn.reply({ ...selection, confirmationID, decision: "confirm" })),
        { concurrency: "unbounded" },
      )
    }),
  )

  const receipt = { status: "submitted" as const, turnedInAt: "2026-10-22T12:30:00Z" }
  expect(result).toEqual([receipt, receipt])
  expect(setup.gateway.sent).toBe(1)
})

// A task that takes several chats is submitted by the turn-in itself, with the chats as they were handed in.
function severalChats(
  chats: {
    attemptId: number
    throughSeq: number
    messageCount?: number
    newerMessages?: number
    title?: string
    project?: HandedInProject
  }[],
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

test("a turn-in the assistant is asked for in a handed-in chat says that message stays out, and still goes through", async () => {
  const setup = fixture()
  const value = severalChats([{ attemptId: 2, throughSeq: 20, newerMessages: 1 }])
  const part = value.parts[0]
  if (!part || !("assistantId" in part)) throw new Error("Expected an agent part")
  const attempts = [{ id: 2, conversationId: "ses_asking", countedAt: "2026-10-21T16:00:00Z" }]
  setup.gateway.current = { ...value, parts: [{ ...part, attempts }] }

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const turnIn = yield* setup.make
      const dialog = yield* turnIn.status(selection, read(setup.gateway.current))
      const asked = yield* turnIn.status(selection, { ...read(setup.gateway.current), askedFrom: "ses_asking" })
      // Read again to confirm it, without the session it was asked from.
      const answer = yield* turnIn.reply({
        ...selection,
        confirmationID: confirmationOf(asked),
        decision: "confirm",
      })

      return { dialog, asked, answer }
    }),
  )

  if (result.dialog.status !== "ready" || result.asked.status !== "ready") throw new Error("Expected it ready")
  expect(result.dialog.lines.join("\n")).toContain("1 newer message is left out")
  expect(result.asked.lines.join("\n")).not.toContain("newer")
  expect(result.asked.lines).toContain(ASKING_LEFT_OUT)
  expect(result.dialog.lines).not.toContain(ASKING_LEFT_OUT)
  expect(result.answer).toMatchObject({ status: "submitted" })
  expect(setup.gateway.handIns).toEqual([[{ partId: 42, chats: [{ attemptId: 2, throughSeq: 20 }] }]])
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

// Nothing handed in early: what the turn-in submits is where each chat ends now.
const everyChat = (chats: Parameters<typeof severalChats>[0]) => {
  const value = severalChats(chats)
  const part = value.parts[0]
  if (!part || !("assistantId" in part)) throw new Error("Expected an agent part")
  return {
    ...value,
    parts: [{ ...part, chatsHandedIn: "every", handedInChats: [], chatsToSubmit: part.handedInChats }],
  }
}

test("a task that takes every chat is submitted with each as the confirmation showed it, however it goes on", async () => {
  const run = (reply: "first" | "written") => {
    const setup = fixture()
    setup.gateway.current = everyChat([{ attemptId: 2, throughSeq: 20, messageCount: 4 }])
    return Effect.runPromise(
      Effect.gen(function* () {
        const turnIn = yield* setup.make
        const first = yield* turnIn.status(selection, read(setup.gateway.current))
        setup.gateway.current = everyChat([
          {
            attemptId: 2,
            throughSeq: 20,
            messageCount: 4,
            title: "Fix delete",
          },
        ])
        const renamed = yield* turnIn.status(selection, read(setup.gateway.current))
        // The chat goes on: the header's poll reads it while the first preview is open, and it moves again before the reply.
        setup.gateway.current = everyChat([{ attemptId: 2, throughSeq: 26, messageCount: 6 }])
        const written = yield* turnIn.status(selection, read(setup.gateway.current))
        setup.gateway.current = everyChat([{ attemptId: 2, throughSeq: 31, messageCount: 8 }])
        const answer = yield* turnIn.reply({
          ...selection,
          confirmationID: confirmationOf(reply === "first" ? first : written),
          decision: "confirm",
        })

        return { first, renamed, written, answer, handIns: setup.gateway.handIns }
      }),
    )
  }

  const first = await run("first")
  if (first.first.status !== "ready") throw new Error("Expected a turn-in ready to confirm")
  expect(first.first.lines).toContain(
    "Task 1 · CS 310 Lab Assistant · submitted with this turn-in. Every chat you started from this task goes in as it stands now: 1 chat",
  )
  expect(confirmationOf(first.renamed)).toBe(confirmationOf(first.first))
  expect(first.answer).toMatchObject({ status: "submitted" })
  expect(first.handIns).toEqual([[{ partId: 42, chats: [{ attemptId: 2, throughSeq: 20 }] }]])

  // The later reading is a confirmation of its own, for what it showed.
  const written = await run("written")
  expect(confirmationOf(written.written)).not.toBe(confirmationOf(written.first))
  expect(written.handIns).toEqual([[{ partId: 42, chats: [{ attemptId: 2, throughSeq: 26 }] }]])
})

test("a new commit changes the project summary and requires a fresh turn-in confirmation", async () => {
  const setup = fixture()
  const project = { remoteUrl: null, branch: "main", commits: [], pullRequests: [] }
  const chat = { attemptId: 2, throughSeq: 20, project }
  setup.gateway.current = everyChat([chat])
  const commit = {
    sha: "a".repeat(40),
    shortSha: "aaaaaaa",
    subject: "Fix delete",
    committedAt: "2026-10-22T09:00:00Z",
    pushed: true,
  }
  const answer = await Effect.runPromise(
    Effect.gen(function* () {
      const turnIn = yield* setup.make
      const shown = confirmationOf(yield* turnIn.status(selection, read(setup.gateway.current)))
      setup.gateway.current = everyChat([{ ...chat, project: { ...project, commits: [commit] } }])
      return yield* turnIn.reply({ ...selection, confirmationID: shown, decision: "confirm" })
    }),
  )
  expect(answer.status).toBe("blocked")
  expect(setup.gateway.sent).toBe(0)
})

test("another chat begun at a task that takes every chat asks the student to review the turn-in again", async () => {
  const setup = fixture()
  setup.gateway.current = everyChat([{ attemptId: 2, throughSeq: 20 }])

  const stale = await Effect.runPromise(
    Effect.gen(function* () {
      const turnIn = yield* setup.make
      const shown = confirmationOf(yield* turnIn.status(selection, read(setup.gateway.current)))
      setup.gateway.current = everyChat([
        { attemptId: 2, throughSeq: 20 },
        { attemptId: 3, throughSeq: 8 },
      ])
      return yield* turnIn.reply({ ...selection, confirmationID: shown, decision: "confirm" })
    }),
  )

  expect(stale).toMatchObject({ status: "blocked" })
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

describe("where a group is turned in once every member says it's ready", () => {
  const ANA = 1
  const AT = "2026-10-22T11:00:00Z"
  /** The assignment at Team 3, by who has said so; nothing is handed in unless `submitted`. */
  const team = (ready: number[], options: { submitted?: boolean; turnedInAt?: string } = {}): StudentAssignment => {
    const base = assignment("2026-10-21T10:00:00Z", options.turnedInAt ?? null)
    const members = [
      { id: ANA, name: "Ana" },
      { id: 2, name: "Ben" },
      { id: 3, name: "Chen" },
    ]
    return {
      ...base,
      parts: options.submitted ? base.parts : base.parts.map((part) => ({ ...part, submission: null })),
      group: {
        id: 3,
        name: "Team 3",
        members,
        checksTurnInMembers: true,
        ready: members.map((member) => ({ id: member.id, readyAt: ready.includes(member.id) ? AT : null })),
      },
    }
  }
  const readBy = (value: StudentAssignment, viewerId: number | undefined) => ({
    identity,
    assignment: value,
    projected: projectAssignment({ id: "7", code: "CS 310" }, value, new Map(), NOW, viewerId),
    viewerId,
  })
  /** The service at a gateway holding `current`, which answers a turn-in with `answered`. */
  const gatewayOf = (current: StudentAssignment, answered: StudentAssignment | undefined, viewerId?: number) => {
    const gateway = { current, handIns: new Array<ReturnType<typeof turnInHandIn>>() }
    const make = JolliCourseAssignmentTurnIn.make({
      enabled: Effect.succeed(true),
      read: () => Effect.sync(() => readBy(gateway.current, viewerId)),
      isCurrent: () => Effect.succeed(true),
      send: (_selection, _read, handIn) =>
        Effect.sync(() => {
          gateway.handIns.push(handIn)
          if (answered) gateway.current = answered
          return answered
        }),
    })
    return { gateway, make }
  }

  test("an earlier member says they're ready with work still to submit, and is told whom it waits for", async () => {
    const setup = gatewayOf(team([]), team([ANA]), ANA)

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const turnIn = yield* setup.make
        const shown = yield* turnIn.status(selection, readBy(setup.gateway.current, ANA))
        // Another member saying so changes nothing this one agreed to.
        setup.gateway.current = team([2])
        const polled = yield* turnIn.status(selection, readBy(setup.gateway.current, ANA))
        const answer = yield* turnIn.reply({
          ...selection,
          confirmationID: confirmationOf(shown),
          decision: "confirm",
        })
        const after = yield* turnIn.status(selection, readBy(setup.gateway.current, ANA))
        return { shown, polled, answer, after }
      }),
    )

    // What confirming does is read first: a long list has to be scrolled.
    expect(result.shown.status === "ready" && result.shown.lines[2]).toStartWith("This says you're ready.")
    expect(result.shown).toMatchObject({
      status: "ready",
      lines: expect.arrayContaining([
        "Task 1 · CS 310 Lab Assistant · not submitted",
        "This says you're ready. It's turned in for Team 3 once Ben and Chen say ready too.",
      ]),
    })
    expect(confirmationOf(result.polled)).toBe(confirmationOf(result.shown))
    const waiting = {
      status: "waiting" as const,
      message:
        "You're ready. Lab 4: Linked lists is turned in once Ben and Chen say ready too. You can take that back on the web until then.",
    }
    expect(result.answer).toEqual(waiting)
    expect(result.after).toEqual(waiting)
    expect(setup.gateway.handIns).toEqual([[]])
  })

  test("a member who only says they're ready keeps their confirmation while the group's work goes on", async () => {
    const working = (
      chats: Parameters<typeof everyChat>[0],
      options: { every?: boolean; submitted?: boolean; optional?: boolean } = {},
    ) => {
      const base = team([], options)
      const [part] = everyChat(chats).parts
      if (options.submitted || part?.kind !== "agent") return base
      return {
        ...base,
        parts: [
          {
            ...part,
            ...(options.every === false && { chatsHandedIn: "several" as const, chatsToSubmit: [] }),
            ...(options.optional && { optional: true }),
          },
        ],
      }
    }
    const run = (before: StudentAssignment, after: StudentAssignment) => {
      const setup = gatewayOf(before, { ...after, group: team([ANA]).group }, ANA)
      return Effect.runPromise(
        Effect.gen(function* () {
          const turnIn = yield* setup.make
          const shown = yield* turnIn.status(selection, readBy(before, ANA))
          setup.gateway.current = after
          const answer = yield* turnIn.reply({
            ...selection,
            confirmationID: confirmationOf(shown),
            decision: "confirm",
          })
          return { shown, answer: answer.status, handIns: setup.gateway.handIns }
        }),
      )
    }
    const one = working([{ attemptId: 2, throughSeq: 20 }])

    // A classmate begins a chat of their own, or submits the task: nothing this student agreed to.
    const begun = await run(
      one,
      working([
        { attemptId: 2, throughSeq: 20 },
        { attemptId: 3, throughSeq: 8 },
      ]),
    )
    expect(begun).toMatchObject({ answer: "waiting", handIns: [[]] })
    expect(begun.shown.status === "ready" && begun.shown.lines).toContain(
      "When it's turned in, every chat you started from Task 1 goes in too, handed in or not.",
    )
    expect(await run(team([]), team([], { submitted: true }))).toMatchObject({ answer: "waiting" })
    // Taking every chat, which the task didn't when the student read it, would take chats they were not told of.
    expect(await run(working([{ attemptId: 2, throughSeq: 20 }], { every: false }), one)).toMatchObject({
      answer: "blocked",
      handIns: [],
    })
    // So would one that was optional, or submitted, as they read it: neither was named.
    const optional = await run(working([{ attemptId: 2, throughSeq: 20 }], { optional: true }), one)
    expect(optional).toMatchObject({ answer: "blocked", handIns: [] })
    expect(optional.shown.status === "ready" && optional.shown.lines.join("\n")).not.toContain("every chat you started")
    // One made optional since takes less than they were told.
    expect(await run(one, working([{ attemptId: 2, throughSeq: 20 }], { optional: true }))).toMatchObject({
      answer: "waiting",
    })
  })

  test("the last member turns it in, and needs the required tasks in as any turn-in does", async () => {
    const setup = gatewayOf(
      team([2, 3], { submitted: true }),
      team([ANA, 2, 3], { submitted: true, turnedInAt: "2026-10-22T12:30:00Z" }),
      ANA,
    )

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const turnIn = yield* setup.make
        const missing = yield* turnIn.status(selection, readBy(team([2, 3]), ANA))
        const shown = yield* turnIn.status(selection, readBy(setup.gateway.current, ANA))
        const answer = yield* turnIn.reply({
          ...selection,
          confirmationID: confirmationOf(shown),
          decision: "confirm",
        })
        return { missing, shown, answer }
      }),
    )

    expect(result.missing).toMatchObject({ status: "blocked", message: expect.stringContaining("Still to hand in") })
    expect(result.shown.status === "ready" && result.shown.lines.slice(1, 3)).toEqual([
      "Ready: Ben, Chen · you're the last one",
      "This turns it in for Team 3 now.",
    ])
    expect(result.answer).toMatchObject({ status: "submitted", groupName: "Team 3" })
  })

  test("a member who became the last one since reviews it again: it would now turn the work in", async () => {
    const setup = gatewayOf(team([2], { submitted: true }), undefined, ANA)

    const answer = await Effect.runPromise(
      Effect.gen(function* () {
        const turnIn = yield* setup.make
        const shown = yield* turnIn.status(selection, readBy(setup.gateway.current, ANA))
        setup.gateway.current = team([2, 3], { submitted: true })
        return yield* turnIn.reply({ ...selection, confirmationID: confirmationOf(shown), decision: "confirm" })
      }),
    )

    expect(answer).toMatchObject({ status: "blocked" })
    expect(setup.gateway.handIns).toEqual([])
  })

  test("a member whose word can't be confirmed is told that, and one with work left that nothing was turned in", async () => {
    const setup = gatewayOf(team([]), undefined, ANA)

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const turnIn = yield* setup.make
        const ask = () => Effect.map(turnIn.status(selection, readBy(setup.gateway.current, ANA)), confirmationOf)
        const lost = yield* turnIn.reply({ ...selection, confirmationID: yield* ask(), decision: "confirm" })
        const shown = yield* ask()
        // Everyone else said so meanwhile, so this would turn in work that isn't submitted yet.
        setup.gateway.current = team([2, 3])
        const missing = yield* turnIn.reply({ ...selection, confirmationID: shown, decision: "confirm" })
        return { lost, missing }
      }),
    )

    expect(result.lost).toEqual({
      status: "blocked",
      message: "Couldn't confirm whether you were marked as ready. Open the assignment again to see where it stands.",
    })
    expect(result.missing).toMatchObject({
      status: "blocked",
      message: expect.stringMatching(/^Nothing was turned in\. .*Still to hand in/),
    })
    expect(setup.gateway.handIns).toEqual([[]])
  })

  test("a member who can't be told apart from the others is asked to try again", async () => {
    const setup = gatewayOf(team([2, 3], { submitted: true }), undefined)

    const status = await Effect.runPromise(
      Effect.gen(function* () {
        const turnIn = yield* setup.make
        return yield* turnIn.status(selection, readBy(setup.gateway.current, undefined))
      }),
    )

    expect(status).toMatchObject({
      status: "blocked",
      message: expect.stringContaining("Couldn't check who in your group is ready"),
    })
  })
})
