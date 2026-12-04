import { describe, expect, test } from "bun:test"
import { CourseSkillHistory } from "@opencode/jolli/skill-history"
import { JolliCourseSkillHistory } from "@opencode/core/plugin/jolli/course-skill-history"
import { SessionMessage } from "@opencode/schema/session-message"
import { DateTime } from "effect"

// A reference as the gateway answers a Gemini call: its own call ID, and the client's beside it.
const gemini = {
  type: "course_skill_ref" as const,
  messageId: 42,
  skillId: 8,
  name: "Quiz",
  command: "quiz",
  toolCallId: "google:quiz:0f3a:0",
  clientToolCallId: "call-quiz",
}

describe("course skill history", () => {
  test("a fork copy in a compaction checkpoint keeps the client's call ID when the gateway sent none", () => {
    const checkpoint: SessionMessage.Info = {
      type: "compaction",
      status: "completed",
      reason: "auto",
      summary: "",
      id: SessionMessage.ID.make("msg_checkpoint"),
      time: { created: DateTime.makeUnsafe(0) },
      metadata: CourseSkillHistory.metadata([gemini]),
    }
    // An older gateway's copy names only its own call.
    const copy = {
      type: gemini.type,
      messageId: 1042,
      skillId: gemini.skillId,
      name: gemini.name,
      command: gemini.command,
      toolCallId: gemini.toolCallId,
    }
    const [restored] = JolliCourseSkillHistory.restore([checkpoint], new Map([[gemini.messageId, copy]]), "msg_fork")
    expect(CourseSkillHistory.read(restored?.metadata)).toEqual([{ ...copy, clientToolCallId: "call-quiz" }])
  })
})
