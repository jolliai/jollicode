import { expect, test } from "bun:test"
import { Jolli } from "@opencode/schema/jolli"
import { Schema } from "effect"
import { transitionCourseAssignments } from "./course-assignments-machine"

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
  const initial = transitionCourseAssignments(
    { type: "loading-details", ...selection },
    { type: "details", view: { tasks: [], turnIn: turnIn({ status: "blocked", message: "Task reopened" }) } },
  )

  expect(transitionCourseAssignments(initial, { type: "preview" })).toBe(initial)

  const old = turnIn({ status: "ready", lines: ["Teacher: Lee"], confirmationID: "old" })

  const preview = transitionCourseAssignments(
    { type: "details", ...selection, view: { tasks: [], turnIn: old } },
    { type: "preview" },
  )

  const answering = transitionCourseAssignments(preview, { type: "answering" })
  expect(answering.type).toBe("answering")
  expect(transitionCourseAssignments(answering, { type: "answering" })).toBe(answering)

  const refresh = transitionCourseAssignments(answering, { type: "refresh" })
  const renewed = turnIn({ status: "ready", lines: ["Teacher: Lee"], confirmationID: "fresh" })
  const details = transitionCourseAssignments(refresh, { type: "details", view: { tasks: [], turnIn: renewed } })
  expect(transitionCourseAssignments(details, { type: "preview" })).toMatchObject({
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

  const details = transitionCourseAssignments({ type: "answering", ...selection }, { type: "receipt", receipt })
  expect(details).toMatchObject({ type: "details", view: { turnIn: receipt } })
  expect(transitionCourseAssignments(details, { type: "receipt", receipt })).toBe(details)
  expect(transitionCourseAssignments(details, { type: "back" })).toEqual({
    type: "list",
    items: [{ ...assignment, turnedInAt: receipt.turnedInAt }],
  })
})

test("a failed step can go back to the list or retry the same step", () => {
  const failed = transitionCourseAssignments(
    { type: "loading-details", ...selection },
    { type: "failed", message: "Course tasks are unavailable" },
  )

  expect(failed).toEqual({ type: "error", message: "Course tasks are unavailable", ...selection })
  expect(transitionCourseAssignments(failed, { type: "retry" })).toEqual({ type: "loading-details", ...selection })
  expect(transitionCourseAssignments(failed, { type: "back" })).toEqual({ type: "list", items: [assignment] })

  const unlisted = transitionCourseAssignments({ type: "loading" }, { type: "failed", message: "Unavailable" })
  expect(transitionCourseAssignments(unlisted, { type: "retry" })).toEqual({ type: "loading" })
  expect(transitionCourseAssignments(unlisted, { type: "back" })).toBe(unlisted)
})
