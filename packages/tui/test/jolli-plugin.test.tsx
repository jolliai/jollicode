import { beforeEach, expect, test } from "bun:test"
import { InputRenderable } from "@opentui/core"
import { takeDraft } from "../src/component/prompt/draft-stash"
import { createAppFixture } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"
import { directory, json, worktree } from "./fixture/tui-client"

const location = { directory, project: { id: "proj_test", directory: worktree, canonical: worktree } }

const course = (id: string, code: string, assistantIds: string[]) => ({
  id,
  code,
  title: `${code} title`,
  kind: "code",
  accent: 1,
  assistantIds,
  status: "published",
  entryState: "open",
  endsOn: null,
})

const assistant = (id: string, courseId: string, name: string) => ({
  id,
  courseId,
  name,
  kind: "code",
  blurb: `${name} blurb`,
  icon: "Sparkles",
  accent: 1,
  isDefault: true,
  instructions: "",
  allowedModelIds: [],
  guardrails: { neverGiveDirectAnswers: false, restrictToMaterials: false, showCitations: false, weeklyTokenCap: 0 },
  coaching: { coachTheQuestion: true, coachTheProcess: true, coachTheModelChoice: true, instructions: "" },
  skills: [],
  status: "live",
})

const sessionInfo = (id: string, extra: Record<string, unknown>) => ({
  id,
  title: id,
  projectID: "proj_test",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
  ...extra,
})

// A refused prompt stays in the composer and is stashed process-wide when the app closes.
beforeEach(() => void takeDraft(undefined))

// Waits on state the frame budget does not measure (a request, startup readiness) against a wall-clock deadline.
async function eventually(check: () => boolean, label: string) {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > 5_000) throw new Error(`Timed out waiting for ${label}`)
    await Bun.sleep(10)
  }
}

async function until(check: () => boolean) {
  const deadline = Date.now() + 5_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met")
    await Bun.sleep(10)
  }
}

function jolliServer(options: { flags: Record<string, boolean>; signedIn: boolean }) {
  const reads: string[] = []
  return {
    reads,
    fetch(url: URL) {
      if (url.pathname === "/api/experimental/flag") return json({ location, data: options.flags })
      // A course session checks the school activity notice; here the school has nothing to tell.
      if (url.pathname === "/api/experimental/jolli/tool-activity/notice")
        return json({ pending: false, version: 1, text: "", signIn: "sign-in-a" })
      if (url.pathname === "/api/integration")
        return json({
          location,
          data: [
            {
              id: "jolli",
              name: "Jolli",
              methods: [{ id: "oauth", type: "oauth", label: "Sign in to Jolli" }],
              connections: options.signedIn
                ? [{ type: "credential", id: "cred_jolli", label: "student@example.edu", method: "oauth" }]
                : [],
            },
          ],
        })
      if (url.pathname === "/api/experimental/jolli/course") {
        reads.push(url.search)
        return json({
          status: "ok",
          courses: [course("101", "CS 101", ["1"]), course("303", "ART 303", ["3"])],
          assistants: [assistant("1", "101", "Tutor"), assistant("3", "303", "Studio")],
          modelTiers: {},
          account: "student-a",
        })
      }
      return undefined
    },
  }
}

test("a signed-in student is asked for a course and cannot start a chat without one", async () => {
  const server = jolliServer({ flags: { jolli_login: true, jolli_session: true }, signedIn: true })
  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    fetch: (url) => server.fetch(url),
    // A local terminal with the private signing channel; no prompt may reach it without a course.
    interactivePrompt: () => Promise.reject(new Error("no prompt is expected without a course")),
  })
  await setup.ready
  await setup.waitForFrame(
    (frame) =>
      frame.includes("Select course") &&
      frame.includes("ART 303") &&
      setup.renderer.currentFocusedRenderable instanceof InputRenderable,
  )

  setup.mockInput.pressEscape()
  await setup.waitForFrame((frame) => !frame.includes("Select course"))
  await setup.mockInput.typeText("hello")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Choose a course before you start"))

  // The refused text stays in the composer, so open the picker from the command palette.
  setup.mockInput.pressKey("p", { ctrl: true })
  await setup.waitForFrame(
    (frame) => frame.includes("Commands") && setup.renderer.currentFocusedRenderable instanceof InputRenderable,
  )
  await setup.mockInput.typeText("Switch course")
  await setup.waitForFrame((frame) => frame.includes("Switch course"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame(
    (frame) =>
      frame.includes("Select course") &&
      frame.includes("CS 101") &&
      setup.renderer.currentFocusedRenderable instanceof InputRenderable,
  )
  setup.mockInput.pressEnter()
  // Editor context can wrap the assistant onto the next line of the footer.
  await setup.waitForFrame((frame) => !frame.includes("Select course") && /CS 101 ·(?:[^\n]*\n)?\s+Tutor/.test(frame))
})

test("the course picker separates matching course codes by organization and binds the selected assistant", async () => {
  const server = jolliServer({ flags: { jolli_login: true, jolli_session: true }, signedIn: true })
  const arts = "school:arts:210"
  const science = "school:science:210"
  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    interactivePrompt: () => Promise.reject(new Error("selecting a course should not send a prompt")),
    fetch: (url) => {
      if (url.pathname !== "/api/experimental/jolli/course") return server.fetch(url)
      return json({
        status: "ok",
        courses: [course(arts, "CS 210", [arts]), course(science, "CS 210", [science])],
        assistants: [assistant(arts, arts, "Studio"), assistant(science, science, "Tutor")],
        modelTiers: {},
        account: "student-a",
      })
    },
  })
  await setup.ready
  await setup.waitForFrame(
    (frame) =>
      frame.includes("school/arts") &&
      frame.includes("school/science") &&
      setup.renderer.currentFocusedRenderable instanceof InputRenderable,
  )
  setup.mockInput.pressArrow("down")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => !frame.includes("Select course") && frame.includes("CS 210 · Tutor"))
})

test("the Jolli plugin stays out of the way while its flags are off", async () => {
  const server = jolliServer({ flags: {}, signedIn: false })
  await using setup = await createAppFixture({ width: 100, height: 30, fetch: (url) => server.fetch(url) })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("ctrl+p commands"))
  // Wait for the slash list itself, so the absence below is a fact of a drawn list.
  await setup.mockInput.typeText("/co")
  await setup.waitForFrame((frame) => frame.includes("/connect"))
  expect(setup.captureCharFrame()).not.toContain("/course")
  expect(server.reads).toEqual([])
})

test("a terminal without the private signing channel is told why course chats cannot start", async () => {
  const server = jolliServer({ flags: { jolli_login: true, jolli_session: true }, signedIn: true })
  await using setup = await createAppFixture({ width: 100, height: 30, fetch: (url) => server.fetch(url) })
  await setup.ready
  // Two startable courses would open the picker in a trusted terminal; here nothing can start, so it stays closed.
  await until(() => server.reads.length > 0)
  await setup.renderOnce()
  expect(setup.captureCharFrame()).not.toContain("Select course")
  setup.mockInput.pressKey("p", { ctrl: true })
  await setup.waitForFrame(
    (frame) => frame.includes("Commands") && setup.renderer.currentFocusedRenderable instanceof InputRenderable,
  )
  await setup.mockInput.typeText("Switch course")
  await setup.waitForFrame((frame) => frame.includes("Switch course"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Course chats need the Jolli Code terminal"))
  expect(setup.captureCharFrame()).not.toContain("Select course")
})

test("a terminal without the private signing channel refuses a typed course chat before Start", async () => {
  const server = jolliServer({ flags: { jolli_login: true, jolli_session: true }, signedIn: true })
  const starts: string[] = []
  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    fetch: (url, request) => {
      if (url.pathname === "/api/experimental/jolli/session" && request.method === "POST") starts.push(url.pathname)
      return server.fetch(url)
    },
  })
  await setup.ready
  await until(() => server.reads.length > 0)
  await setup.mockInput.typeText("hello")
  // The course read can start before the integration list says the student is signed in, and until then Enter is
  // refused as signed out. Press it again until the refusal names the terminal; the text stays in the composer.
  // Each press renders before the frame is read again.
  const deadline = Date.now() + 5_000
  while (!setup.captureCharFrame().includes("Course chats need the Jolli Code terminal")) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for the terminal refusal")
    setup.mockInput.pressEnter()
    await setup.renderOnce()
    await Bun.sleep(50)
  }
  expect(starts).toEqual([])
})

test("a course chat opens on the gateway first, then sends the student's text through the signed channel", async () => {
  const starts: Array<{ id: string; courseId: string; assistantId: string; model?: { providerID: string } }> = []
  const signed: Array<{ sessionID: string; text: string }> = []
  const sessions = new Map<string, Record<string, unknown>>()
  const emit: { current?: (event: never) => void } = {}
  const server = jolliServer({ flags: { jolli_login: true, jolli_session: true }, signedIn: true })
  const one = {
    status: "ok",
    courses: [course("101", "CS 101", ["1"])],
    assistants: [{ ...assistant("1", "101", "Tutor"), brief: "Practice writing proofs." }],
    modelTiers: {},
    account: "student-a",
  }
  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    interactivePrompt: async (input) => {
      signed.push({ sessionID: input.sessionID, text: input.text })
      return {
        id: input.id ?? "msg_test",
        sessionID: input.sessionID,
        type: "user",
        time: { created: 0 },
        delivery: input.delivery ?? "steer",
        payload: { text: input.text },
      }
    },
    fetch: async (url, request) => {
      if (url.pathname === "/api/experimental/jolli/course") return json(one)
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider")
        return json({ location, data: [{ id: "jolli-anthropic", name: "Jolli", integrationID: "jolli" }] })
      if (url.pathname === "/api/model")
        return json({
          location,
          data: [{ id: "opus", providerID: "jolli-anthropic", name: "Course Opus", variants: [] }],
        })
      if (url.pathname === "/api/experimental/jolli/session" && request.method === "POST") {
        const body = await request.json()
        starts.push(body)
        const info = {
          id: body.id,
          projectID: "proj_test",
          location: body.location,
          agent: body.agent,
          model: body.model,
          metadata: { jolli: { courseId: body.courseId, assistantId: body.assistantId } },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 0, updated: 0 },
        }
        sessions.set(body.id, info)
        emit.current?.({
          id: "evt_created",
          created: 0,
          type: "session.created",
          data: { sessionID: body.id, ...info },
        } as never)
        return json({ status: "started", session: info, opener: false })
      }
      const session = /^\/api\/session\/([^/]+)$/.exec(url.pathname)
      if (session && sessions.has(session[1])) return json({ data: sessions.get(session[1]) })
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      if (/^\/api\/session\/[^/]+\/(agent|model)$/.test(url.pathname)) return new Response(null, { status: 204 })
      // The fixture's editor reports an open file, which is admitted as hidden context before the prompt.
      if (/^\/api\/session\/[^/]+\/synthetic$/.test(url.pathname)) return json({ data: {} })
      if (/^\/api\/experimental\/jolli\/session\/[^/]+$/.test(url.pathname))
        return json({ opened: true, opener: "Hello, I am your proof tutor." })
      return server.fetch(url)
    },
  })
  emit.current = (event) => setup.events.emit(event)
  await setup.ready
  await setup.waitForFrame(
    (frame) => frame.includes("Course Opus") && frame.includes("CS 101 · Tutor") && frame.includes("Brief: Practice"),
  )
  await setup.mockInput.typeText("What is a proof?")
  setup.mockInput.pressEnter()
  await eventually(() => signed.length === 1, "the signed prompt")
  await eventually(() => setup.captureCharFrame().includes("Hello, I am your proof tutor."), "the opener")

  expect(starts).toHaveLength(1)
  expect(starts[0]).toMatchObject({ courseId: "101", assistantId: "1", model: { providerID: "jolli-anthropic" } })
  expect(signed[0]).toEqual({ sessionID: starts[0].id, text: "What is a proof?" })
})

test("the course assistant's grant narrows the model picker and its default model leads", async () => {
  const server = jolliServer({ flags: { jolli_login: true, jolli_session: true }, signedIn: true })
  const granted = {
    ...assistant("1", "101", "Tutor"),
    allowedModelIds: ["jolli-anthropic/sonnet", "jolli-anthropic/opus"],
    modelId: "jolli-anthropic/opus",
  }
  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    interactivePrompt: () => Promise.reject(new Error("no prompt is sent in this test")),
    fetch: async (url) => {
      if (url.pathname === "/api/experimental/jolli/course")
        return json({
          status: "ok",
          courses: [course("101", "CS 101", ["1"])],
          assistants: [granted],
          modelTiers: {},
          account: "student-a",
        })
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider")
        return json({ location, data: [{ id: "jolli-anthropic", name: "Jolli", integrationID: "jolli" }] })
      if (url.pathname === "/api/model")
        return json({
          location,
          data: [
            {
              id: "haiku",
              providerID: "jolli-anthropic",
              name: "Ungranted Haiku",
              variants: [],
              cost: [],
              time: { released: 0 },
            },
            {
              id: "sonnet",
              providerID: "jolli-anthropic",
              name: "Granted Sonnet",
              variants: [],
              cost: [],
              time: { released: 0 },
            },
            {
              id: "opus",
              providerID: "jolli-anthropic",
              name: "Granted Opus",
              variants: [],
              cost: [],
              time: { released: 0 },
            },
          ],
        })
      return server.fetch(url)
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Granted Opus"))
  await setup.mockInput.typeText("/models")
  setup.mockInput.pressEnter()
  await setup.waitForFrame(
    (frame) => frame.includes("Granted Sonnet") && setup.renderer.currentFocusedRenderable instanceof InputRenderable,
  )
  expect(setup.captureCharFrame()).not.toContain("Ungranted Haiku")

  // The student's own pick wins over the assistant's default.
  await setup.mockInput.typeText("Granted Sonnet")
  await setup.waitForFrame((frame) => frame.split("Granted Sonnet").length > 2)
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => !frame.includes("Select model") && frame.includes("Build · Granted Sonnet"))
})

// The compiled CLI hung here: the prompt's flag is stored asynchronously, and opening the dialog inside a
// tracking effect re-opened it without end.
test("a first launch asks once to sign in and stays responsive", async () => {
  const server = jolliServer({ flags: { jolli_login: true, jolli_session: true }, signedIn: false })
  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    fetch: (url) =>
      url.pathname === "/api/agent"
        ? json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
        : server.fetch(url),
    interactivePrompt: () => Promise.reject(new Error("no prompt is sent in this test")),
  })
  await setup.ready
  // It waits for plugins to be ready and the home screen to be idle.
  await eventually(() => setup.captureCharFrame().includes("Sign in to Jolli"), "the first-run prompt")
  setup.mockInput.pressEscape()
  await setup.waitForFrame((frame) => !frame.includes("open your browser") && frame.includes("Sign in with /login"))
  await setup.mockInput.typeText("hello")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Signed out. Press /login"))
})

test("/logout asks first and then signs out of the Jolli integration", async () => {
  const server = jolliServer({ flags: { jolli_login: true, jolli_session: true }, signedIn: true })
  const removed: string[] = []
  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    interactivePrompt: () => Promise.reject(new Error("no prompt is sent in this test")),
    fetch: (url, request) => {
      if (request.method === "DELETE" && url.pathname.startsWith("/api/experimental/credential/")) {
        removed.push(url.pathname)
        return new Response(null, { status: 204 })
      }
      return server.fetch(url)
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Select course"))
  setup.mockInput.pressEscape()
  await setup.waitForFrame((frame) => !frame.includes("Select course"))
  await setup.mockInput.typeText("/logout")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Sign out of Jolli") && frame.includes("Stay Signed In"))
  // The safe choice is selected first; confirming takes a deliberate move.
  setup.mockInput.pressArrow("right")
  await setup.renderOnce()
  setup.mockInput.pressEnter()
  await eventually(() => removed.length === 1, "the sign-out request")
  expect(removed).toEqual(["/api/experimental/credential/jolli"])
})

test("a model the student picked from another integration is outside the course gate", async () => {
  const server = jolliServer({ flags: { jolli_login: true, jolli_session: true }, signedIn: true })
  const starts: unknown[] = []
  const creates: Array<{ id: string }> = []
  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    interactivePrompt: async (input) => ({
      id: input.id ?? "msg_test",
      sessionID: input.sessionID,
      type: "user",
      time: { created: 0 },
      delivery: input.delivery ?? "steer",
      payload: { text: input.text },
    }),
    // The student chose a model outside Jolli, here on the command line.
    args: { model: "ollama/llama" },
    fetch: async (url, request) => {
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider")
        return json({
          location,
          data: [
            { id: "jolli-anthropic", name: "Jolli", integrationID: "jolli" },
            { id: "ollama", name: "Ollama" },
          ],
        })
      if (url.pathname === "/api/model")
        return json({
          location,
          data: [
            {
              id: "opus",
              providerID: "jolli-anthropic",
              name: "Course Opus",
              variants: [],
              cost: [],
              time: { released: 0 },
            },
            { id: "llama", providerID: "ollama", name: "Local Llama", variants: [], cost: [], time: { released: 0 } },
          ],
        })
      if (url.pathname === "/api/experimental/jolli/session" && request.method === "POST") {
        starts.push(await request.json())
        return json({ status: "unreachable" })
      }
      if (url.pathname === "/api/session" && request.method === "POST") {
        const body = await request.json()
        creates.push(body)
        return json({
          data: {
            ...body,
            projectID: "proj_test",
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 0, updated: 0 },
          },
        })
      }
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      if (/^\/api\/session\/[^/]+\/(agent|model|synthetic)$/.test(url.pathname)) return json({ data: {} })
      return server.fetch(url)
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Select course"))
  setup.mockInput.pressEscape()
  await setup.waitForFrame((frame) => !frame.includes("Select course") && frame.includes("Local Llama"))
  await setup.mockInput.typeText("hello")
  setup.mockInput.pressEnter()
  await eventually(() => creates.length === 1, "the native session")
  expect(starts).toEqual([])
  expect(setup.captureCharFrame()).not.toContain("Choose a course before you start")
})

test("the course picker opens once and a catalogue reload never remounts it or replaces another dialog", async () => {
  const server = jolliServer({ flags: { jolli_login: true, jolli_session: true }, signedIn: true })
  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    fetch: (url) => server.fetch(url),
    interactivePrompt: () => Promise.reject(new Error("no prompt is expected in this test")),
  })
  await setup.ready
  await setup.waitForFrame(
    (frame) =>
      frame.includes("Select course") &&
      frame.includes("ART 303") &&
      setup.renderer.currentFocusedRenderable instanceof InputRenderable,
  )
  // The picker's first open forces a fresh read; when it lands, the filter the student typed must survive.
  await setup.mockInput.typeText("ART")
  await setup.waitForFrame((frame) => frame.includes("ART 303") && !frame.includes("CS 101"))
  await eventually(() => server.reads.some((query) => query.includes("fresh")), "the picker's fresh read")
  const settledReads = server.reads.length
  await setup.waitForVisualIdle({ quietFrames: 3 })
  expect(server.reads.length).toBe(settledReads)
  expect(setup.captureCharFrame()).toContain("Select course")
  expect(setup.captureCharFrame()).not.toContain("CS 101")

  // Dismissed, then another dialog: a reload must leave that dialog alone.
  setup.mockInput.pressEscape()
  await setup.waitForFrame((frame) => !frame.includes("Select course"))
  setup.mockInput.pressKey("p", { ctrl: true })
  await setup.waitForFrame(
    (frame) => frame.includes("Commands") && setup.renderer.currentFocusedRenderable instanceof InputRenderable,
  )
  setup.events.emit({ id: "evt_integration", created: 1, type: "integration.updated", data: {} })
  await eventually(() => server.reads.length > settledReads, "the catalogue reload")
  await setup.waitForVisualIdle({ quietFrames: 3 })
  expect(setup.captureCharFrame()).toContain("Commands")
  expect(setup.captureCharFrame()).not.toContain("Select course")
})

test("a gate's Check again that finds a choice of courses hands over to the course picker", async () => {
  const state = { reachable: false }
  const server = jolliServer({ flags: { jolli_login: true, jolli_session: true }, signedIn: true })
  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    fetch: (url) =>
      url.pathname === "/api/experimental/jolli/course" && !state.reachable
        ? json({ status: "unreachable", courses: [], assistants: [], modelTiers: {} })
        : server.fetch(url),
    interactivePrompt: () => Promise.reject(new Error("no prompt is expected in this test")),
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Couldn't reach Jolli") && frame.includes("Check again"))
  state.reachable = true
  setup.mockInput.pressEnter()
  await setup.waitForFrame(
    (frame) => frame.includes("Select course") && frame.includes("ART 303") && !frame.includes("Check again"),
  )
})

test("a gate the student closed stays closed when the catalogue reloads", async () => {
  const server = jolliServer({ flags: { jolli_login: true, jolli_session: true }, signedIn: true })
  const reads: string[] = []
  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    fetch: (url) => {
      if (url.pathname !== "/api/experimental/jolli/course") return server.fetch(url)
      reads.push(url.search)
      return json({ status: "ok", courses: [], assistants: [], modelTiers: {}, account: "student-a" })
    },
    interactivePrompt: () => Promise.reject(new Error("no prompt is expected in this test")),
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("No Jolli Code courses") && frame.includes("Check again"))
  setup.mockInput.pressEscape()
  await setup.waitForFrame((frame) => !frame.includes("Check again"))
  const before = reads.length
  setup.events.emit({ id: "evt_integration", created: 1, type: "integration.updated", data: {} })
  await eventually(() => reads.length > before, "the catalogue reload")
  await setup.waitForVisualIdle({ quietFrames: 3 })
  expect(setup.captureCharFrame()).not.toContain("Check again")
})

test("the gate's Use a different account signs out and then offers the sign-in", async () => {
  const state = { signedIn: true }
  const removed: string[] = []
  const connects: string[] = []
  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    fetch: (url, request) => {
      if (request.method === "DELETE" && url.pathname.startsWith("/api/experimental/credential/")) {
        removed.push(url.pathname)
        state.signedIn = false
        return new Response(null, { status: 204 })
      }
      if (url.pathname.startsWith("/api/integration/jolli/connect/")) {
        connects.push(url.pathname)
        return new Response(null, { status: 404 })
      }
      if (url.pathname === "/api/experimental/jolli/course")
        return json({ status: "ok", courses: [], assistants: [], modelTiers: {}, account: "student-a" })
      return jolliServer({ flags: { jolli_login: true, jolli_session: true }, signedIn: state.signedIn }).fetch(url)
    },
    interactivePrompt: () => Promise.reject(new Error("no prompt is expected in this test")),
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Use a different account"))
  setup.mockInput.pressArrow("down")
  await setup.renderOnce()
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Stay Signed In"))
  setup.mockInput.pressArrow("right")
  await setup.renderOnce()
  setup.mockInput.pressEnter()
  await eventually(() => removed.length === 1, "the sign-out request")
  // The sign-in opens only once the integration no longer lists the removed account.
  expect(connects).toEqual([])
  setup.events.emit({
    id: "evt_signed_out",
    created: 1,
    type: "integration.updated",
    location: { directory },
    data: {},
  })
  await eventually(() => connects.length > 0, "the sign-in for another account")
  expect(connects[0]).toBe("/api/integration/jolli/connect/oauth")
})

test("a model the student picks is remembered for its course assistant, not carried into another course", async () => {
  const server = jolliServer({ flags: { jolli_login: true, jolli_session: true }, signedIn: true })
  const model = (id: string, name: string) => ({
    id,
    providerID: "jolli-anthropic",
    name,
    variants: [],
    cost: [],
    time: { released: 0 },
  })
  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    interactivePrompt: () => Promise.reject(new Error("no prompt is sent in this test")),
    fetch: async (url) => {
      if (url.pathname === "/api/experimental/jolli/course")
        return json({
          status: "ok",
          courses: [course("101", "CS 101", ["1"]), course("303", "ART 303", ["3"])],
          assistants: [
            { ...assistant("1", "101", "Tutor"), modelId: "jolli-anthropic/opus" },
            { ...assistant("3", "303", "Studio"), modelId: "jolli-anthropic/haiku" },
          ],
          modelTiers: {},
          account: "student-a",
        })
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider")
        return json({ location, data: [{ id: "jolli-anthropic", name: "Jolli", integrationID: "jolli" }] })
      if (url.pathname === "/api/model")
        return json({
          location,
          data: [model("haiku", "Studio Haiku"), model("sonnet", "Picked Sonnet"), model("opus", "Tutor Opus")],
        })
      return server.fetch(url)
    },
  })
  const chooseCourse = async (code: string) => {
    await setup.waitForFrame(
      (frame) => frame.includes("Select course") && setup.renderer.currentFocusedRenderable instanceof InputRenderable,
    )
    await setup.mockInput.typeText(code)
    await setup.waitForFrame((frame) => frame.split(code).length > 2)
    setup.mockInput.pressEnter()
    await setup.waitForFrame((frame) => !frame.includes("Select course"))
  }
  await setup.ready
  await chooseCourse("CS 101")
  await setup.waitForFrame((frame) => frame.includes("Build · Tutor Opus"))

  await setup.mockInput.typeText("/models")
  setup.mockInput.pressEnter()
  await setup.waitForFrame(
    (frame) => frame.includes("Picked Sonnet") && setup.renderer.currentFocusedRenderable instanceof InputRenderable,
  )
  await setup.mockInput.typeText("Picked Sonnet")
  await setup.waitForFrame((frame) => frame.split("Picked Sonnet").length > 2)
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => !frame.includes("Select model") && frame.includes("Build · Picked Sonnet"))

  // Another course starts on its own assistant's default; coming back restores the pick made there.
  await setup.mockInput.typeText("/course")
  setup.mockInput.pressEnter()
  await chooseCourse("ART 303")
  await setup.waitForFrame((frame) => frame.includes("Build · Studio Haiku"))
  await setup.mockInput.typeText("/course")
  setup.mockInput.pressEnter()
  await chooseCourse("CS 101")
  await setup.waitForFrame((frame) => frame.includes("Build · Picked Sonnet"))
})

test("a child session opened on its own finds the course on its parent", async () => {
  const server = jolliServer({ flags: { jolli_login: true, jolli_session: true }, signedIn: true })
  const parent = sessionInfo("ses_parent", { metadata: { jolli: { courseId: "303", assistantId: "3" } } })
  const child = sessionInfo("ses_child", { parentID: parent.id })
  const fetched: string[] = []
  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    args: { sessionID: child.id },
    interactivePrompt: () => Promise.reject(new Error("no prompt is sent in this test")),
    fetch: (url) => {
      for (const session of [parent, child]) {
        if (url.pathname === `/api/session/${session.id}`) {
          fetched.push(session.id)
          return json({ data: session })
        }
        if (url.pathname === `/api/session/${session.id}/message`) return json({ data: [], cursor: {} })
        if (url.pathname === `/api/session/${session.id}/inbox`) return json({ data: [] })
      }
      // The pinned header asks for the course chat's opener; this one has none.
      if (url.pathname === `/api/experimental/jolli/session/${child.id}`) return new Response(null, { status: 404 })
      if (url.pathname === "/api/experimental/jolli/course")
        return json({
          status: "ok",
          courses: [course("101", "CS 101", ["1"]), course("303", "ART 303", ["3"])],
          assistants: [assistant("1", "101", "Tutor"), { ...assistant("3", "303", "Studio"), brief: "Draw with care" }],
          modelTiers: {},
          account: "student-a",
        })
      return server.fetch(url)
    },
  })
  await setup.ready
  await eventually(() => fetched.includes(parent.id), "the parent session read")
  // A child has no composer; the pinned brief shows the course was found.
  await setup.waitForFrame((frame) => frame.includes("Brief: Draw with care"))
})

// An assistant that shows citations unless `hidden`, under a catalogue that lists it, cannot be read, or is ok.
test.each([
  { name: "while the catalogue cannot be read", catalogue: "unreachable", shown: true },
  { name: "unless the catalogue says the assistant hides them", catalogue: "hides", shown: false },
] as const)("saved course sources show under an answer $name", async ({ catalogue, shown }) => {
  const server = jolliServer({ flags: { jolli_login: true, jolli_session: true }, signedIn: true })
  const reads: string[] = []
  const session = sessionInfo("ses_course", { metadata: { jolli: { courseId: "101", assistantId: "1" } } })
  const history = [
    { type: "user", id: "msg_question", text: "What is area?", time: { created: 1 } },
    {
      type: "assistant",
      id: "msg_answer",
      agent: "build",
      model: { providerID: "jolli-anthropic", id: "opus" },
      finish: "stop",
      time: { created: 2, completed: 3 },
      content: [{ type: "text", text: "Length times width." }],
    },
  ]
  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    args: { sessionID: session.id },
    interactivePrompt: () => Promise.reject(new Error("no prompt is sent in this test")),
    fetch: (url) => {
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/message`) return json({ data: history.toReversed(), cursor: {} })
      if (url.pathname === `/api/session/${session.id}/inbox`) return json({ data: [] })
      if (url.pathname === `/api/experimental/jolli/session/${session.id}`) return json({ opened: true })
      // Core saved these while the assistant showed citations.
      if (url.pathname === "/api/experimental/jolli/course") {
        reads.push(url.search)
        return catalogue === "unreachable"
          ? json({ status: "unreachable", courses: [], assistants: [], modelTiers: {} })
          : json({
              status: "ok",
              courses: [course("101", "CS 101", ["1"])],
              assistants: [assistant("1", "101", "Tutor")],
              modelTiers: {},
              account: "student-a",
            })
      }
      if (url.pathname === "/api/rpc/jolli.course-sources/answers")
        return json({
          output: [
            {
              messageID: "msg_answer",
              answer: {
                messageID: "msg_answer",
                part: 0,
                sources: [{ kind: "material", materialId: "11", title: "Course handout" }],
              },
            },
          ],
        })
      return server.fetch(url)
    },
  })
  await setup.ready
  if (shown) {
    await eventually(() => setup.captureCharFrame().includes("Course handout"), "the saved course sources")
    return
  }
  // The fixture assistant has `showCitations: false`; once the catalogue says so the footer stays empty.
  await setup.waitForFrame((frame) => frame.includes("Length times width."))
  await eventually(() => reads.length > 0, "the catalogue read")
  await setup.waitForVisualIdle({ quietFrames: 3 })
  expect(setup.captureCharFrame()).not.toContain("Course handout")
})

test("an assistant that opens the conversation starts on Enter under the command-line session ID", async () => {
  const server = jolliServer({ flags: { jolli_login: true, jolli_session: true }, signedIn: true })
  const starts: { id?: string }[] = []
  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    args: { newSessionID: "ses_from_cli" },
    interactivePrompt: () => Promise.reject(new Error("no prompt is sent in this test")),
    fetch: async (url, request) => {
      if (url.pathname === "/api/experimental/jolli/course")
        return json({
          status: "ok",
          courses: [course("101", "CS 101", ["1"])],
          assistants: [{ ...assistant("1", "101", "Opener"), opensConversation: true }],
          modelTiers: {},
          account: "student-a",
        })
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider")
        return json({ location, data: [{ id: "jolli-anthropic", name: "Jolli", integrationID: "jolli" }] })
      if (url.pathname === "/api/model")
        return json({
          location,
          data: [
            {
              id: "opus",
              providerID: "jolli-anthropic",
              name: "Course Opus",
              variants: [],
              cost: [],
              time: { released: 0 },
            },
          ],
        })
      if (url.pathname === "/api/experimental/jolli/session" && request.method === "POST") {
        starts.push((await request.json()) as { id?: string })
        // Refused, so the test stays on the home screen; what matters is the ID it asked with.
        return json({ status: "refused", code: "assistant_closed" })
      }
      return server.fetch(url)
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("CS 101 · Opener") && frame.includes("Course Opus"))
  setup.mockInput.pressEnter()
  await eventually(() => starts.length === 1, "the course chat start")
  expect(starts[0]?.id).toBe("ses_from_cli")
})

const NOTICE =
  "Jolli Code sends your school an activity report for your course sessions. The report includes tool names, times and outcomes. It excludes code, command text, file contents and messages."

/**
 * A course session the student opens from the command line, a Jolli model to send with, and the notice routes: each
 * read answers with `read()` (a pending notice by default), each acknowledgement with `acknowledge()`.
 */
async function openNoticeSession(
  options: {
    read?: () => Response | Promise<Response>
    state?: string
    acknowledge?: () => Response
  } = {},
) {
  const server = jolliServer({ flags: { jolli_login: true, jolli_session: true }, signedIn: true })
  const session = sessionInfo("ses_course", {
    agent: "build",
    model: { providerID: "jolli-anthropic", id: "opus" },
    metadata: { jolli: { courseId: "101", assistantId: "1" } },
  })
  const reads: string[] = []
  const acknowledgements: unknown[] = []
  const signed: string[] = []
  const setup = await createAppFixture({
    state: options.state,
    width: 100,
    height: 30,
    args: { sessionID: session.id },
    interactivePrompt: async (input) => {
      signed.push(input.text)
      return {
        id: input.id ?? "msg_test",
        sessionID: input.sessionID,
        type: "user",
        time: { created: 0 },
        delivery: input.delivery ?? "steer",
        payload: { text: input.text },
      }
    },
    fetch: async (url, request) => {
      if (url.pathname === "/api/experimental/jolli/tool-activity/notice" && request.method === "GET") {
        reads.push(url.searchParams.get("courseId") ?? "")
        return options.read?.() ?? json({ pending: true, version: 1, text: NOTICE, signIn: "sign-in-a" })
      }
      if (url.pathname === "/api/experimental/jolli/tool-activity/notice") {
        acknowledgements.push(await request.json())
        return options.acknowledge?.() ?? json({ acknowledged: true })
      }
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      if (/^\/api\/session\/[^/]+\/(agent|model)$/.test(url.pathname)) return new Response(null, { status: 204 })
      if (/^\/api\/session\/[^/]+\/synthetic$/.test(url.pathname)) return json({ data: {} })
      if (url.pathname === `/api/experimental/jolli/session/${session.id}`) return json({ opened: true })
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider")
        return json({ location, data: [{ id: "jolli-anthropic", name: "Jolli", integrationID: "jolli" }] })
      if (url.pathname === "/api/model")
        return json({
          location,
          data: [{ id: "opus", providerID: "jolli-anthropic", name: "Course Opus", variants: [] }],
        })
      return server.fetch(url)
    },
  })
  let seq = 0
  return Object.assign(setup, {
    reads,
    acknowledgements,
    signed,
    // A run starts in the session, as one does for a prompt the student sent.
    run: () => {
      seq += 1
      setup.events.emit({
        id: `evt_started_${seq}`,
        created: seq,
        type: "session.execution.started",
        durable: { aggregateID: session.id, seq, version: 1 },
        data: { sessionID: session.id },
      } as never)
    },
  })
}

test("closing a course session saves its tab before the TUI releases its state directory", async () => {
  await using state = await tmpdir()
  {
    await using setup = await openNoticeSession({ state: state.path })
    await setup.ready
    await setup.waitForFrame((frame) => frame.includes("Course activity report"))
  }
  const saved = await Bun.file(`${state.path}/test/tui/tabs.json`).json()
  expect(saved.cwd[process.cwd()].tabs[0]?.sessionID).toBe("ses_course")
})

test("a course session's pending notice is acknowledged only by its confirm, for the sign-in it was read for", async () => {
  await using setup = await openNoticeSession()
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Course activity report") && frame.includes("It excludes code"))
  expect(setup.reads).toEqual(["101"])
  setup.mockInput.pressEnter()
  await eventually(() => setup.acknowledgements.length === 1, "the acknowledgement")
  expect(setup.acknowledgements).toEqual([{ courseId: "101", version: 1, signIn: "sign-in-a" }])
  await setup.waitForFrame((frame) => !frame.includes("Course activity report"))
})

test("a notice closed with esc stays pending: the view-again command and the next run show it again", async () => {
  await using setup = await openNoticeSession()
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Course activity report"))
  setup.mockInput.pressEscape()
  await setup.waitForFrame((frame) => !frame.includes("Course activity report"))

  setup.mockInput.pressKey("p", { ctrl: true })
  await setup.waitForFrame(
    (frame) => frame.includes("Commands") && setup.renderer.currentFocusedRenderable instanceof InputRenderable,
  )
  await setup.mockInput.typeText("Course activity report")
  await setup.waitForFrame((frame) => frame.includes("Course activity report"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => !frame.includes("Commands") && frame.includes("It excludes code"))
  setup.mockInput.pressEscape()
  await setup.waitForFrame((frame) => !frame.includes("Course activity report"))
  expect(setup.acknowledgements).toEqual([])

  setup.run()
  await eventually(() => setup.reads.length === 2, "the check of the new run")
  await setup.waitForFrame((frame) => frame.includes("Course activity report"))
  setup.mockInput.pressEnter()
  await eventually(() => setup.acknowledgements.length === 1, "the acknowledgement")
})

test("an unanswered notice holds no prompt back and never covers another dialog", async () => {
  const read = Promise.withResolvers<Response>()
  await using setup = await openNoticeSession({ read: () => read.promise })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Course Opus"))
  await eventually(() => setup.reads.length === 1, "the notice read")
  await setup.mockInput.typeText("What is a proof?")
  setup.mockInput.pressEnter()
  await eventually(() => setup.signed.length === 1, "the signed prompt")
  expect(setup.signed).toEqual(["What is a proof?"])

  setup.mockInput.pressKey("p", { ctrl: true })
  await setup.waitForFrame((frame) => frame.includes("Commands"))
  read.resolve(json({ pending: true, version: 1, text: NOTICE, signIn: "sign-in-a" }))
  await Bun.sleep(50)
  await setup.waitForVisualIdle({ quietFrames: 3 })
  expect(setup.captureCharFrame()).not.toContain("Course activity report")
  setup.mockInput.pressEscape()
  await setup.waitForFrame((frame) => !frame.includes("Commands") && frame.includes("Course activity report"))
})

test("a failed acknowledgement leaves the notice pending for the next run", async () => {
  await using setup = await openNoticeSession({ acknowledge: () => new Response(null, { status: 500 }) })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Course activity report"))
  setup.mockInput.pressEnter()
  await eventually(() => setup.acknowledgements.length === 1, "the acknowledgement")
  await setup.waitForFrame((frame) => !frame.includes("Course activity report"))
  setup.run()
  await eventually(() => setup.reads.length === 2, "the check of the new run")
  await setup.waitForFrame((frame) => frame.includes("Course activity report"))
})

test("without a pending notice the view-again command says what is reported if the school turns it on", async () => {
  await using setup = await openNoticeSession({
    read: () => json({ pending: false, version: 1, text: NOTICE, signIn: "sign-in-a" }),
  })
  await setup.ready
  await eventually(() => setup.reads.length === 1, "the notice read")
  await setup.waitForFrame((frame) => frame.includes("Course Opus"))
  setup.mockInput.pressKey("p", { ctrl: true })
  await setup.waitForFrame(
    (frame) => frame.includes("Commands") && setup.renderer.currentFocusedRenderable instanceof InputRenderable,
  )
  await setup.mockInput.typeText("Course activity report")
  await setup.waitForFrame((frame) => frame.includes("Course activity report"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("If your school turns it on"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => !frame.includes("If your school turns it on"))
  expect(setup.acknowledgements).toEqual([])
})
