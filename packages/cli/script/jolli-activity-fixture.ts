// The school activity report over the compiled product, with its gateway failing (plans E09-C, v1 #104): reporting
// that fails never changes how a course turn ends, nothing is captured before the notice is acknowledged, queued events
// wait for a settings read of this process and survive a restart, and the exit flush keeps to its bound.
// Run by `jolli-auth-smoke.ts --course-activity`.
import { Database } from "bun:sqlite"
import assert from "node:assert/strict"
import path from "node:path"
import type { OpenCodeClient } from "@opencode/client"
import { Schema } from "effect"
import { ToolEvent } from "../../jolli/src/tool-activity-event"

const upload = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ events: Schema.Array(ToolEvent) })))

export function makeActivityFixture() {
  const state = {
    settings: "on" as "on" | "fail",
    uploads: "accept" as "accept" | "hold",
    since: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    /** Every accepted upload, as the gateway read it. */
    posts: new Array<{
      readonly body: string
      readonly sentAt: string | null
      readonly events: readonly ToolEvent[]
    }>(),
    /** Uploads held without an answer. */
    held: 0,
    settingsReads: 0,
  }

  return {
    state,
    /** E05-F and E08-F observe successful uploads only. E09-C controls its own notice and gateway failures. */
    async observe(client: OpenCodeClient, courseId: string) {
      const activity = client.experimental.jolli.toolActivity.notice
      const notice = await activity.get({ courseId })
      assert(notice.pending && notice.signIn)
      const result = await activity.acknowledge({ courseId, version: notice.version, signIn: notice.signIn })
      assert.equal(result.acknowledged, true)
      return () => state.posts.flatMap((post) => post.events)
    },
    async route(request: Request, pathname: string) {
      if (pathname === "/api/jollicode/tool-events/settings") {
        state.settingsReads++

        return state.settings === "fail"
          ? Response.json({ error: "unavailable" }, { status: 503 })
          : Response.json({ enabled: true, since: state.since })
      }

      if (pathname !== "/api/jollicode/tool-events" || request.method !== "POST") return undefined

      if (state.uploads === "hold") {
        state.held++

        // An upload the gateway never answers: the connection closes with the service.
        return new Promise<Response>(() => {})
      }

      const body = await request.text()
      const events = upload(body).events

      state.posts.push({ body, sentAt: request.headers.get("x-jolli-sent-at"), events })

      return Response.json({ accepted: events.length, duplicates: 0, rejected: {}, since: state.since })
    },
  }
}

type Service = {
  readonly ordinary: OpenCodeClient
  readonly create: (title?: string) => Promise<{ readonly id: string }>
  readonly stop: () => Promise<void>
}

export async function verifyActivity<S extends Service>(input: {
  readonly fixture: ReturnType<typeof makeActivityFixture>
  readonly directory: string
  readonly courseId: string
  readonly open: () => Promise<S>
  /** Runs one course turn whose model reads `file` with the read tool, and waits for the session to settle. */
  /** `during` runs once the course model has called the tool, while the turn goes on. */
  readonly toolTurn: (
    service: S,
    sessionID: string,
    text: string,
    file: string,
    during?: () => Promise<void>,
  ) => Promise<unknown>
  readonly until: <A>(read: () => A | Promise<A>, label: string) => Promise<NonNullable<A>>
  readonly record: (message: string) => void
}) {
  const state = input.fixture.state
  const file = path.join(input.directory, "activity-fixture-notes.txt")
  const texts: string[] = []
  const turn = async (service: S, text: string, during?: () => Promise<void>) => {
    const session = await service.create()

    texts.push(text)
    await input.toolTurn(service, session.id, text, file, during)

    return session.id
  }

  await Bun.write(file, "Activity fixture notes.\n")

  const first = await input.open()
  const notice = await first.ordinary.experimental.jolli.toolActivity.notice.get({ courseId: input.courseId })

  assert.equal(notice.pending, true, "the school's report was not disclosed before capture")
  assert(notice.signIn)
  await turn(first, "Read my activity notes before I agree to the report.")
  assert.equal(queued(input.directory), 0, "a call was captured before the notice was acknowledged")
  assert.equal(state.posts.length + state.held, 0)
  input.record("activity: nothing is captured or sent before the notice is acknowledged")

  const acknowledged = await first.ordinary.experimental.jolli.toolActivity.notice.acknowledge({
    courseId: input.courseId,
    version: notice.version,
    signIn: notice.signIn,
  })

  assert.deepEqual(acknowledged, { acknowledged: true })
  state.uploads = "hold"
  const held = await turn(first, "Read my activity notes while the school's upload hangs.")

  await input.until(() => state.held > 0, "an upload the gateway holds")
  assert(queued(input.directory) > 0, "the held call was not queued")
  // Shutdown as a whole has ten seconds; the exit flush takes at most three of them and leaves the rest queued.
  const exitStarted = performance.now()

  await first.stop()
  const exit = performance.now() - exitStarted

  assert(exit < 6_000, `the service took ${Math.round(exit)} ms to exit with an upload held`)
  assert(queued(input.directory) > 0, "a call the gateway never confirmed left the queue")
  input.record(
    `activity: a held upload leaves the course turn and its outcome alone, and exit took ${Math.round(exit)} ms`,
  )

  state.settings = "fail"
  state.uploads = "accept"
  const second = await input.open()

  try {
    await turn(second, "Read my activity notes while the school's settings are unavailable.")
    // A flush runs every ten seconds; past one, nothing may have gone without a settings read of this process.
    await Bun.sleep(12_000)
    assert.equal(state.posts.length, 0, "queued events were sent without a settings read of this process")
    input.record("activity: failing settings leave the course turn alone and hold the queue until they are read")

    // The upload held as the first service closed still claims its rows: no process sends them again before the claim
    // runs out (CLAIM_MS, a minute), whatever else it sends meanwhile.
    assert(claimed(input.directory) > 0, "the upload cut off at exit left no claim on its rows")
    state.settings = "on"
    await turn(second, "Read my activity notes once the school answers again.")
    await eventually(
      () => state.posts.some((post) => post.body.includes(JSON.stringify(held))),
      "the events queued before the restart sent once their claim ran out",
      90_000,
    )
    await input.until(() => queued(input.directory) === 0, "the queue emptied once the gateway confirmed it")
    const sent = state.posts.map((post) => post.body).join("\n")

    // The report names tools and outcomes, never what was written, read or where.
    for (const secret of [...texts, file, input.directory, "Activity fixture notes"])
      assert(!sent.includes(secret), `an upload carried ${secret}`)

    assert(state.posts.every((post) => post.sentAt !== null && !Number.isNaN(Date.parse(post.sentAt))))
    input.record("activity: the queue is sent after recovery, across the restart, without message text or paths")

    // Another writer holds the database while the tool runs and its call is queued, for less than the service's
    // five-second busy timeout: the turn waits it out and ends as it would have, and the call is still reported.
    const busy = await turn(second, "Read my activity notes while the database is busy.", async () => {
      using writer = new Database(path.join(input.directory, "jollicode.db"))

      // The service may be writing as this starts: wait for it, as any other writer would, before holding the lock.
      writer.exec("PRAGMA busy_timeout = 5000")
      writer.exec("BEGIN EXCLUSIVE")
      await Bun.sleep(1_500)
      writer.exec("COMMIT")
    })

    assert.equal(outcome(input.directory, busy), "succeeded", "a busy database changed how the course turn ended")
    await input.until(
      () => state.posts.some((post) => post.body.includes(JSON.stringify(busy))),
      "the call queued while the database was busy sent",
    )
    input.record("activity: a database held busy while a call is queued leaves the turn's outcome alone")
  } finally {
    await second.stop()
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

/** Polls `read` until it holds, for `ms` at most: past the smoke's usual bound, for a claim that has to run out. */
async function eventually(read: () => boolean, label: string, ms: number): Promise<void> {
  const deadline = Date.now() + ms

  while (!read()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`)
    await Bun.sleep(250)
  }
}

function claimed(directory: string) {
  using database = new Database(path.join(directory, "jollicode.db"), { readonly: true })

  return (
    database.query("SELECT count(*) AS n FROM jolli_tool_activity_event WHERE claimed_until > ?").get(Date.now()) as {
      n: number
    }
  ).n
}

function queued(directory: string) {
  using database = new Database(path.join(directory, "jollicode.db"), { readonly: true })

  return (database.query("SELECT count(*) AS n FROM jolli_tool_activity_event").get() as { n: number }).n
}
