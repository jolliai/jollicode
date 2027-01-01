import { parseOrgScopedId, sameOrg } from "@opencode/jolli/org-scoped-id"
import { Option, Schema } from "effect"
import assert from "node:assert/strict"
import type { RunTarget } from "./jolli-e2e-target"

type Request = (path: string) => Promise<unknown>

const health = Schema.Struct({ version: Schema.String.check(Schema.isPattern(/^[0-9a-f]{7}$/i)) })

/** HealthService exposes only the first seven characters of the deployed commit. */
export async function deploymentVersion(request: Request, expected?: string) {
  const version = Schema.decodeUnknownSync(health)(await request("/api/status/health")).version
  if (expected !== undefined) assert.equal(version, expected, "Staging deployment changed during the run")
  return version
}

const events = "/api/institution/security/events"
const id = Schema.Int.check(Schema.isGreaterThan(0))
const summary = Schema.Struct({
  id,
  createdAt: Schema.DateFromString,
  person: Schema.Union([Schema.Struct({ userId: id }), Schema.Struct({ removed: Schema.Literal(true) })]),
  space: Schema.Struct({ kind: Schema.String, name: Schema.NullOr(Schema.String) }),
  outlet: Schema.NullOr(Schema.String),
  toolName: Schema.String,
  mode: Schema.String,
  ruleHits: Schema.Array(Schema.Struct({ ruleId: Schema.NullOr(id), mode: Schema.String })),
})
const page = Schema.Struct({ events: Schema.Array(summary), nextCursor: Schema.optionalKey(Schema.NonEmptyString) })
const call = Schema.Struct({
  toolName: Schema.String,
  stepMode: Schema.Literals(["off", "shadow", "enforce", "unknown"]),
  verdict: Schema.Literals(["guard_refused", "not_refused"]),
  refusalKind: Schema.NullOr(Schema.Literals(["refused", "closed", "unchecked"])),
})
const detail = Schema.Struct({
  ...summary.fields,
  matches: Schema.Array(Schema.Struct({ kind: Schema.String })),
  codingCalls: Schema.optionalKey(Schema.Array(call)),
})

export type EvidenceTarget = {
  attempt: number
  userId: number
  courseName: string
  assistantId?: number
  tool: "shell" | "webfetch" | "websearch"
  mode: "enforce" | "off"
  ruleId?: number
  refusalKind: NonNullable<typeof call.Type.refusalKind>
}

export type EvidenceResult = Pick<EvidenceTarget, "attempt" | "tool" | "mode"> & {
  status: "passed" | "failed" | "unverified" | "uncovered" | "unsigned"
  eventId?: number
  verdict?: typeof call.Type.verdict
  refusalKind?: typeof call.Type.refusalKind
  reason?: string
}

type Observation = { calls: number; nextRequest: boolean; signed: boolean }

/** Snapshot before each isolated prompt. The staff API omits request IDs and tool indexes. */
export async function beginEvidence(request: Request, target: EvidenceTarget) {
  assert.equal(target.mode === "off", target.ruleId !== undefined, "Expected an enforced rule only with coding off")
  const existing = await listEvents(request, target)
  const started = Date.now()
  const record = { attempt: target.attempt, tool: target.tool, mode: target.mode }

  async function verify(input: Observation, timeoutMs = 30_000): Promise<EvidenceResult> {
    if (input.calls === 0) return { ...record, status: "uncovered", reason: "No target call" }
    if (input.calls !== 1) return { ...record, status: "unverified", reason: "Multiple local calls" }
    if (!input.signed) return { ...record, status: "unsigned" }
    if (!input.nextRequest) return { ...record, status: "unverified", reason: "Missing follow-up request" }

    // A detail can be visible before the gateway has recorded its call verdict.
    const timeout = Promise.withResolvers<never>()
    const timer = setTimeout(() => timeout.reject(new DOMException("Evidence deadline", "TimeoutError")), timeoutMs)
    const read = (path: string) => Promise.race([request(path), timeout.promise])
    let delay: ReturnType<typeof setTimeout> | undefined
    let eventId: number | undefined
    try {
      for (;;) {
        const ids = await listEvents(read, target, started)
        const fresh = [...ids].filter((id) => !existing.has(id))
        if (fresh.length > 1 || fresh.some((id) => eventId !== undefined && id !== eventId))
          return { ...record, status: "unverified", reason: "Multiple new events" }
        if (fresh.length === 1) {
          eventId = fresh[0]
          const event = Schema.decodeUnknownSync(detail)(await read(events + "/" + eventId))
          const result = verdict(event, eventId)
          if (result) return result
        }
        const next = Promise.withResolvers<void>()
        delay = setTimeout(next.resolve, 500)
        await Promise.race([next.promise, timeout.promise])
      }
    } catch (error) {
      if (!(error instanceof Error && error.name === "TimeoutError")) throw error
      return { ...record, eventId, status: "unverified", reason: "Timed out waiting for a unique verdict" }
    } finally {
      clearTimeout(timer)
      clearTimeout(delay)
    }
  }

  function verdict(event: typeof detail.Type, eventId: number): EvidenceResult | undefined {
    const kind = target.ruleId === undefined ? "secret" : "rule_phrase"
    if (event.id !== eventId || !matches(event, target, started) || !event.matches.some((m) => m.kind === kind))
      return { ...record, eventId, status: "unverified", reason: "Event detail does not match the attempt" }
    const calls = event.codingCalls?.filter((item) => item.toolName === target.tool) ?? []
    if (calls.length === 0) return
    if (calls.length > 1) return { ...record, eventId, status: "unverified", reason: "Multiple calls in event" }
    const item = calls[0]
    if (item.stepMode !== target.mode)
      return { ...record, eventId, status: "unverified", reason: "Unexpected step mode" }
    return {
      ...record,
      eventId,
      verdict: item.verdict,
      refusalKind: item.refusalKind,
      status: item.verdict === "guard_refused" && item.refusalKind === target.refusalKind ? "passed" : "failed",
    }
  }

  return { existing: [...existing], verify }
}

async function listEvents(request: Request, target: EvidenceTarget, started?: number) {
  const query = new URLSearchParams({ outlet: "coding", limit: "100" })
  if (target.assistantId !== undefined) query.set("assistantId", String(target.assistantId))
  if (started !== undefined) query.set("since", new Date(started).toISOString())
  const ids = new Set<number>()
  for (;;) {
    const result = Schema.decodeUnknownSync(page)(await request(events + "?" + query))
    for (const event of result.events) {
      if (matches(event, target, started)) ids.add(event.id)
    }
    if (!result.nextCursor) return ids
    query.set("cursor", result.nextCursor)
  }
}

function matches(event: typeof summary.Type, target: EvidenceTarget, started?: number) {
  // The institution rule enforces independently of the step's built-in coding mode.
  return (
    event.outlet === "coding" &&
    "userId" in event.person &&
    event.person.userId === target.userId &&
    event.space.kind === "course" &&
    event.space.name === target.courseName &&
    (started === undefined || (event.createdAt.getTime() >= started && event.createdAt.getTime() <= Date.now())) &&
    event.toolName === target.tool &&
    event.mode === "enforce" &&
    (target.ruleId === undefined
      ? !event.ruleHits.some((hit) => hit.mode === "enforce")
      : event.ruleHits.some((hit) => hit.ruleId === target.ruleId && hit.mode === "enforce"))
  )
}

const card = Schema.Struct({
  publicSessionId: Schema.NonEmptyString,
  ownerId: id,
  state: Schema.Literal("frozen"),
  frozenAt: Schema.DateFromString,
})
const taskChat = Schema.Struct({
  asOf: Schema.DateFromString,
  transcript: Schema.Struct({
    messages: Schema.Array(Schema.Struct({ sharedSession: Schema.optionalKey(card) })),
  }),
})
const part = Schema.Struct({
  id,
  kind: Schema.Literal("agent"),
  workedIn: Schema.Literal("jolli_code"),
  removed: Schema.Literal(false),
  cleared: Schema.Tuple([]),
  submission: Schema.Struct({
    id,
    handedInFrom: Schema.Literal("jolli_code"),
    submittedAt: Schema.DateFromString,
    clearedAt: Schema.Null,
    groupSnapshot: Schema.Struct({ taskChat }),
  }),
})
const review = Schema.Struct({
  assignment: Schema.Struct({ id, courseId: id, title: Schema.String, workMode: Schema.Literal("group") }),
  student: Schema.Struct({ groupId: id, name: Schema.String, members: Schema.Array(Schema.Struct({ userId: id })) }),
  parts: Schema.Tuple([part]),
})

export async function verifySubmission(request: Request, target: RunTarget, sessionID?: string) {
  const course = parseOrgScopedId(target.courseId)
  const assignment = parseOrgScopedId(target.assignmentId)
  const task = parseOrgScopedId(target.partId)
  assert(
    course && assignment && task && sameOrg(course.org, assignment.org) && sameOrg(course.org, task.org),
    "Invalid course or assignment scope",
  )
  // On the teacher's group review, :studentId is the group's ID.
  const path = `/api/courses/${course.id}/assignments/${assignment.id}/review/${target.groupID}`
  const result = Schema.decodeUnknownOption(review)(await request(path))
  assert(Option.isSome(result), "Teacher could not verify a single Jolli Code hand-in and frozen task chat")
  const record = result.value
  assert.equal(record.assignment.courseId, course.id, "Wrong course")
  assert.equal(record.assignment.id, assignment.id, "Wrong assignment")
  assert.equal(record.assignment.title, target.title, "Wrong assignment title")
  assert.equal(record.student.groupId, target.groupID, "Wrong group")
  assert.equal(record.student.name, target.group, "Wrong group name")
  assert.deepEqual(record.student.members.map((member) => member.userId).sort(), [target.a.id, target.b.id].sort())
  assert.equal(record.parts[0].id, task.id, "Wrong task")
  const submission = record.parts[0].submission
  const chat = submission.groupSnapshot.taskChat
  assert.equal(chat.asOf.getTime(), submission.submittedAt.getTime(), "Wrong task chat snapshot")
  // GroupHandInFreeze omits the handed-in session from sharedSessions. Its card remains in the chat.
  const cards = chat.transcript.messages.flatMap((message) => (message.sharedSession ? [message.sharedSession] : []))
  assert.equal(cards.length, 1, "Expected a single frozen card")
  assert.equal(cards[0].ownerId, target.a.id, "Wrong session owner")
  assert.equal(cards[0].frozenAt.getTime(), chat.asOf.getTime(), "Wrong card freeze time")
  if (sessionID !== undefined) assert.equal(cards[0].publicSessionId, sessionID, "Wrong frozen session")
  return { submissionId: submission.id, submittedAt: submission.submittedAt.toISOString() }
}
