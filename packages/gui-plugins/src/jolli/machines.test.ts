import { expect, test } from "bun:test"
import { courseGate, sendBlock, type SendFacts } from "./gate"
import {
  createSignInState,
  SIGN_IN_WAIT_MS,
  transitionSignIn,
  type SignInEffect,
  type SignInEvent,
  type SignInState,
} from "./sign-in-machine"
import { foldScope, type Picked, type ScopeState } from "./scope"
import { createStartState, transitionStart, type StartState } from "./start-machine"

const ready: SendFacts = {
  target: "draft",
  sessions: true,
  shell: false,
  jolliModel: true,
  bound: false,
  trusted: true,
  starting: false,
  opensConversation: false,
  newWorktree: false,
  signedIn: true,
  loaded: true,
  status: "ok",
  courses: 2,
  startable: 2,
  noOpenAssistants: false,
}

test("a draft's send waits for what it still lacks, in the gate's order", () => {
  expect(sendBlock({ ...ready, signedIn: false, loaded: false })).toBe("gate.signedOut")
  expect(sendBlock({ ...ready, trusted: false })).toBe("block.untrusted")
  expect(sendBlock({ ...ready, loaded: false })).toBe("gate.loading")
  expect(sendBlock({ ...ready, status: "disabled" })).toBe("gate.disabled")
  expect(sendBlock({ ...ready, status: "unreachable" })).toBe("gate.unreachable")
  expect(sendBlock({ ...ready, courses: 0, startable: 0 })).toBe("gate.noCourses")
  expect(sendBlock({ ...ready, startable: 0, noOpenAssistants: true })).toBe("gate.noOpenAssistants")
  expect(sendBlock(ready)).toBe("gate.chooseCourse")
  expect(sendBlock({ ...ready, bound: true })).toBeUndefined()
  expect(sendBlock({ ...ready, bound: true, opensConversation: true })).toBe("block.useStart")
  // Start opens the chat in a folder that exists; a new worktree is made only by a send.
  expect(sendBlock({ ...ready, bound: true, opensConversation: true, newWorktree: true })).toBe(
    "block.startNeedsFolder",
  )
  expect(sendBlock({ ...ready, bound: true, starting: true })).toBe("block.starting")
})

test("where course chats are on, every chat is a course chat on the course's model", () => {
  // A draft's course decides first; a model outside it is refused by the course's grant.
  expect(sendBlock({ ...ready, jolliModel: false })).toBe("gate.chooseCourse")
  expect(sendBlock({ ...ready, jolliModel: false, bound: true })).toBe("block.courseModel")
  // A session with no course cannot send, as in v1.
  expect(sendBlock({ ...ready, target: "session", signedIn: false })).toBe("block.noCourse")
  expect(sendBlock({ ...ready, target: "session" })).toBe("block.noCourse")
})

test("course sessions off and shell sends are never held", () => {
  expect(sendBlock({ ...ready, sessions: false, signedIn: false })).toBeUndefined()
  expect(sendBlock({ ...ready, sessions: false, target: "session" })).toBeUndefined()
  expect(sendBlock({ ...ready, shell: true, signedIn: false })).toBeUndefined()
  expect(sendBlock({ ...ready, target: "session", bound: true, signedIn: false })).toBe("gate.signedOut")
  expect(sendBlock({ ...ready, target: "session", bound: true, trusted: false })).toBe("block.untrusted")
  expect(courseGate({ ...ready })).toBeUndefined()
})

const run = (events: SignInEvent[], start: SignInState = createSignInState()) => {
  const effects: SignInEffect[] = []

  const state = events.reduce((current, event) => {
    const next = transitionSignIn(current, event)

    effects.push(...next.effects)

    return next.state
  }, start)

  return { state, effects }
}

test("a sign-in with an older account moves it in only after the person confirms", () => {
  const declined = run([
    { type: "start" },
    { type: "preflight.confirm", attempt: 1, challenge: "c1", backupPath: "/backup.db", message: "Stop old clients" },
    { type: "confirm.answered", attempt: 1, accepted: false },
  ])

  expect(declined.state).toEqual({ type: "idle", attempt: 1 })
  expect(declined.effects.map((effect) => effect.type)).toEqual(["preflight", "confirm"])

  const accepted = run([
    { type: "start" },
    { type: "preflight.confirm", attempt: 1, challenge: "c1", backupPath: "/backup.db", message: undefined },
    { type: "confirm.answered", attempt: 1, accepted: true },
    { type: "preflight.ready", attempt: 1 },
    { type: "connect.started", attempt: 1, attemptID: "a1", url: "https://jolli.ai/auth", paste: false },
    { type: "poll.pending", attempt: 1 },
    { type: "poll.complete", attempt: 1 },
  ])

  expect(accepted.effects).toEqual([
    { type: "preflight", attempt: 1, confirmation: undefined },
    { type: "confirm", attempt: 1, backupPath: "/backup.db", message: undefined },
    { type: "preflight", attempt: 1, confirmation: "c1" },
    { type: "connect", attempt: 1 },
    { type: "open", url: "https://jolli.ai/auth" },
    { type: "poll", attempt: 1, attemptID: "a1" },
    { type: "deadline", attempt: 1, ms: SIGN_IN_WAIT_MS },
    { type: "poll", attempt: 1, attemptID: "a1" },
    { type: "signed-in" },
  ])
  expect(accepted.state.type).toBe("idle")
})

test("an older account that changed after the confirmation fails the sign-in instead of moving it", () => {
  const changed = run([
    { type: "start" },
    { type: "preflight.confirm", attempt: 1, challenge: "c1", backupPath: undefined, message: undefined },
    { type: "confirm.answered", attempt: 1, accepted: true },
    { type: "preflight.confirm", attempt: 1, challenge: "c2", backupPath: undefined, message: undefined },
  ])

  expect(changed.state.type).toBe("idle")
  expect(changed.effects.at(-1)).toEqual({ type: "failed", message: undefined, reason: "legacy" })
})

test("a pasted code completes the attempt; no code withdraws it; late results of an ended attempt are ignored", () => {
  const pasted = run([
    { type: "start" },
    { type: "preflight.ready", attempt: 1 },
    { type: "connect.started", attempt: 1, attemptID: "a1", url: "https://x", paste: true },
    { type: "code.entered", attempt: 1, code: " 123 " },
  ])

  expect(pasted.effects).toContainEqual({ type: "complete", attempt: 1, attemptID: "a1", code: "123" })

  const withdrawn = run([
    { type: "start" },
    { type: "preflight.ready", attempt: 1 },
    { type: "connect.started", attempt: 1, attemptID: "a1", url: "https://x", paste: true },
    { type: "code.entered", attempt: 1, code: undefined },
    { type: "poll.complete", attempt: 1 },
  ])

  expect(withdrawn.effects.at(-1)).toEqual({ type: "cancel", attemptID: "a1" })
  expect(withdrawn.state).toEqual({ type: "idle", attempt: 1 })
})

test("a late connect response withdraws its abandoned attempt", () => {
  const connecting = run([{ type: "start" }, { type: "preflight.ready", attempt: 1 }]).state
  const cancelled = transitionSignIn(connecting, { type: "cancelled" }).state

  const restarted = run(
    [
      { type: "start" },
      { type: "preflight.ready", attempt: 2 },
      { type: "connect.started", attempt: 2, attemptID: "new", url: "https://x", paste: false },
    ],
    cancelled,
  ).state

  const disposed = transitionSignIn(connecting, { type: "disposed" }).state

  for (const state of [cancelled, restarted, disposed]) {
    const late = transitionSignIn(state, {
      type: "connect.started",
      attempt: 1,
      attemptID: "old",
      url: "https://x",
      paste: false,
    })

    expect(late.state).toBe(state)
    expect(late.effects).toEqual([{ type: "cancel", attemptID: "old" }])
  }
})

test("a browser step that never finishes ends at its deadline, and signing in again starts over", () => {
  const waiting = [
    { type: "start" },
    { type: "preflight.ready", attempt: 1 },
    { type: "connect.started", attempt: 1, attemptID: "a1", url: "https://x", paste: false },
  ] as const

  expect(run([...waiting]).effects).toContainEqual({ type: "deadline", attempt: 1, ms: SIGN_IN_WAIT_MS })

  const expired = run([...waiting, { type: "timed-out", attempt: 1 }])

  expect(expired.state).toEqual({ type: "idle", attempt: 1 })
  expect(expired.effects.slice(-2)).toEqual([
    { type: "cancel", attemptID: "a1" },
    { type: "failed", message: undefined, reason: "timeout" },
  ])

  const restarted = run([...waiting, { type: "start" }])

  expect(restarted.effects.slice(-2)).toEqual([
    { type: "cancel", attemptID: "a1" },
    { type: "preflight", attempt: 2, confirmation: undefined },
  ])

  // The first attempt's deadline lands after the restart and changes nothing.
  const late = run([...waiting, { type: "start" }, { type: "timed-out", attempt: 1 }])

  expect(late.state).toEqual({ type: "preflight", attempt: 2, confirmed: false })
  expect(late.effects).toEqual(restarted.effects)
})

test("cancelling the wait withdraws the attempt, and its late answer signs nobody in", () => {
  const waiting = [
    { type: "start" },
    { type: "preflight.ready", attempt: 1 },
    { type: "connect.started", attempt: 1, attemptID: "a1", url: "https://x", paste: false },
  ] as const

  const cancelled = run([...waiting, { type: "cancelled" }])

  expect(cancelled.state).toEqual({ type: "idle", attempt: 1 })
  expect(cancelled.effects.at(-1)).toEqual({ type: "cancel", attemptID: "a1" })
  expect(run([...waiting, { type: "cancelled" }, { type: "poll.complete", attempt: 1 }]).effects).toEqual(
    cancelled.effects,
  )
  // Before the server holds an attempt there is nothing to withdraw; with no sign-in under way, nothing changes.
  expect(run([{ type: "start" }, { type: "cancelled" }]).effects.slice(1)).toEqual([])
  expect(run([{ type: "cancelled" }]).state).toEqual(createSignInState())
})

const step = (state: StartState, event: Parameters<typeof transitionStart>[1]) => transitionStart(state, event)

test("a Start retries under the same id until it is answered, and a new course drops it", () => {
  const first = step(createStartState(), { type: "start", key: "course-1", id: "ses_a" })
  const lost = step(first.state, { type: "failed", attempt: 1, failure: { kind: "unanswered" } })
  const again = step(lost.state, { type: "start", key: "course-1", id: "ses_b" })

  expect(again.effects).toEqual([{ type: "request", attempt: 2, id: "ses_a" }])

  const other = step(lost.state, { type: "start", key: "course-2", id: "ses_c" })

  expect(other.effects).toEqual([{ type: "request", attempt: 2, id: "ses_c" }])

  const refused = step(again.state, {
    type: "failed",
    attempt: 2,
    failure: { kind: "refused", code: "assistant_closed" },
  })

  expect(refused.state.retry).toBeUndefined()
  expect(refused.effects.map((effect) => effect.type)).toEqual(["refresh", "notify"])

  // A second press while starting does not send another request.
  expect(step(first.state, { type: "start", key: "course-1", id: "ses_z" }).effects).toEqual([])
})

test("the course filter follows a session of another course only while it is on", () => {
  const none: ScopeState = { picked: undefined, routed: undefined, selected: undefined }
  const pickA: Picked = { account: "a", courseId: "A" }

  const fold = (steps: [Picked | undefined, string | undefined][]) =>
    steps.reduce((state, [pick, course]) => foldScope(state, pick, course), none).selected

  // Off: opening a course session turns nothing on.
  expect(fold([[undefined, "B"]])).toBeUndefined()
  // On: opening a session of another course moves it there; one with no course, or Home, leaves it.
  expect(
    fold([
      [pickA, "A"],
      [pickA, "B"],
    ]),
  ).toBe("B")
  expect(
    fold([
      [pickA, "A"],
      [pickA, "B"],
      [pickA, undefined],
    ]),
  ).toBe("B")
  // A pick made while a session of another course is routed wins over that session.
  expect(
    fold([
      [undefined, "B"],
      [pickA, "B"],
    ]),
  ).toBe("A")
  // Clearing turns it off, and it stays off.
  expect(
    fold([
      [pickA, "A"],
      [undefined, "A"],
      [undefined, "B"],
    ]),
  ).toBeUndefined()
})
