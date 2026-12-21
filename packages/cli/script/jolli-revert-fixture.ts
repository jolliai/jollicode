// A course session's undo kept in step with the gateway over the compiled product (plans E07, v1 #110): each committed
// undo rides on the requests that follow until the gateway settles its own revision, a lost answer keeps it queued
// across a restart, a fork does not inherit it, and the cut it names is what was removed locally.
// Run by `jolli-auth-smoke.ts --course-revert`.
import { Database } from "bun:sqlite"
import assert from "node:assert/strict"
import path from "node:path"
import { makeMcpFixture } from "./jolli-mcp-fixture"
import type { OpenCodeClient } from "@opencode/client"

type Marker = {
  readonly revision: string
  readonly anchors: ReadonlyArray<{
    readonly from: string
    readonly toolIndex?: number
    readonly sourceTurnId?: string
  }>
}

export function makeRevertFixture() {
  const state = {
    /** How the gateway answers the queue it receives: all of it, only its first revision, or not at all (lost). */
    answer: "none" as "all" | "first" | "none",
    tool: undefined as string | undefined,
    requests: new Array<{
      readonly turnId: string | null
      readonly clientAttemptId: string | null
      readonly sessionID: string
      readonly kind: string
      readonly markers: ReadonlyArray<Marker>
    }>(),
    /** A session whose next primary request the gateway holds until `release`, answering it late. */
    hold: undefined as string | undefined,
    held: undefined as PromiseWithResolvers<void> | undefined,
    /** The turn and attempt of the step held last, as its headers named them. */
    heldAttempt: undefined as { readonly turnId: string | null; readonly clientAttemptId: string | null } | undefined,
    /** Every coding attempt the client told the gateway it stopped. */
    cancels: new Array<{ readonly sessionID: string; readonly body: unknown }>(),
  }

  const release = Promise.withResolvers<void>()
  const returned = Promise.withResolvers<void>()
  const mcp = makeMcpFixture(async (sessionID) => {
    if (sessionID !== state.tool) return
    await release.promise
    returned.resolve()
  })
  return {
    state,
    mcp,
    release,
    returned,
    releaseStep() {
      assert(state.held)
      state.held.resolve()
      state.held = undefined
    },
    /** The gateway's side of a stop: the attempt the student stopped. */
    async route(request: Request, pathname: string) {
      const cancel = /^\/api\/agent\/convos\/([^/]+)\/coding-attempts\/cancel$/.exec(pathname)

      if (!cancel || request.method !== "POST") return undefined
      state.cancels.push({ sessionID: decodeURIComponent(cancel[1]), body: await request.json() })

      return new Response(null, { status: 204 })
    },
    /** Reads the queue one course request carries and answers it as the scenario has the gateway do. */
    async observe(sessionID: string, kind: string, headers: Headers, response: Headers) {
      const raw = headers.get("x-jolli-revert-queue")
      const markers: ReadonlyArray<Marker> = raw ? JSON.parse(decodeURIComponent(raw)) : []

      state.requests.push({
        sessionID,
        kind,
        markers,
        turnId: headers.get("x-jolli-turn-id"),
        clientAttemptId: headers.get("x-jolli-attempt-id"),
      })

      const settled = state.answer === "first" ? markers.slice(0, 1) : markers

      if (markers.length > 0 && state.answer !== "none")
        response.set(
          "x-jolli-revert-results",
          encodeURIComponent(
            JSON.stringify(settled.map((marker) => ({ revision: marker.revision, status: "applied" }))),
          ),
        )

      if (state.hold !== sessionID || kind !== "primary") return

      // Answered late, with the results above, once the scenario lets it go.
      state.hold = undefined
      state.heldAttempt = {
        turnId: headers.get("x-jolli-turn-id"),
        clientAttemptId: headers.get("x-jolli-attempt-id"),
      }
      state.held = Promise.withResolvers<void>()
      await state.held.promise
    },
  }
}

type Service = {
  readonly ordinary: OpenCodeClient
  readonly signed: OpenCodeClient
  readonly create: (title?: string) => Promise<{ readonly id: string }>
  readonly stop: () => Promise<void>
}

export async function verifyRevert<S extends Service>(input: {
  readonly fixture: ReturnType<typeof makeRevertFixture>
  readonly directory: string
  readonly open: () => Promise<S>
  readonly search: (sessionID: string) => void
  readonly record: (message: string) => void
}) {
  const state = input.fixture.state
  // The revisions the primary request of each prompt carried, in order.
  const carried = (sessionID: string) =>
    state.requests
      .filter((request) => request.sessionID === sessionID && request.kind === "primary")
      .at(-1)
      ?.markers.map((marker) => marker.revision) ?? []
  const prompt = async (service: S, sessionID: string, id: string) => {
    await service.signed.session.prompt({ sessionID, id, text: `Course turn ${id}.` })
    await service.ordinary.experimental.session.wait({ sessionID }, { signal: AbortSignal.timeout(30_000) })
  }
  const undo = async (service: S, sessionID: string, messageID: string) => {
    await service.ordinary.session.revert.stage({ sessionID, messageID })
    await service.ordinary.session.revert.commit({ sessionID })
  }

  const first = await input.open()
  const session = await first.create()

  state.answer = "all"
  const tools = async (service: S) =>
    (await service.ordinary.message.list({ sessionID: session.id, order: "asc", limit: 100 })).data.flatMap(
      (message) => (message.type === "assistant" ? message.content.filter((part) => part.type === "tool") : []),
    )
  input.fixture.mcp.register(session.id)
  for (const id of ["msg_revert_turn_1", "msg_revert_turn_2", "msg_revert_turn_3"]) {
    input.search(session.id)
    await prompt(first, session.id, id)
    assert.equal(outcome(input.directory, session.id), "succeeded")
  }
  assert.deepEqual(
    (await tools(first)).map((part) => part.state.status),
    ["completed", "completed", "completed"],
  )
  assert.equal(input.fixture.mcp.calls.length, 3)
  input.record("revert: three completed course searches before undo")

  const before = messages(input.directory, session.id)

  state.answer = "none"
  await undo(first, session.id, "msg_revert_turn_3")
  const after = messages(input.directory, session.id)
  const removed = before.filter((id) => !after.includes(id))

  assert(removed.includes("msg_revert_turn_3"), "the undone turn is still stored")
  await prompt(first, session.id, "msg_revert_turn_4")
  const sent = state.requests.filter((request) => request.sessionID === session.id && request.kind === "primary").at(-1)

  assert.equal(sent?.markers.length, 1, "the next request did not carry the committed undo")
  const cut = sent.markers[0]
  const named = cut.anchors.flatMap((anchor) => [anchor.from, ...(anchor.sourceTurnId ? [anchor.sourceTurnId] : [])])

  assert(named.length > 0)
  assert(
    cut.anchors.every((anchor) => removed.includes(anchor.from) || anchor.sourceTurnId === "msg_revert_turn_3"),
    `the cut names messages that were not undone: ${JSON.stringify(cut.anchors)}`,
  )
  assert(!named.some((id) => after.includes(id) && id !== "msg_revert_turn_3"), "the cut names a kept message")
  input.record("revert: a committed undo rides on the next request and names only what was removed locally")

  const fork = await first.ordinary.session.fork({ sessionID: session.id })

  input.fixture.mcp.register(fork.id)
  await prompt(first, fork.id, "msg_revert_fork_1")
  assert.deepEqual(carried(fork.id), [], "a fork carried its parent's undo")
  input.record("revert: a fork does not inherit the parent's queued undo")

  await undo(first, session.id, "msg_revert_turn_4")
  await first.stop()

  const second = await input.open()

  try {
    state.answer = "first"
    await prompt(second, session.id, "msg_revert_turn_5")
    const both = carried(session.id)

    assert.equal(both.length, 2, "the undos the gateway never answered did not survive the restart")
    assert.equal(both[0], cut.revision, "the first undo lost its place in the queue")
    input.record("revert: undos the gateway never answered stay queued, in order, across a restart")

    state.answer = "all"
    await prompt(second, session.id, "msg_revert_turn_6")
    assert.deepEqual(carried(session.id), [both[1]], "a revision was settled by another's answer")
    await prompt(second, session.id, "msg_revert_turn_7")
    assert.deepEqual(carried(session.id), [], "a settled undo was sent again")
    input.record("revert: each revision leaves the queue only on its own answer")

    // The student stops a step the gateway holds; its answer, which would settle the undo, arrives after the stop.
    await prompt(second, session.id, "msg_revert_turn_8")
    await undo(second, session.id, "msg_revert_turn_8")
    state.hold = session.id
    await second.signed.session.prompt({ sessionID: session.id, id: "msg_revert_turn_9", text: "Course turn 9." })
    await until(() => state.held !== undefined, "the course step held at the gateway")
    const pending = carried(session.id)

    assert.equal(pending.length, 1, "the held step did not carry the undo")
    await second.ordinary.session.interrupt({ sessionID: session.id })
    await second.ordinary.experimental.session.wait({ sessionID: session.id }, { signal: AbortSignal.timeout(30_000) })
    input.fixture.releaseStep()
    assert.equal(outcome(input.directory, session.id), "interrupted", "the stop did not end the held step")
    assert(state.heldAttempt?.clientAttemptId, "the held step named no attempt")
    await until(() => state.cancels.length > 0, "the stopped attempt reported to the gateway")
    assert.deepEqual(
      state.cancels,
      [{ sessionID: session.id, body: state.heldAttempt }],
      "the stop cancelled another attempt than the one held",
    )
    state.answer = "none"
    await prompt(second, session.id, "msg_revert_turn_10")
    assert.deepEqual(carried(session.id), pending, "a stopped step's late answer settled the undo")
    state.answer = "all"
    await prompt(second, session.id, "msg_revert_turn_11")
    await prompt(second, session.id, "msg_revert_turn_12")
    assert.deepEqual(carried(session.id), [], "the undo outlived an answered step")
    input.record("revert: a stopped step ends, and its late answer settles nothing; the next answered step does")

    // Only the MCP handler can signal entry. The model has already returned its tool call at this point.
    state.tool = session.id
    input.search(session.id)
    await second.signed.session.prompt({
      sessionID: session.id,
      id: "msg_revert_tool",
      text: "Search the course materials.",
    })
    await until(() => input.fixture.mcp.calls.length === 4, "the course search at the MCP server")
    const running = (await tools(second)).at(-1)
    assert(running?.state.status === "running")
    const active = state.requests.findLast((item) => item.sessionID === session.id && item.kind === "primary")
    assert(active?.clientAttemptId && active.turnId)
    assert.notEqual(active.clientAttemptId, state.heldAttempt.clientAttemptId)
    await second.ordinary.session.interrupt({ sessionID: session.id })
    await second.ordinary.experimental.session.wait({ sessionID: session.id }, { signal: AbortSignal.timeout(30_000) })
    assert.equal(outcome(input.directory, session.id), "interrupted")
    await until(() => state.cancels.length === 2, "the in-flight tool attempt cancellation")
    assert.deepEqual(state.cancels[1], {
      sessionID: session.id,
      body: { turnId: active.turnId, clientAttemptId: active.clientAttemptId },
    })
    const stopped = (await tools(second)).at(-1)
    assert.equal(stopped?.id, running.id)
    assert(stopped?.state.status === "error")
    assert.equal(stopped.state.error.type, "aborted")
    state.hold = session.id
    await second.signed.session.prompt({ sessionID: session.id, id: "msg_revert_resume", text: "Resume the lesson." })
    await until(() => state.held !== undefined, "the following course step")
    assert.notEqual(state.heldAttempt?.clientAttemptId, active.clientAttemptId)
    input.fixture.release.resolve()
    await input.fixture.returned.promise
    input.fixture.releaseStep()
    await second.ordinary.experimental.session.wait({ sessionID: session.id }, { signal: AbortSignal.timeout(30_000) })
    assert.equal(outcome(input.directory, session.id), "succeeded")
    assert.equal(state.cancels.length, 2)
    assert.equal(input.fixture.mcp.calls.length, 4)
    assert.deepEqual((await tools(second)).at(-1), stopped)
    input.record(
      "revert: stop interrupts an active MCP search, cancels its exact attempt once and the session continues after the late response",
    )
  } finally {
    input.fixture.release.resolve()
    state.held?.resolve()
    await second.stop()
  }
}

/** Polls `read` until it holds, for 30 seconds at most. */
async function until(read: () => boolean, label: string) {
  const deadline = Date.now() + 30_000

  while (!read()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`)
    await Bun.sleep(25)
  }
}

/** How the session's last run ended, as its last idle record says. */
function outcome(directory: string, sessionID: string) {
  using database = new Database(path.join(directory, "jollicode.db"), { readonly: true })
  const row = database
    .query("SELECT data FROM session_message WHERE session_id = ? AND type = 'idle' ORDER BY seq DESC LIMIT 1")
    .get(sessionID) as { data: string } | null

  return row ? (JSON.parse(row.data) as { outcome?: string }).outcome : undefined
}

/** The session's stored message ids, in order. */
function messages(directory: string, sessionID: string) {
  using database = new Database(path.join(directory, "jollicode.db"), { readonly: true })

  return (
    database.query("SELECT id FROM session_message WHERE session_id = ? ORDER BY seq").all(sessionID) as {
      id: string
    }[]
  ).map((row) => row.id)
}
