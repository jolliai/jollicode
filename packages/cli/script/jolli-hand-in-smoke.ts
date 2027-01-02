import type { OpenCodeClient } from "@opencode/client"
import { Jolli } from "@opencode/schema/jolli"
import { Session } from "@opencode/schema/session"
import { Schema } from "effect"
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { JOLLI_CODE_PARTICIPATION_HEADER } from "../../jolli/src/coding-headers"

const submit = "jolli_submit_task"
const handInChat = "jolli_hand_in_chat"
const turnInAssignment = "jolli_turn_in_assignment"
type HandInTool = typeof submit | typeof handInChat | typeof turnInAssignment
const reflection = "I checked the example carefully."
const submissionTime = "2026-12-03T02:00:00.000Z"

/** One chat of a task that takes several: opened, then handed in up to `throughSeq`. */
type Chat = { readonly id: number; readonly sessionID: string; throughSeq: number; handedIn: boolean }

type Task = {
  readonly id: number
  sessionID?: string
  version: number
  previewCount: number
  posts: number
  writes: number
  preview?: { token: string; version: number; members: string | undefined }
  offer?: HandInTool
  result?: unknown
  loseReply?: boolean
  turnedInAt?: string
  turnInPosts: number
  loseTurnInReply?: boolean
  reopened?: boolean
  excluded?: boolean
  members?: number[]
  ready?: number[]
  revision?: number
  /** Present at a task that takes several chats, in the order they were opened. */
  chats?: Chat[]
  /** What the student wrote in each of its chats since it was handed in. */
  newerMessages?: number
}

export function makeHandInFixture() {
  const assignments = new Map(
    [1, 2, 3, 4, 5, 6, 7, 9].map((id): [number, Task] => [
      id,
      {
        id,
        version: 1,
        previewCount: 0,
        posts: 0,
        writes: 0,
        turnInPosts: 0,
        ...(id === 9 ? { members: [201, 202], ready: [], chats: [] } : {}),
        ...(id <= 3 ? { members: [201, 202] } : {}),
        ...(id === 5 || id === 6 ? { chats: [] } : {}),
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
      ready:
        task.ready &&
        task.members.map((id) => ({
          id,
          readyAt: task.ready?.includes(id) ? submissionTime : null,
        })),
    }
  const progress = (task: Task) => ({
    state: task.turnedInAt ? "turned_in" : "in_progress",
    partsSubmitted: submitted(task) ? 1 : 0,
    partsTotal: task.id === 7 ? 2 : 1,
    turnedInAt: task.turnedInAt ?? null,
  })
  const handedIn = (task: Task) =>
    (task.chats ?? [])
      .filter((chat) => chat.handedIn)
      .map((chat) => ({
        attemptId: chat.id,
        throughSeq: chat.throughSeq,
        handedInAt: submissionTime,
        title: `Chat ${chat.id}`,
        messageCount: chat.throughSeq / 10,
        newerMessages: task.newerMessages ?? 0,
      }))
  const severalParts = (task: Task) => ({
    id: task.id,
    kind: "agent",
    assistantId: 1,
    assistantName: "Granted tutor",
    assistantBlurb: "",
    assistantStatus: "live",
    workedIn: "jolli_code",
    turnIn: { transcript: true, summary: true, reflection: false },
    reflectionPrompt: null,
    chatsHandedIn: task.ready ? "every" : "several",
    chatsToSubmit:
      task.ready &&
      task.chats?.map((chat) => ({
        attemptId: chat.id,
        handedInAt: submissionTime,
        title: `Chat ${chat.id}`,
        throughSeq: chat.throughSeq,
        messageCount: 2,
        newerMessages: 0,
        project: {
          remoteUrl: null,
          branch: `lab-${chat.id}`,
          commits:
            task.revision && chat.id === 90
              ? [
                  {
                    sha: "a".repeat(40),
                    shortSha: "aaaaaaa",
                    subject: "Review lists",
                    committedAt: submissionTime,
                    pushed: true,
                  },
                ]
              : [],
          pullRequests: [],
        },
      })),
    handedInChats: handedIn(task),
    attempts: (task.chats ?? []).map((chat) => ({ id: chat.id, conversationId: chat.sessionID, countedAt: null })),
    submission: submitted(task) ? { attemptId: null, submittedAt: submissionTime, chats: handedIn(task) } : null,
    owed: true,
  })
  const oneChatParts = (task: Task) => ({
    id: task.id,
    kind: "agent",
    assistantId: 1,
    assistantName: "Granted tutor",
    assistantBlurb: "",
    assistantStatus: "live",
    workedIn: "jolli_code",
    turnIn: { transcript: task.version > 1, summary: task.id !== 7, reflection: task.id !== 7 },
    reflectionPrompt: "What did you check?",
    attempts: task.sessionID ? [{ id: task.id, conversationId: task.sessionID, countedAt: null }] : [],
    submission: submitted(task)
      ? {
          attemptId: task.id,
          submittedAt: submissionTime,
          submittedByName: "Alex",
          completionKind: task.id === 7 ? "participation" : "hand_in",
        }
      : null,
    owed: true,
  })
  const parts = (task: Task) => (task.chats ? severalParts(task) : oneChatParts(task))
  // Assignment 7 opens its second part once the gateway counts participation in the first.
  const assignmentParts = (task: Task) => {
    const first = parts(task)
    if (task.id !== 7) return [first]
    return [
      { ...first, dueAt: "2035-01-18T00:15:00+08:00" },
      {
        ...first,
        id: 8,
        dueAt: null,
        attempts: [],
        submission: null,
        orderWait: submitted(task) ? null : { taskId: 7, taskName: "Granted tutor" },
      },
    ]
  }
  const assignment = (task: Task) => ({
    id: task.id,
    courseId: 1,
    title: `Fixture assignment ${task.id}`,
    description: "",
    status: "published",
    opensAt: null,
    dueAt: task.id === 7 ? "2035-01-19T02:00:00Z" : null,
    stopAtDue: false,
    authorName: "Fixture teacher",
    progress: progress(task),
    ...(groupOf(task) ? { group: groupOf(task) } : {}),
  })

  /** Handing in a chat and submitting the task, at a task that takes several: two previews, two writes. */
  const severalChats = (
    task: Task,
    call: string,
    body: { publicSessionId: string; reflection?: string; throughSeq?: number; previewToken?: string },
  ) => {
    const chat = task.chats?.find((item) => item.sessionID === body.publicSessionId)
    assert(chat)
    assert.equal(body.reflection, undefined)
    assert.equal(submitted(task), false)
    const heading = {
      assignmentTitle: assignment(task).title,
      taskTitle: "Task 1",
      dueAt: null,
      staffLabel: "Fixture teacher",
    }
    if (call.endsWith("/preview")) {
      const token = randomBytes(32).toString("base64url")
      task.previewCount++
      task.preview = { token, version: task.version, members: undefined }
      if (call === "submit/preview")
        return Response.json({
          ...heading,
          previewToken: token,
          includes: severalParts(task).turnIn,
          chats: handedIn(task),
          reflectionPrompt: null,
          reflection: null,
        })
      return Response.json({
        ...heading,
        previewToken: token,
        messageCount: 2,
        throughSeq: 20,
        project: null,
        replaces: handedIn(task).find((item) => item.attemptId === chat.id) ?? null,
        alreadyHandedIn: handedIn(task).filter((item) => item.attemptId !== chat.id),
      })
    }
    assert.equal(body.previewToken, task.preview?.token)
    task.posts++
    if (call === "submit") task.writes++
    else {
      assert.equal(call, "chats")
      assert.equal(body.throughSeq, 20)
      chat.throughSeq = 20
      chat.handedIn = true
    }
    if (task.loseReply) return new Response(null, { status: 503 })
    return Response.json({ part: parts(task), owedCount: submitted(task) ? 0 : 1 })
  }

  return {
    assignments,
    async route(request: Request, pathname: string, viewer: number) {
      // At group work Core reads who the viewer is, to tell their own attempts and hand-ins from a classmate's (V2-05).
      if (pathname === "/api/profile") return Response.json({ userId: viewer })
      const base = "/api/courses/1/assignments"
      if (!pathname.startsWith(base)) return
      assert.equal(request.headers.get("x-org-slug"), "math")
      if (pathname === `${base}/student-view`) {
        const items = [...assignments.values()]
          .filter((task) => !task.excluded)
          .map((task) => ({
            ...assignment(task),
            tasks: assignmentParts(task).map((part) => ({
              partId: part.id,
              assistantId: 1,
              workedIn: "jolli_code",
              submitted: !!part.submission,
            })),
          }))
        return Response.json({
          todo: items.filter((item) => !item.progress.turnedInAt),
          upcoming: [],
          completed: items.filter((item) => item.progress.turnedInAt),
        })
      }
      if (pathname === base + "/9/ready" && request.method === "DELETE") {
        const team = assignments.get(9)
        assert(team?.ready)
        assert(team.ready.includes(viewer))
        team.ready = team.ready.filter((id) => id !== viewer)
        return new Response(null, { status: 204 })
      }
      const whole = /^\/(\d+)\/turn-in$/.exec(pathname.slice(base.length))
      if (whole) {
        assert.equal(request.method, "POST")
        const task = assignments.get(Number(whole[1]))
        assert(task)
        if (task.excluded) return Response.json({ error: "Not found" }, { status: 404 })
        const group = groupOf(task)
        if (group && task.ready) {
          const turnsIn = task.members?.every((id) => id === viewer || task.ready?.includes(id))
          assert.deepEqual(await request.json(), {
            expectedGroup: { id: group.id, memberIds: task.members, turnsIn },
            ...(turnsIn
              ? {
                  handIn: [
                    {
                      partId: task.id,
                      chats: [
                        { attemptId: 90, throughSeq: 20 },
                        { attemptId: 91, throughSeq: 20 },
                      ],
                    },
                  ],
                }
              : {}),
          })
          task.ready.push(viewer)
          if (!turnsIn) return Response.json({ ...assignment(task), parts: [parts(task)] })
          task.writes++
        } else if (group)
          assert.deepEqual(await request.json(), { expectedGroup: { id: group.id, memberIds: task.members } })
        else if (task.chats && !submitted(task)) {
          // The turn-in submits the task with it, naming every chat handed in and where it was handed in.
          assert.deepEqual(await request.json(), {
            handIn: [
              {
                partId: task.id,
                chats: handedIn(task).map((chat) => ({ attemptId: chat.attemptId, throughSeq: chat.throughSeq })),
              },
            ],
          })
          task.writes++
        } else assert.equal(await request.text(), "")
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
      const found =
        /^\/(\d+)\/(?:student-view|parts\/(\d+)\/jolli-code\/(sessions|preview|hand-in|chats\/preview|chats|submit\/preview|submit))$/.exec(
          pathname.slice(base.length),
        )
      assert(found)
      const task = assignments.get(Number(found[1]))
      assert(task)
      if (task.excluded) return Response.json({ error: "Not found" }, { status: 404 })
      if (!found[3]) return Response.json({ ...assignment(task), parts: assignmentParts(task) })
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
        if (task.chats && !task.chats.some((chat) => chat.sessionID === body.publicSessionId))
          task.chats.push({
            id: task.id * 10 + task.chats.length,
            sessionID: body.publicSessionId,
            throughSeq: task.ready ? 20 : 0,
            handedIn: false,
          })
        else if (task.sessionID) assert.equal(body.publicSessionId, task.sessionID)
        task.sessionID = body.publicSessionId
        return Response.json({
          courseId: 1,
          courseAssistantId: 1,
          groupId: groupOf(task)?.id,
          config: { opener: { text: "Open fixture task" } },
        })
      }
      if (task.chats) return severalChats(task, found[3], body)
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
    /** The tools whose calls the fixture reads the results of. */
    tools: [submit, handInChat, turnInAssignment] as readonly string[],
    model(sessionID: string, advertised: readonly string[], result: unknown) {
      const task = [...assignments.values()].find(
        (candidate) =>
          candidate.sessionID === sessionID || candidate.chats?.some((chat) => chat.sessionID === sessionID),
      )
      if (!task) {
        assert.deepEqual(advertised, [], "ordinary course sessions cannot see the hand-in tools")
        return
      }
      if (task.id === 7) {
        task.writes = 1
        return
      }
      assert(advertised.includes(submit), "the verified Session did not offer the submit tool")
      assert(advertised.includes(handInChat), "the verified Session did not offer the chat hand-in tool")
      assert(advertised.includes(turnInAssignment), "the verified Session did not offer the turn-in tool")
      if (result !== undefined) task.result = result
      const name = task.offer
      if (!name) return
      task.offer = undefined
      return { id: `fixture-submit-${crypto.randomUUID()}`, name, args: task.chats ? {} : { reflection } }
    },
  }
}

export async function verifyHandIn(input: {
  readonly ordinary: OpenCodeClient
  readonly signed: OpenCodeClient
  readonly peer: OpenCodeClient
  readonly withdraw: () => Promise<void>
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
      unavailable: Schema.optionalKey(Schema.Array(Jolli.CourseTaskListing)),
      turnIn: Jolli.CourseTurnInStatus,
      group: Schema.optionalKey(Jolli.CourseAssignmentGroup),
    }),
  )
  const answerTurnIn = Schema.decodeUnknownSync(Jolli.CourseTurnInAnswer)
  const open = Schema.decodeUnknownSync(Schema.Struct({ sessionID: Session.ID }))
  const list = readList(visible.output).assignments
  assert.equal(list.length, 8)
  const selection = (item: Jolli.AssignmentSummary) => ({ courseId: item.courseId, assignmentId: item.id })
  const getTasks = async (assignment: Jolli.AssignmentSummary) =>
    readTasks((await taskCall("tasks", selection(assignment))).output)
  const getTask = async (assignment: Jolli.AssignmentSummary) => (await getTasks(assignment)).tasks[0]
  const start = async (id: number, beside?: string) => {
    const assignment = list.find((item) => item.id === `school:math:${id}`)
    assert(assignment)
    const view = await getTasks(assignment)
    const task = view.tasks[0]
    assert.equal(task.partId, `school:math:${id}`)
    // Another chat is offered only beside one already here.
    assert.equal(task.sessionID, beside)
    assert.equal(task.restartable, beside === undefined ? undefined : true)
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
    if (beside === undefined) assert.equal((await getTask(assignment)).sessionID, result.sessionID)
    const state = tasks.assignments.get(id)
    assert(state)
    assert.equal(state.sessionID, result.sessionID)
    // A permissive Session rule cannot substitute for the private confirmation.
    await ordinary.session.update({
      sessionID: result.sessionID,
      permissions: [
        { action: submit, resource: "*", effect: "allow" },
        { action: handInChat, resource: "*", effect: "allow" },
        { action: turnInAssignment, resource: "*", effect: "allow" },
      ],
    })
    return { state, sessionID: result.sessionID, assignment }
  }
  const offer = async (state: Task, id: string, tool: HandInTool = submit) => {
    state.offer = tool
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

  await offer(rejected.state, rejected.sessionID)
  const retry = await confirmation(rejected.sessionID)
  assert.notEqual(retry.requestID, decline.requestID)
  await signed.permission.reply({ ...retry, decision: "once" })
  await wait(rejected.sessionID)
  assert.equal(rejected.state.posts, 1)
  assert.equal(rejected.state.writes, 1)
  assert.match(JSON.stringify(rejected.state.result), /the course sent a receipt/)
  record("compiled same chat can request a fresh preview after rejection and submit exactly once")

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

  const practice = await start(7)
  const before = await getTasks(practice.assignment)
  assert.equal(before.group, undefined)
  assert.deepEqual(
    before.tasks.map((part) => part.partId),
    ["school:math:7"],
  )
  const locked = before.unavailable?.find((part) => part.partId === "school:math:8")
  assert.equal(locked?.standing.kind, "waiting")
  assert.equal(locked.standing.orderWait?.taskId, 7)
  await signed.session.prompt({ sessionID: practice.sessionID, id: "msg_e14_practice", text: "Practice the lesson." })
  await wait(practice.sessionID)
  const after = await getTasks(practice.assignment)
  assert.deepEqual(
    after.tasks.map((part) => part.partId),
    ["school:math:7", "school:math:8"],
  )
  assert.deepEqual(
    after.tasks.map((task) => task.dueAt),
    ["2035-01-18T00:15:00+08:00", "2035-01-19T02:00:00Z"],
  )
  assert.equal(after.tasks[0].standing?.kind, "submitted")
  assert.equal(after.tasks[0].sessionID, practice.sessionID)
  assert.equal(after.tasks[0].participation, true)
  assert.equal(after.tasks[0].restartable, true)
  assert.equal(practice.state.posts, 0)
  record("individual participation unlocks the next ordered task and keeps practice open without a hand-in")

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
  // Only one of the two is sent; the other finds the assignment turned in, and gets the same receipt.
  const receipt = answers.find((answer) => answer.status === "submitted")
  assert.equal(receipt?.groupName, "Lab partners")
  assert.deepEqual(answers, [receipt, receipt])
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

  /** The request handing in a chat, or submitting the task, leaves for the student; `lines` are what it must show. */
  const asked = async (sessionID: string, action: string, lines: readonly RegExp[]) => {
    const request = await until(
      async () => (await ordinary.permission.list({ sessionID })).find((pending) => pending.sessionID === sessionID),
      "compiled signed several-chats preview",
    )
    assert.equal(request.action, action)
    assert.equal(request.experimental?.confirmation, "required")
    for (const line of lines) assert.match(request.resources.join("\n"), line)
    return { sessionID, requestID: request.id }
  }
  const several = await start(5)
  await offer(several.state, several.sessionID)
  await wait(several.sessionID)
  assert.match(JSON.stringify(several.state.result), /No chat is handed in at this task yet/)
  assert.equal(several.state.previewCount, 0)
  record("compiled submit at a task that takes several chats asks nothing before a chat is handed in")

  await offer(several.state, several.sessionID, handInChat)
  const chat = await asked(several.sessionID, handInChat, [
    /This chat up to now: 2 messages/,
    /doesn't submit the task/,
  ])
  await assert.rejects(() => ordinary.permission.reply({ ...chat, decision: "once" }))
  if (forged) await assert.rejects(() => forged.permission.reply({ ...chat, decision: "once" }))
  assert.equal(several.state.posts, 0)
  await signed.permission.reply({ ...chat, decision: "once" })
  await wait(several.sessionID)
  assert.match(JSON.stringify(several.state.result), /The task is not submitted\. Chats handed in at this task: 1/)
  assert.equal(several.state.writes, 0)
  assert.equal((await getTask(several.assignment)).standing?.chatsHandedIn, 1)
  record("compiled chat hand-in needs its own signed approval and leaves the task open")

  const second = await start(5, several.sessionID)
  assert.notEqual(second.sessionID, several.sessionID)
  several.state.loseReply = true
  await offer(several.state, second.sessionID, handInChat)
  await signed.permission.reply({
    ...(await asked(second.sessionID, handInChat, [/Already handed in: 1 chat/])),
    decision: "once",
  })
  await wait(second.sessionID)
  assert.match(JSON.stringify(several.state.result), /Chats handed in at this task: 2/)
  several.state.loseReply = false
  record("compiled second chat of the same task is handed in, and a lost response recovers from the task")

  await offer(several.state, second.sessionID)
  const review = await asked(second.sessionID, submit, [/Chat 50/, /Chat 51/])
  await signed.permission.reply({ ...review, decision: "reject", message: "Review both chats first." })
  await wait(second.sessionID)
  assert.equal(several.state.writes, 0)
  assert.equal((await getTask(several.assignment)).standing?.chatsHandedIn, 2)
  record("compiled cancelling the multi-chat submission keeps both snapshots and leaves the task open")

  await offer(several.state, second.sessionID)
  await signed.permission.reply({
    ...(await asked(second.sessionID, submit, [/2 chats go in, each as it was handed in/, /Chat 50/, /Chat 51/])),
    decision: "once",
  })
  await wait(second.sessionID)
  assert.equal(several.state.writes, 1)
  assert.match(JSON.stringify(several.state.result), /The task is submitted; the course sent a receipt.*with 2 chats/)
  const posts = several.state.posts
  await offer(several.state, several.sessionID, handInChat)
  await wait(several.sessionID)
  assert.match(JSON.stringify(several.state.result), /it takes no more chats/)
  assert.equal(several.state.posts, posts)
  record("compiled submit hands in every chat once, and the task then takes no more")

  await offer(several.state, several.sessionID, turnInAssignment)
  const wholeTurnIn = await asked(several.sessionID, turnInAssignment, [/Fixture assignment 5/, /Task 1 .* submitted/])
  await assert.rejects(() => ordinary.permission.reply({ ...wholeTurnIn, decision: "once" }))
  if (forged) await assert.rejects(() => forged.permission.reply({ ...wholeTurnIn, decision: "once" }))
  assert.equal(several.state.turnInPosts, 0)
  await signed.permission.reply({ ...wholeTurnIn, decision: "once" })
  await wait(several.sessionID)
  assert.match(JSON.stringify(several.state.result), /The assignment is turned in, at 2026-12-03T02:15:00\.000Z/)
  assert.equal(several.state.turnInPosts, 1)
  await offer(several.state, second.sessionID, turnInAssignment)
  await wait(second.sessionID)
  assert.match(JSON.stringify(several.state.result), /The assignment was already turned in/)
  assert.equal(several.state.turnInPosts, 1)
  record("compiled assistant turn-in needs its own signed approval, posts once and then reads the receipt")

  const team = await start(9)
  await start(9, team.sessionID)
  const confirm = async (preview: Awaited<ReturnType<typeof previewTurnIn>>) =>
    answerTurnIn((await taskCall("turnIn", { ...preview, decision: "confirm" })).output)
  const mark = await previewTurnIn(team.assignment)
  assert.equal((await confirm(mark)).status, "waiting")
  assert.deepEqual(team.state.ready, [201])
  assert.equal(team.state.writes, 0)
  // The first member takes back readiness on the web, then marks ready again in the client.
  await input.withdraw()
  assert.deepEqual(team.state.ready, [])
  assert.equal((await confirm(await previewTurnIn(team.assignment))).status, "waiting")
  assert.deepEqual(team.state.ready, [201])
  assert.equal(team.state.writes, 0)
  const peerCall = (method: string, values: Parameters<OpenCodeClient["rpc"]["call"]>[0]["input"]) =>
    input.peer.rpc.call({ rpcID: "jolli.course-task", method, location, input: values })
  const peerPreview = async () => {
    const view = readTasks((await peerCall("tasks", selection(team.assignment))).output).turnIn
    assert.equal(view.status, "ready")
    assert.match(view.lines.join("\n"), /Lab partners/)
    assert.match(view.lines.join("\n"), /Chat 90[^]*lab-90[^]*Chat 91[^]*lab-91/)
    return { ...selection(team.assignment), confirmationID: view.confirmationID, decision: "confirm" }
  }
  const finish = async (preview: Awaited<ReturnType<typeof peerPreview>>) =>
    answerTurnIn((await peerCall("turnIn", preview)).output)
  const reviewBoth = await peerPreview()
  team.state.revision = 1
  assert.equal((await finish(reviewBoth)).status, "blocked")
  assert.equal(team.state.writes, 0)
  const refreshed = await peerPreview()
  const answersForTeam = await Promise.all([finish(refreshed), finish(refreshed)])
  assert.deepEqual(
    answersForTeam.map((answer) => answer.status),
    ["submitted", "submitted"],
  )
  assert.equal(team.state.writes, 1)
  assert.equal(team.state.turnInPosts, 1)
  assert.equal((await getTasks(team.assignment)).turnIn.status, "submitted")
  record("independent group clients see one final turn-in after withdrawal and review of both projects")

  const whole = await start(6)
  assert.equal((await getTasks(whole.assignment)).turnIn.status, "blocked")
  await offer(whole.state, whole.sessionID, handInChat)
  await signed.permission.reply({ ...(await asked(whole.sessionID, handInChat, [])), decision: "once" })
  await wait(whole.sessionID)
  const oneChat = await previewTurnIn(whole.assignment)
  const beside = await start(6, whole.sessionID)
  await offer(whole.state, beside.sessionID, handInChat)
  await signed.permission.reply({ ...(await asked(beside.sessionID, handInChat, [])), decision: "once" })
  await wait(beside.sessionID)
  assert.equal(answerTurnIn((await taskCall("turnIn", { ...oneChat, decision: "confirm" })).output).status, "blocked")
  assert.equal(whole.state.turnInPosts, 0)
  const both = (await getTasks(whole.assignment)).turnIn
  assert.equal(both.status, "ready")
  assert.match(both.lines.join("\n"), /submitted with this turn-in, 2 chats as handed in:/)

  // The message asking the assistant for it is the one newer message of the chat it is asked in.
  whole.state.newerMessages = 1
  const askedIn = whole.state.chats?.find((chat) => chat.sessionID === beside.sessionID)
  const other = whole.state.chats?.find((chat) => chat.sessionID === whole.sessionID)
  assert(askedIn && other)
  await offer(whole.state, beside.sessionID, turnInAssignment)
  const declined = await asked(beside.sessionID, turnInAssignment, [
    new RegExp(`“Chat ${askedIn.id}” · 2 messages · handed in \\w+ \\d+$`, "m"),
    /A message sent since, like one asking for this turn-in, isn't included\./,
    new RegExp(`“Chat ${other.id}” · .+ · 1 newer message is left out`),
  ])
  await signed.permission.reply({ ...declined, decision: "reject", message: "Not yet." })
  await wait(beside.sessionID)
  assert.equal(whole.state.turnInPosts, 0)
  record("compiled assistant turn-in says the message that asks for it stays out, and sends nothing declined")

  const turned = answerTurnIn(
    (await taskCall("turnIn", { ...(await previewTurnIn(whole.assignment)), decision: "confirm" })).output,
  )
  assert.equal(turned.status, "submitted")
  assert.equal(whole.state.writes, 1)
  assert.equal(whole.state.turnInPosts, 1)
  record("compiled assignment turn-in submits the task with its chats, and a chat handed in since asks again")
}
