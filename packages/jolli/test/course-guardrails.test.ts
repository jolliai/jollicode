import { describe, expect, test } from "bun:test"
import { JolliCourseGuardrails } from "../src/course-guardrails.js"
import type { CourseAssistantChoice } from "../src/gateway-wire.js"

const binding = { courseId: "7", assistantId: "12" }
const choice = (id: number): CourseAssistantChoice => ({
  id,
  name: "Pair programmer",
  blurb: "Works through the problem with you",
  icon: "Terminal",
  accent: 0,
  worksThroughProblems: true,
  answersFromMaterialsOnly: true,
  showCitations: true,
  modelId: "uuid-opus",
  allowedModelIds: ["uuid-opus"],
  opensConversation: true,
})
const snapshot = (assistant: CourseAssistantChoice) => ({
  courses: [
    {
      id: 7,
      name: "Systems Programming",
      description: "From the catalogue.",
      code: "CS 310",
      status: "published",
      requiresCoding: true,
      endsOn: null,
      viewerRole: "course-student",
      isStaff: false,
    },
  ],
  assistants: { "7": [assistant] },
  models: [],
})
const now = "2026-12-02"

describe("bound assistant projections", () => {
  test("reads the bound assistant's switches from the student's catalogue", () => {
    expect(JolliCourseGuardrails.resolve({ snapshot: snapshot(choice(12)), binding, now })).toMatchObject({
      restrictToMaterials: true,
      showCitations: true,
    })
  })
  test("does not know an assistant the catalogue does not hold for this course", () => {
    expect(JolliCourseGuardrails.resolve({ snapshot: snapshot(choice(99)), binding, now })).toBeUndefined()
    expect(
      JolliCourseGuardrails.resolve({ snapshot: snapshot(choice(12)), binding: { ...binding, courseId: "8" }, now }),
    ).toBeUndefined()
  })
  test("does not know anything without an authorized snapshot", () => {
    expect(JolliCourseGuardrails.resolve({ snapshot: undefined, binding, now })).toBeUndefined()
  })
  test("reads whether the bound assistant speaks first without requesting a token", () => {
    expect(JolliCourseGuardrails.opensConversation({ snapshot: snapshot(choice(12)), binding, now })).toBe(true)
  })
})
