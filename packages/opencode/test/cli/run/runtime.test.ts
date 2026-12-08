import { afterEach, describe, expect, mock, spyOn, test } from "bun:test"
import { createOpencodeClient, OpencodeClient } from "@opencode-ai/sdk/v2"
import { runInteractiveLocalMode, runInteractiveMode } from "@/cli/cmd/run/runtime"
import type { FooterApi, RunPrompt, RunProvider, StreamCommit } from "@/cli/cmd/run/types"
import { RunCourseSession } from "@/cli/cmd/run/course-session"
import { entryBody, entryDone, RUN_ENTRY_NONE } from "@/cli/cmd/run/entry.body"

type SessionMessage = NonNullable<Awaited<ReturnType<OpencodeClient["session"]["messages"]>>["data"]>[number]

const provider: RunProvider = {
  id: "openai",
  name: "OpenAI",
  source: "api",
  env: [],
  options: {},
  models: {
    "gpt-5": {
      id: "gpt-5",
      providerID: "openai",
      api: {
        id: "openai",
        url: "https://openai.test",
        npm: "@ai-sdk/openai",
      },
      name: "Little Frank",
      capabilities: {
        temperature: true,
        reasoning: true,
        attachment: true,
        toolcall: true,
        input: {
          text: true,
          audio: false,
          image: false,
          video: false,
          pdf: false,
        },
        output: {
          text: true,
          audio: false,
          image: false,
          video: false,
          pdf: false,
        },
        interleaved: false,
      },
      cost: {
        input: 0,
        output: 0,
        cache: {
          read: 0,
          write: 0,
        },
      },
      limit: {
        context: 128000,
        output: 8192,
      },
      status: "active",
      options: {},
      headers: {},
      release_date: "2026-01-01",
    },
  },
}

const transportProviders: RunProvider[][] = []

function defer<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function ok<T>(data: T) {
  return Promise.resolve({
    data,
    error: undefined,
    request: new Request("https://opencode.test"),
    response: new Response(),
  })
}

function footer(): FooterApi {
  let closed = false
  const closes = new Set<() => void>()

  const notify = () => {
    for (const fn of closes) fn()
  }

  return {
    get isClosed() {
      return closed
    },
    onPrompt: () => () => {},
    onQueuedRemove: () => () => {},
    onClose(fn) {
      if (closed) {
        fn()
        return () => {}
      }

      closes.add(fn)
      return () => {
        closes.delete(fn)
      }
    },
    event() {},
    append() {},
    idle() {
      return Promise.resolve()
    },
    close() {
      if (closed) {
        return
      }

      closed = true
      notify()
    },
    destroy() {
      if (closed) {
        return
      }

      closed = true
      notify()
    },
  }
}

afterEach(() => {
  mock.restore()
  transportProviders.length = 0
})

describe("run interactive runtime", () => {
  test("waits for provider metadata before eager replay transport bootstrap", async () => {
    const providersStarted = defer<void>()
    const providers = defer<void>()

    const sdk = new OpencodeClient()
    spyOn(sdk.config, "providers").mockImplementation(async () => {
      providersStarted.resolve()
      await providers.promise
      return ok({ providers: [provider], default: {} })
    })
    spyOn(sdk.session, "messages").mockImplementation(() =>
      ok([
        {
          info: {
            id: "msg-user-1",
            sessionID: "ses-1",
            role: "user",
            time: {
              created: 1,
            },
            agent: "build",
            model: {
              providerID: "openai",
              modelID: "gpt-5",
              variant: undefined,
            },
          },
          parts: [
            {
              id: "part-user-1",
              sessionID: "ses-1",
              messageID: "msg-user-1",
              type: "text",
              text: "hello",
            },
          ],
        } satisfies SessionMessage,
      ]),
    )
    spyOn(sdk.session, "get").mockRejectedValue(new Error("not needed"))
    spyOn(sdk.app, "agents").mockImplementation(() => ok([]))
    spyOn(sdk.experimental.resource, "list").mockImplementation(() => ok({}))
    spyOn(sdk.command, "list").mockImplementation(() => ok([]))

    const task = runInteractiveMode(
      {
        sdk,
        directory: "/tmp",
        sessionID: "ses-1",
        sessionTitle: "Session",
        resume: true,
        replay: true,
        replayLimit: 100,
        agent: "build",
        model: {
          providerID: "openai",
          modelID: "gpt-5",
        },
        variant: undefined,
        files: [],
        thinking: true,
        backgroundSubagents: false,
      },
      {
        createRuntimeLifecycle: async () => ({
          footer: footer(),
          onResize: () => () => {},
          refreshTheme: () => {},
          resetForReplay: () => Promise.resolve(),
          close: () => Promise.resolve(),
        }),
        streamTransport: Promise.resolve({
          createSessionTransport: async (input: { providers?: () => RunProvider[]; footer: FooterApi }) => {
            transportProviders.push(input.providers?.() ?? [])
            setTimeout(() => {
              input.footer.close()
            }, 0)
            return {
              runPromptTurn: async () => {},
              selectSubagent: () => {},
              replayOnResize: async () => false,
              close: async () => {},
            }
          },
          formatUnknownError: (error: unknown) => (error instanceof Error ? error.message : String(error)),
        }),
      },
    )

    await providersStarted.promise

    expect(transportProviders).toEqual([])

    providers.resolve()

    await task

    expect(transportProviders).toEqual([[provider]])
  })

  describe("Start opener", () => {
    // Records what reaches the footer and the transport, in order, and lets a test submit a prompt.
    function recorder(onAppend: (commit: StreamCommit) => void = () => {}) {
      const log: string[] = []
      const appended: StreamCommit[] = []
      const transports: { sessionID: string; replay?: boolean }[] = []
      const turnModels: unknown[] = []
      const events: Parameters<FooterApi["event"]>[0][] = []
      const base = footer()
      const prompts = new Set<(input: RunPrompt) => void>()
      const fake: FooterApi = {
        get isClosed() {
          return base.isClosed
        },
        onPrompt(fn) {
          prompts.add(fn)
          return () => {
            prompts.delete(fn)
          }
        },
        onQueuedRemove: base.onQueuedRemove,
        onClose: (fn) => base.onClose(fn),
        event(next) {
          events.push(next)
        },
        append(commit) {
          appended.push(commit)
          log.push(`append:${commit.text}`)
          onAppend(commit)
        },
        idle: () => base.idle(),
        close: () => base.close(),
        destroy: () => base.destroy(),
      }
      const submit = (text: string) => {
        log.push(`submit:${text}`)
        for (const fn of prompts) fn({ text, parts: [] })
      }
      const deps = (onTransport: (sessionID: string) => void) => ({
        createRuntimeLifecycle: async () => {
          log.push("lifecycle")
          return {
            footer: fake,
            onResize: () => () => {},
            refreshTheme: () => {},
            resetForReplay: () => Promise.resolve(),
            close: () => Promise.resolve(),
          }
        },
        streamTransport: Promise.resolve({
          createSessionTransport: async (input: { sessionID: string; replay?: boolean }) => {
            transports.push({ sessionID: input.sessionID, replay: input.replay })
            log.push(`transport:${input.sessionID}`)
            onTransport(input.sessionID)
            return {
              runPromptTurn: async (turn: { prompt: RunPrompt; model?: unknown }) => {
                turnModels.push(turn.model)
                log.push(`prompt:${input.sessionID}:${turn.prompt.text}`)
                setTimeout(() => fake.close(), 0)
              },
              selectSubagent: () => {},
              replayOnResize: async () => false,
              close: async () => {},
            }
          },
          formatUnknownError: (error: unknown) => (error instanceof Error ? error.message : String(error)),
        }),
      })
      return { log, appended, transports, turnModels, events, submit, deps }
    }

    type Opened = {
      id: string
      opener?: string
      model?: { providerID: string; modelID: string }
      grant?: readonly string[]
    }

    function localInput(input: {
      session: Opened
      created?: Opened
      replay: boolean
      initialInput?: string
      open?: () => Promise<Opened>
      openFirst?: boolean
      onCreate?: (input: { from: string | undefined }) => void
    }) {
      return {
        directory: "/tmp",
        fetch: (async () => new Response("not found", { status: 404 })) as unknown as typeof globalThis.fetch,
        resolveAgent: async () => undefined,
        session: input.open ?? (async () => input.session),
        share: async () => {},
        openFirst: input.openFirst,
        createSession: input.created
          ? async (_sdk: unknown, create: { from: string | undefined }) => {
              input.onCreate?.(create)
              return input.created!
            }
          : undefined,
        agent: undefined,
        model: { providerID: "openai", modelID: "gpt-5" },
        variant: undefined,
        files: [],
        initialInput: input.initialInput,
        thinking: false,
        backgroundSubagents: false,
        replay: input.replay,
      }
    }

    const opener = (text: string): Partial<StreamCommit> => ({
      kind: "assistant",
      text,
      phase: "progress",
      source: "assistant",
    })
    // Through the real entry rules, not just the footer recorder: the text must be a commit the renderer
    // draws (a final assistant commit alone draws nothing), and a final commit for the same part must
    // close it at once (a progress entry left open holds its last block until the next entry).
    const shown = (appended: StreamCommit[], text: string) => {
      const commits = appended.filter((commit) => commit.text === text)
      for (const commit of commits) {
        expect(entryBody(commit)).not.toEqual(RUN_ENTRY_NONE)
        const next = appended[appended.indexOf(commit) + 1]
        expect(next).toEqual(expect.objectContaining({ kind: "assistant", phase: "final", partID: commit.partID }))
        expect(entryDone(next!)).toBe(true)
      }
      return commits
    }

    test("shows a Start opener when replay is off", async () => {
      const rec = recorder()
      await runInteractiveLocalMode(
        localInput({ session: { id: "ses_1", opener: "Welcome." }, replay: false }),
        rec.deps(() => setTimeout(() => rec.submit("hello"), 0)),
      )

      expect(shown(rec.appended, "Welcome.")).toEqual([expect.objectContaining(opener("Welcome."))])
      expect(rec.log.indexOf("append:Welcome.")).toBeGreaterThanOrEqual(0)
      expect(rec.log.indexOf("append:Welcome.")).toBeLessThan(rec.log.indexOf("prompt:ses_1:hello"))
    })

    // Replay draws the session's messages, and Start keeps the opener on the session, not as one.
    test("shows a Start opener when replay is on", async () => {
      const rec = recorder()
      await runInteractiveLocalMode(
        localInput({ session: { id: "ses_1", opener: "Welcome." }, replay: true }),
        rec.deps(() => setTimeout(() => rec.submit("hello"), 0)),
      )

      expect(shown(rec.appended, "Welcome.")).toEqual([expect.objectContaining(opener("Welcome."))])
      expect(rec.transports).toContainEqual({ sessionID: "ses_1", replay: true })
      expect(rec.log.indexOf("append:Welcome.")).toBeLessThan(rec.log.indexOf("prompt:ses_1:hello"))
    })

    test("shows an attached course session's opener before the first prompt, replay on", async () => {
      const rec = recorder()
      await runInteractiveMode(
        {
          sdk: createOpencodeClient({
            baseUrl: "http://opencode.test",
            fetch: (async () => new Response("not found", { status: 404 })) as unknown as typeof globalThis.fetch,
          }),
          directory: "/tmp",
          sessionID: "ses_1",
          sessionTitle: "Session",
          opener: "Welcome.",
          resume: false,
          replay: true,
          agent: undefined,
          model: { providerID: "openai", modelID: "gpt-5" },
          variant: undefined,
          files: [],
          thinking: false,
          backgroundSubagents: false,
        },
        rec.deps(() => setTimeout(() => rec.submit("hello"), 0)),
      )

      expect(shown(rec.appended, "Welcome.")).toEqual([expect.objectContaining(opener("Welcome."))])
      expect(rec.log.indexOf("append:Welcome.")).toBeLessThan(rec.log.indexOf("prompt:ses_1:hello"))
    })

    test("/new shows the new session's opener before the next prompt, replay on", async () => {
      const froms: (string | undefined)[] = []
      const rec = recorder((commit) => {
        if (commit.text === "new session ses_2") setTimeout(() => rec.submit("next"), 0)
      })
      await runInteractiveLocalMode(
        localInput({
          session: { id: "ses_1" },
          created: { id: "ses_2", opener: "Hi." },
          replay: true,
          initialInput: "/new",
          onCreate: (input) => froms.push(input.from),
        }),
        rec.deps(() => {}),
      )

      expect(shown(rec.appended, "Hi.")).toEqual([expect.objectContaining(opener("Hi."))])
      expect(rec.log.indexOf("append:Hi.")).toBeLessThan(rec.log.indexOf("prompt:ses_2:next"))
      // The session being left, so /new after a resume can stay in its course.
      expect(froms).toEqual(["ses_1"])
    })

    test("opens a local course session before the footer and shows its opener before any prompt", async () => {
      const rec = recorder()
      let opens = 0
      await runInteractiveLocalMode(
        localInput({
          session: { id: "ses_1" },
          open: async () => {
            opens++
            rec.log.push("open")
            return { id: "ses_1", opener: "Welcome." }
          },
          openFirst: true,
          replay: false,
        }),
        rec.deps(() => setTimeout(() => rec.submit("/exit"), 0)),
      )

      expect(opens).toBe(1)
      expect(rec.log.indexOf("open")).toBeLessThan(rec.log.indexOf("lifecycle"))
      expect(shown(rec.appended, "Welcome.")).toEqual([expect.objectContaining(opener("Welcome."))])
      expect(rec.log.some((entry) => entry.startsWith("prompt:"))).toBe(false)
    })

    test("a refused local course session rejects before the footer exists", async () => {
      const rec = recorder()
      const run = runInteractiveLocalMode(
        localInput({
          session: { id: "ses_1" },
          open: async () => {
            throw new RunCourseSession.CourseSessionError("Jolli did not start this session.")
          },
          openFirst: true,
          replay: false,
        }),
        rec.deps(() => {}),
      )

      await expect(run).rejects.toBeInstanceOf(RunCourseSession.CourseSessionError)
      expect(rec.log).not.toContain("lifecycle")
      expect(rec.appended).toEqual([])
    })

    describe("the course's model and grant", () => {
      const granted = { providerID: "jolli-openai", modelID: "uuid-b" }

      test("the first prompt runs on the model the course opened the session with", async () => {
        // A refreshed catalogue can open the session on another model than the one resolved at startup.
        const rec = recorder()
        await runInteractiveLocalMode(
          localInput({
            session: { id: "ses_1" },
            open: async () => ({ id: "ses_1", model: granted, grant: ["jolli-openai/uuid-b"] }),
            openFirst: true,
            replay: false,
          }),
          rec.deps(() => setTimeout(() => rec.submit("hello"), 0)),
        )

        expect(rec.turnModels).toEqual([granted])
      })

      test("/new runs on the model the course chose for the new session", async () => {
        const rec = recorder((commit) => {
          if (commit.text === "new session ses_2") setTimeout(() => rec.submit("next"), 0)
        })
        await runInteractiveLocalMode(
          localInput({
            session: { id: "ses_1" },
            created: { id: "ses_2", model: granted, grant: ["jolli-openai/uuid-b"] },
            replay: false,
            initialInput: "/new",
          }),
          rec.deps(() => {}),
        )

        expect(rec.turnModels).toEqual([granted])
        // The footer's current model moves too, not only its label.
        expect(rec.events).toContainEqual(expect.objectContaining({ type: "model", selection: granted }))
      })
    })
  })

  async function listedFor(
    grant: readonly string[] | null,
    model?: { providerID: string; modelID: string },
    /** The model the transport reports the session is on, once it is created. */
    reported?: { providerID: string; modelID: string },
  ) {
    const other: RunProvider = { ...provider, id: "anthropic", name: "Anthropic" }
    const sdk = new OpencodeClient()
    spyOn(sdk.config, "providers").mockImplementation(() => ok({ providers: [provider, other], default: {} }))
    spyOn(sdk.session, "messages").mockImplementation(() => ok([]))
    spyOn(sdk.session, "get").mockRejectedValue(new Error("not needed"))
    spyOn(sdk.app, "agents").mockImplementation(() => ok([]))
    spyOn(sdk.experimental.resource, "list").mockImplementation(() => ok({}))
    spyOn(sdk.command, "list").mockImplementation(() => ok([]))
    const listed: unknown[] = []
    const base = footer()

    await runInteractiveMode(
      {
        sdk,
        directory: "/tmp",
        sessionID: "ses-1",
        sessionTitle: "Session",
        resume: true,
        replay: true,
        replayLimit: 100,
        agent: "build",
        model,
        grant,
        variant: undefined,
        files: [],
        thinking: true,
        backgroundSubagents: false,
      },
      {
        createRuntimeLifecycle: async () => ({
          footer: {
            ...base,
            get isClosed() {
              return base.isClosed
            },
            event(next) {
              if (next.type === "models") listed.push(next.providers)
            },
          },
          onResize: () => () => {},
          refreshTheme: () => {},
          resetForReplay: () => Promise.resolve(),
          close: () => Promise.resolve(),
        }),
        streamTransport: Promise.resolve({
          createSessionTransport: async (input: {
            providers?: () => RunProvider[]
            footer: FooterApi
            onModelChange?: (
              model: { providerID: string; modelID: string },
              previous: undefined,
              variant: undefined,
            ) => boolean
          }) => {
            transportProviders.push(input.providers?.() ?? [])
            if (reported) input.onModelChange?.(reported, undefined, undefined)
            setTimeout(() => {
              input.footer.close()
            }, 0)
            return {
              runPromptTurn: async () => {},
              selectSubagent: () => {},
              replayOnResize: async () => false,
              close: async () => {},
            }
          },
          formatUnknownError: (error: unknown) => (error instanceof Error ? error.message : String(error)),
        }),
      },
    )

    return listed
  }

  test("the model picker lists only the models the course's assistant grants", async () => {
    expect(await listedFor(["openai/gpt-5"], { providerID: "openai", modelID: "gpt-5" })).toEqual([[provider]])
    expect(transportProviders).toEqual([[provider]])
  })

  test("a grant that could not be read leaves the picker with the session's model only", async () => {
    expect(await listedFor(null, { providerID: "openai", modelID: "gpt-5" })).toEqual([[provider]])
  })

  test("a grant that could not be read and no model leaves the picker empty", async () => {
    expect(await listedFor(null)).toEqual([[]])
  })

  test("a grant that could not be read lists the model the session turns out to be on", async () => {
    const listed = await listedFor(null, undefined, { providerID: "openai", modelID: "gpt-5" })
    expect(listed.at(-1)).toEqual([provider])
  })
})
