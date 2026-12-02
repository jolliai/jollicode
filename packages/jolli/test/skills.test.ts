import { expect, test } from "bun:test"
import { JolliSkills } from "../src/skills.js"

const reference = {
  type: "course_skill_ref" as const,
  messageId: 42,
  skillId: 8,
  name: "Quiz",
  command: "quiz",
  toolCallId: "call-quiz",
}

test("stores only a private server-message reference in tool history", () => {
  const text = JolliSkills.render(reference)
  expect(JSON.parse(text)).toEqual(reference)
  expect(text).not.toContain("instructions")
  expect(text).not.toContain("skill_content")
})

test("catalog invalidation distinguishes refusals from transient outages", () => {
  for (const status of [400, 401, 403, 404, 409]) expect(JolliSkills.isRefused({ status })).toBe(true)
  for (const status of [undefined, 429, 500, 502, 503, 504]) expect(JolliSkills.isRefused({ status })).toBe(false)
})
