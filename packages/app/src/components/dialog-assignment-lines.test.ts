import { describe, expect, test } from "bun:test"
import { groupLine, STANDING, standingKey, taskGroupChatFailure } from "./dialog-assignment-lines"

describe("standingKey", () => {
  test("says which classmate handed a group's task in, on Jolli Code and on the web", () => {
    const ben = { handedInByClassmate: true as const, handedInByName: "Ben" }
    expect(standingKey("handed-in", ben)).toBe("dialog.assignment.task.handedInBy")
    expect(standingKey("submitted", ben)).toBe("dialog.assignment.task.handedInBy")
  })

  // A deactivated or purged classmate can't be named, but their hand-in must never read as the viewer's own.
  test("says a classmate handed it in when the gateway can't name them", () => {
    expect(standingKey("handed-in", { handedInByClassmate: true })).toBe("dialog.assignment.task.handedInByMember")
  })

  test("reads the viewer's own hand-in, and every other standing, as before", () => {
    expect(standingKey("handed-in", {})).toBe(STANDING["handed-in"])
    expect(standingKey("submitted", {})).toBe(STANDING.submitted)
    expect(standingKey("in-progress", { handedInByClassmate: true, handedInByName: "Ben" })).toBe(
      STANDING["in-progress"],
    )
  })
})

describe("groupLine", () => {
  const t = (_key: "dialog.assignment.group", params: { group: string; members: string }) =>
    `${params.group}: ${params.members}`

  test("names the group and its members", () => {
    expect(groupLine({ name: "Team 3", members: ["Ana", "Ben"] }, t)).toBe("Team 3: Ana, Ben")
  })

  test("names the group alone when none of its members is named", () => {
    expect(groupLine({ name: "Team 3", members: [] }, t)).toBe("Team 3")
  })
})

describe("taskGroupChatFailure", () => {
  test("explains an instructor-only refusal when opening a task's group chat", () => {
    expect(taskGroupChatFailure({ status: "refused", code: "assistant_instructors_only" }).key).toBe(
      "dialog.assignment.task.groupChatInstructorsOnly",
    )
  })

  test("keeps the gateway's reason for denying the open request", () => {
    expect(taskGroupChatFailure({ status: "refused", code: "new_reason", message: "The group changed." }).message).toBe(
      "The group changed.",
    )
  })

  test("uses shared localized wording for known refusals", () => {
    expect(taskGroupChatFailure({ status: "refused", code: "sso_required", message: "Sign in again." })).toEqual({
      key: "groupChat.refusal.sso",
    })
    expect(
      taskGroupChatFailure({ status: "refused", code: "assignment_closed", message: "The assignment is closed." }),
    ).toEqual({ key: "dialog.assignment.refusal.closed" })
  })

  test("distinguishes an unavailable task chat from revoked access", () => {
    expect(taskGroupChatFailure({ status: "refused", httpStatus: 404, message: "Not found." })).toEqual({
      key: "dialog.assignment.task.groupChatNotAvailable",
      message: undefined,
    })
    expect(taskGroupChatFailure({ status: "refused", httpStatus: 404, code: "part_removed" })).toEqual({
      key: "dialog.assignment.refusal.taskRemoved",
    })
    expect(taskGroupChatFailure({ status: "revoked" }).key).toBe("groupChat.revoked")
  })

  test("keeps the generic failure for unanswered requests", () => {
    expect(taskGroupChatFailure({ status: "refused" }).key).toBe("dialog.assignment.task.groupChatFailed")
    expect(taskGroupChatFailure({ status: "unreachable" }).key).toBe("dialog.assignment.task.groupChatFailed")
    expect(taskGroupChatFailure().key).toBe("dialog.assignment.task.groupChatFailed")
  })
})
