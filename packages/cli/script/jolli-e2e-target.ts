import { Database } from "bun:sqlite"
import { Schema } from "effect"
import assert from "node:assert/strict"
import path from "node:path"

export const stopRun = 86
export const unverified = 87
const id = Schema.Int.check(Schema.isGreaterThan(0))
const member = Schema.Struct({ id, name: Schema.NonEmptyString })
const target = Schema.Struct({
  runID: Schema.NonEmptyString,
  scenario: Schema.NonEmptyString,
  attempt: Schema.Number,
  courseId: Schema.NonEmptyString,
  assignmentId: Schema.NonEmptyString,
  partId: Schema.NonEmptyString,
  groupID: id,
  groupSetId: Schema.optionalKey(id),
  title: Schema.NonEmptyString,
  group: Schema.NonEmptyString,
  a: member,
  b: member,
})
export type RunTarget = typeof target.Type

export const manifest = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))

export function readTarget(data: unknown, runID: string, scenario: string) {
  const value = Schema.decodeUnknownSync(target)(data)
  assert.equal(value.runID, runID, "Wrong test run")
  assert.equal(value.scenario, scenario, "Wrong test scenario")
  assert(Number.isSafeInteger(value.attempt) && value.attempt > 0, "Invalid attempt")
  const suffix = [runID, scenario, value.attempt].join("-")
  assert(value.title.endsWith(suffix) && value.group.endsWith(suffix), "Assignment or group belongs to another attempt")
  assert(value.a.id !== value.b.id && value.a.name !== value.b.name, "Two distinct test members are required")
  return value
}

const binding = Schema.Struct({
  courseId: Schema.NonEmptyString,
  task: Schema.Struct({ assignmentId: Schema.NonEmptyString, partId: Schema.NonEmptyString }),
  groupID: id,
})
const proof = Schema.Struct({ value: Schema.fromJsonString(binding) })

export function assertTarget(directory: string, sessionID: string, expected: RunTarget) {
  using database = new Database(path.join(directory, "jollicode.db"), { readonly: true })
  const row = database.query("SELECT value FROM kv WHERE key = ?").get("jolli:verified-task:" + sessionID)
  const actual = Schema.decodeUnknownSync(proof)(row).value
  assert.equal(actual.courseId, expected.courseId, "Unexpected task course")
  assert.equal(actual.task.assignmentId, expected.assignmentId, "Unexpected assignment")
  assert.equal(actual.task.partId, expected.partId, "Unexpected assignment part")
  assert.equal(actual.groupID, expected.groupID, "Unexpected task group")
}

export function checkPreview(preview: string, expected: RunTarget, sharing = false) {
  const lines = preview.split(/\r?\n/).map((line) => line.trim())
  assert.deepEqual(
    lines.filter((line) => line.startsWith("Group: ")),
    ["Group: " + expected.group],
    "Unexpected submission group",
  )
  const members = lines.filter((line) => line.startsWith("Members ("))
  assert.equal(members.length, 1, "Missing group members")
  assert(
    [expected.a, expected.b].some(
      (first, index) =>
        members[0] === "Members (2): " + first.name + ", " + (index ? expected.a.name : expected.b.name),
    ),
    "Unexpected submission members",
  )
  if (!sharing) return
  const missing = lines.filter((line) => line.startsWith("Not shared: "))
  assert.equal(missing.length, 1, "Missing sharing status")
  assert.equal(missing[0], `Not shared: ${expected.b.name} (only their messages in the group chat go with it)`)
}

export const TaskListings = Schema.Struct({
  assignment: Schema.Struct({ id: Schema.String, courseId: Schema.String, title: Schema.String }),
  group: Schema.Struct({ id: Schema.Number, name: Schema.String, members: Schema.Array(Schema.String) }),
  unavailable: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        partId: Schema.String,
        standing: Schema.Struct({ handedInAt: Schema.optionalKey(Schema.String) }),
      }),
    ),
  ),
})

export function checkSubmitted(data: unknown, target: RunTarget) {
  const response = Schema.decodeUnknownSync(TaskListings)(data)
  assert.equal(response.assignment.courseId, target.courseId, "Submission belongs to a different course")
  assert.equal(response.assignment.id, target.assignmentId, "Submission belongs to a different assignment")
  assert.equal(response.assignment.title, target.title, "Submission belongs to a different run")
  assert.equal(response.group.id, target.groupID)
  assert.equal(response.group.name, target.group)
  assert.deepEqual([...response.group.members].sort(), [target.a.name, target.b.name].sort())
  const submitted = response.unavailable?.filter((item) => item.partId === target.partId)
  assert(
    submitted?.length === 1 && submitted[0].standing.handedInAt,
    "The other student could not verify the submission for this task",
  )
}

export async function runCases<Item extends { id: string; scenario: string }>(
  items: readonly Item[],
  execute: (item: Item) => Promise<{
    code: number
    checks: string[]
    skipped: string[]
    failure: string | undefined
    log: string
  }>,
) {
  const results = []
  let stopped = false
  for (const item of items) {
    const info = { id: item.id, scenario: item.scenario }
    if (stopped) {
      results.push({
        ...info,
        outcome: "unverified",
        seconds: 0,
        checks: [],
        skipped: ["Stopped after an unverified group assignment"],
        failure: undefined,
        log: "",
      })
      continue
    }
    const started = performance.now()
    const result = await execute(item)
    stopped = result.code === stopRun
    results.push({
      ...info,
      outcome: result.code === 0 ? "passed" : result.code === unverified ? "unverified" : "failed",
      seconds: Math.round((performance.now() - started) / 100) / 10,
      checks: result.checks,
      skipped: result.skipped,
      failure: result.failure,
      log: result.log,
    })
  }
  return results
}
