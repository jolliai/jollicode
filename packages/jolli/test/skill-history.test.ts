import { expect, test } from "bun:test"
import { CourseSkillHistory } from "../src/skill-history.js"

const reference = {
  type: "course_skill_ref" as const,
  messageId: 42,
  skillId: 8,
  name: "Quiz",
  command: "quiz",
  toolCallId: "call-quiz",
}

test("retains validated references in scalar metadata and keeps the latest invocation per skill", () => {
  const latest = { ...reference, messageId: 43 }
  expect(CourseSkillHistory.merge([[reference], [latest]])).toEqual([latest])
  const metadata = CourseSkillHistory.metadata([reference])
  expect(Object.values(metadata).every((value) => typeof value === "string")).toBe(true)
  expect(CourseSkillHistory.read(metadata)).toEqual([reference])
  expect(CourseSkillHistory.parse(JSON.stringify(reference))).toEqual([reference])
  expect(CourseSkillHistory.parse('{"type":"course_skill_ref"}')).toEqual([])
  expect(CourseSkillHistory.read({ jolliCourseSkillReferences: "invalid" })).toEqual([])
  expect(CourseSkillHistory.merge([[{ ...reference, messageId: 0 }]])).toEqual([])
})

test("remaps copied snapshots without authorizing altered reference metadata", () => {
  const copies = [{ sourceMessageId: reference.messageId, reference: { ...reference, messageId: 1042 } }]
  expect(CourseSkillHistory.remap(reference, copies).messageId).toBe(1042)
  expect(CourseSkillHistory.remap({ ...reference, name: "Changed" }, copies).messageId).toBe(reference.messageId)
})

test("binds a reference to the client's call, which a gateway naming its own call says apart", () => {
  expect(CourseSkillHistory.callID(reference)).toBe("call-quiz")
  const gemini = { ...reference, toolCallId: "google:quiz:0f3a:0", clientToolCallId: "call-quiz" }
  expect(CourseSkillHistory.callID(gemini)).toBe("call-quiz")
  expect(CourseSkillHistory.parse(JSON.stringify(gemini))).toEqual([gemini])
})

test("a copy that names no client call keeps the one of the reference it replaces", () => {
  const gemini = { ...reference, toolCallId: "google:quiz:0f3a:0", clientToolCallId: "call-quiz" }
  const copy = { ...reference, toolCallId: gemini.toolCallId, messageId: 1042 }
  expect(CourseSkillHistory.carry(copy, gemini)).toEqual({ ...copy, clientToolCallId: "call-quiz" })
  expect(CourseSkillHistory.remap(gemini, [{ sourceMessageId: 42, reference: copy }])).toEqual({
    ...copy,
    clientToolCallId: "call-quiz",
  })
  // A copy's own client call ID wins, and a reference without one changes nothing.
  expect(CourseSkillHistory.carry({ ...copy, clientToolCallId: "other" }, gemini).clientToolCallId).toBe("other")
  expect(CourseSkillHistory.carry(copy, reference)).toBe(copy)
})
