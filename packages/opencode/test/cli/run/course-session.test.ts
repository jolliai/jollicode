import { describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/unstable/http"
import { startRefusalMessage } from "@opencode-ai/core/jolli/refusal"
import { RunCourseSession } from "@/cli/cmd/run/course-session"
import { startJolliSession } from "@/server/routes/instance/httpapi/handlers/session"
import { SessionID } from "@/session/schema"
import type { Session } from "@/session/session"

const catalog = {
  status: "ok",
  courses: [{ id: "12", code: "CS 310", title: "Systems", entryState: "open", assistantIds: ["7", "8"] }],
  assistants: [
    {
      id: "7",
      courseId: "12",
      name: "Tutor",
      isDefault: true,
      modelId: "jolli-anthropic/uuid-a",
      allowedModelIds: ["jolli-anthropic/uuid-a", "jolli-openai/uuid-b"],
    },
    {
      id: "8",
      courseId: "12",
      name: "Greeter",
      allowedModelIds: ["jolli-anthropic/uuid-a"],
      opensConversation: true,
    },
  ],
  modelTiers: {},
}

type Call = { readonly name: string; readonly input: unknown; readonly options?: unknown }

/** One answer of a fake route: a value it resolves with, or a function that answers (or throws) per call. */
type Answer = unknown

function fake(
  options: {
    connected?: string[]
    status?: string
    entryState?: string
    create?: unknown
    /** Start's answers in call order; the last one repeats. */
    start?: Answer[]
    get?: Answer
    /** The catalogue's assistants per read, in call order; the last one repeats. */
    assistants?: unknown[][]
    /** What `provider.list` answers, in place of the connected providers. */
    providers?: Answer
  } = {},
) {
  const calls: Call[] = []
  function record(name: string, answers: Answer[]) {
    return async (input: unknown, options?: unknown) => {
      const count = calls.filter((call) => call.name === name).length
      calls.push({ name, input, options })
      const answer = answers[Math.min(count, answers.length - 1)]
      return typeof answer === "function" ? (answer as (input: unknown) => unknown)(input) : answer
    }
  }
  const client = {
    provider: {
      list: record("provider.list", [
        "providers" in options ? options.providers : { data: { connected: options.connected ?? ["jolli-anthropic"] } },
      ]),
    },
    jolli: {
      course: record(
        "jolli.course",
        (options.assistants ?? [catalog.assistants]).map((assistants) => ({
          data: {
            ...catalog,
            assistants,
            status: options.status ?? "ok",
            courses: catalog.courses.map((course) => ({
              ...course,
              entryState: options.entryState ?? course.entryState,
            })),
          },
        })),
      ),
    },
    session: {
      create: record("session.create", [
        options.create ?? {
          data: { id: "ses_created", title: "Created", directory: "/work" },
          response: { status: 200 },
        },
      ]),
      get: record("session.get", [options.get ?? { data: undefined }]),
      jolliStart: record(
        "session.jolliStart",
        options.start ?? [
          {
            data: {
              status: "started",
              session: { id: "ses_started", title: "Started", directory: "/work" },
              opener: false,
            },
          },
        ],
      ),
      // Start keeps the opener on the session; reading messages for it is the bug this records.
      messages: record("session.messages", [{ data: [] }]),
    },
  }
  return { client: client as unknown as RunCourseSession.CourseClient, calls }
}

/** What the Start route answers for a session it opened: the opener rides in the session's metadata. */
function started(id: string, text?: string) {
  return {
    data: {
      status: "started",
      session: {
        id,
        title: "Started",
        directory: "/work",
        metadata: {
          jolli: { courseId: "12", assistantId: "8" },
          jolliOpener: { sessionID: id, ...(text ? { text } : {}) },
        },
      },
      opener: text !== undefined,
    },
  }
}

/** What the SDK throws under `throwOnError` for an HTTP error: the status under `cause`. */
function httpError(status: number) {
  return () => {
    throw new Error("request failed", { cause: { status } })
  }
}

function dropped() {
  throw new TypeError("fetch failed")
}

function named(calls: Call[], name: string) {
  return calls.filter((call) => call.name === name)
}

async function messageOf(promise: Promise<unknown>) {
  return promise.then(
    () => undefined,
    (error: unknown) => {
      expect(error).toBeInstanceOf(RunCourseSession.CourseSessionError)
      return error instanceof Error ? error.message : undefined
    },
  )
}

const now = new Date("2026-12-07T12:00:00Z")
const session = { title: "Hello", permission: [] }

describe("RunCourseSession", () => {
  test("refuses a new session without a course before any request", async () => {
    const { client, calls } = fake()
    expect(await messageOf(RunCourseSession.resolve(client, { now }))).toBe(RunCourseSession.NO_COURSE_MESSAGE)
    expect(calls).toHaveLength(0)
  })

  test("tells a signed-out student to sign in", async () => {
    const { client, calls } = fake({ connected: [] })
    expect(await messageOf(RunCourseSession.resolve(client, { course: "12", now }))).toBe(
      RunCourseSession.SIGNED_OUT_MESSAGE,
    )
    expect(named(calls, "jolli.course")).toHaveLength(0)
  })

  test("says the server could not be read, not that the student is signed out, when the provider list fails", async () => {
    for (const providers of [{ error: { message: "Unauthorized" } }, () => Promise.reject(new Error("ECONNREFUSED"))]) {
      const { client, calls } = fake({ providers })
      expect(await messageOf(RunCourseSession.resolve(client, { course: "12", now }))).toBe(
        RunCourseSession.SERVER_UNREACHABLE_MESSAGE,
      )
      expect(named(calls, "jolli.course")).toHaveLength(0)
    }
  })

  test("asks for the id when two open assistants share the name asked for", async () => {
    const { client } = fake({
      assistants: [[catalog.assistants[0], { ...catalog.assistants[1], name: "Tutor", opensConversation: false }]],
    })
    expect(await messageOf(RunCourseSession.resolve(client, { course: "12", assistant: "tutor", now }))).toBe(
      'More than one assistant in CS 310 is called "tutor". Pass its id: 7, 8',
    )
  })

  test("tells a signed-in student Jolli could not be reached", async () => {
    const { client } = fake({ connected: ["jolli-anthropic"], status: "unreachable" })
    expect(await messageOf(RunCourseSession.resolve(client, { course: "12", now }))).toBe(
      RunCourseSession.UNREACHABLE_MESSAGE,
    )
  })

  test("reads the catalogue past its cache", async () => {
    const { client, calls } = fake()
    await RunCourseSession.resolve(client, { course: "12", now })
    expect(named(calls, "jolli.course")[0]?.input).toEqual({ fresh: true })
  })

  test("picks the course's default assistant", async () => {
    const { client } = fake()
    const resolved = await RunCourseSession.resolve(client, { course: "12", now })
    expect(resolved.binding).toEqual({ courseId: "12", assistantId: "7" })
  })

  test("matches a course by its code", async () => {
    const { client } = fake()
    const resolved = await RunCourseSession.resolve(client, { course: "cs 310", now })
    expect(resolved.binding.courseId).toBe("12")
  })

  test("lists the student's courses for an unknown one", async () => {
    const { client } = fake()
    const message = await messageOf(RunCourseSession.resolve(client, { course: "MATH 1", now }))
    expect(message).toBe(`No course "MATH 1" among your Jolli courses. Your courses: CS 310 (12)`)
    expect(message).toContain("CS 310 (12)")
  })

  test("defaults to the assistant's model", async () => {
    const { client } = fake()
    const resolved = await RunCourseSession.resolve(client, { course: "12", now })
    expect(resolved.model).toEqual({ providerID: "jolli-anthropic", modelID: "uuid-a" })
  })

  test("passes over a default the assistant does not grant for the grant's first model", async () => {
    const { client } = fake({ assistants: [[{ ...catalog.assistants[0], modelId: "jolli-google/uuid-z" }]] })
    const resolved = await RunCourseSession.resolve(client, { course: "12", now })
    expect(resolved.model).toEqual({ providerID: "jolli-anthropic", modelID: "uuid-a" })
  })

  test("keeps the model the student is on when the grant allows it", async () => {
    const { client } = fake()
    const resolved = await RunCourseSession.resolve(client, { course: "12", prefer: "jolli-openai/uuid-b", now })
    expect(resolved.model).toEqual({ providerID: "jolli-openai", modelID: "uuid-b" })
  })

  test("falls back to the default when the model the student is on is not granted", async () => {
    const { client } = fake()
    const resolved = await RunCourseSession.resolve(client, { course: "12", prefer: "jolli-google/uuid-z", now })
    expect(resolved.model).toEqual({ providerID: "jolli-anthropic", modelID: "uuid-a" })
  })

  test("refuses a model the assistant does not grant", async () => {
    const { client } = fake()
    const message = await messageOf(
      RunCourseSession.resolve(client, { course: "12", model: "jolli-google/uuid-z", now }),
    )
    expect(message?.startsWith("jolli-google/uuid-z is not available to")).toBe(true)
    expect(message).toBe(
      "jolli-google/uuid-z is not available to Tutor in CS 310. Available: jolli-anthropic/uuid-a, jolli-openai/uuid-b",
    )
  })

  test("refuses a model from outside Jolli even when the assistant grants every model", async () => {
    const { client } = fake({ assistants: [[{ ...catalog.assistants[0], allowedModelIds: [] }]] })
    expect(
      await messageOf(RunCourseSession.resolve(client, { course: "12", model: "anthropic/claude-sonnet", now })),
    ).toBe(
      "anthropic/claude-sonnet is not available to Tutor in CS 310. Available: any model from jolli-anthropic, jolli-openai, jolli-google, jolli-openai-compatible",
    )
    // Any Jolli model passes; a model the student was on outside Jolli is passed over for the default.
    const chosen = await RunCourseSession.resolve(client, { course: "12", model: "jolli-google/uuid-z", now })
    expect(chosen.model).toEqual({ providerID: "jolli-google", modelID: "uuid-z" })
    const kept = await RunCourseSession.resolve(client, { course: "12", prefer: "anthropic/claude-sonnet", now })
    expect(kept.model).toEqual({ providerID: "jolli-anthropic", modelID: "uuid-a" })
  })

  test("binds a plain assistant at create", async () => {
    const { client, calls } = fake()
    const resolved = await RunCourseSession.resolve(client, { course: "12", now })
    const opened = await RunCourseSession.open(client, resolved, session)
    const create = named(calls, "session.create")
    expect(create).toHaveLength(1)
    const input = create[0]?.input as { metadata: { jolli: unknown }; model: { id: string } }
    expect(input.metadata.jolli).toEqual({ courseId: "12", assistantId: "7" })
    expect(input.model.id).toBe("uuid-a")
    expect(named(calls, "session.jolliStart")).toHaveLength(0)
    expect(opened.id).toBe("ses_created")
    expect(opened.opener).toBeUndefined()
    expect(opened.model).toEqual({ providerID: "jolli-anthropic", modelID: "uuid-a" })
    expect(opened.grant).toEqual(["jolli-anthropic/uuid-a", "jolli-openai/uuid-b"])
  })

  test("opens a speaking-first assistant with Start and returns the opener Start stored on the session", async () => {
    const { client, calls } = fake({ start: [started("ses_started", "  Welcome to CS 310.\n")] })
    const resolved = await RunCourseSession.resolve(client, { course: "12", assistant: "8", now })
    const opened = await RunCourseSession.open(client, resolved, session)
    expect(named(calls, "session.create")).toHaveLength(0)
    const start = named(calls, "session.jolliStart")
    expect(start).toHaveLength(1)
    expect(start[0]?.input).toMatchObject({ courseId: "12", assistantId: "8" })
    expect(start[0]?.options).toEqual({ throwOnError: true })
    expect(named(calls, "session.messages")).toHaveLength(0)
    expect(opened.id).toBe("ses_started")
    expect(opened.opener).toBe("Welcome to CS 310.")
  })

  test("a Start without an opener opens the session with none", async () => {
    const { client } = fake({ start: [started("ses_started")] })
    const resolved = await RunCourseSession.resolve(client, { course: "12", assistant: "8", now })
    const opened = await RunCourseSession.open(client, resolved, session)
    expect(opened.id).toBe("ses_started")
    expect(opened.opener).toBeUndefined()
  })

  test("reads the opener the real Start route records", async () => {
    const gateway = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify({ config: { opener: { text: "Hi, I'm your CS 310 tutor." } } }), {
              status: 201,
              headers: { "content-type": "application/json" },
            }),
          ),
        ),
      ),
    )
    const route = (input: unknown) => {
      const payload = input as { courseId: string; assistantId: string; sessionID: string; title?: string }
      return Effect.runPromise(
        startJolliSession({
          payload: {
            courseId: payload.courseId,
            assistantId: payload.assistantId,
            sessionID: SessionID.make(payload.sessionID),
            title: payload.title,
          },
          directory: "/work",
          head: () => Effect.succeed(undefined),
          gateway: {
            request: () => Effect.succeed({ origin: "https://acme.jolli.ai", token: "jwt", identity: "student-a" }),
            refused: (token) => Effect.succeed(token),
          },
          existing: () => Effect.succeed(undefined),
          // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- only `id`, `directory` and `metadata` are read back.
          create: (created) =>
            Effect.succeed({
              id: created.id,
              directory: "/work",
              metadata: created.metadata,
            } as unknown as Session.Info),
        }).pipe(Effect.provide(gateway)),
      ).then((data) => ({ data }))
    }
    const { client, calls } = fake({ start: [route] })
    const resolved = await RunCourseSession.resolve(client, { course: "12", assistant: "8", now })
    const opened = await RunCourseSession.open(client, resolved, session)
    expect(opened.opener).toBe("Hi, I'm your CS 310 tutor.")
    expect(opened.id).toBe((named(calls, "session.jolliStart")[0]?.input as { sessionID: string }).sessionID)
    expect(named(calls, "session.messages")).toHaveLength(0)

    // A non-interactive run shows that opener before it sends the student's prompt.
    const shown: string[] = []
    RunCourseSession.showOpener(
      opened.opener,
      () => false,
      (text) => shown.push(text),
    )
    expect(shown).toEqual(["Hi, I'm your CS 310 tutor."])
  })

  test("retries an unanswered Start once under the same session id", async () => {
    const { client, calls } = fake({ start: [dropped, started("ses_started", "Welcome.")] })
    const resolved = await RunCourseSession.resolve(client, { course: "12", assistant: "8", now })
    const opened = await RunCourseSession.open(client, resolved, session)
    const start = named(calls, "session.jolliStart").map((call) => (call.input as { sessionID?: string }).sessionID)
    expect(start).toHaveLength(2)
    expect(start[0]).toMatch(/^ses_/)
    expect(start[1]).toBe(start[0])
    expect(opened.opener).toBe("Welcome.")
  })

  test("a Start unanswered twice says Jolli could not be reached", async () => {
    const { client, calls } = fake({ start: [httpError(502)] })
    const resolved = await RunCourseSession.resolve(client, { course: "12", assistant: "8", now })
    expect(await messageOf(RunCourseSession.open(client, resolved, session))).toBe(
      RunCourseSession.START_UNREACHABLE_MESSAGE,
    )
    expect(named(calls, "session.jolliStart")).toHaveLength(2)
  })

  test("a Start the route rejects says Jolli refused, without a retry", async () => {
    const { client, calls } = fake({ start: [httpError(400)] })
    const resolved = await RunCourseSession.resolve(client, { course: "12", assistant: "8", now })
    expect(await messageOf(RunCourseSession.open(client, resolved, session))).toBe(
      RunCourseSession.START_REFUSED_MESSAGE,
    )
    expect(named(calls, "session.jolliStart")).toHaveLength(1)
  })

  test("refreshes a stale catalogue once and retries through Start", async () => {
    const { client, calls } = fake({ create: { error: {}, response: { status: 400 } } })
    const resolved = await RunCourseSession.resolve(client, { course: "12", now })
    const opened = await RunCourseSession.open(client, resolved, session)
    const course = named(calls, "jolli.course")
    expect(course).toHaveLength(2)
    expect(course[1]?.input).toEqual({ fresh: true })
    expect(named(calls, "session.create")).toHaveLength(1)
    const start = named(calls, "session.jolliStart")
    expect(start).toHaveLength(1)
    expect(start[0]?.input).toMatchObject({ courseId: "12", assistantId: "7" })
    expect(opened.id).toBe("ses_started")
  })

  test("keeps the chosen model when the stale catalogue is refreshed", async () => {
    const { client, calls } = fake({ create: { error: {}, response: { status: 400 } } })
    const resolved = await RunCourseSession.resolve(client, { course: "12", model: "jolli-openai/uuid-b", now })
    await RunCourseSession.open(client, resolved, session)
    const start = named(calls, "session.jolliStart")
    expect(start).toHaveLength(1)
    expect((start[0]?.input as { model: { providerID: string; id: string } }).model).toMatchObject({
      providerID: "jolli-openai",
      id: "uuid-b",
    })
  })

  test("takes the refreshed default, not the stale one, when no --model was given", async () => {
    // The teacher made the assistant speak first and replaced its granted default since the cache.
    const before = {
      ...catalog.assistants[0],
      modelId: "jolli-anthropic/uuid-a",
      allowedModelIds: ["jolli-anthropic/uuid-a"],
    }
    const after = {
      ...before,
      modelId: "jolli-openai/uuid-b",
      allowedModelIds: ["jolli-openai/uuid-b"],
      opensConversation: true,
    }
    const { client, calls } = fake({
      create: { error: {}, response: { status: 400 } },
      assistants: [[before], [after]],
    })
    const resolved = await RunCourseSession.resolve(client, { course: "12", now })
    const opened = await RunCourseSession.open(client, resolved, session)
    const start = named(calls, "session.jolliStart")
    expect((start[0]?.input as { model: { providerID: string; id: string } }).model).toMatchObject({
      providerID: "jolli-openai",
      id: "uuid-b",
    })
    // The first prompt runs on the model the session was opened with.
    expect(opened.model).toEqual({ providerID: "jolli-openai", modelID: "uuid-b" })
    expect(opened.grant).toEqual(["jolli-openai/uuid-b"])
  })

  test("says in words why a course cannot start a session", async () => {
    const { client } = fake({ entryState: "ended" })
    expect(await messageOf(RunCourseSession.resolve(client, { course: "12", now }))).toBe(
      "CS 310 cannot start a new session now (ended).",
    )
  })

  test("says why Start was refused", async () => {
    const { client } = fake({ start: [{ data: { status: "refused", code: "assistant_closed" } }] })
    const resolved = await RunCourseSession.resolve(client, { course: "12", assistant: "8", now })
    const expected = startRefusalMessage("assistant_closed")
    expect(expected).toBeDefined()
    expect(await messageOf(RunCourseSession.open(client, resolved, session))).toBe(expected)
  })

  test("keeps an unknown refusal code out of the sentence", async () => {
    const { client } = fake({ start: [{ data: { status: "refused", code: "something_new" } }] })
    const resolved = await RunCourseSession.resolve(client, { course: "12", assistant: "8", now })
    const error = await RunCourseSession.open(client, resolved, session).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(RunCourseSession.CourseSessionError)
    expect((error as RunCourseSession.CourseSessionError).message).toBe(RunCourseSession.START_FAILED_MESSAGE)
    expect((error as RunCourseSession.CourseSessionError).code).toBe("something_new")
  })

  test("says in words that a session could not be created", async () => {
    const { client } = fake({ create: { error: {}, response: { status: 500 } } })
    const resolved = await RunCourseSession.resolve(client, { course: "12", now })
    expect(await messageOf(RunCourseSession.open(client, resolved, session))).toBe(
      RunCourseSession.CREATE_FAILED_MESSAGE,
    )
  })

  describe("resolveFrom (/new after a resume)", () => {
    test("starts the new session in the course and assistant of the one being left", async () => {
      const { client, calls } = fake({
        get: { data: { id: "ses_old", metadata: { jolli: { courseId: "12", assistantId: "7" } } } },
      })
      const resolved = await RunCourseSession.resolveFrom(client, "ses_old", { now })
      expect(named(calls, "session.get")[0]?.input).toEqual({ sessionID: "ses_old" })
      expect(named(calls, "jolli.course")[0]?.input).toEqual({ fresh: true })
      expect(resolved.binding).toEqual({ courseId: "12", assistantId: "7" })
    })

    test("tells the student to restart with --course when the session has no course", async () => {
      const { client } = fake({ get: { data: { id: "ses_old" } } })
      expect(await messageOf(RunCourseSession.resolveFrom(client, "ses_old", { now }))).toBe(
        RunCourseSession.NO_RESUMED_COURSE_MESSAGE,
      )
    })

    test("tells the student to restart with --course when the session cannot be read", async () => {
      const { client, calls } = fake({ get: dropped })
      expect(await messageOf(RunCourseSession.resolveFrom(client, "ses_old", { now }))).toBe(
        RunCourseSession.NO_RESUMED_COURSE_MESSAGE,
      )
      expect(named(calls, "jolli.course")).toHaveLength(0)
    })
  })

  test("--continue takes the latest root session with a course, past newer ones without", () => {
    const bound = (id: string) => ({ id, metadata: { jolli: { courseId: "12", assistantId: "7" } } })
    const sessions = [
      { id: "ses_acp" },
      { id: "ses_child", parentID: "ses_course", metadata: bound("x").metadata },
      { id: "ses_old_key", metadata: {} },
      bound("ses_course"),
      bound("ses_older"),
    ]
    expect(RunCourseSession.latestCourseSession(sessions)?.id).toBe("ses_course")
    expect(RunCourseSession.latestCourseSession(sessions.slice(0, 3))).toBeUndefined()
  })

  describe("checkResume (a resumed session's grant and --model)", () => {
    const tutor = { courseId: "12", assistantId: "7" }
    const greeter = { courseId: "12", assistantId: "8" }

    test("refuses a model the resumed session's assistant does not grant", async () => {
      const { client } = fake()
      expect(
        await messageOf(RunCourseSession.checkResume(client, greeter, { model: "jolli-openai/uuid-b", grant: false })),
      ).toBe("jolli-openai/uuid-b is not available to Greeter in CS 310. Available: jolli-anthropic/uuid-a")
    })

    test("refuses a model from outside Jolli when the resumed session's assistant grants every model", async () => {
      const { client } = fake({ assistants: [[{ ...catalog.assistants[0], allowedModelIds: [] }]] })
      expect(
        await messageOf(RunCourseSession.checkResume(client, tutor, { model: "openai/gpt-5", grant: false })),
      ).toBe(
        "openai/gpt-5 is not available to Tutor in CS 310. Available: any model from jolli-anthropic, jolli-openai, jolli-google, jolli-openai-compatible",
      )
    })

    test("accepts a granted model, even in a course closed to new sessions", async () => {
      const { client } = fake({ entryState: "ended" })
      const grant = await RunCourseSession.checkResume(client, tutor, { model: "jolli-openai/uuid-b", grant: true })
      expect(grant).toEqual(["jolli-anthropic/uuid-a", "jolli-openai/uuid-b"])
    })

    test("answers with the assistant's grant for the model picker", async () => {
      const { client } = fake()
      expect(await RunCourseSession.checkResume(client, greeter, { grant: true })).toEqual(["jolli-anthropic/uuid-a"])
    })

    test("a one-shot resume with no --model reads no catalogue", async () => {
      const { client, calls } = fake()
      expect(await RunCourseSession.checkResume(client, greeter, { grant: false })).toBeNull()
      expect(named(calls, "jolli.course")).toHaveLength(0)
    })

    test("a grant that cannot be read is unknown, not unrestricted", async () => {
      const { client } = fake({ status: "unavailable" })
      expect(await RunCourseSession.checkResume(client, greeter, { grant: true })).toBeNull()
      expect(
        await messageOf(
          RunCourseSession.checkResume(client, greeter, { model: "jolli-anthropic/uuid-a", grant: true }),
        ),
      ).toBe(RunCourseSession.UNREACHABLE_MESSAGE)
    })

    test("an assistant the catalogue no longer lists leaves the grant unknown", async () => {
      const { client } = fake({ assistants: [[catalog.assistants[1]]] })
      expect(await RunCourseSession.checkResume(client, tutor, { grant: true })).toBeNull()
    })
  })

  describe("showOpener (non-interactive run)", () => {
    test("emits the opener as an event under --format json", () => {
      const events: unknown[] = []
      const written: string[] = []
      RunCourseSession.showOpener(
        "Welcome.",
        (type, data) => events.push({ type, ...data }) > 0,
        (text) => written.push(text),
      )
      expect(events).toEqual([{ type: "opener", text: "Welcome." }])
      expect(written).toEqual([])
    })

    test("shows nothing for a session with no opener", () => {
      const written: string[] = []
      RunCourseSession.showOpener(
        undefined,
        () => false,
        (text) => written.push(text),
      )
      expect(written).toEqual([])
    })
  })
})
