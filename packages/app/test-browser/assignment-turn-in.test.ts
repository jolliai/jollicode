import { expect, test } from "bun:test"
import type { Jolli } from "@opencode-ai/schema/jolli"
import { createRoot } from "solid-js"
import { createAssignmentView } from "@/components/dialog-assignment-view"
import { readAssignment, turnIn } from "@/jolli/assignments"
import type { ServerSDK } from "@/context/server-sdk"

const chat = (attemptId: number, throughSeq: number): Jolli.AssignmentHandedInChat => ({
  sessionID: `ses_${attemptId}`,
  attemptId,
  throughSeq,
  handedInAt: "2026-10-20T10:00:00Z",
  title: null,
  messageCount: 4,
  newerMessages: 0,
})

const assignment = (handedInChats: Jolli.AssignmentHandedInChat[], turnedIn = false): Jolli.Assignment => ({
  id: "40",
  courseId: "7",
  courseCode: "CS 310",
  title: "Lab 4",
  description: "",
  dueAt: null,
  stopAtDue: false,
  authorName: null,
  tasksHandedIn: 0,
  tasksTotal: 1,
  turnedIn,
  readyToTurnIn: true,
  tasks: [
    {
      partId: "42",
      title: "Task 1",
      name: "Lab Assistant",
      assistantId: null,
      assistantBlurb: null,
      place: "jolli_code",
      handedInAt: null,
      handedInSessionID: null,
      owed: true,
      local: null,
      elsewhere: false,
      chatsHandedIn: "several",
      handedInChats,
    },
  ],
})

/** The sidecar: what it answers to each read and each turn-in in order, and what each turn-in sent. */
function open(input: { reads: (() => Promise<unknown>)[]; turnIns: (() => Promise<unknown>)[] }) {
  const sent: unknown[] = []
  const reads = { count: 0 }
  // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- the view calls only these two.
  const client = {
    jolli: {
      assignment: () => input.reads[Math.min(reads.count++, input.reads.length - 1)]().then((data) => ({ data })),
      turnIn: (body: { handIn: unknown }) => {
        sent.push(body.handIn)
        return input.turnIns.shift()!().then((data) => ({ data }))
      },
    },
  } as unknown as ServerSDK["client"]
  return createRoot((dispose) => ({
    dispose,
    sent,
    reads,
    view: createAssignmentView({
      read: () => readAssignment(client, "7", "40", true),
      turnIn: (shown) => turnIn(client, shown),
      generation: () => 0,
    }),
  }))
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const ok = (value: Jolli.Assignment) => () => Promise.resolve({ status: "ok", assignment: value })

test("a refused turn-in reads the assignment again, and the next sends the chats that stand by then", async () => {
  const second = Promise.withResolvers<unknown>()
  const { view, sent, reads, dispose } = open({
    reads: [ok(assignment([chat(2, 20)])), () => second.promise],
    turnIns: [
      () => Promise.resolve({ status: "refused", message: "A chat was handed in since. Look again." }),
      ok(assignment([chat(2, 20), chat(3, 8)], true)),
    ],
  })
  await settle()
  view.ask()
  await view.turnIn(view.loaded())

  expect(sent).toEqual([[{ partId: 42, chats: [{ attemptId: 2, throughSeq: 20 }] }]])
  expect(view.refusal()?.message).toBe("A chat was handed in since. Look again.")
  expect(view.confirming()).toBe(true)
  // Until what stands is read, there is nothing new to send.
  expect(reads.count).toBe(2)
  expect(view.busy()).toBe(true)

  second.resolve({ status: "ok", assignment: assignment([chat(2, 20), chat(3, 8)]) })
  await settle()
  expect(view.busy()).toBe(false)
  await view.turnIn(view.loaded())

  expect(sent[1]).toEqual([
    {
      partId: 42,
      chats: [
        { attemptId: 2, throughSeq: 20 },
        { attemptId: 3, throughSeq: 8 },
      ],
    },
  ])
  expect(view.loaded()?.turnedIn).toBe(true)
  expect(view.confirming()).toBe(false)
  expect(view.refusal()).toBeUndefined()
  dispose()
})

test("a turn-in with no answer reads the assignment again, which shows it went through", async () => {
  const { view, reads, dispose } = open({
    reads: [ok(assignment([chat(2, 20)])), ok(assignment([chat(2, 20)], true))],
    turnIns: [() => Promise.reject(new Error("offline"))],
  })
  await settle()
  view.ask()
  await view.turnIn(view.loaded())
  await settle()

  expect(reads.count).toBe(2)
  expect(view.loaded()?.turnedIn).toBe(true)
  dispose()
})

test("a refusal outlives the turn-in it was for, and neither comes back once the assignment can be turned in again", async () => {
  const stands = assignment([chat(2, 20)])
  const { view, dispose } = open({
    reads: [ok(stands), ok({ ...stands, readyToTurnIn: false }), ok(stands)],
    turnIns: [() => Promise.resolve({ status: "refused", message: "Task 1 changed. Submit it again first." })],
  })
  await settle()
  view.ask()
  await view.turnIn(stands)
  await settle()

  // With no turn-in to confirm there is no Cancel either: only why it didn't go through is left.
  expect(view.confirming()).toBe(false)
  expect(view.refusal()?.message).toBe("Task 1 changed. Submit it again first.")

  view.again()
  await settle()
  expect(view.loaded()?.readyToTurnIn).toBe(true)
  expect(view.confirming()).toBe(false)
  expect(view.refusal()).toBeUndefined()
  dispose()
})

test("a cancelled turn-in takes its refusal with it", async () => {
  const stands = assignment([chat(2, 20)])
  const { view, dispose } = open({
    reads: [ok(stands)],
    turnIns: [() => Promise.resolve({ status: "refused", message: "Look again." })],
  })
  await settle()
  view.ask()
  await view.turnIn(stands)
  await settle()
  expect(view.confirming()).toBe(true)
  expect(view.refusal()?.message).toBe("Look again.")

  view.cancel()
  expect(view.refusal()).toBeUndefined()
  dispose()
})
