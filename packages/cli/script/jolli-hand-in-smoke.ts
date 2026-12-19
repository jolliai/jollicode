import type { OpenCodeClient } from "@opencode/client"
import { Jolli } from "@opencode/schema/jolli"
import { Session } from "@opencode/schema/session"
import { Schema } from "effect"
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { JOLLI_CODE_PARTICIPATION_HEADER } from "../../jolli/src/coding-headers"

const submit = "jolli_submit_task"
const reflection = "I checked the example carefully."
const submissionTime = "2026-12-03T02:00:00.000Z"

type Task = {
  readonly id: number
  sessionID?: string
  version: number
  previewCount: number
  posts: number
  writes: number
  preview?: { token: string; version: number; members: string | undefined }
  offer: boolean
  result?: unknown
  loseReply?: boolean
  turnedInAt?: string
  turnInPosts: number
  loseTurnInReply?: boolean
  reopened?: boolean
  excluded?: boolean
  members?: number[]
}

export function makeHandInFixture() {
  const assignments = new Map(
    [1, 2, 3, 4].map((id): [number, Task] => [
      id,
      {
        id,
        version: 1,
        previewCount: 0,
        posts: 0,
        writes: 0,
        offer: false,
        turnInPosts: 0,
        ...(id <= 3 ? { members: [201, 202] } : {}),
      },
    ]),
  )
  const submitted = (task: Task) => task.writes > 0 && !task.reopened
  const groupOf = (task: Task) =>
    task.members && {
      id: task.id + 10,
      name: "Lab partners",
      members: task.members.map((id) => ({ id, name: id === 201 ? "Alex" : "Sam" })),
      checksTurnInMembers: true,
    }
  const progress = (task: Task) => ({
    state: task.turnedInAt ? "turned_in" : "in_progress",
    partsSubmitted: submitted(task) ? 1 : 0,
    partsTotal: 1,
    turnedInAt: task.turnedInAt ?? null,
  })
  const parts = (task: Task) => ({
    id: task.id,
    kind: "agent",
    assistantId: 1,
    assistantName: "Granted tutor",
    assistantBlurb: "",
    assistantStatus: "live",
    workedIn: "jolli_code",
    turnIn: { transcript: task.version > 1, summary: true, reflection: true },
    reflectionPrompt: "What did you check?",
    attempts: task.sessionID ? [{ id: task.id, conversationId: task.sessionID, countedAt: null }] : [],
    submission: submitted(task) ? { attemptId: task.id, submittedAt: submissionTime, submittedByName: "Alex" } : null,
    owed: true,
  })
  const assignment = (task: Task) => ({
    id: task.id,
    courseId: 1,
    title: `Fixture assignment ${task.id}`,
    description: "",
    status: "published",
    opensAt: null,
    dueAt: null,
    stopAtDue: false,
    authorName: "Fixture teacher",
    progress: progress(task),
    ...(groupOf(task) ? { group: groupOf(task) } : {}),
  })

  return {
    assignments,
    async route(request: Request, pathname: string) {
      // At group work Core reads who the viewer is, to tell their own attempts and hand-ins from a classmate's (V2-05).
      if (pathname === "/api/profile") return Response.json({ userId: 201 })
      const base = "/api/courses/1/assignments"
      if (!pathname.startsWith(base)) return
      assert.equal(request.headers.get("x-org-slug"), "math")
      if (pathname === `${base}/student-view`) {
        const items = [...assignments.values()]
          .filter((task) => !task.excluded)
          .map((task) => ({
            ...assignment(task),
            tasks: [{ partId: task.id, assistantId: 1, workedIn: "jolli_code", submitted: submitted(task) }],
          }))
        return Response.json({
          todo: items.filter((item) => !item.progress.turnedInAt),
          upcoming: [],
          completed: items.filter((item) => item.progress.turnedInAt),
        })
      }
      const whole = /^\/(\d+)\/turn-in$/.exec(pathname.slice(base.length))
      if (whole) {
        assert.equal(request.method, "POST")
        const task = assignments.get(Number(whole[1]))
        assert(task)
        if (task.excluded) return Response.json({ error: "Not found" }, { status: 404 })
        const group = groupOf(task)
        if (group) assert.deepEqual(await request.json(), { expectedGroup: { id: group.id, memberIds: task.members } })
        else assert.equal(await request.text(), "")
        task.turnInPosts++
        if (!submitted(task) && !task.turnedInAt)
          return Response.json(
            { code: "parts_unsubmitted", error: "Required tasks are missing.", partIds: [task.id] },
            { status: 409 },
          )
        task.turnedInAt ??= "2026-12-03T02:15:00.000Z"
        if (task.loseTurnInReply) return new Response(null, { status: 503 })
        return Response.json({ ...assignment(task), parts: [parts(task)] })
      }
      const found = /^\/(\d+)\/(?:student-view|parts\/(\d+)\/jolli-code\/(sessions|preview|hand-in))$/.exec(
        pathname.slice(base.length),
      )
      assert(found)
      const task = assignments.get(Number(found[1]))
      assert(task)
      if (task.excluded) return Response.json({ error: "Not found" }, { status: 404 })
      if (!found[3]) return Response.json({ ...assignment(task), parts: [parts(task)] })
      assert.equal(Number(found[2]), task.id)
      assert.equal(request.method, "POST")
      assert.equal(request.headers.get(JOLLI_CODE_PARTICIPATION_HEADER), "2")
      const body = Schema.decodeUnknownSync(
        Schema.Struct({
          publicSessionId: Schema.String,
          reflection: Schema.optionalKey(Schema.String),
          throughSeq: Schema.optionalKey(Schema.Number),
          previewToken: Schema.optionalKey(Schema.String),
        }),
      )(await request.json())
      if (found[3] === "sessions") {
        if (task.sessionID) assert.equal(body.publicSessionId, task.sessionID)
        task.sessionID = body.publicSessionId
        return Response.json({
          courseId: 1,
          courseAssistantId: 1,
          groupId: groupOf(task)?.id,
          config: { opener: { text: "Open fixture task" } },
        })
      }
      assert.equal(body.publicSessionId, task.sessionID)
      assert.equal(body.reflection, reflection)
      if (found[3] === "preview") {
        assert.equal(task.writes, 0)
        const token = randomBytes(32).toString("base64url")
        task.previewCount++
        task.preview = { token, version: task.version, members: task.members?.join(",") }
        return Response.json({
          previewToken: token,
          assignmentTitle: assignment(task).title,
          taskTitle: "Task 1",
          staffLabel: "Fixture teacher",
          messageCount: 2,
          throughSeq: 20,
          includes: parts(task).turnIn,
          summary: { kind: "ready", throughSeq: 20, summary: "Fixture summary visible to the student." },
          reflectionPrompt: "What did you check?",
          reflection,
          project: null,
          ...(groupOf(task) ? { group: groupOf(task) } : {}),
        })
      }
      task.posts++
      assert.equal(body.throughSeq, 20)
      assert.equal(body.previewToken, task.preview?.token)
      if (task.preview?.version !== task.version || task.preview.members !== task.members?.join(","))
        return Response.json({ code: "field_invalid", error: "The approved preview changed." }, { status: 400 })
      assert.equal(task.writes, 0)
      task.writes++
      if (task.loseReply) return new Response(null, { status: 503 })
      return Response.json({ part: parts(task), owedCount: 0 })
    },
    model(sessionID: string, advertised: boolean, result: unknown) {
      const task = [...assignments.values()].find((candidate) => candidate.sessionID === sessionID)
      if (!task) {
        assert.equal(advertised, false, "ordinary course sessions cannot see the submission tool")
        return
      }
      assert(advertised, "the verified Session did not offer the submit tool")
      if (result !== undefined) task.result = result
      if (!task.offer) return
      task.offer = false
      return { id: `fixture-submit-${crypto.randomUUID()}`, name: submit, args: { reflection } }
    },
  }
}

export async function verifyHandIn(input: {
  readonly ordinary: OpenCodeClient
  readonly signed: OpenCodeClient
  readonly forged?: OpenCodeClient
  readonly directory: string
  readonly tasks: ReturnType<typeof makeHandInFixture>
  readonly until: <A>(read: () => A | Promise<A>, label: string) => Promise<NonNullable<A>>
  readonly record: (message: string) => void
}) {
  const { ordinary, signed, forged, tasks, directory, until, record } = input
  const location = { directory }
  const taskCall = (method: string, values: Parameters<OpenCodeClient["rpc"]["call"]>[0]["input"]) =>
    signed.rpc.call({ rpcID: "jolli.course-task", method, location, input: values })
  const visible = await until(
    async () =>
      taskCall("list", {}).catch((error: Error) => {
        if (error.message !== "RPC is unavailable: jolli.course-task") throw error
        return undefined
      }),
    "assignment picker registration",
  )
  const readList = Schema.decodeUnknownSync(Schema.Struct({ assignments: Schema.Array(Jolli.CourseAssignmentChoice) }))
  const readTasks = Schema.decodeUnknownSync(
    Schema.Struct({
      tasks: Schema.Array(Jolli.CourseTaskChoice),
      turnIn: Jolli.CourseTurnInStatus,
      group: Schema.optionalKey(Jolli.CourseAssignmentGroup),
    }),
  )
  const answerTurnIn = Schema.decodeUnknownSync(Jolli.CourseTurnInAnswer)
  const open = Schema.decodeUnknownSync(Schema.Struct({ sessionID: Session.ID }))
  const list = readList(visible.output).assignments
  assert.equal(list.length, 4)
  const selection = (item: Jolli.AssignmentSummary) => ({ courseId: item.courseId, assignmentId: item.id })
  const getTasks = async (assignment: Jolli.AssignmentSummary) =>
    readTasks((await taskCall("tasks", selection(assignment))).output)
  const getTask = async (assignment: Jolli.AssignmentSummary) => (await getTasks(assignment)).tasks[0]
  const start = async (id: number) => {
    const assignment = list.find((item) => item.id === `school:math:${id}`)
    assert(assignment)
    const view = await getTasks(assignment)
    const task = view.tasks[0]
    assert.equal(task.partId, `school:math:${id}`)
    assert.equal(task.sessionID, undefined)
    const result = open(
      (
        await taskCall("start", {
          sessionID: Session.ID.create(),
          courseId: assignment.courseId,
          assignmentId: assignment.id,
          assistantId: task.assistantId,
          partId: task.partId,
          model: task.model,
          ...(view.group ? { groupID: view.group.id } : {}),
        })
      ).output,
    )
    assert.equal((await getTask(assignment)).sessionID, result.sessionID)
    const state = tasks.assignments.get(id)
    assert(state)
    assert.equal(state.sessionID, result.sessionID)
    // A permissive Session rule cannot substitute for the private confirmation.
    await ordinary.session.update({
      sessionID: result.sessionID,
      permissions: [{ action: submit, resource: "*", effect: "allow" }],
    })
    return { state, sessionID: result.sessionID, assignment }
  }
  const offer = async (state: Task, id: string) => {
    state.offer = true
    state.result = undefined
    await signed.session.prompt({
      sessionID: id,
      id: `msg_${crypto.randomUUID()}`,
      text: "Please submit this course task.",
    })
  }
  const wait = (sessionID: string) =>
    ordinary.experimental.session.wait({ sessionID }, { signal: AbortSignal.timeout(30_000) })
  const confirmation = async (sessionID: string) => {
    const request = await until(
      async () => (await ordinary.permission.list({ sessionID })).find((pending) => pending.sessionID === sessionID),
      "compiled signed hand-in preview",
    )
    assert.equal(request.action, submit)
    assert.equal(request.experimental?.confirmation, "required")
    assert.match(request.resources.join("\n"), /Fixture summary visible to the student/)
    assert.match(request.resources.join("\n"), /I checked the example carefully/)
    assert.equal(request.save, undefined)
    return { sessionID, requestID: request.id }
  }

  const groupAssignment = list.find((item) => item.id === "school:math:1")!
  const groupTask = (await getTasks(groupAssignment)).tasks[0]
  const excluded = tasks.assignments.get(1)!
  excluded.excluded = true
  assert.match(JSON.stringify((await taskCall("tasks", selection(groupAssignment))).output), /error/)
  assert.match(
    JSON.stringify(
      (
        await taskCall("start", {
          ...selection(groupAssignment),
          sessionID: Session.ID.create(),
          assistantId: groupTask.assistantId,
          partId: groupTask.partId,
          model: groupTask.model,
          groupID: 11,
        })
      ).output,
    ),
    /error/,
  )
  excluded.excluded = false
  record("compiled nonmember cannot read or start the group assignment")
  const approved = await start(1)
  const beforeTurnIn = await getTasks(approved.assignment)
  assert.equal(beforeTurnIn.turnIn.status, "blocked")
  assert.match(JSON.stringify(beforeTurnIn.turnIn), /Still to hand in.*Task 1/)
  assert.equal(
    answerTurnIn(
      (
        await taskCall("turnIn", {
          ...selection(approved.assignment),
          confirmationID: "missing",
          decision: "confirm",
        })
      ).output,
    ).status,
    "blocked",
  )
  assert.equal(approved.state.turnInPosts, 0)
  record("compiled assignment turn-in blocks on missing required tasks without posting")
  await offer(approved.state, approved.sessionID)
  const first = await confirmation(approved.sessionID)
  const groupConfirmation = (await ordinary.permission.list({ sessionID: approved.sessionID }))[0]
  assert.match(groupConfirmation.resources.join("\n"), /Group: Lab partners/)
  assert.match(groupConfirmation.resources.join("\n"), /Alex, Sam/)
  assert(
    !JSON.stringify(await ordinary.permission.request.list({ location })).includes(
      approved.state.preview?.token ?? "missing",
    ),
  )
  await assert.rejects(() => ordinary.permission.reply({ ...first, decision: "once" }))
  if (forged) await assert.rejects(() => forged.permission.reply({ ...first, decision: "once" }))
  await assert.rejects(() => signed.permission.reply({ ...first, decision: "always" }))
  assert.equal(approved.state.posts, 0)
  await signed.permission.reply({ ...first, decision: "once" })
  await wait(approved.sessionID)
  assert.equal(approved.state.writes, 1)
  assert.match(JSON.stringify(approved.state.result), /the course sent a receipt/)
  await assert.rejects(() => signed.permission.reply({ ...first, decision: "once" }))
  await offer(approved.state, approved.sessionID)
  await wait(approved.sessionID)
  assert.equal(approved.state.previewCount, 1)
  assert.equal(approved.state.posts, 1)
  assert.match(JSON.stringify(approved.state.result), /receipt is confirmed/)
  record("compiled task picker, signed approval, receipt and duplicate submission")

  const rejected = await start(2)
  await offer(rejected.state, rejected.sessionID)
  const decline = await confirmation(rejected.sessionID)
  await signed.permission.reply({ ...decline, decision: "reject", message: "Leave this task open." })
  await wait(rejected.sessionID)
  assert.equal(rejected.state.posts, 0)
  assert.equal(rejected.state.writes, 0)
  record("compiled hand-in rejection sends no submission")

  const stale = await start(3)
  await offer(stale.state, stale.sessionID)
  const expired = await confirmation(stale.sessionID)
  stale.state.members = [201]
  await signed.permission.reply({ ...expired, decision: "once" })
  await wait(stale.sessionID)
  assert.equal(stale.state.posts, 1)
  assert.equal(stale.state.writes, 0)
  assert.match(JSON.stringify(stale.state.result), /The preview expired/)
  await offer(stale.state, stale.sessionID)
  const renewed = await confirmation(stale.sessionID)
  assert.notEqual(renewed.requestID, expired.requestID)
  assert.equal(stale.state.posts, 1)
  await signed.permission.reply({ ...renewed, decision: "once" })
  await wait(stale.sessionID)
  assert.equal(stale.state.writes, 1)
  assert.equal(stale.state.posts, 2)
  record("compiled task roster change requires a fresh preview and a fresh confirmation")

  const lost = await start(4)
  lost.state.loseReply = true
  await offer(lost.state, lost.sessionID)
  await signed.permission.reply({ ...(await confirmation(lost.sessionID)), decision: "once" })
  await wait(lost.sessionID)
  assert.equal(lost.state.posts, 1)
  assert.equal(lost.state.writes, 1)
  assert.match(JSON.stringify(lost.state.result), /the course sent a receipt/)
  record("compiled lost hand-in response recovers the durable receipt without another POST")

  const previewTurnIn = async (assignment: Jolli.AssignmentSummary) => {
    const view = (await getTasks(assignment)).turnIn
    assert.equal(view.status, "ready")
    assert.match(view.lines.join("\n"), /Fixture teacher/)
    return { ...selection(assignment), confirmationID: view.confirmationID }
  }
  const declinedTurnIn = await previewTurnIn(approved.assignment)
  const ordinaryAnswer = await ordinary.rpc.call({
    rpcID: "jolli.course-task",
    method: "turnIn",
    location,
    input: { ...declinedTurnIn, decision: "confirm" },
  })
  assert.equal(answerTurnIn(ordinaryAnswer.output).status, "blocked")
  assert.deepEqual(answerTurnIn((await taskCall("turnIn", { ...declinedTurnIn, decision: "reject" })).output), {
    status: "rejected",
  })
  assert.equal(
    answerTurnIn((await taskCall("turnIn", { ...declinedTurnIn, decision: "confirm" })).output).status,
    "blocked",
  )
  assert.equal(approved.state.turnInPosts, 0)
  record("compiled assignment turn-in requires a signed decision and discards rejected confirmations")

  const oldRoster = await previewTurnIn(approved.assignment)
  approved.state.members = [201]
  assert.equal(answerTurnIn((await taskCall("turnIn", { ...oldRoster, decision: "confirm" })).output).status, "blocked")
  assert.equal(approved.state.turnInPosts, 0)
  record("compiled group roster change invalidates a pending turn-in")
  const approvedTurnIn = { ...(await previewTurnIn(approved.assignment)), decision: "confirm" }
  const results = await Promise.all([taskCall("turnIn", approvedTurnIn), taskCall("turnIn", approvedTurnIn)])
  const answers = results.map((result) => answerTurnIn(result.output))
  assert.deepEqual(answers.map((answer) => answer.status).sort(), ["blocked", "submitted"])
  const receipt = answers.find((answer) => answer.status === "submitted")
  assert.equal(receipt?.groupName, "Lab partners")
  assert.deepEqual((await getTasks(approved.assignment)).turnIn, receipt)
  const completed = readList((await taskCall("list", {})).output).assignments.find(
    (item) => item.id === approved.assignment.id,
  )
  assert.equal(completed?.turnedInAt, approved.state.turnedInAt)
  assert.equal(approved.state.turnInPosts, 1)
  assert.equal((await getTasks(approved.assignment)).tasks.length, 0)
  record("compiled assignment turn-in confirms once and reopens the durable receipt from the picker")

  const changedTurnIn = await previewTurnIn(stale.assignment)
  stale.state.reopened = true
  const blockedTurnIn = answerTurnIn((await taskCall("turnIn", { ...changedTurnIn, decision: "confirm" })).output)
  assert.equal(blockedTurnIn.status, "blocked")
  assert.match(JSON.stringify(blockedTurnIn), /Still to hand in/)
  assert.equal(stale.state.turnInPosts, 0)
  lost.state.loseTurnInReply = true
  const recovered = answerTurnIn(
    (await taskCall("turnIn", { ...(await previewTurnIn(lost.assignment)), decision: "confirm" })).output,
  )
  assert.equal(recovered.status, "submitted")
  assert.equal(lost.state.turnInPosts, 1)
  record("compiled assignment turn-in rechecks reopened tasks and recovers a lost response without posting again")
}
