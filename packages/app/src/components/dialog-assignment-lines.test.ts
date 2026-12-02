import { describe, expect, test } from "bun:test"
import { groupLine, STANDING, standingKey } from "./dialog-assignment-lines"

describe("standingKey", () => {
  test("says which classmate handed a group's task in", () => {
    expect(standingKey("handed-in", { handedInByName: "Ben" })).toBe("dialog.assignment.task.handedInBy")
  })

  test("reads the viewer's own hand-in, and every other standing, as before", () => {
    expect(standingKey("handed-in", {})).toBe(STANDING["handed-in"])
    expect(standingKey("submitted", { handedInByName: "Ben" })).toBe(STANDING.submitted)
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
