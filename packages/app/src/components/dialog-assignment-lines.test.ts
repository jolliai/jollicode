import { describe, expect, test } from "bun:test"
import { groupLine, STANDING, standingKey } from "./dialog-assignment-lines"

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
