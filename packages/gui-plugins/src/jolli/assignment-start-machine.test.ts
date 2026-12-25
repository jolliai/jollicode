import { expect, test } from "bun:test"
import { Session } from "@opencode/schema/session"
import { transitionAssignmentStart, type AssignmentStartState } from "./assignment-start-machine"
import { createAssignmentStarts } from "./assignment-starts"

test("claims a start once and keeps its id across an unanswered retry", () => {
  const id = Session.ID.create()
  const first = transitionAssignmentStart({ type: "idle", attempt: 0 }, { type: "start", id })

  expect(first).toEqual({ type: "starting", attempt: 1, id })
  expect(transitionAssignmentStart(first, { type: "start", id: Session.ID.create() })).toBe(first)
  const failed = transitionAssignmentStart(first, { type: "failed", attempt: 1 })
  const retried = transitionAssignmentStart(failed, { type: "start", id: Session.ID.create() })

  expect(retried).toEqual({ type: "starting", attempt: 2, id })
  expect(transitionAssignmentStart(retried, { type: "failed", attempt: 1 })).toBe(retried)
  expect(transitionAssignmentStart(retried, { type: "started", attempt: 1, id })).toBe(retried)
})

test("a completed but unlisted start is revalidated with Core using the same id", () => {
  const id = Session.ID.create()
  const state: AssignmentStartState = { type: "starting", attempt: 1, id }
  const completed = transitionAssignmentStart(state, { type: "started", attempt: 1, id })

  expect(completed).toEqual({ type: "started", attempt: 1, id })
  expect(transitionAssignmentStart(completed, { type: "start", id: Session.ID.create() })).toEqual({
    type: "starting",
    attempt: 2,
    id,
  })
  expect(transitionAssignmentStart(completed, { type: "failed", attempt: 1 })).toBe(completed)
})

test("observing the successful session retires the result cache while retaining the retry id", () => {
  const id = Session.ID.create()
  const completed: AssignmentStartState = { type: "started", attempt: 1, id }
  expect(transitionAssignmentStart(completed, { type: "observed", id: Session.ID.create() })).toBe(completed)
  const observed = transitionAssignmentStart(completed, { type: "observed", id })
  expect(observed).toEqual({ type: "idle", attempt: 1, id })
  expect(transitionAssignmentStart(observed, { type: "start", id: Session.ID.create() })).toEqual({
    type: "starting",
    attempt: 2,
    id,
  })
})

test("a list observation arriving before the start reply is retained without admitting a duplicate start", () => {
  const id = Session.ID.create()
  const starting: AssignmentStartState = { type: "starting", attempt: 1, id }
  const observed = transitionAssignmentStart(starting, { type: "observed", id })
  expect(observed).toEqual({ ...starting, observed: true })
  expect(transitionAssignmentStart(observed, { type: "start", id: Session.ID.create() })).toBe(observed)
  expect(transitionAssignmentStart(observed, { type: "started", attempt: 1, id })).toEqual({
    type: "idle",
    attempt: 1,
    id,
  })
})

test("a session begun beside the task's own never comes back for the next one, and one that failed is tried again", async () => {
  const starts = createAssignmentStarts(new AbortController().signal)
  const asked: Session.ID[] = []

  const begin = (fail = false) =>
    starts.start("task beside chat A", true, (id) => {
      asked.push(id)

      return fail ? Promise.reject(new Error("no answer")) : Promise.resolve(id)
    })

  // Unanswered, then answered: one session, asked for twice.
  await expect(begin(true)).rejects.toThrow("no answer")
  await begin()
  expect(asked[1]).toBe(asked[0]!)

  // The student goes back to chat A, which is the task's newest again, and asks for another chat.
  await begin()
  expect(asked[2]).not.toBe(asked[1]!)
})
