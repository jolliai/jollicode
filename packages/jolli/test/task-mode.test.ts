import { expect, test } from "bun:test"
import { JolliTaskMode } from "../src/task-mode.js"
import type { StudentAssignmentAgentPart } from "../src/gateway-wire.js"

const part: StudentAssignmentAgentPart = {
  id: 42,
  kind: "agent",
  assistantId: 13,
  assistantName: "Coach",
  assistantBlurb: "",
  assistantStatus: "live",
  turnIn: { transcript: false, summary: false, reflection: false },
  reflectionPrompt: null,
  workedIn: "jolli_code",
  attempts: [],
  submission: null,
  owed: true,
}

test("known participation disables explicit submit and any configured deliverable restores it", () => {
  expect(JolliTaskMode.explicitSubmitFor(part)).toBe(false)
  for (const field of ["transcript", "summary", "reflection"] as const)
    expect(JolliTaskMode.explicitSubmitFor({ ...part, turnIn: { ...part.turnIn, [field]: true } })).toBe(true)
})
test("unknown mode and non-agent tasks preserve legacy explicit submission", () => {
  expect(JolliTaskMode.explicitSubmitFor(undefined)).toBe(true)
  expect(JolliTaskMode.explicitSubmitFor({ id: 44, kind: "files", name: "Report", submission: null, owed: true })).toBe(
    true,
  )
})
