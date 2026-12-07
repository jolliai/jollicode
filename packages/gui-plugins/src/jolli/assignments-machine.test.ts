import { expect, test } from "bun:test"
import { Jolli } from "@opencode/schema/jolli"
import { Schema } from "effect"
import { transitionAssignments } from "./assignments-machine"

const assignment = Schema.decodeUnknownSync(Jolli.CourseAssignmentChoice)({
  id: "org:course:assignment",
  courseId: "org:course:1",
  courseCode: "MATH",
  title: "Team exercise",
  dueAt: null,
  stopAtDue: false,
  tasksHandedIn: 1,
  tasksTotal: 1,
})

const turnIn = Schema.decodeUnknownSync(Jolli.CourseTurnInStatus)

const selection = { items: [assignment], item: assignment }

test("only the current preview can be answered, and a rejected preview is discarded", () => {
  const initial = transitionAssignments(
    { type: "loading-details", ...selection },
    { type: "details", view: { tasks: [], turnIn: turnIn({ status: "blocked", message: "Task reopened" }) } },
  )

  expect(transitionAssignments(initial, { type: "preview" })).toBe(initial)

  const old = turnIn({ status: "ready", lines: ["Teacher: Lee"], confirmationID: "old" })

  const preview = transitionAssignments(
    { type: "details", ...selection, view: { tasks: [], turnIn: old } },
    { type: "preview" },
  )

  const answering = transitionAssignments(preview, { type: "answering" })
  expect(answering.type).toBe("answering")
  expect(transitionAssignments(answering, { type: "answering" })).toBe(answering)

  const refresh = transitionAssignments(answering, { type: "refresh" })
  const renewed = turnIn({ status: "ready", lines: ["Teacher: Lee"], confirmationID: "fresh" })
  const details = transitionAssignments(refresh, { type: "details", view: { tasks: [], turnIn: renewed } })
  expect(transitionAssignments(details, { type: "preview" })).toMatchObject({
    type: "preview",
    preview: { confirmationID: "fresh" },
  })
})

test("records and reopens the gateway receipt for the selected course assignment", () => {
  const receipt = Schema.decodeUnknownSync(Jolli.CourseTurnInReceipt)({
    status: "submitted",
    turnedInAt: "2026-12-04T02:00:00.000Z",
    groupName: "Lab partners",
  })

  const details = transitionAssignments({ type: "answering", ...selection }, { type: "receipt", receipt })
  expect(details).toMatchObject({ type: "details", view: { turnIn: receipt } })
  expect(transitionAssignments(details, { type: "receipt", receipt })).toBe(details)
  expect(transitionAssignments(details, { type: "back" })).toEqual({
    type: "list",
    items: [{ ...assignment, turnedInAt: receipt.turnedInAt }],
  })
})

test("a failed step can go back to the list or retry the same step", () => {
  const failed = transitionAssignments(
    { type: "loading-details", ...selection },
    { type: "failed", message: "Course tasks are unavailable" },
  )

  expect(failed).toEqual({ type: "error", message: "Course tasks are unavailable", ...selection })
  expect(transitionAssignments(failed, { type: "retry" })).toEqual({ type: "loading-details", ...selection })
  expect(transitionAssignments(failed, { type: "back" })).toEqual({ type: "list", items: [assignment] })

  const unlisted = transitionAssignments({ type: "loading" }, { type: "failed", message: "Unavailable" })
  expect(transitionAssignments(unlisted, { type: "retry" })).toEqual({ type: "loading" })
  expect(transitionAssignments(unlisted, { type: "back" })).toBe(unlisted)
})
