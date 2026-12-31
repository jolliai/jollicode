import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { handInGroupLines } from "@opencode/jolli/assignment"
import path from "node:path"
import { checkSubmitted, runCases, stopRun, assertTarget, checkPreview, readTarget } from "../script/jolli-e2e-target"
import { tmpdir } from "./fixture/tmpdir"

const runID = "offline"
const scenario = "E11-B2"

for (const [attempt, name, first, second] of [
  [1, "北山", "文茜", "小宁"],
  [2, "Ocean", "Mai", "Max"],
] as const) {
  const suffix = [runID, scenario, attempt].join("-")
  const target = readTarget(
    {
      runID,
      scenario,
      attempt,
      courseId: "course-" + attempt,
      assignmentId: "work-" + attempt,
      partId: "part-" + attempt,
      groupID: attempt,
      title: "Assignment " + suffix,
      group: name + "-" + suffix,
      a: { id: 7, name: first },
      b: { id: 8, name: second },
    },
    runID,
    scenario,
  )

  test("matches the real submission preview by group and member for " + name, () => {
    const group = { id: target.groupID, name: target.group, members: [target.b, target.a] }
    const preview = (ids: number[]) => handInGroupLines({ group, sharedSessions: [], notShared: ids }).join("\n")
    expect(() => checkPreview(preview([target.b.id]), target, true)).not.toThrow()
    expect(() => checkPreview(preview([target.a.id]), target, true)).toThrow()
    expect(() => checkPreview(preview([target.b.id, target.a.id]), target, true)).toThrow()
    expect(() => checkPreview(preview([target.b.id]), { ...target, group: "Other" })).toThrow()
    expect(() => readTarget(target, runID, "E11-B")).toThrow()
    expect(() => readTarget({ ...target, attempt: attempt + 1 }, runID, scenario)).toThrow()
  })

  test("checks the durable session binding before hand-in for " + name, async () => {
    await using root = await tmpdir()
    using db = new Database(path.join(root.path, "jollicode.db"), { create: true })
    db.run("CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL)")
    const submit = () => {
      assertTarget(root.path, "session", target)
      db.run("INSERT INTO submissions DEFAULT VALUES")
    }
    db.run("CREATE TABLE submissions(id INTEGER PRIMARY KEY)")
    const proof = {
      courseId: target.courseId,
      task: { assignmentId: target.assignmentId, partId: target.partId },
      groupID: target.groupID,
    }
    const bind = (value: unknown) =>
      db.run("INSERT OR REPLACE INTO kv VALUES (?, ?)", ["jolli:verified-task:session", JSON.stringify(value)])
    expect(submit).toThrow()
    for (const wrong of [
      { ...proof, courseId: "other" },
      { ...proof, groupID: 23 },
      { ...proof, task: { ...proof.task, assignmentId: "other" } },
      { ...proof, task: { ...proof.task, partId: "other" } },
      { ...proof, task: {} },
    ]) {
      bind(wrong)
      expect(submit).toThrow()
    }
    expect(db.query("SELECT * FROM submissions").all()).toHaveLength(0)
    bind(proof)
    submit()
    expect(db.query("SELECT * FROM submissions").all()).toHaveLength(1)
  })
}

test("the runner stops before starting a child for a malformed assignment and records every skipped case", async () => {
  await using root = await tmpdir()
  const file = path.join(root.path, "targets.json")
  await Bun.write(file, "{")
  const child = Bun.spawn(
    [
      process.execPath,
      path.join(import.meta.dir, "../script/jolli-v2-e2e.ts"),
      "--mode=local",
      "--cases=E11-B,E11-B2,E15-A",
      "--run-id=offline",
      "--binary=" + process.execPath,
      "--out=" + root.path,
      "--targets=" + file,
    ],
    {
      env: { ...process.env, JOLLI_E2E_A_EMAIL: "example@example.invalid", JOLLI_E2E_A_PASSWORD: "fixture-only" },
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  expect(await child.exited).toBe(1)
  const report = await Bun.file(path.join(root.path, "report.json")).json()
  expect(report.results).toMatchObject([
    { id: "E11-B", outcome: "failed", log: "E11-B.log" },
    { id: "E11-B2", outcome: "unverified", log: "" },
    { id: "E15-A", outcome: "unverified", log: "" },
  ])
  expect(await Bun.file(path.join(root.path, "E11-B2.log")).exists()).toBe(false)
}, 30_000)

test("a different submission stops scheduling and preserves the failure and all unverified cases", async () => {
  const launched: string[] = []
  const items = ["E11-B", "E11-B2", "E15-A"].map((id) => ({ id, scenario: id }))
  const results = await runCases(items, async (item) => {
    launched.push(item.id)
    const expected = {
      runID: "one",
      scenario: item.id,
      attempt: 1,
      courseId: "1",
      assignmentId: "2",
      partId: "3",
      groupID: 4,
      title: "Task one-E11-B-1",
      group: "Group one-E11-B-1",
      a: { id: 7, name: "Ada" },
      b: { id: 8, name: "Lee" },
    }
    const submission = {
      assignment: { courseId: "1", id: "2", title: expected.title },
      group: { id: 4, name: expected.group, members: ["Lee", "Ada"] },
      unavailable: [{ partId: "3", standing: { handedInAt: "2026-10-01T00:00:00Z" } }],
    }
    checkSubmitted(submission, expected)
    const failed = await Promise.try(() =>
      checkSubmitted({ ...submission, assignment: { ...submission.assignment, id: "9" } }, expected),
    ).then(
      () => false,
      () => true,
    )
    return { code: failed ? stopRun : 0, checks: [], skipped: [], failure: "Wrong assignment", log: item.id + ".log" }
  })
  expect(launched).toEqual(["E11-B"])
  expect(results).toMatchObject([
    { id: "E11-B", outcome: "failed", failure: "Wrong assignment", log: "E11-B.log" },
    { id: "E11-B2", outcome: "unverified" },
    { id: "E15-A", outcome: "unverified" },
  ])
})
