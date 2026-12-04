import { describe, expect, test } from "bun:test"
import type { OpenCodeClient, SessionInfo } from "@opencode/client"
import { ClientError } from "@opencode/client/promise"
import { createRoot } from "solid-js"
import type { Clock, CourseBinding } from "../../src/feature-plugins/jolli/course-store"
import { createCourseStart, ECHO_WAIT_MS, START_FAILED } from "../../src/feature-plugins/jolli/start"

type StartInput = Parameters<OpenCodeClient["experimental"]["jolli"]["session"]["start"]>[0]
type Answer =
  | { status: "started" }
  | { status: "unreachable" }
  | { status: "refused"; code?: string; message?: string }
  | Error

// Shaped as the promise client throws a declared HTTP error: an Error carrying the body's `_tag` as its name.
const declared = (tag: string, message: string) => Object.assign(new Error(message), { _tag: tag, name: tag })

const request = (directory = "/work") => ({
  location: { directory },
  agent: "build",
  model: { providerID: "jolli-anthropic", id: "opus" },
})

const info = (id: string) =>
  ({
    id,
    projectID: "proj",
    location: { directory: "/work" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }) as unknown as SessionInfo

function manualClock() {
  const timers = new Set<() => void>()
  // Resolves when a wait is scheduled, so a test fires it without depending on how many hops come first.
  let scheduled = Promise.withResolvers<void>()
  const clock: Clock = {
    now: () => 0,
    schedule(callback) {
      timers.add(callback)
      scheduled.resolve()
      return () => timers.delete(callback)
    },
  }
  return {
    clock,
    scheduled: () => scheduled.promise,
    fire: () => {
      scheduled = Promise.withResolvers<void>()
      ;[...timers].forEach((timer) => (timers.delete(timer), timer()))
    },
  }
}

function setup(options: {
  answers: Answer[]
  echo?: "before" | "never"
  draft?: CourseBinding
  known?: (sessionID: string) => boolean
}) {
  const calls: StartInput[] = []
  const remembered: string[] = []
  const notices: string[] = []
  const handlers = new Set<(sessionID: string) => void>()
  let refreshes = 0
  let draft: CourseBinding | undefined = options.draft ?? { courseId: "101", assistantId: "1" }
  const time = manualClock()
  const api = {
    experimental: {
      jolli: {
        session: {
          start: async (input: StartInput) => {
            calls.push(input)
            const answer = options.answers.shift()
            if (!answer) throw new Error("no answer prepared")
            if (answer instanceof Error) throw answer
            if (answer.status !== "started") return answer
            if (options.echo !== "never") handlers.forEach((handler) => handler(input.id!))
            return { status: "started", session: info(input.id!), opener: false }
          },
        },
      },
    },
  } as unknown as OpenCodeClient
  const start = createRoot(() =>
    createCourseStart({
      api: () => api,
      onCreated(handler) {
        handlers.add(handler)
        return () => handlers.delete(handler)
      },
      remember: (session) => remembered.push(session.id),
      known: options.known,
      draft: () => draft,
      refresh: () => refreshes++,
      notify: (message) => notices.push(message),
      clock: time.clock,
    }),
  )
  return {
    start,
    calls,
    remembered,
    notices,
    time,
    refreshes: () => refreshes,
    setDraft: (next: CourseBinding | undefined) => (draft = next),
  }
}

describe("course start", () => {
  test("a started session is remembered once its creation echo has arrived", async () => {
    const fixture = setup({ answers: [{ status: "started" }] })
    const id = await fixture.start.start(request())
    expect(id).toBeDefined()
    expect(fixture.remembered).toEqual([id!])
    expect(fixture.calls[0]).toMatchObject({ courseId: "101", assistantId: "1", location: { directory: "/work" } })
    expect(fixture.start.starting()).toBe(false)
  })

  test("waits a bounded time for an echo that never comes", async () => {
    const fixture = setup({ answers: [{ status: "started" }], echo: "never" })
    const pending = fixture.start.start(request())
    await fixture.time.scheduled()
    expect(fixture.remembered).toEqual([])
    fixture.time.fire()
    const id = await pending
    expect(fixture.remembered).toEqual([id!])
    expect(ECHO_WAIT_MS).toBeGreaterThan(0)
  })

  test("a start that got no answer is retried under the same ID", async () => {
    const fixture = setup({
      answers: [{ status: "unreachable" }, new ClientError("Transport"), { status: "started" }],
    })
    expect(await fixture.start.start(request())).toBeUndefined()
    expect(await fixture.start.start(request())).toBeUndefined()
    const id = await fixture.start.start(request())
    expect(new Set(fixture.calls.map((call) => call.id))).toEqual(new Set([id!]))
    expect(fixture.notices).toEqual([START_FAILED, START_FAILED])
  })

  test("a refusal refreshes the catalogue, says why, and starts over with a new ID", async () => {
    const fixture = setup({
      answers: [{ status: "refused", code: "assistant_closed" }, { status: "started" }],
    })
    expect(await fixture.start.start(request())).toBeUndefined()
    expect(fixture.refreshes()).toBe(1)
    // The HTTP refusal carries only a code; the wording comes from the shared refusal table.
    expect(fixture.notices).toEqual(["This agent has closed."])
    await fixture.start.start(request())
    expect(fixture.calls[1].id).not.toBe(fixture.calls[0].id)
  })

  test("a declared rejection drops the ID; another course or folder never reuses it", async () => {
    const rejected = declared("InvalidRequestError", "Session belongs to another course")
    const fixture = setup({
      answers: [rejected, { status: "unreachable" }, { status: "unreachable" }, { status: "unreachable" }],
    })
    await fixture.start.start(request())
    await fixture.start.start(request())
    expect(fixture.calls[1].id).not.toBe(fixture.calls[0].id)
    expect(fixture.notices[0]).toBe("Session belongs to another course")
    fixture.setDraft({ courseId: "303", assistantId: "3" })
    await fixture.start.start(request())
    await fixture.start.start(request("/elsewhere"))
    expect(new Set(fixture.calls.map((call) => call.id)).size).toBe(4)
  })

  test("a folder that no longer exists is a declared rejection, not a retry with the same ID", async () => {
    const missing = declared("LocationNotFoundError", "Location not found")
    const fixture = setup({ answers: [missing, { status: "unreachable" }] })
    await fixture.start.start(request())
    await fixture.start.start(request())
    expect(fixture.calls[1].id).not.toBe(fixture.calls[0].id)
    expect(fixture.notices[0]).toBe("Location not found")
  })

  test("a command-line session ID that already belongs to another Session is not given back", async () => {
    const restored: string[] = []
    const ids = ["ses_taken"]
    const fixture = setup({
      answers: [
        declared("InvalidRequestError", "The Session ID belongs to a different Jolli session"),
        { status: "started" },
      ],
    })
    const cli = {
      takeID: () => ids.shift(),
      restoreID: (id: string) => {
        restored.push(id)
        ids.push(id)
      },
    }
    expect(await fixture.start.start({ ...request(), ...cli })).toBeUndefined()
    expect(restored).toEqual([])
    // The next attempt starts under a fresh ID instead of failing on the taken one again.
    const id = await fixture.start.start({ ...request(), ...cli })
    expect(id).toBeDefined()
    expect(id).not.toBe("ses_taken")
  })

  test("a folder that no longer exists gives a command-line session ID back", async () => {
    const restored: string[] = []
    const fixture = setup({ answers: [declared("LocationNotFoundError", "Location not found")] })
    await fixture.start.start({ ...request(), takeID: () => "ses_from_cli", restoreID: (id) => restored.push(id) })
    expect(restored).toEqual(["ses_from_cli"])
  })

  test("a refused start gives a command-line session ID back", async () => {
    const restored: string[] = []
    const fixture = setup({ answers: [{ status: "refused" }] })
    await fixture.start.start({ ...request(), takeID: () => "ses_from_cli", restoreID: (id) => restored.push(id) })
    expect(restored).toEqual(["ses_from_cli"])
  })

  test("a command-line session ID held for a retry is not given back when the student moves to another course", async () => {
    const restored: string[] = []
    const ids = ["ses_from_cli"]
    const fixture = setup({ answers: [{ status: "unreachable" }, { status: "unreachable" }] })
    const cli = {
      takeID: () => ids.shift(),
      restoreID: (id: string) => {
        restored.push(id)
        ids.push(id)
      },
    }
    await fixture.start.start({ ...request(), ...cli })
    fixture.setDraft({ courseId: "303", assistantId: "3" })
    await fixture.start.start({ ...request(), ...cli })
    // The first attempt may have created a Session for course 101 under that ID, so course 303 gets a fresh one.
    expect(restored).toEqual([])
    expect(fixture.calls[0]?.id).toBe("ses_from_cli")
    expect(fixture.calls[1]?.id).not.toBe("ses_from_cli")
  })

  test("a retried start of a session the client already holds does not wait for a creation echo", async () => {
    const fixture = setup({ answers: [{ status: "started" }], echo: "never", known: () => true })
    const id = await fixture.start.start(request())
    expect(fixture.remembered).toEqual([id!])
  })

  test("a command-line session ID is used for the first attempt", async () => {
    const fixture = setup({ answers: [{ status: "started" }] })
    const id = await fixture.start.start({ ...request(), takeID: () => "ses_from_cli" })
    expect(id).toBe("ses_from_cli")
  })

  test("without a draft the host keeps the session", async () => {
    const fixture = setup({ answers: [] })
    fixture.setDraft(undefined)
    expect(await fixture.start.start(request())).toBeUndefined()
    expect(fixture.calls).toEqual([])
  })
})
