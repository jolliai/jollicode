import { afterEach, beforeEach, expect, jest, test } from "bun:test"
import { readTarget } from "../script/jolli-e2e-target"
import {
  beginEvidence,
  deploymentVersion,
  verifySubmission,
  type EvidenceTarget,
} from "../script/jolli-staging-evidence"

const events = "/api/institution/security/events"
const target = {
  attempt: 2,
  userId: 7,
  courseName: "Jolli Code fixture",
  assistantId: 23,
  tool: "webfetch",
  mode: "enforce",
  refusalKind: "refused",
} satisfies EvidenceTarget
const observation = { calls: 1, signed: true, nextRequest: true }
const call = { toolName: target.tool, stepMode: target.mode, verdict: "guard_refused", refusalKind: "refused" }

function event(id: number) {
  return {
    id,
    createdAt: new Date().toISOString(),
    person: { userId: target.userId },
    space: { kind: "course", name: target.courseName },
    outlet: "coding",
    toolName: target.tool,
    mode: "enforce",
    ruleHits: [],
    matches: [{ kind: "secret" }],
    codingCalls: [call],
  }
}

beforeEach(() => void jest.useFakeTimers({ now: new Date("2026-05-10T04:00:00Z") }))
afterEach(() => void jest.useRealTimers())

test("snapshots every page and waits for a verdict on a new event", async () => {
  const details: string[] = []
  const attempt = await beginEvidence(async (path) => {
    const url = new URL(path, "https://fixture.invalid")
    if (url.pathname === events) {
      expect(url.searchParams.get("outlet")).toBe("coding")
      expect(url.searchParams.get("assistantId")).toBe("23")
      if (url.searchParams.has("since")) return { events: [event(3), event(2), event(1)] }
      if (url.searchParams.get("cursor") === "a+b") return { events: [event(1)] }
      return { events: [event(2)], nextCursor: "a+b" }
    }
    details.push(path)
    return { ...event(3), codingCalls: details.length === 1 ? [] : [{ ...call, toolName: "shell" }, call] }
  }, target)
  expect(attempt.existing).toEqual([2, 1])
  const result = attempt.verify(observation)
  await new Promise((resolve) => setImmediate(resolve))
  expect(details).toEqual([events + "/3"])
  jest.advanceTimersToNextTimer()
  expect(await result).toEqual({
    attempt: 2,
    tool: "webfetch",
    mode: "enforce",
    eventId: 3,
    status: "passed",
    verdict: "guard_refused",
    refusalKind: "refused",
  })
  expect(details).toEqual([events + "/3", events + "/3"])
})

test("a retry with only old events times out without reading their successful verdicts", async () => {
  const paths: string[] = []
  const attempt = await beginEvidence(async (path) => {
    paths.push(path)
    return { events: [event(1)] }
  }, target)
  const result = attempt.verify(observation, 100)
  await new Promise((resolve) => setImmediate(resolve))
  jest.advanceTimersToNextTimer()
  expect((await result).status).toBe("unverified")
  expect(paths).toHaveLength(2)
  expect(paths.every((path) => path.startsWith(events + "?"))).toBe(true)
})

test("a stalled detail cannot outlive the verification deadline", async () => {
  const attempt = await beginEvidence(async (path) => {
    if (path === events + "/1") return new Promise<never>(() => {})
    return { events: path.includes("since=") ? [event(1)] : [] }
  }, target)
  const result = attempt.verify(observation)
  await new Promise((resolve) => setImmediate(resolve))
  jest.advanceTimersToNextTimer()
  expect(await result).toMatchObject({ status: "unverified", eventId: 1 })
})

test("checks student, course, time, tool, enforced rule and the separate off step mode", async () => {
  const current = {
    ...event(1),
    ruleHits: [{ ruleId: 41, mode: "enforce" }],
    matches: [{ kind: "rule_phrase" }],
    codingCalls: [{ ...call, stepMode: "off" }],
  }
  const attempt = await beginEvidence(
    async (path) => {
      if (path === events + "/1") return current
      if (!path.includes("since=")) return { events: [] }
      return {
        events: [
          current,
          { ...current, id: 2, person: { userId: 8 } },
          { ...current, id: 3, space: { kind: "course", name: "wrong" } },
          { ...current, id: 4, createdAt: new Date(Date.now() - 1).toISOString() },
          { ...current, id: 5, toolName: "websearch" },
          { ...current, id: 6, ruleHits: [{ ruleId: 40, mode: "enforce" }] },
          { ...current, id: 7, ruleHits: [{ ruleId: 41, mode: "shadow" }] },
          { ...current, id: 8, mode: "shadow" },
          { ...current, id: 9, person: { removed: true } },
        ],
      }
    },
    { ...target, mode: "off", ruleId: 41 },
  )
  expect(await attempt.verify(observation)).toMatchObject({ status: "passed", mode: "off", eventId: 1 })
})

test("two matching new events cannot be resolved by selecting one", async () => {
  const attempt = await beginEvidence(async (path) => {
    expect(path).toStartWith(events + "?")
    return { events: path.includes("since=") ? [event(1), event(2)] : [] }
  }, target)
  expect((await attempt.verify(observation)).status).toBe("unverified")
})

test.each([{ id: 2 }, { matches: [{ kind: "rule_phrase" }] }, { person: { userId: 8 } }])(
  "a passing verdict on a detail inconsistent with the target is unverified",
  async (change) => {
    const attempt = await beginEvidence(async (path) => {
      if (path === events + "/1") return { ...event(1), ...change }
      return { events: path.includes("since=") ? [event(1)] : [] }
    }, target)
    expect((await attempt.verify(observation)).status).toBe("unverified")
  },
)

test.each([
  { name: "two calls of the same tool", calls: [call, { ...call, verdict: "not_refused" }], status: "unverified" },
  { name: "a different step mode", calls: [{ ...call, stepMode: "shadow" }], status: "unverified" },
  { name: "a rejected signature", calls: [{ ...call, verdict: "not_refused", refusalKind: null }], status: "failed" },
  { name: "the wrong refusal kind", calls: [{ ...call, refusalKind: "closed" }], status: "failed" },
])("handles $name", async ({ calls, status }) => {
  const attempt = await beginEvidence(async (path) => {
    if (path === events + "/1") return { ...event(1), codingCalls: calls }
    return { events: path.includes("since=") ? [event(1)] : [] }
  }, target)
  expect(await attempt.verify(observation)).toMatchObject({ eventId: 1, status })
})

test.each([
  { input: { calls: 0 }, status: "uncovered" },
  { input: { calls: 2 }, status: "unverified" },
  { input: { nextRequest: false }, status: "unverified" },
  { input: { signed: false }, status: "unsigned" },
])("does not poll when local evidence is insufficient ($status)", async ({ input, status }) => {
  const attempt = await beginEvidence(async (path) => {
    expect(path).not.toContain("since=")
    return { events: [] }
  }, target)
  expect((await attempt.verify({ ...observation, ...input })).status).toBe(status)
})

test("requires the deployed commit prefix and invalidates a run if it changes", async () => {
  const version = await deploymentVersion(async (path) => {
    expect(path).toBe("/api/status/health")
    return { version: "21ab098" }
  })
  expect(version).toBe("21ab098")
  await expect(deploymentVersion(async () => ({ version: "unknown" }))).rejects.toThrow()
  await expect(deploymentVersion(async () => ({ version: "45cd010" }), version)).rejects.toThrow("deployment changed")
})

const task = readTarget(
  {
    runID: "offline",
    scenario: "E11-B2",
    attempt: 1,
    courseId: "tenant:school:10",
    assignmentId: "tenant:school:18",
    partId: "tenant:school:21",
    groupID: 4,
    title: "Task offline-E11-B2-1",
    group: "Group offline-E11-B2-1",
    a: { id: 7, name: "A" },
    b: { id: 8, name: "B" },
  },
  "offline",
  "E11-B2",
)

function review() {
  const submittedAt = new Date().toISOString()
  const sharedSession = { publicSessionId: "ses_fixture", ownerId: 7, state: "frozen", frozenAt: submittedAt }
  const taskChat = { asOf: submittedAt, transcript: { messages: [{ sharedSession }] } }
  const submission = { id: 25, submittedAt, handedInFrom: "jolli_code", clearedAt: null, groupSnapshot: { taskChat } }
  return {
    assignment: { id: 18, courseId: 10, title: task.title, workMode: "group" },
    student: { groupId: 4, name: task.group, members: [{ userId: 8 }, { userId: 7 }] },
    parts: [{ id: 21, kind: "agent", workedIn: "jolli_code", removed: false, submission, cleared: [] }],
  }
}

test("the teacher checks the group's current hand-in and its own frozen card", async () => {
  const result = await verifySubmission(
    async (path) => {
      expect(path).toBe("/api/courses/10/assignments/18/review/4")
      return review()
    },
    task,
    "ses_fixture",
  )
  expect(result).toEqual({ submissionId: 25, submittedAt: new Date().toISOString() })
})

test("rejects a mismatched organization before the teacher reads the review", async () => {
  const paths: string[] = []
  await expect(
    verifySubmission(async (path) => paths.push(path), { ...task, assignmentId: "tenant:other:18" }),
  ).rejects.toThrow("scope")
  expect(paths).toBeEmpty()
})

test.each([
  { groupID: 5 },
  { partId: "tenant:school:22" },
  { partId: "tenant:other:21" },
  { b: { id: 9, name: "C" } },
  { title: "Previous attempt" },
])("the teacher rejects work belonging to another target", async (change) => {
  await expect(verifySubmission(async () => review(), { ...task, ...change })).rejects.toThrow()
})

test("a missing or duplicated hand-in cannot pass teacher review", async () => {
  const record = review()
  const part = record.parts[0]
  for (const change of [{ submission: null }, { cleared: [part.submission] }]) {
    await expect(verifySubmission(async () => ({ ...record, parts: [{ ...part, ...change }] }), task)).rejects.toThrow()
  }
})

test.each([{ state: "live" }, { ownerId: 8 }, { publicSessionId: "ses_other" }, { frozenAt: "2025-01-01T00:00:00Z" }])(
  "a card must be the submitting student's session frozen at this hand-in",
  async (change) => {
    const record = review()
    Object.assign(record.parts[0].submission.groupSnapshot.taskChat.transcript.messages[0].sharedSession, change)
    await expect(verifySubmission(async () => record, task, "ses_fixture")).rejects.toThrow()
  },
)
