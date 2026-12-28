import { describe, expect, test } from "bun:test"
import type { Jolli } from "@opencode-ai/schema/jolli"
import {
  chatsWithTurnIn,
  frozenShares,
  goesInWhole,
  holdsChats,
  isParticipation,
  firstHandInAction,
  needsFirstHandIn,
  needsReflectionFirst,
  openOptionalTasks,
  participationSubmitted,
  participationWorkBlocked,
  submitsWithTurnIn,
  taskActionsOf,
  taskStandingOf,
} from "../src/jolli/assignment-actions"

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
    expect(taskStandingOf({ ...open, optional: true, owed: false, missed: true })).toEqual({
      kind: "missed",
      optional: false,
    })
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

  test("asks for nothing while a group member only says they're ready, and again once they are the last", () => {
    const group = (waitingOn: string[]) => ({
      name: "Team 5",
      members: ["Ana", "Ben"],
      ready: {
        said: false,
        ready: [],
        waitingOn,
        confirm: { id: 5, memberIds: [1, 2], turnsIn: waitingOn.length === 0 },
      },
    })
    const tasks = [{ ...task, optional: true }]
    expect(firstHandInAction({ ...assignment, tasks, group: group(["Ben"]) })).toBeUndefined()
    expect(firstHandInAction({ ...assignment, tasks, group: group([]) })).toBe("hand-in")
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

  test("holds chats until it is submitted, and is then submitted rather than handed in again", () => {
    const withChat = { ...several, optional: true, handedInChats: [handedIn] }

    expect(holdsChats(withChat)).toBe(true)
    expect(holdsChats(several)).toBe(false)
    expect(holdsChats({ ...withChat, handedInAt: "2026-10-26T01:00:00Z" })).toBe(false)
    expect(holdsChats({ ...task, handedInChats: [handedIn] })).toBe(false)

    // A classmate's chat may be in before the viewer began one of theirs.
    expect(taskStandingOf({ ...withChat, local: null }).kind).toBe("in-progress")
    expect(taskStandingOf({ ...several, local: null }).kind).toBe("not-started")
    expect(taskStandingOf({ ...withChat, local: null, elsewhere: true }).kind).toBe("elsewhere")

    expect(firstHandInAction({ ...assignment, tasks: [{ ...task, optional: true }, withChat] })).toBe("submit")
    expect(firstHandInAction({ ...assignment, tasks: [{ ...several, optional: true }] })).toBe("hand-in")
    expect(
      firstHandInAction({
        ...assignment,
        tasks: [
          { ...task, optional: true },
          { ...withChat, workBlocked: true },
        ],
      }),
    ).toBe("hand-in")
  })

  test("a task that holds chats and asks for a reflection is submitted before the turn-in", () => {
    const reflecting = { ...several, handedInChats: [handedIn], submitNeedsReflection: true as const }
    const nextOf = (...tasks: Jolli.AssignmentTask[]) => firstHandInAction({ ...assignment, tasks })

    expect(nextOf(task, reflecting)).toBe("reflect")
    // An optional one is the student's to submit or leave, the reflection with it.
    expect(nextOf({ ...reflecting, optional: true })).toBe("submit")
    expect(nextOf(task, { ...reflecting, workBlocked: true })).toBeUndefined()
    expect(nextOf(task, { ...reflecting, handedInAt: "2026-10-26T01:00:00Z" })).toBeUndefined()
    expect(nextOf(task, { ...reflecting, handedInChats: [] })).toBeUndefined()
    expect(firstHandInAction({ ...assignment, turnedIn: true, tasks: [reflecting] })).toBeUndefined()
  })

  test("a turn-in takes the chats handed in, and leaves out what was written since and the chats that aren't", () => {
    const chats = [handedIn, { ...handedIn, newerMessages: 5 }, { ...handedIn, newerMessages: null }]
    expect(chatsWithTurnIn({ handedInChats: chats, chatsNotHandedIn: ["ses_b", "ses_c"] })).toEqual({
      chats: 3,
      newerMessages: 5,
      notHandedIn: 2,
    })
    // One shared into the group's chat goes in as the group reads it, what was written since included.
    const sharedCards = [{ sessionID: chats[1].sessionID, state: "live" as const }]
    expect(chatsWithTurnIn({ handedInChats: chats, sharedCards }).newerMessages).toBe(0)
    // Frozen, it goes in only up to the freeze: messages may be left out, so they are still counted.
    const frozen = [{ ...sharedCards[0], state: "frozen" as const, frozenAt: "2099-01-01T00:00:00Z" }]
    expect(chatsWithTurnIn({ handedInChats: chats, sharedCards: frozen }).newerMessages).toBe(5)
    expect(chatsWithTurnIn(several)).toEqual({ chats: 0, newerMessages: 0, notHandedIn: 0 })
  })

  test("a chat not handed in goes in only up to its latest freeze, unless a card of it is live", () => {
    const frozen = (sessionID: string, frozenAt: string) => ({ sessionID, state: "frozen" as const, frozenAt })
    const sharedCards = [
      frozen("ses_b", "2026-10-20T09:00:00Z"),
      frozen("ses_b", "2026-10-22T09:00:00Z"),
      frozen("ses_c", "2026-10-22T09:00:00Z"),
      { sessionID: "ses_c", state: "live" as const },
      frozen(handedIn.sessionID, "2026-10-22T09:00:00Z"),
    ]
    // The one handed in has its newer messages counted already.
    expect(frozenShares({ handedInChats: [handedIn], sharedCards })).toEqual([
      { sessionID: "ses_b", frozenAt: "2026-10-22T09:00:00Z" },
    ])
    expect(frozenShares({ handedInChats: [handedIn] })).toEqual([])
  })

  describe("and every one of them", () => {
    const every = { ...several, everyChat: true as const, chatsToSubmit: [handedIn] }

    test("is submitted by a turn-in once it has a chat, handed in or not", () => {
      expect(submitsWithTurnIn(every)).toBe(true)
      expect(submitsWithTurnIn({ ...every, chatsToSubmit: [], handedInChats: [handedIn] })).toBe(false)
      expect(needsReflectionFirst({ ...every, submitNeedsReflection: true })).toBe(true)
      // Its optional tasks have nothing handed in until a chat is: a submit is the first hand-in there.
      const nextOf = (task: Jolli.AssignmentTask) => firstHandInAction({ ...assignment, tasks: [task] })
      expect(nextOf({ ...every, optional: true })).toBe("hand-in")
      expect(nextOf({ ...every, optional: true, handedInChats: [handedIn] })).toBe("submit")
    })

    test("goes in whole while the student can still submit it", () => {
      expect(goesInWhole(every)).toBe(true)
      expect(goesInWhole(several)).toBe(false)
      expect(goesInWhole({ ...every, owed: false })).toBe(false)
      expect(goesInWhole({ ...every, workBlocked: true })).toBe(false)
      expect(goesInWhole({ ...every, handedInAt: "2026-10-26T01:00:00Z" })).toBe(false)
    })

    test("leaves nothing out of a turn-in, a frozen share neither", () => {
      const sharedCards = [{ sessionID: "ses_b", state: "frozen" as const, frozenAt: "2026-10-22T09:00:00Z" }]
      const chatsToSubmit = [handedIn, { ...handedIn, sessionID: "ses_b", attemptId: 3 }]
      expect(chatsWithTurnIn({ ...every, chatsToSubmit, sharedCards })).toEqual({
        chats: 2,
        newerMessages: 0,
        notHandedIn: 0,
      })
      expect(frozenShares({ ...every, sharedCards })).toEqual([])
    })
  })
})
