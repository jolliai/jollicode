import { describe, expect, test } from "bun:test"
import type { Jolli } from "@opencode/schema/jolli"
import {
  isParticipation,
  firstHandInAction,
  needsFirstHandIn,
  needsReflectionFirst,
  submitsWithTurnIn,
  openOptionalTasks,
  sharedAs,
  participationSubmitted,
  participationWorkBlocked,
  taskActionsOf,
  taskStandingOf,
} from "../src/assignment-actions.js"

const task: Jolli.AssignmentTask = {
  partId: "30",
  title: "Task 1",
  name: "Practice",
  assistantId: "7",
  assistantBlurb: null,
  place: "jolli_code",
  handedInAt: null,
  handedInSessionID: null,
  owed: true,
  local: { sessionID: "practice", directory: "/project" },
  elsewhere: false,
}
const assignment: Jolli.Assignment = {
  id: "3",
  courseId: "42",
  courseCode: "CS",
  title: "Practice",
  description: "",
  dueAt: null,
  stopAtDue: false,
  authorName: null,
  tasksHandedIn: 0,
  tasksTotal: 1,
  turnedIn: false,
  readyToTurnIn: false,
  tasks: [task],
}

describe("taskActionsOf", () => {
  test("blocks new ordered starts and restarts while preserving an accepted local session", () => {
    const waiting = { ...task, orderWait: { taskId: 29, taskName: "Review materials" } }
    expect(taskActionsOf(assignment, { ...waiting, local: null }).canStart).toBe(false)
    expect(taskActionsOf(assignment, { ...waiting, requiresExplicitSubmit: false })).toMatchObject({
      canContinue: true,
      canRestart: false,
    })
    expect(taskStandingOf({ ...waiting, local: null, place: "web" }).kind).toBe("waiting")
    expect(taskStandingOf({ ...waiting, owed: false }).kind).toBe("not-owed")
    expect(taskStandingOf({ ...waiting, handedInAt: "2026-10-26T01:00:00Z" }).kind).toBe("handed-in")
    expect(firstHandInAction({ ...assignment, tasks: [{ ...waiting, local: null, optional: true }] })).toBeUndefined()
  })

  test("lets a waiting task with its own session read and count as continuable", () => {
    const waiting = { ...task, optional: true, orderWait: { taskId: 29, taskName: "Review materials" } }
    expect(taskActionsOf(assignment, waiting).canContinue).toBe(true)
    expect(taskStandingOf(waiting).kind).toBe("in-progress")
    expect(firstHandInAction({ ...assignment, tasks: [waiting] })).toBe("hand-in")
  })

  test("keeps completed participation continuable and restartable, without calling it a handed-in session", () => {
    const done = {
      ...task,
      requiresExplicitSubmit: false,
      completionKind: "participation" as const,
      handedInAt: "2026-10-26T01:00:00Z",
      workBlocked: false,
    }
    expect(taskActionsOf(assignment, done)).toEqual({
      canStart: false,
      canContinue: true,
      canRestart: true,
      readOnly: false,
    })
    expect(participationSubmitted(done)).toBe(true)
    expect(participationWorkBlocked(assignment, done)).toBe(false)
  })
  test("opens completed work read-only after turn-in while allowing new owed tasks", () => {
    const turnedIn = { ...assignment, turnedIn: true }
    const done = { ...task, requiresExplicitSubmit: false, handedInAt: "2026-10-26T01:00:00Z", workBlocked: true }
    expect(participationWorkBlocked(turnedIn, done)).toBe(true)
    expect(taskActionsOf(turnedIn, done)).toMatchObject({
      canContinue: false,
      canRestart: false,
      readOnly: true,
    })
    expect(taskActionsOf(turnedIn, { ...task, requiresExplicitSubmit: false, workBlocked: false })).toMatchObject({
      canContinue: true,
      canRestart: true,
    })
    expect(
      taskActionsOf(turnedIn, { ...task, local: null, requiresExplicitSubmit: false, workBlocked: false }).canStart,
    ).toBe(true)
  })
  test("honors the server's lifecycle refusal and the legacy hand-in contract", () => {
    expect(taskActionsOf(assignment, { ...task, requiresExplicitSubmit: false, workBlocked: true })).toMatchObject({
      canContinue: false,
      canRestart: false,
    })
    expect(taskActionsOf(assignment, task)).toMatchObject({ canContinue: true, canRestart: false })
    expect(taskActionsOf(assignment, { ...task, handedInAt: "2026-10-26T01:00:00Z" })).toMatchObject({
      canContinue: false,
    })
    expect(taskActionsOf(assignment, { ...task, place: "web" }).canContinue).toBe(false)
    expect(taskActionsOf(assignment, { ...task, owed: false }).canContinue).toBe(false)
    expect(participationSubmitted(undefined)).toBe(false)
    expect(participationSubmitted(task)).toBe(false)
    expect(
      participationWorkBlocked(assignment, { ...task, workBlocked: true, handedInAt: "2026-10-26T01:00:00Z" }),
    ).toBe(false)
    expect(
      participationWorkBlocked(assignment, {
        ...task,
        completionKind: "participation",
        requiresExplicitSubmit: true,
        handedInAt: "2026-10-26T01:00:00Z",
      }),
    ).toBe(true)
  })

  test("keeps a hand-in labelled handed in after the teacher switches the task to participation", () => {
    const handedIn = {
      ...task,
      requiresExplicitSubmit: false,
      completionKind: "hand_in" as const,
      handedInAt: "2026-10-26T01:00:00Z",
    }
    expect(isParticipation(handedIn)).toBe(true)
    expect(participationSubmitted(handedIn)).toBe(false)
  })

  test("recognizes participation consistently when only its receipt declares the mode", () => {
    const done = { ...task, completionKind: "participation" as const, handedInAt: "2026-10-26T01:00:00Z" }
    expect(isParticipation(undefined)).toBe(false)
    expect(isParticipation(done)).toBe(true)
    expect(participationSubmitted(done)).toBe(true)
    expect(participationWorkBlocked(assignment, done)).toBe(true)
  })
})

describe("taskStandingOf", () => {
  const open = { ...task, local: null }
  test("says where a task stands", () => {
    expect(taskStandingOf(open).kind).toBe("not-started")
    expect(taskStandingOf(task).kind).toBe("in-progress")
    expect(taskStandingOf({ ...open, elsewhere: true }).kind).toBe("elsewhere")
    expect(taskStandingOf({ ...open, place: "web" }).kind).toBe("web")
    expect(taskStandingOf({ ...open, owed: false }).kind).toBe("not-owed")
    expect(taskStandingOf({ ...open, handedInAt: "2026-10-26T01:00:00Z" }).kind).toBe("handed-in")
    expect(taskStandingOf({ ...open, completionKind: "participation", handedInAt: "2026-10-26T01:00:00Z" }).kind).toBe(
      "submitted",
    )
  })
  test("marks an optional task only while it is owed", () => {
    expect(taskStandingOf(open).optional).toBe(false)
    expect(taskStandingOf({ ...open, optional: true })).toEqual({ kind: "not-started", optional: true })
    expect(taskStandingOf({ ...open, optional: true, owed: false })).toEqual({ kind: "not-owed", optional: false })
  })
})

describe("openOptionalTasks", () => {
  test("lists the optional tasks owed and not handed in", () => {
    const skipped = { ...task, partId: "31", optional: true }
    const handed = { ...task, partId: "32", optional: true, handedInAt: "2026-10-26T01:00:00Z" }
    const removed = { ...task, partId: "33", optional: true, owed: false }
    expect(openOptionalTasks({ tasks: [task, skipped, handed, removed] }).map((item) => item.partId)).toEqual(["31"])
  })
})

describe("needsFirstHandIn", () => {
  test("explains the first-receipt rule only for owed optional tasks with none handed in", () => {
    const optional = { ...task, optional: true }
    expect(needsFirstHandIn({ tasks: [optional] })).toBe(true)
    expect(needsFirstHandIn({ tasks: [optional, { ...task, owed: false }] })).toBe(true)
    expect(needsFirstHandIn({ tasks: [optional, task] })).toBe(false)
    expect(needsFirstHandIn({ tasks: [{ ...optional, handedInAt: "2026-10-26T01:00:00Z" }] })).toBe(false)
    expect(needsFirstHandIn({ tasks: [{ ...optional, owed: false }] })).toBe(false)
    expect(needsFirstHandIn({ tasks: [] })).toBe(false)
  })
})

describe("firstHandInAction", () => {
  test("offers only an available way to earn the first optional receipt", () => {
    const optional = { ...task, optional: true }
    const participation = { ...optional, requiresExplicitSubmit: false }
    expect(firstHandInAction({ ...assignment, tasks: [optional] })).toBe("hand-in")
    expect(firstHandInAction({ ...assignment, tasks: [participation] })).toBe("participate")
    expect(firstHandInAction({ ...assignment, tasks: [participation, optional] })).toBe("hand-in")
    expect(firstHandInAction({ ...assignment, tasks: [participation, { ...optional, workBlocked: true }] })).toBe(
      "participate",
    )
    expect(firstHandInAction({ ...assignment, tasks: [{ ...optional, workBlocked: true }] })).toBeUndefined()
    expect(firstHandInAction({ ...assignment, turnedIn: true, tasks: [optional] })).toBeUndefined()
    expect(firstHandInAction({ ...assignment, tasks: [optional, task] })).toBeUndefined()
    expect(
      firstHandInAction({ ...assignment, tasks: [{ ...participation, handedInAt: "2026-10-26T01:00:00Z" }] }),
    ).toBeUndefined()
  })
})

describe("sharedAs", () => {
  const card = (sessionID: string, frozenAt?: string) => ({
    sessionID,
    ...(frozenAt === undefined ? { state: "live" as const } : { state: "frozen" as const, frozenAt }),
  })

  test("a session is live while any of its cards is, and otherwise frozen as of the latest", () => {
    const early = card("ses_a", "2026-10-21T10:00:00Z")
    const late = card("ses_a", "2026-10-22T10:00:00Z")

    expect(sharedAs("ses_a", [late, early])).toEqual({ live: false, frozenAt: "2026-10-22T10:00:00Z" })
    expect(sharedAs("ses_a", [late, card("ses_a"), early])).toEqual({ live: true })
    expect(sharedAs("ses_a", [card("ses_b")])).toBeUndefined()
    expect(sharedAs("ses_a", undefined)).toBeUndefined()
  })
})

describe("a task that takes several chats", () => {
  const several: Jolli.AssignmentTask = { ...task, chatsHandedIn: "several", handedInChats: [] }
  const handedIn = {
    sessionID: "practice",
    attemptId: 2,
    throughSeq: 20,
    handedInAt: "2026-10-21T16:10:00Z",
    title: null,
    messageCount: 4,
    newerMessages: 0,
  }

  test("takes another session beside the one here, until it is submitted", () => {
    expect(taskActionsOf(assignment, several)).toMatchObject({ canContinue: true, canRestart: true, readOnly: false })
    // A task that takes one chat is continued, never started again beside its session.
    expect(taskActionsOf(assignment, task).canRestart).toBe(false)
    expect(taskActionsOf(assignment, { ...several, handedInAt: "2026-10-26T01:00:00Z" })).toMatchObject({
      canContinue: false,
      canRestart: false,
      readOnly: true,
    })
    expect(taskActionsOf(assignment, { ...several, orderWait: { taskId: 1, taskName: "Draft" } }).canRestart).toBe(
      false,
    )
  })

  test("is submitted by a turn-in only when required, not submitted and holding a chat", () => {
    const withChat = { ...several, handedInChats: [handedIn] }

    expect(submitsWithTurnIn(withChat)).toBe(true)
    expect(submitsWithTurnIn(several)).toBe(false)
    expect(submitsWithTurnIn({ ...withChat, optional: true })).toBe(false)
    expect(submitsWithTurnIn({ ...withChat, owed: false })).toBe(false)
    expect(submitsWithTurnIn({ ...withChat, handedInAt: "2026-10-26T01:00:00Z" })).toBe(false)
    expect(submitsWithTurnIn({ ...task, handedInChats: [handedIn] })).toBe(false)
    expect(needsReflectionFirst(withChat)).toBe(false)
    expect(needsReflectionFirst({ ...withChat, submitNeedsReflection: true })).toBe(true)
    expect(needsReflectionFirst({ ...several, submitNeedsReflection: true })).toBe(false)
  })

  test("that takes every chat is submitted by a turn-in once it has one, handed in or not", () => {
    const every = { ...several, everyChat: true as const }

    expect(submitsWithTurnIn({ ...every, chatsToSubmit: [handedIn] })).toBe(true)
    expect(submitsWithTurnIn({ ...every, chatsToSubmit: [] })).toBe(false)
    expect(submitsWithTurnIn({ ...every, handedInChats: [handedIn] })).toBe(false)
    expect(needsReflectionFirst({ ...every, chatsToSubmit: [handedIn], submitNeedsReflection: true })).toBe(true)
  })
})
