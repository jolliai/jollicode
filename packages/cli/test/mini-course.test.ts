import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { ClientError, OpenCode } from "@opencode/client/promise"
import { courseOptionError, createMiniTargets, resolveMiniTarget } from "../src/mini"
import {
  ASSISTANT_WITHOUT_COURSE_MESSAGE,
  COURSE_WITH_RESUME_MESSAGE,
  COURSES_OFF_MESSAGE,
  NO_CHANNEL_MESSAGE,
  NO_COURSE_MESSAGE,
  NO_COURSE_SESSION_MESSAGE,
  SIGNED_OUT_MESSAGE,
  UNBOUND_RESUME_MESSAGE,
} from "../src/course-entry"

// JOLLI: mini's course entry against an in-process stand-in for the server routes it calls. Nothing here needs a
// model: what matters is which requests reach the server, in which order, and what mini does with the answers.

const directory = "/work/project"
const location = { directory, project: { id: "proj", directory, canonical: directory } }
const opus = "jolli-anthropic/opus"
const haiku = "jolli-anthropic/haiku"

const course = (id: string, code: string, assistantIds: string[], entryState = "open") => ({
  id,
  code,
  title: `${code} title`,
  kind: "code",
  accent: 1,
  assistantIds,
  status: "published",
  entryState,
  endsOn: null,
})

const assistant = (id: string, courseId: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  courseId,
  name,
  kind: "code",
  blurb: `${name} blurb`,
  icon: "Sparkles",
  accent: 1,
  instructions: "",
  allowedModelIds: [opus],
  modelId: opus,
  guardrails: { neverGiveDirectAnswers: false, restrictToMaterials: false, showCitations: false, weeklyTokenCap: 0 },
  coaching: { coachTheQuestion: true, coachTheProcess: true, coachTheModelChoice: true, instructions: "" },
  skills: [],
  status: "live",
  ...extra,
})

const session = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  projectID: "proj",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1, updated: 1 },
  ...extra,
})

const bound = (courseId: string, assistantId: string) => ({ metadata: { jolli: { courseId, assistantId } } })

type Request = { method: string; path: string; body?: Record<string, unknown> }

const servers: Array<ReturnType<typeof Bun.serve>> = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.stop(true)))
})

function serve(input: {
  flags?: Record<string, boolean>
  signedIn?: boolean
  catalog?: { courses: unknown[]; assistants: unknown[] }
  sessions?: Array<ReturnType<typeof session>>
  // Answers each Start in turn; the last answer repeats.
  starts?: Array<(body: Record<string, unknown>) => Response>
}) {
  const requests: Request[] = []
  const sessions = new Map((input.sessions ?? []).map((item) => [item.id, item]))
  let starts = 0
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const text = request.method === "GET" ? "" : await request.text()
      const body = text ? (JSON.parse(text) as Record<string, unknown>) : undefined
      requests.push({ method: request.method, path: url.pathname, body })
      if (url.pathname === "/api/experimental/flag")
        return Response.json({ location, data: input.flags ?? { jolli_login: true, jolli_session: true } })
      if (url.pathname === "/api/integration/jolli")
        return Response.json({
          location,
          data: {
            id: "jolli",
            name: "Jolli",
            methods: [],
            connections: input.signedIn === false ? [] : [{ type: "credential", id: "c", label: "s", method: "oauth" }],
          },
        })
      if (url.pathname === "/api/experimental/jolli/course")
        return Response.json({ status: "ok", modelTiers: {}, ...(input.catalog ?? { courses: [], assistants: [] }) })
      if (request.method === "GET" && url.pathname.startsWith("/api/experimental/jolli/session/"))
        return Response.json({ opened: true, opener: "Welcome! What are you working on?" })
      if (url.pathname === "/api/location") return Response.json(location)
      if (request.method === "GET" && url.pathname === "/api/session")
        return Response.json({ data: [...sessions.values()], cursor: {} })
      if (request.method === "GET" && url.pathname.startsWith("/api/session/")) {
        const found = sessions.get(url.pathname.slice("/api/session/".length))
        return found
          ? Response.json({ data: found })
          : Response.json({ _tag: "SessionNotFoundError", message: "missing" }, { status: 404 })
      }
      if (request.method === "POST" && url.pathname === "/api/session")
        return Response.json({ data: session(String(body?.id ?? "ses_plain"), { model: body?.model }) })
      if (request.method === "POST" && url.pathname === "/api/experimental/jolli/session") {
        const answer = input.starts?.[Math.min(starts++, (input.starts?.length ?? 1) - 1)]
        if (answer) return answer(body ?? {})
        return started(body ?? {})
      }
      if (url.pathname.endsWith("/environment")) return new Response(null, { status: 204 })
      return new Response(null, { status: 500 })
    },
  })
  servers.push(server)
  return { requests, client: OpenCode.make({ baseUrl: server.url.toString() }) }
}

function started(body: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return Response.json({
    status: "started",
    opener: true,
    session: session(String(body.id), {
      ...bound(String(body.courseId), String(body.assistantId)),
      model: body.model,
      ...extra,
    }),
  })
}

const interactive = {
  prompt: () => Promise.reject(new Error("no prompt is sent while choosing a session")),
  command: () => Promise.reject(new Error("no command is sent while choosing a session")),
}
const noPick = () => Promise.reject(new Error("the picker is not expected here"))
const signal = () => new AbortController().signal
const sent = (requests: Request[], path: string) =>
  requests.filter((item) => item.method !== "GET" && item.path === path)

const twoCourses = {
  courses: [course("101", "CS 101", ["1", "2"]), course("303", "ART 303", ["3"])],
  assistants: [
    assistant("1", "101", "Tutor", { allowedModelIds: [opus, haiku] }),
    assistant("2", "101", "Grader"),
    assistant("3", "303", "Critic", { allowedModelIds: [], modelId: haiku }),
  ],
}

describe("mini course entry", () => {
  test("--course opens the session through Start with a client ID, retried once under that ID when unanswered", async () => {
    const server = serve({
      catalog: twoCourses,
      starts: [
        () => new Response(null, { status: 503 }),
        (body) => started(body, { model: { providerID: "jolli-anthropic", id: "haiku" } }),
      ],
    })
    const targets = createMiniTargets({ directory, course: "cs 101", interactive, environment: { TERM: "xterm" } })
    const target = await targets.target(server.client, signal(), noPick)

    const starts = sent(server.requests, "/api/experimental/jolli/session")
    expect(starts).toHaveLength(2)
    expect(starts[0]?.body?.id).toMatch(/^ses_/)
    expect(starts[1]?.body?.id).toBe(starts[0]?.body?.id)
    expect(starts[0]?.body).toMatchObject({
      courseId: "101",
      assistantId: "1",
      model: { providerID: "jolli-anthropic", id: "opus" },
      location: { directory },
    })
    // The first prompt runs on the model the session was actually opened with, not the one asked for.
    expect(target).toMatchObject({
      sessionID: starts[0]?.body?.id,
      model: { providerID: "jolli-anthropic", modelID: "haiku" },
      resume: false,
      course: {
        binding: { courseId: "101", assistantId: "1" },
        opener: "Welcome! What are you working on?",
        grant: [opus, haiku],
      },
    })
    expect(sent(server.requests, "/api/session")).toEqual([])
    expect(sent(server.requests, `/api/session/${starts[0]?.body?.id}/environment`)).toHaveLength(1)
  })

  test("a failed opener read leaves the new session usable without another Start", async () => {
    const server = serve({ catalog: twoCourses })
    using lookup = spyOn(server.client.experimental.jolli.session, "get").mockRejectedValueOnce(
      new ClientError("Transport"),
    )
    const target = await createMiniTargets({ directory, interactive, course: "101" }).target(
      server.client,
      signal(),
      noPick,
    )
    expect(lookup).toHaveBeenCalledTimes(1)
    expect(target.course?.opener).toBeUndefined()
    const starts = sent(server.requests, "/api/experimental/jolli/session")
    expect(starts).toHaveLength(1)
    expect(starts[0].body?.id).toBe(target.sessionID)
  })

  test("reconnecting after Start completes setup for the same session without reopening the picker", async () => {
    const first = serve({ catalog: twoCourses })
    const second = serve({ catalog: twoCourses })
    using lookup = spyOn(first.client.location, "get").mockRejectedValueOnce(new ClientError("Transport"))
    const targets = createMiniTargets({ directory, interactive })
    const abort = signal()
    const target = await resolveMiniTarget({
      sdk: first.client,
      reconnect: async () => second.client,
      signal: abort,
      resolve: (client) => targets.target(client, abort, async (rows) => rows[0]),
    })
    const starts = sent([...first.requests, ...second.requests], "/api/experimental/jolli/session")
    expect(lookup).toHaveBeenCalledTimes(1)
    expect(starts).toHaveLength(1)
    expect(starts[0].body?.id).toBe(target.value.sessionID)
    expect(target.value.course?.opener).toBe("Welcome! What are you working on?")
    expect(second.requests.map((request) => request.path)).toEqual([
      "/api/location",
      `/api/experimental/jolli/session/${target.value.sessionID}`,
    ])
  })

  test("--course refuses a --model the assistant does not grant, and an unknown course, before Start", async () => {
    const server = serve({ catalog: twoCourses })
    await expect(
      createMiniTargets({ directory, course: "101", assistant: "Grader", model: haiku, interactive }).target(
        server.client,
        signal(),
        noPick,
      ),
    ).rejects.toThrow(`${haiku} is not available to Grader in CS 101. Available: ${opus}`)
    await expect(
      createMiniTargets({ directory, course: "BIO 1", interactive }).target(server.client, signal(), noPick),
    ).rejects.toThrow('No course "BIO 1" among your Jolli courses. Your courses: CS 101 (101), ART 303 (303)')
    expect(sent(server.requests, "/api/experimental/jolli/session")).toEqual([])
  })

  test("a refused Start says why, in the words the TUI uses", async () => {
    const server = serve({
      catalog: twoCourses,
      starts: [() => Response.json({ status: "refused", code: "assistant_closed" })],
    })
    await expect(
      createMiniTargets({ directory, course: "303", interactive }).target(server.client, signal(), noPick),
    ).rejects.toThrow("This agent has closed.")
  })

  test("a signed-out student is told to sign in before any catalogue is read", async () => {
    const server = serve({ catalog: twoCourses, signedIn: false })
    await expect(
      createMiniTargets({ directory, course: "101", interactive }).target(server.client, signal(), noPick),
    ).rejects.toThrow(SIGNED_OUT_MESSAGE)
    expect(server.requests.some((item) => item.path === "/api/experimental/jolli/course")).toBe(false)
  })

  test("without --course, a real choice opens the picker and the pick opens that course", async () => {
    const server = serve({ catalog: twoCourses })
    const offered: string[][] = []
    const target = await createMiniTargets({ directory, interactive }).target(server.client, signal(), async (rows) => {
      offered.push(rows.map((row) => `${row.course}/${row.assistant}`))
      return rows.find((row) => row.assistant === "Critic")
    })
    expect(offered).toEqual([
      ["CS 101 — CS 101 title/Tutor", "CS 101 — CS 101 title/Grader", "ART 303 — ART 303 title/Critic"],
    ])
    expect(sent(server.requests, "/api/experimental/jolli/session")[0]?.body).toMatchObject({
      courseId: "303",
      assistantId: "3",
      model: { providerID: "jolli-anthropic", id: "haiku" },
    })
    expect(target.course).toMatchObject({ binding: { courseId: "303", assistantId: "3" }, grant: [] })
  })

  test("without --course, one startable course opens with its default assistant, and none says why", async () => {
    const one = serve({
      catalog: {
        courses: [course("101", "CS 101", ["1", "2"]), course("202", "CS 202", ["9"], "ended")],
        assistants: twoCourses.assistants,
      },
    })
    await createMiniTargets({ directory, interactive }).target(one.client, signal(), noPick)
    expect(sent(one.requests, "/api/experimental/jolli/session")[0]?.body).toMatchObject({
      courseId: "101",
      assistantId: "1",
    })

    const none = serve({ catalog: { courses: [course("202", "CS 202", ["9"], "ended")], assistants: [] } })
    await expect(createMiniTargets({ directory, interactive }).target(none.client, signal(), noPick)).rejects.toThrow(
      "None of your courses can start a new session now: CS 202 (ended).",
    )
  })

  test("closing the picker opens nothing", async () => {
    const server = serve({ catalog: twoCourses })
    await expect(
      createMiniTargets({ directory, interactive }).target(server.client, signal(), async () => undefined),
    ).rejects.toThrow(NO_COURSE_MESSAGE)
    expect(sent(server.requests, "/api/experimental/jolli/session")).toEqual([])
  })

  test("--continue resumes the latest root session that has a course, with its assistant's grant", async () => {
    const server = serve({
      catalog: twoCourses,
      // Newest first: a course-less session is newer than the course session the student was working in.
      sessions: [session("ses_plain"), session("ses_course", bound("101", "1")), session("ses_old", bound("303", "3"))],
    })
    const target = await createMiniTargets({ directory, continue: true, model: haiku, interactive }).target(
      server.client,
      signal(),
      noPick,
    )
    expect(target).toMatchObject({
      sessionID: "ses_course",
      resume: true,
      course: { binding: { courseId: "101", assistantId: "1" }, grant: [opus, haiku] },
    })
    expect(server.requests.filter((item) => item.method !== "GET")).toEqual([])
  })

  test("--continue refuses a model the course does not grant, but not a course closed to new sessions", async () => {
    const server = serve({
      catalog: { courses: [course("101", "CS 101", ["1"], "ended")], assistants: [assistant("1", "101", "Tutor")] },
      sessions: [session("ses_course", bound("101", "1"))],
    })
    // checkResume only checks the model: a course that has ended still lets its sessions continue.
    await createMiniTargets({ directory, continue: true, interactive }).target(server.client, signal(), noPick)
    await expect(
      createMiniTargets({ directory, continue: true, model: haiku, interactive }).target(
        server.client,
        signal(),
        noPick,
      ),
    ).rejects.toThrow(`${haiku} is not available to Tutor in CS 101`)
  })

  test("a session without a course is not resumed, and --continue with none says so", async () => {
    const server = serve({ catalog: twoCourses, sessions: [session("ses_plain")] })
    await expect(
      createMiniTargets({ directory, session: "ses_plain", fork: true, interactive }).target(
        server.client,
        signal(),
        noPick,
      ),
    ).rejects.toThrow(UNBOUND_RESUME_MESSAGE)
    await expect(
      createMiniTargets({ directory, continue: true, interactive }).target(server.client, signal(), noPick),
    ).rejects.toThrow(NO_COURSE_SESSION_MESSAGE)
    expect(server.requests.filter((item) => item.method !== "GET")).toEqual([])
  })

  test("a child of a course session resumes in its parent's course", async () => {
    const server = serve({
      catalog: twoCourses,
      sessions: [session("ses_course", bound("303", "3")), session("ses_child", { parentID: "ses_course" })],
    })
    const target = await createMiniTargets({ directory, session: "ses_child", interactive }).target(
      server.client,
      signal(),
      noPick,
    )
    expect(target.course).toMatchObject({ binding: { courseId: "303", assistantId: "3" } })
  })

  test("/new decides the course again from the session it leaves, keeping the model the student is on", async () => {
    const server = serve({ catalog: twoCourses, sessions: [session("ses_course", bound("101", "1"))] })
    const targets = createMiniTargets({ directory, interactive })
    const next = await targets.create(server.client, {
      location: { directory },
      agent: "build",
      model: { providerID: "jolli-anthropic", modelID: "haiku" },
      variant: undefined,
      from: "ses_course",
    })
    expect(sent(server.requests, "/api/experimental/jolli/session")[0]?.body).toMatchObject({
      courseId: "101",
      assistantId: "1",
      agent: "build",
      model: { providerID: "jolli-anthropic", id: "haiku" },
    })
    expect(next.course).toMatchObject({ binding: { courseId: "101", assistantId: "1" }, grant: [opus, haiku] })

    // A course picked in mini is decided against a fresh catalogue too; a model outside its grant gives way.
    await targets.create(server.client, {
      location: { directory },
      agent: "build",
      model: { providerID: "jolli-anthropic", modelID: "haiku" },
      variant: undefined,
      from: "ses_course",
      course: { courseId: "101", assistantId: "2" },
    })
    expect(sent(server.requests, "/api/experimental/jolli/session")[1]?.body).toMatchObject({
      courseId: "101",
      assistantId: "2",
      model: { providerID: "jolli-anthropic", id: "opus" },
    })
    expect(sent(server.requests, "/api/session")).toEqual([])
  })

  test("without the private channel, course sessions are refused and new sessions stay ordinary", async () => {
    const server = serve({ catalog: twoCourses, sessions: [session("ses_course", bound("101", "1"))] })
    await expect(
      createMiniTargets({ directory, course: "101" }).target(server.client, signal(), noPick),
    ).rejects.toThrow(NO_CHANNEL_MESSAGE)
    await expect(
      createMiniTargets({ directory, continue: true }).target(server.client, signal(), noPick),
    ).rejects.toThrow(NO_CHANNEL_MESSAGE)
    const plain = await createMiniTargets({ directory }).target(server.client, signal(), noPick)
    expect(plain.course).toEqual({ unavailable: NO_CHANNEL_MESSAGE })
    expect(sent(server.requests, "/api/experimental/jolli/session")).toEqual([])
    expect(server.requests.some((item) => item.path === "/api/experimental/jolli/course")).toBe(false)
  })

  test("with course sessions off, --course is refused without reading any course", async () => {
    const server = serve({ flags: { jolli_login: true }, catalog: twoCourses })
    await expect(
      createMiniTargets({ directory, course: "101", interactive }).target(server.client, signal(), noPick),
    ).rejects.toThrow(COURSES_OFF_MESSAGE)
    const plain = await createMiniTargets({ directory, interactive }).target(server.client, signal(), noPick)
    expect(plain.course).toBeUndefined()
    expect(server.requests.some((item) => item.path.startsWith("/api/experimental/jolli"))).toBe(false)
    expect(server.requests.some((item) => item.path === "/api/integration/jolli")).toBe(false)
  })

  test("--session uses the saved directory's course flags even when launched elsewhere", async () => {
    const server = serve({ catalog: twoCourses, sessions: [session("ses_course", bound("101", "1"))] })
    const flag = spyOn(server.client.experimental.flag, "get").mockImplementation(async (input) => ({
      location,
      data: { jolli_login: true, jolli_session: input?.location?.directory === directory },
    }))
    const selection = { directory: "/work/plain", session: "ses_course" }
    await expect(createMiniTargets(selection).target(server.client, signal(), noPick)).rejects.toThrow(
      NO_CHANNEL_MESSAGE,
    )
    const resumed = await createMiniTargets({ ...selection, interactive }).target(server.client, signal(), noPick)
    expect(resumed.course?.grant).toEqual([opus, haiku])
    expect(flag.mock.calls.map(([request]) => request?.location?.directory)).toEqual([directory, directory])
  })

  test("an explicit course switch never opens a plain session if the target disables courses", async () => {
    const server = serve({ flags: { jolli_login: true }, catalog: twoCourses })
    const targets = createMiniTargets({ directory, interactive })
    await expect(
      targets.create(server.client, {
        location: { directory },
        agent: "build",
        model: undefined,
        variant: undefined,
        course: { courseId: "101", assistantId: "1" },
      }),
    ).rejects.toThrow(COURSES_OFF_MESSAGE)
    expect(server.requests.filter((request) => request.method !== "GET")).toEqual([])
  })

  test("course options name a new session only", () => {
    expect(courseOptionError({ assistant: "Tutor" })).toBe(ASSISTANT_WITHOUT_COURSE_MESSAGE)
    expect(courseOptionError({ course: "101", continue: true })).toBe(COURSE_WITH_RESUME_MESSAGE)
    expect(courseOptionError({ course: "101", session: "ses_1" })).toBe(COURSE_WITH_RESUME_MESSAGE)
    expect(courseOptionError({ course: "101", assistant: "Tutor" })).toBeUndefined()
  })
})
