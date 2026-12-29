import { expect, test } from "bun:test"
import path from "node:path"
import type { Jolli } from "@opencode/schema/jolli"
import { initGit } from "../../core/test/fixture/git"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { checkOutput, courseAssistant, withCleanup } from "../script/jolli-v2-regression"

test("E14-B selects the first startable assistant with a model in course order", () => {
  const course: Jolli.Course = {
    id: "math",
    code: "M1",
    title: "Math",
    kind: "code",
    accent: 1,
    status: "published",
    entryState: "open",
    endsOn: null,
    assistantIds: ["closed", "disabled", "empty", "available", "other"],
  }
  const assistant: Jolli.Assistant = {
    id: "available",
    courseId: course.id,
    name: "Math",
    kind: "code",
    blurb: "",
    icon: "Sparkles",
    accent: 1,
    instructions: "",
    modelId: "provider/model",
    allowedModelIds: ["provider/model"],
    guardrails: { neverGiveDirectAnswers: false, restrictToMaterials: false, showCitations: false, weeklyTokenCap: 0 },
    coaching: { coachTheQuestion: true, coachTheProcess: true, coachTheModelChoice: true, instructions: "" },
    skills: [],
    status: "live",
  }
  const unavailable = [
    { ...assistant, id: "closed", endsAt: "2000-01-01T00:00:00Z" },
    { ...assistant, id: "disabled", directChatEnabled: false },
    { ...assistant, id: "empty", modelId: undefined },
  ]
  const catalog = { courses: [course], assistants: [...unavailable, { ...assistant, id: "other" }, assistant] }
  expect(courseAssistant(catalog, course)).toEqual({ id: "available", modelId: "provider/model" })
  expect(() => courseAssistant({ courses: [course], assistants: unavailable }, course)).toThrow("E14-B requires")
})

test.each([
  [true, true],
  [true, false],
  [false, true],
  [false, false],
])("reader grant failure=%p and cleanup failure=%p preserve each error in order", async (grant, cleanup) => {
  const first = new Error("grant")
  const second = new Error("cleanup")
  const calls: string[] = []
  const error = await withCleanup(
    async () => {
      calls.push("grant")
      if (grant) throw first
    },
    async () => {
      calls.push("cleanup")
      if (cleanup) throw second
    },
  ).catch((cause: unknown) => cause)
  expect(calls).toEqual(["grant", "cleanup"])
  if (grant && cleanup) {
    expect(error).toBeInstanceOf(AggregateError)
    expect(error instanceof AggregateError && error.errors).toEqual([first, second])
    return
  }
  expect(error).toBe(grant ? first : cleanup ? second : undefined)
})

test("SHA-gated runs accept external and ignored outputs and reject Git-visible logs or reports", async () => {
  await using root = await tmpdir()
  await initGit(root.path)
  await Bun.write(path.join(root.path, ".gitignore"), "logs/\npartial/*.log\n")
  const check = (dir: string) => checkOutput(root.path, path.resolve(root.path, dir), [{ id: "E14-B" }])
  await check("../outside")
  await check("logs")
  await expect(check("out")).rejects.toThrow("out/E14-B.log")
  await expect(check("partial")).rejects.toThrow("partial/report.json")
})
