import { describe, expect, test } from "bun:test"
import type { Jolli } from "@opencode/schema/jolli"
import { applyWrite, matchCandidates, pickerState, shareCandidates, writeRefusal } from "./share-rules"

const grace: Jolli.SessionReader = { kind: "person", userId: 2, name: "Grace Hopper", access: "view" }

const alan: Jolli.SessionReader = { kind: "person", userId: 3, name: "Alan Turing", access: "view" }

const everyone: Jolli.SessionReader = { kind: "class", classSize: 40, access: "view" }

const members: Jolli.ShareMember[] = [
  { userId: 2, name: "Grace Hopper", detail: "grace@jolli.ai", kind: "staff" },
  { userId: 3, name: "Alan Turing", detail: "alan@jolli.ai", kind: "student" },
  { userId: 4, name: "Barbara Liskov", detail: "barbara@mit.edu", kind: "student" },
]

const share = (patch: Partial<Jolli.SessionShare> = {}): Jolli.SessionShare => ({
  status: "ok",
  courseId: "7",
  courseCode: "CS 310",
  readers: [],
  members,
  classSize: 40,
  roster: "ok",
  ...patch,
})

describe("shareCandidates", () => {
  test("drops people who already hold a grant", () => {
    expect(shareCandidates(members, [grace]).map((m) => m.userId)).toEqual([3, 4])
  })

  test("takes nobody out for the class grant", () => {
    expect(shareCandidates(members, [everyone])).toHaveLength(3)
  })
})

describe("matchCandidates", () => {
  test("matches by name or by the address the picker never draws", () => {
    expect(matchCandidates(members, "  hop ").map((m) => m.userId)).toEqual([2])
    expect(matchCandidates(members, "mit.edu").map((m) => m.userId)).toEqual([4])
    expect(matchCandidates(members, "")).toHaveLength(3)
  })
})

describe("applyWrite", () => {
  test("replaces the readers whole and keeps the read's roster", () => {
    const next = applyWrite(share(), share({ readers: [alan], members: [], classSize: 0 }))
    expect(next.readers).toEqual([alan])
    expect(next.members).toBe(members)
    expect(next.classSize).toBe(40)
    expect(writeRefusal(share())).toBeUndefined()
  })

  test("leaves the panel alone on a refusal and says why", () => {
    const current = share({ readers: [grace] })
    const refused = share({ status: "refused", refusal: "subject_not_in_course", readers: [] })
    expect(applyWrite(current, refused)).toBe(current)
    expect(writeRefusal(refused)).toBe("subject_not_in_course")
  })

  test("words an unreachable gateway as the generic failure", () => {
    expect(writeRefusal(share({ status: "unreachable" }))).toBe("unknown")
  })

  test("marks the answer ok once a write lands", () => {
    expect(applyWrite(share({ status: "unreachable" }), share({ readers: [alan] })).status).toBe("ok")
  })
})

describe("pickerState", () => {
  test("offers whoever is left", () => {
    expect(pickerState(share(), members)).toBe("pick")
  })

  /** ⚠ THE BUG THIS EXISTS FOR: an unreadable roster is not "everyone can already read it". */
  test("says the roster could not be read rather than that everyone has access", () => {
    expect(pickerState(share({ members: [], roster: "unavailable" }), [])).toBe("roster-unavailable")
  })

  test("tells a course with nobody else in it apart from one where everybody is added", () => {
    expect(pickerState(share({ members: [] }), [])).toBe("nobody-else")
    expect(pickerState(share(), shareCandidates(members, [grace, alan, { ...alan, userId: 4 }]))).toBe("exhausted")
  })
})
