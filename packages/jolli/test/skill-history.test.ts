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
