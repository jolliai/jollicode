import { describe, expect, test } from "bun:test"
import { groupReadyLines, groupReadyOf, readyMessage, readyUnknown } from "@opencode/jolli/group-ready"

const ANA = { id: 1, name: "Ana Ruiz" }
const JORDAN = { id: 2, name: "Jordan Lee" }
const SAM = { id: 3, name: "Sam Patel" }
const AT = "2026-10-21T10:00:00Z"

/** Team Hashmap, with who has said it's ready by member id. */
const team = (
  ready: Record<number, string | null>,
  members: { id: number; name: string | null }[] = [ANA, JORDAN, SAM],
) => ({
  id: 3,
  name: "Team Hashmap",
  members,
  ready: members.map((member) => ({ id: member.id, readyAt: ready[member.id] ?? null })),
})

const linesFor = (group: ReturnType<typeof team>, viewerId: number) => {
  const ready = groupReadyOf(group, viewerId)
  if (!ready) throw new Error("Expected a group that waits for every member")
  return groupReadyLines(group, ready)
}

describe("groupReadyOf", () => {
  test("tells the viewer's own word from the others', each by name", () => {
    expect(groupReadyOf(team({ 1: AT, 2: AT }), 1)).toEqual({
      said: true,
      ready: ["Jordan Lee"],
      waitingOn: ["Sam Patel"],
    })
    expect(groupReadyOf(team({}, [ANA, { id: 2, name: null }]), 1)).toEqual({
      said: false,
      ready: [],
      waitingOn: ["a group member"],
    })
  })

  test("says nothing where one member turns in for everyone, and can't tell for an unknown viewer", () => {
    const { ready: _, ...plain } = team({})
    expect(groupReadyOf(undefined, 1)).toBeUndefined()
    expect(groupReadyOf(plain, 1)).toBeUndefined()
    expect(readyUnknown(plain, undefined)).toBe(false)
    expect(groupReadyOf(team({}), undefined)).toBeUndefined()
    expect(readyUnknown(team({}), undefined)).toBe(true)
  })
})

describe("groupReadyLines", () => {
  test("tells the last member that they are", () => {
    expect(linesFor(team({ 2: AT, 3: AT }), 1)).toEqual([
      "Ready: Jordan Lee, Sam Patel · you're the last one",
      "This turns it in for Team Hashmap now.",
    ])
  })

  test("tells an earlier member that it only says they're ready, and who it then waits for", () => {
    expect(linesFor(team({ 2: AT }), 1)).toEqual([
      "Ready: Jordan Lee · Not yet: Sam Patel",
      "This says you're ready. It's turned in for Team Hashmap once Sam Patel says ready too.",
    ])
    expect(linesFor(team({}), 1)).toEqual([
      "Not yet: Jordan Lee, Sam Patel",
      "This says you're ready. It's turned in for Team Hashmap once Jordan Lee and Sam Patel say ready too.",
    ])
  })

  test("says everyone is ready once the member it waited for has left, and names nobody in a group of one", () => {
    expect(linesFor(team({ 1: AT, 2: AT }, [ANA, JORDAN]), 1)).toEqual([
      "Ready: Jordan Lee · everyone is ready",
      "This turns it in for Team Hashmap now.",
    ])
    expect(linesFor(team({}, [ANA]), 1)).toEqual(["This turns it in for Team Hashmap now."])
  })

  test("tells an earlier member, and only them, that their chats go in at a task that takes every chat", () => {
    const lines = (ready: Record<number, string | null>) => {
      const group = team(ready)
      const standing = groupReadyOf(group, 1)
      if (!standing) throw new Error("Expected a group that waits for every member")
      return groupReadyLines(group, standing, ["Task 2"])
    }
    expect(lines({ 2: AT }).at(-1)).toBe(
      "When it's turned in, every chat you started from Task 2 goes in too, handed in or not.",
    )
    expect(lines({ 2: AT, 3: AT }).join(" ")).not.toContain("Task 2")
  })
})

test("a student who is ready is told whom it still waits for", () => {
  expect(readyMessage("Project 2", ["Sam Patel"])).toBe(
    "You're ready. Project 2 is turned in once Sam Patel says ready too.",
  )
})
