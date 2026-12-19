import { afterEach, describe, expect, mock, spyOn, test } from "bun:test"
import { OpenCode, type SessionModelSelected } from "@opencode/client/promise"
import { runInteractiveDeferredMode, type RunDeferredInput } from "../../src/mini/runtime"
import type { LifecycleInput } from "../../src/mini/runtime.lifecycle"
import type { SessionTurnInput } from "../../src/mini/stream-v2.transport"
import type { FooterEvent, MiniCourseChoice, MiniHost, MiniInteractive } from "../../src/mini/types"
import { catalogModel, catalogProvider, stubCatalogLists } from "./fixture/catalog"
import { createFooterApiFixture } from "./fixture/footer-api"

const location = { directory: "/tmp", project: { id: "pro-1", directory: "/tmp", canonical: "/tmp" } }
const opus = { providerID: "jolli-anthropic", modelID: "opus" }
const cs101: MiniCourseChoice = {
  courseId: "101",
  assistantId: "1",
  course: "CS 101 — Intro",
  assistant: "Tutor",
  default: true,
}
const art303: MiniCourseChoice = {
  courseId: "303",
  assistantId: "3",
  course: "ART 303 — Studio",
  assistant: "Critic",
  default: true,
}

function host(): MiniHost {
  return {
    version: "local",
    terminal: { stdin: process.stdin },
    platform: "linux",
    stdout: { write() {} },
    files: { readText: async () => "" },
    editor: { open: async () => undefined },
    paths: { home: "/home/test" },
    signals: {
      sigint: { subscribe: () => () => {} },
      sigusr2: { subscribe: () => () => {} },
    },
    startup: { showTiming: false, now: () => 0 },
    diagnostics: {},
    preferences: {
      resolveVariant: async () => undefined,
      saveVariant: async () => {},
    },
  }
}

async function until(check: () => boolean) {
  const deadline = Date.now() + 5_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met")
    await Bun.sleep(1)
  }
}

/** Drives the real mini runtime over a fixture footer and a recording transport. */
function start(
  input: Pick<RunDeferredInput, "target" | "createSession" | "interactive" | "initialInput" | "model">,
  options: { resetForReplay?: () => Promise<void> } = {},
) {
  const sdk = OpenCode.make({ baseUrl: "https://opencode.test" })
  stubCatalogLists(sdk, {
    providers: [catalogProvider("jolli-anthropic", "Jolli")],
    models: [
      catalogModel({ id: "opus", providerID: "jolli-anthropic", name: "Course Opus" }),
      catalogModel({ id: "haiku", providerID: "jolli-anthropic", name: "Course Haiku" }),
    ],
  })
  // No school activity notice is pending unless a test says so.
  spyOn(sdk.experimental.jolli.toolActivity.notice, "get").mockResolvedValue({
    pending: false,
    version: 1,
    text: "",
    signIn: "signin-a",
  })
  const ui = createFooterApiFixture()
  const turns: SessionTurnInput[] = []
  const transports: Array<{ interactive?: MiniInteractive }> = []
  const lifecycle: { current?: LifecycleInput; onSessionModel?: (data: SessionModelSelected["data"]) => void } = {}
  const task = runInteractiveDeferredMode(
    {
      host: host(),
      sdk,
      directory: "/tmp",
      agent: "build",
      variant: undefined,
      files: [],
      ...input,
      model: input.model,
    },
    {
      createRuntimeLifecycle: async (next) => {
        lifecycle.current = next
        return {
          footer: ui.api,
          onResize: () => () => {},
          refreshTheme: () => {},
          setTitle: () => {},
          resetForReplay: options.resetForReplay ?? (() => Promise.resolve()),
          close: () => Promise.resolve(),
        }
      },
      streamTransport: Promise.resolve({
        createSessionTransport: async (next) => {
          transports.push({ interactive: next.interactive })
          lifecycle.onSessionModel = next.onSessionModel
          await next.onCatalogRefresh?.()
          return {
            runPromptTurn: async (turn) => {
              turns.push(turn)
            },
            admitPromptTurn: async () => {},
            waitForIdle: async () => {},
            interruptActiveTurn: async () => {},
            selectSubagent: () => {},
            replayOnResize: async () => false,
            close: async () => {},
          }
        },
        formatUnknownError: (error: unknown) => String(error),
      }),
    },
  )
  return { sdk, ui, turns, transports, lifecycle, task }
}

function modelsOf(events: FooterEvent[]) {
  return events
    .flatMap((event) => (event.type === "models" ? [event.providers] : []))
    .at(-1)
    ?.flatMap((provider) => Object.keys(provider.models).map((id) => `${provider.id}/${id}`))
}

afterEach(() => {
  mock.restore()
})

describe("mini course sessions", () => {
  test("a new course session waits for the picker, shows its opener, keeps to the grant and sends typed input through the private channel", async () => {
    const interactive: MiniInteractive = {
      prompt: () => Promise.reject(new Error("the transport sends prompts in this test")),
      command: () => Promise.reject(new Error("the transport sends commands in this test")),
    }
    const offered: MiniCourseChoice[][] = []
    const run = start({
      interactive,
      model: undefined,
      target: async (_sdk, _signal, pick) => {
        offered.push([cs101, art303])
        const chosen = await pick([cs101, art303])
        if (!chosen) throw new Error("no course")
        return {
          sessionID: "ses_course",
          location,
          // The model the session was actually opened with, which may differ from the one asked for.
          model: opus,
          variant: undefined,
          agent: "build",
          resume: false,
          course: {
            binding: { courseId: chosen.courseId, assistantId: chosen.assistantId },
            opener: "Welcome to Studio. What are you making?",
            grant: ["jolli-anthropic/opus"],
            choices: async () => [cs101, art303],
          },
        }
      },
    })

    await until(() => run.ui.events.some((event) => event.type === "courses" && event.open === true))
    expect(run.ui.events.find((event) => event.type === "courses")).toMatchObject({
      choices: [cs101, art303],
      open: true,
    })
    expect(run.lifecycle.current?.onCourseSelect?.(art303)).toBe(true)

    await until(() => modelsOf(run.ui.events) !== undefined)
    expect(modelsOf(run.ui.events)).toEqual(["jolli-anthropic/opus"])
    await until(() => run.ui.commits.some((commit) => commit.text.startsWith("Welcome to Studio")))
    expect(run.ui.events).toContainEqual({
      type: "courses",
      choices: undefined,
      current: { courseId: "303", assistantId: "3" },
      unavailable: undefined,
    })

    await run.ui.promptReady
    run.ui.submit("hello")
    await until(() => run.turns.length === 1)
    expect(run.turns[0]?.model).toEqual(opus)
    expect(run.turns[0]?.prompt).toMatchObject({ text: "hello", interactive: true })
    expect(run.transports).toEqual([{ interactive }])
    const opener = run.ui.commits.findIndex((commit) => commit.text.startsWith("Welcome to Studio"))
    expect(run.ui.commits[opener]).toMatchObject({ kind: "assistant", phase: "progress" })
    expect(run.ui.commits[opener + 1]).toMatchObject({ kind: "assistant", phase: "final", text: "" })
    run.ui.api.close()
    await run.task
  })

  test("routes required confirmations, rejection feedback and session forms through the private channel", async () => {
    const permissionReply = mock<NonNullable<MiniInteractive["permissionReply"]>>(async () => {})
    const formReply = mock(async () => {})
    const run = start({
      interactive: {
        prompt: async () => {
          throw new Error("unexpected prompt")
        },
        command: async () => {
          throw new Error("unexpected command")
        },
        permissionReply,
        formReply,
      },
      model: opus,
      target: async () => ({
        sessionID: "ses_course",
        location,
        model: opus,
        variant: undefined,
        agent: "build",
        resume: false,
        course: { binding: cs101, grant: [] },
      }),
    })
    const ordinary = spyOn(run.sdk.permission, "reply").mockResolvedValue(undefined)
    const global = spyOn(run.sdk.session.form, "reply").mockResolvedValue(undefined)
    await run.ui.promptReady
    const lifecycle = run.lifecycle.current!
    const once = { sessionID: "ses_course", requestID: "per_submit", decision: "once" } as const
    const reject = { ...once, requestID: "per_edit", decision: "reject", message: "use the draft" } as const
    const answer = { sessionID: "ses_course", formID: "frm_task", answer: { value: "yes" } }
    await lifecycle.onPermissionReply({ ...once, confirmation: "required" })
    await lifecycle.onPermissionReply(reject)
    await lifecycle.onPermissionReply({ ...once, requestID: "per_normal" })
    await lifecycle.onFormReply(answer)
    await lifecycle.onFormReply({ ...answer, sessionID: "global" })
    run.ui.api.close()
    await run.task
    expect(permissionReply.mock.calls).toEqual([[once], [reject]])
    expect(ordinary.mock.calls).toEqual([[{ ...once, requestID: "per_normal" }]])
    expect(formReply.mock.calls).toHaveLength(1)
    expect(formReply).toHaveBeenCalledWith(answer, undefined)
    expect(global).toHaveBeenCalledTimes(1)
  })

  test("a pending school activity notice is printed to the terminal once and acknowledged for its sign-in", async () => {
    const run = start({
      model: undefined,
      target: async () => ({
        sessionID: "ses_course",
        location,
        model: opus,
        variant: undefined,
        agent: "build",
        resume: false,
        course: { binding: { courseId: "101", assistantId: "1" }, grant: [] },
      }),
    })
    const text = "Your school receives a report of the tools this course's assistant runs."
    const read = spyOn(run.sdk.experimental.jolli.toolActivity.notice, "get")
      .mockResolvedValueOnce({ pending: true, version: 2, text, signIn: "signin-a" })
      .mockResolvedValue({ pending: false, version: 2, text, signIn: "signin-a" })
    const acknowledge = spyOn(run.sdk.experimental.jolli.toolActivity.notice, "acknowledge").mockResolvedValue({
      acknowledged: true,
    })

    await until(() => acknowledge.mock.calls.length === 1)
    expect(read.mock.calls[0]?.[0]).toEqual({ courseId: "101" })
    expect(acknowledge.mock.calls[0]?.[0]).toEqual({ courseId: "101", version: 2, signIn: "signin-a" })
    expect(run.ui.commits.filter((commit) => commit.text === text)).toEqual([
      expect.objectContaining({ kind: "system", phase: "final" }),
    ])

    // Each prompt checks again in the background; an acknowledged notice is not printed twice.
    await run.ui.promptReady
    run.ui.submit("hello")
    await until(() => run.turns.length === 1 && read.mock.calls.length === 2)
    expect(run.ui.commits.filter((commit) => commit.text === text)).toHaveLength(1)
    expect(acknowledge).toHaveBeenCalledTimes(1)
    run.ui.api.close()
    await run.task
  })

  test("a resumed course session prints a pending notice only after the replay reset has cleared the terminal", async () => {
    const reset = Promise.withResolvers<void>()
    const replay = { started: false, done: false }
    const run = start(
      {
        model: undefined,
        target: async () => ({
          sessionID: "ses_course",
          location,
          model: opus,
          variant: undefined,
          agent: "build",
          resume: true,
          course: { binding: { courseId: "101", assistantId: "1" }, grant: [] },
        }),
      },
      {
        resetForReplay: () => {
          replay.started = true
          return reset.promise.then(() => {
            replay.done = true
          })
        },
      },
    )
    spyOnResume(run.sdk)
    const text = "Your school receives a report of the tools this course's assistant runs."
    // Whether the reset had ended when the notice was read: it wipes the screen and the scrollback, so a notice read
    // and printed before it would be acknowledged unseen.
    const readAfterReset: boolean[] = []
    const read = spyOn(run.sdk.experimental.jolli.toolActivity.notice, "get").mockImplementation(async () => {
      readAfterReset.push(replay.done)
      return { pending: true, version: 2, text, signIn: "signin-a" }
    })
    const acknowledge = spyOn(run.sdk.experimental.jolli.toolActivity.notice, "acknowledge").mockResolvedValue({
      acknowledged: true,
    })

    await until(() => replay.started)
    reset.resolve()
    await until(() => acknowledge.mock.calls.length === 1)
    expect(read).toHaveBeenCalledTimes(1)
    expect(readAfterReset).toEqual([true])
    expect(run.ui.commits.filter((commit) => commit.text === text)).toHaveLength(1)
    expect(acknowledge.mock.calls[0]?.[0]).toEqual({ courseId: "101", version: 2, signIn: "signin-a" })
    run.ui.api.close()
    await run.task
  })

  test("an ordinary session never asks for the school activity notice", async () => {
    const run = start({
      model: undefined,
      target: async () => ({
        sessionID: "ses_plain",
        location,
        model: opus,
        variant: undefined,
        agent: "build",
        resume: false,
      }),
    })
    const read = spyOn(run.sdk.experimental.jolli.toolActivity.notice, "get")
    await run.ui.promptReady
    run.ui.submit("hello")
    await until(() => run.turns.length === 1)
    expect(read).not.toHaveBeenCalled()
    run.ui.api.close()
    await run.task
  })

  test("a startup prompt is never marked as typed, even with a private channel", async () => {
    const run = start({
      interactive: {
        prompt: () => Promise.reject(new Error("unused")),
        command: () => Promise.reject(new Error("unused")),
      },
      model: opus,
      initialInput: "piped text",
      target: async () => ({
        sessionID: "ses_course",
        location,
        model: opus,
        variant: undefined,
        agent: "build",
        resume: false,
        course: { binding: { courseId: "101", assistantId: "1" }, grant: [] },
      }),
    })
    await until(() => run.turns.length === 1)
    expect(run.turns[0]?.prompt.text).toBe("piped text")
    expect(run.turns[0]?.prompt.interactive).toBeUndefined()
    run.ui.api.close()
    await run.task
  })

  test("a grant nobody could read leaves only the session's own model in the picker", async () => {
    const run = start({
      model: undefined,
      target: async () => ({
        sessionID: "ses_course",
        location,
        model: { providerID: "jolli-anthropic", modelID: "haiku" },
        variant: undefined,
        agent: "build",
        resume: true,
        course: { binding: { courseId: "101", assistantId: "1" }, grant: null },
      }),
    })
    spyOnResume(run.sdk)
    await until(() => modelsOf(run.ui.events) !== undefined)
    expect(modelsOf(run.ui.events)).toEqual(["jolli-anthropic/haiku"])
    run.ui.api.close()
    await run.task
  })

  test("an approved backup replaces the current course model in the picker and the next prompt", async () => {
    const run = start({
      model: opus,
      target: async () => ({
        sessionID: "ses_course",
        location,
        model: opus,
        variant: undefined,
        agent: "build",
        resume: false,
        course: { binding: cs101, grant: null },
      }),
    })
    await run.ui.promptReady
    run.ui.submit("first")
    await until(() => run.turns.length === 1)
    run.lifecycle.onSessionModel?.({
      sessionID: "ses_course",
      model: { providerID: opus.providerID, id: "haiku" },
      previous: { providerID: opus.providerID, id: "opus" },
    })
    run.ui.submit("follow up")
    await until(() => run.turns.length === 2)
    run.ui.api.close()
    await run.task
    expect(run.turns[1].model).toEqual({ providerID: opus.providerID, modelID: "haiku" })
    expect(modelsOf(run.ui.events)).toEqual(["jolli-anthropic/haiku"])
  })

  test("closing the picker at startup opens no session", async () => {
    const run = start({
      model: undefined,
      target: async (_sdk, _signal, pick) => {
        const chosen = await pick([cs101, art303])
        if (!chosen) throw new Error("No course was chosen")
        throw new Error("unexpected choice")
      },
    })
    await until(() => run.ui.events.some((event) => event.type === "courses" && event.open === true))
    run.lifecycle.current?.onCourseClose?.()
    await expect(run.task).rejects.toThrow("No course was chosen")
    expect(run.turns).toEqual([])
  })

  test("a course picked in a session starts the next one in that course and shows its opener", async () => {
    const created: Array<Parameters<NonNullable<RunDeferredInput["createSession"]>>[1]> = []
    const run = start({
      model: opus,
      target: async () => ({
        sessionID: "ses_first",
        location,
        model: opus,
        variant: undefined,
        agent: "build",
        resume: false,
        course: { binding: { courseId: "101", assistantId: "1" }, grant: [], choices: async () => [cs101, art303] },
      }),
      createSession: async (_sdk, next) => {
        created.push(next)
        return {
          sessionID: "ses_second",
          location,
          model: opus,
          variant: undefined,
          agent: "build",
          course: {
            binding: next.course,
            opener: "Studio is open.",
            grant: [],
            choices: async () => [cs101, art303],
          },
        }
      },
    })
    await run.ui.promptReady
    await until(() => run.ui.events.some((event) => event.type === "courses"))
    // A pick with no session waiting on it is not the runtime's to take; the footer sends it as `/new`.
    expect(run.lifecycle.current?.onCourseSelect?.(art303)).toBe(false)
    run.lifecycle.current?.onCourseOpen?.()
    await until(() =>
      run.ui.events.some((event) => event.type === "courses" && event.choices?.length === 2 && !event.open),
    )
    run.ui.submit({ text: "/new", parts: [], course: { courseId: "303", assistantId: "3" } })
    await until(() => run.ui.commits.some((commit) => commit.text === "Studio is open."))
    expect(created).toMatchObject([{ from: "ses_first", course: { courseId: "303", assistantId: "3" }, model: opus }])
    const fresh = run.ui.commits.findIndex((commit) => commit.text === "new session ses_second")
    expect(run.ui.commits.findIndex((commit) => commit.text === "Studio is open.")).toBeGreaterThan(fresh)
    run.ui.api.close()
    await run.task
  })

  test("a late course list cannot reopen the picker after /new enters an ordinary session", async () => {
    const choices = Promise.withResolvers<MiniCourseChoice[]>()
    const session = { location, model: opus, variant: undefined, agent: "build", resume: false }
    const run = start({
      model: opus,
      target: async () => ({
        ...session,
        sessionID: "ses_course",
        course: { binding: cs101, grant: [], choices: () => choices.promise },
      }),
      createSession: async () => ({ ...session, sessionID: "ses_plain" }),
    })
    await run.ui.promptReady
    run.lifecycle.current?.onCourseOpen?.()
    run.ui.submit("/new")
    await until(() => run.ui.commits.some((commit) => commit.text === "new session ses_plain"))
    choices.resolve([cs101])
    await choices.promise
    run.ui.api.close()
    await run.task
    expect(run.ui.events.findLast((event) => event.type === "courses" || event.type === "courses.clear")).toEqual({
      type: "courses.clear",
    })
  })

  test("a failed course switch keeps the next draft out of the old session", async () => {
    const opening = Promise.withResolvers<void>()
    const run = start({
      model: opus,
      target: async () => ({
        sessionID: "ses_cs101",
        location,
        model: opus,
        variant: undefined,
        agent: "build",
        resume: false,
        course: { binding: cs101, grant: [] },
      }),
      createSession: async () => {
        await opening.promise
        throw new Error("ART 303 closed")
      },
    })
    await run.ui.promptReady
    run.ui.submit({ text: "/new", parts: [], course: art303 })
    const accepted = run.ui.submit("ART 303 essay")
    opening.resolve()
    await until(() => run.ui.commits.some((item) => item.text.includes("ART 303 closed")))
    run.ui.submit("still in CS 101")
    await until(() => run.turns.length > 0)
    run.ui.api.close()
    await run.task
    expect(accepted).toBe(false)
    expect(run.turns.map((turn) => turn.prompt.text)).toEqual(["still in CS 101"])
  })

  test("a terminal without the private channel says why /course does nothing", async () => {
    const unavailable = "Course chats need the Jolli Code terminal on this computer."
    const run = start({
      model: opus,
      target: async () => ({
        sessionID: "ses_plain",
        location,
        model: opus,
        variant: undefined,
        agent: "build",
        resume: false,
        course: { unavailable },
      }),
    })
    await until(() => run.ui.events.some((event) => event.type === "courses"))
    expect(run.ui.events).toContainEqual({ type: "courses", choices: undefined, current: undefined, unavailable })
    run.ui.api.close()
    await run.task
  })
})

function spyOnResume(sdk: ReturnType<typeof OpenCode.make>) {
  spyOn(sdk.session, "get").mockRejectedValue(new Error("history is not part of this test"))
}
