import { expect, test } from "bun:test"
import type { SessionMessageInfo } from "@opencode/client/promise"
import { Jolli } from "@opencode/schema/jolli"
import { notesByPrompt } from "./coaching"

test("notes use only a completed response and keep its notes with the opening prompt", () => {
  const answer = {
    type: "assistant",
    id: "msg_answer",
    time: { created: 2, completed: 3 },
    agent: "build",
    model: { providerID: "jolli", id: "premium-model" },
    content: [{ type: "text", text: "Start by running one test." }],
  } satisfies SessionMessageInfo

  const messages = [
    { type: "user", id: "msg_first", time: { created: 1 }, text: "Help me fix this" },
    answer,
    { type: "idle", id: "msg_idle", time: { created: 4 }, outcome: "succeeded" },
    { type: "user", id: "msg_second", time: { created: 5 }, text: "Help" },
    { ...answer, id: "msg_error", time: { created: 6, completed: 7 } },
    { type: "idle", id: "msg_failed", time: { created: 8 }, outcome: "failed" },
    { type: "user", id: "msg_pending", time: { created: 9 }, text: "Help me again" },
    { ...answer, id: "msg_partial", time: { created: 10 } },
  ] satisfies readonly SessionMessageInfo[]

  const notes = notesByPrompt(
    messages,
    {
      coaching: { ...Jolli.STANDARD_RUBRIC, coachTheQuestion: true, coachTheModelChoice: true },
      guardrails: { neverGiveDirectAnswers: false },
    },
    { "jolli/premium-model": "premium" },
  )

  expect([...notes.keys()]).toEqual(["msg_first"])
  expect(notes.get("msg_first")?.map((note) => note.id)).toEqual(["short-question", "premium-short-answer"])
})
