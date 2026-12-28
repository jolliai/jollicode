import { afterEach, describe, expect, test } from "bun:test"
import type { PluginInput, ToolContext } from "@opencode-ai/plugin"
import type { GatewayRequest, HandInChatPreview, HandInPreview, SubmitChatsPreview } from "@opencode-ai/core/jolli/api"
import {
  CHAT_LEFT_OUT,
  CHAT_SHARED,
  HAND_IN_CHAT_PERMISSION,
  HAND_IN_ELSEWHERE,
  SUBMIT_TASK_PERMISSION,
  TURN_IN_PERMISSION,
} from "@opencode-ai/core/jolli/assignment"
import { JolliAssignmentCache } from "@opencode-ai/core/jolli/assignment-cache"
import { JolliSession } from "@opencode-ai/core/jolli/session"
import type { JolliStore } from "@opencode-ai/core/jolli/store"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/unstable/http"
import type { EffectBridge } from "@/effect/bridge"
import { Git } from "@/git"
import { JolliAssignmentPlugin } from "@/plugin/jolli-assignment"
import { Session } from "@/session/session"

afterEach(() => JolliAssignmentCache.reset())

const REQUEST: GatewayRequest = { origin: "https://acme.jolli.ai", token: "jwt", identity: "student-a" }
const CREDENTIAL: JolliStore.Row = {
  id: "default",
  subject: null,
  email: null,
  base_url: REQUEST.origin,
  access_token: REQUEST.token,
  refresh_token: null,
  token_expiry: null,
  cache_key: REQUEST.identity,
  time_created: 0,
  time_updated: 0,
}
const TASK_SESSION = {
  id: "ses_a",
  directory: "/home/jordan/lab4",
  time: { created: 1, updated: 2 },
  metadata: {
    jolli: { courseId: "7", assistantId: "13" },
    jolliTask: { sessionID: "ses_a", assignmentId: "40", partId: "42", startHead: "9f0c1aa" },
  },
}

const preview: HandInPreview = {
  assignmentTitle: "Lab 4: Linked lists",
  taskTitle: "Task 2",
  staffLabel: "Prof. Okafor and CS 310 staff",
  messageCount: 38,
  throughSeq: 77,
  includes: { transcript: true, summary: false, reflection: true },
  summary: null,
  reflectionPrompt: "What was the hardest bug?",
  reflection: "the empty list. i kept fixing the loop",
  project: null,
}

const part = {
  id: 42,
  assistantId: 13,
  assistantName: "CS 310 Lab Assistant",
  assistantBlurb: "",
  assistantStatus: "live",
  turnIn: { transcript: true, summary: false, reflection: true },
  reflectionPrompt: null,
  workedIn: "jolli_code",
  attempts: [{ id: 2, conversationId: "ses_a", countedAt: "2026-10-20T10:00:00Z" }],
  submission: { attemptId: 2, submittedAt: "2026-10-22T10:00:00Z" },
  owed: true,
}

/** The assignment as the gateway reads it back: its one task handed in under `ses_a`. */
const assignment = {
  id: 40,
  courseId: 7,
  title: "Lab 4: Linked lists",
  description: "",
  opensAt: null,
  dueAt: null,
  stopAtDue: false,
  status: "published",
  progress: { state: "ready_to_turn_in", partsSubmitted: 1, partsTotal: 1, turnedInAt: null },
  authorName: "Prof. Okafor",
  parts: [part],
}

/** What the gateway answers a turn-in that landed: the assignment as it then stands. */
const turnedIn = <T extends { progress: object }>(value: T) => ({
  ...value,
  progress: { ...value.progress, turnedInAt: "2026-10-23T10:00:00Z" },
})

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

/**
 * A bridge over the four things the tools reach: the session, the credential, git, and the gateway.
 * Git answers "not a repository", so no project is reported; the gateway is a stubbed `fetch`.
 */
function harness(
  answer: (url: string, body: unknown) => Response,
  metadata: Record<string, unknown> = TASK_SESSION.metadata,
  /** The signed-in student's id, as their credential names it. */
  subject?: string,
  /** The sign-in. Who it belongs to is remembered once read, so a case where that isn't known has one of its own. */
  signIn: Partial<GatewayRequest> = {},
) {
  const sent: { url: string; body: unknown }[] = []
  const projectReads: string[] = []
  /** The org each call was scoped to, in the order sent; null for a call with no scope. */
  const orgs: (string | null)[] = []
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    orgs.push(new Headers(input instanceof Request ? input.headers : init?.headers).get("x-org-slug"))
    const url = input instanceof Request ? input.url : String(input)
    const raw = input instanceof Request ? await input.text() : init?.body
    const body =
      typeof raw === "string" && raw
        ? JSON.parse(raw)
        : raw instanceof Uint8Array
          ? JSON.parse(new TextDecoder().decode(raw))
          : undefined
    sent.push({ url, body })
    return answer(url, body)
  }) as typeof globalThis.fetch
  const services = Layer.mergeAll(
    Layer.mock(Session.Service)({
      get: () => Effect.succeed({ ...TASK_SESSION, metadata } as unknown as Session.Info),
    }),
    Layer.mock(JolliSession.Service)({
      current: () => Effect.succeed(subject === undefined ? undefined : { ...CREDENTIAL, subject }),
      request: () => Effect.succeed({ ...REQUEST, ...signIn }),
      refused: (token: string) => Effect.succeed(token),
    }),
    Layer.mock(Git.Service)({
      run: () =>
        Effect.succeed({
          exitCode: 128,
          text: () => "",
          stdout: Buffer.alloc(0),
          stderr: Buffer.alloc(0),
          truncated: false,
        }).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              projectReads.push("project")
            }),
          ),
        ),
    }),
    Layer.succeed(FetchHttpClient.Fetch, fetch),
  )
  const bridge = {
    promise: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.runPromise(effect.pipe(Effect.provide(services)) as Effect.Effect<A, E>),
  } as unknown as EffectBridge.Shape
  return { bridge, sent, orgs, projectReads }
}

function context(ask: ToolContext["ask"], abort = new AbortController().signal): ToolContext {
  return {
    sessionID: "ses_a",
    messageID: "msg_a",
    agent: "build",
    directory: "/home/jordan/lab4",
    worktree: "/home/jordan/lab4",
    abort,
    metadata: () => undefined,
    ask,
  }
}

async function tools(h: ReturnType<typeof harness>) {
  const hooks = await JolliAssignmentPlugin({} as PluginInput, { bridge: h.bridge, settle: 0 })
  return hooks.tool!
}

/** A sign-in of its own, whose profile can't be read: nothing listens there. */
const unread = (identity: string) => ({ identity, origin: "http://127.0.0.1:1" })

/** The gateway for a hand-in: the assignment, the preview, then the hand-in's answer with nothing left owed. */
const answerHandIn = (url: string) =>
  url.endsWith("/student-view")
    ? json(assignment)
    : url.endsWith("/preview")
      ? json(preview)
      : json({ part, owedCount: 0 })

const output = (result: unknown) => (typeof result === "string" ? result : (result as { output: string }).output)

describe("plugin.jolli-assignment: handing a task in", () => {
  test("a cached Submit tool rechecks participation before project collection or permission", async () => {
    const h = harness(() =>
      json({
        ...assignment,
        parts: [{ ...part, turnIn: { transcript: false, summary: false, reflection: false }, submission: null }],
      }),
    )
    const asked: string[] = []
    const result = await (
      await tools(h)
    )[SUBMIT_TASK_PERMISSION].execute(
      {},
      context(async () => {
        asked.push("asked")
      }),
    )
    expect(output(result)).toStartWith("Nothing to turn in.")
    expect(asked).toEqual([])
    expect(h.projectReads).toEqual([])
    expect(h.sent.map((item) => item.url)).toEqual(["https://acme.jolli.ai/api/courses/7/assignments/40/student-view"])
  })

  test("with nothing left at a group's work that waits for every member, asks whether the student is ready", async () => {
    const group = {
      id: 5,
      name: "Team 5",
      members: [
        { id: 1, name: "Ana" },
        { id: 2, name: "Ben" },
      ],
      ready: [
        { id: 1, readyAt: null },
        { id: 2, readyAt: null },
      ],
    }
    const saidFor = async (...reads: [object, (object | undefined)?]) => {
      const left = reads.length > 1 ? [...reads] : [reads[0], reads[0]]
      const h = harness(
        (url) => {
          if (!url.endsWith("/student-view")) return answerHandIn(url)
          const read = left.shift()
          return read ? json(read) : json({}, 503)
        },
        undefined,
        "1",
      )
      return output(
        await (
          await tools(h)
        )[SUBMIT_TASK_PERMISSION].execute(
          {},
          context(async () => {}),
        ),
      )
    }
    expect(await saidFor({ ...assignment, group })).toContain(
      "ask the student whether they're ready to turn the whole assignment in: it is turned in once everyone in their group says so.",
    )
    // Once the others are ready, the student's word is the last: it isn't put as one more to wait for.
    const benReady = {
      ...assignment,
      group: {
        ...group,
        ready: [
          { id: 1, readyAt: null },
          { id: 2, readyAt: "2026-10-22T10:00:00Z" },
        ],
      },
    }
    const last = await saidFor(benReady)
    expect(last).toContain(
      "ask the student whether to turn the whole assignment in now: everyone else in their group is ready, so it is turned in at once.",
    )
    expect(last).not.toContain("once everyone in their group says so")
    // Ben took it back while the student read the approval, or that can't be read: it isn't said to go in at once.
    expect(await saidFor(benReady, { ...assignment, group })).toContain("once everyone in their group says so")
    expect(await saidFor(benReady, undefined)).toContain("once everyone in their group says so")
    expect(await saidFor(assignment)).toContain("ask the student whether to turn the whole assignment in now.")

    // Ana said so already, with work left then: she is told whom it waits for, never asked again.
    const anaReady = {
      ...assignment,
      group: {
        ...group,
        ready: [
          { id: 1, readyAt: "2026-10-22T10:00:00Z" },
          { id: 2, readyAt: null },
        ],
      },
    }
    const said = await saidFor(anaReady)
    expect(said).toContain(
      "the student has already said they're ready, so don't ask them again. Tell them: You're ready. Lab 4: Linked lists is turned in once Ben says ready too. They can take that back on the web until then.",
    )
    expect(said).not.toContain("ask the student")
    // Closed since, it no longer waits for anyone.
    const closed = await saidFor(anaReady, { ...anaReady, status: "closed" })
    expect(closed).toStartWith("Handed in")
    expect(closed).toEndWith(
      "Tell the student: You're marked as ready, but Lab 4: Linked lists isn't turned in, and it isn't taking submissions now. Ask your teacher.",
    )
  })

  test("a hand-in never asks the gateway who the student is only to word its answer", async () => {
    const asked: string[] = []
    using server = Bun.serve({
      port: 0,
      fetch(request) {
        asked.push(new URL(request.url).pathname)
        return json({}, 503)
      },
    })
    const group = {
      id: 5,
      name: "Team 5",
      members: [{ id: 1, name: "Ana" }],
      ready: [{ id: 1, readyAt: null }],
    }
    const h = harness(
      (url) => (url.endsWith("/student-view") ? json({ ...assignment, group }) : answerHandIn(url)),
      undefined,
      undefined,
      { identity: "student-never-read", origin: server.url.origin },
    )
    const result = await (
      await tools(h)
    )[SUBMIT_TASK_PERMISSION].execute(
      {},
      context(async () => {}),
    )
    // Not knowing, it says what holds either way.
    expect(output(result)).toContain("it is turned in once everyone in their group says so")
    expect(asked).toEqual([])
  })

  test("asks the student with the gateway's preview, then hands in up to where the preview ended", async () => {
    const h = harness(answerHandIn)
    const asked: Parameters<ToolContext["ask"]>[0][] = []
    const result = await (
      await tools(h)
    )[SUBMIT_TASK_PERMISSION].execute(
      { reflection: "the empty list. i kept fixing the loop" },
      context(async (request) => {
        asked.push(request)
      }),
    )

    expect(asked).toHaveLength(1)
    expect(asked[0]?.permission).toBe(SUBMIT_TASK_PERMISSION)
    expect(asked[0]?.patterns).toEqual([
      "Lab 4: Linked lists · Task 2 · Prof. Okafor and CS 310 staff",
      "This chat up to now: 38 messages",
      "Reflection: “the empty list. i kept fixing the loop”",
    ])
    expect(asked[0]?.always).toEqual(["course 7 assignment 40 task 42"])
    expect(asked[0]?.metadata.preview).toEqual(preview)

    expect(h.sent.map((item) => item.url)).toEqual([
      "https://acme.jolli.ai/api/courses/7/assignments/40/student-view",
      "https://acme.jolli.ai/api/courses/7/assignments/40/parts/42/jolli-code/preview",
      "https://acme.jolli.ai/api/courses/7/assignments/40/parts/42/jolli-code/hand-in",
    ])
    expect(h.sent[2]?.body).toEqual({
      publicSessionId: "ses_a",
      reflection: "the empty list. i kept fixing the loop",
      throughSeq: 77,
    })
    // The last task in: the agent is told to offer the turn-in.
    expect(output(result)).toContain("ask the student whether to turn the whole assignment in")
  })

  /** The assignment before and after the hand-in, with an optional File upload task beside this one. */
  function optionalHarness(optionalAfter: { submittedAt: string } | null) {
    const optional = { id: 44, kind: "files", name: "Lab report", submission: null, owed: true, optional: true }
    const reads = [
      { ...assignment, parts: [{ ...part, submission: null }, optional] },
      { ...assignment, parts: [part, { ...optional, submission: optionalAfter }] },
    ]
    return harness((url) =>
      url.endsWith("/student-view")
        ? json(reads.shift())
        : url.endsWith("/preview")
          ? json(preview)
          : json({ part, owedCount: 0 }),
    )
  }

  test("names the optional tasks still open once no required task is left, as read after the hand-in", async () => {
    const h = optionalHarness(null)
    const result = await (
      await tools(h)
    )[SUBMIT_TASK_PERMISSION].execute(
      {},
      context(async () => undefined),
    )
    expect(output(result)).toContain("No required tasks are left to hand in")
    expect(output(result)).toContain("Optional, not handed in: Task 2 (Lab report).")
    expect(h.sent.filter((item) => item.url.endsWith("/student-view"))).toHaveLength(2)
  })

  test.each([false, true])(
    "publishes the hand-in before the advisory read settles (interrupted: %s)",
    async (interrupt) => {
      const h = optionalHarness(null)
      const reading = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const interrupted = new Error("bridge interrupted during advisory read")
      const tool = await tools({
        ...h,
        bridge: {
          ...h.bridge,
          promise: async (effect) => {
            if (h.sent.at(-1)?.url.endsWith("/hand-in")) {
              reading.resolve()
              await release.promise
              if (interrupt) throw interrupted
            }
            return h.bridge.promise(effect)
          },
        },
      })
      JolliAssignmentCache.putList(REQUEST.identity, [], Date.now())
      const pending = tool[SUBMIT_TASK_PERMISSION].execute(
        {},
        context(async () => undefined),
      ).then(
        (value) => ({ value, error: undefined }),
        (error: unknown) => ({ value: undefined, error }),
      )
      await reading.promise
      const kept = JolliAssignmentCache.assignment(REQUEST.identity, "7", "40", Date.now())
      const list = JolliAssignmentCache.list(REQUEST.identity, Date.now())
      release.resolve()
      const result = await pending
      expect(kept?.parts.find((item) => item.id === 42)?.submission).toEqual(part.submission)
      expect(list).toBeUndefined()
      if (interrupt) expect(result.error).toBe(interrupted)
      if (!interrupt) expect(output(result.value)).toContain("Handed in")
      expect(JolliAssignmentCache.assignment(REQUEST.identity, "7", "40", Date.now())?.parts[0]?.submission).toEqual(
        part.submission,
      )
    },
  )

  test("says nothing of optional tasks, and reads nothing more, while a required task is left", async () => {
    const optional = { id: 44, kind: "files", name: "Lab report", submission: null, owed: true, optional: true }
    const h = harness((url) =>
      url.endsWith("/student-view")
        ? json({ ...assignment, parts: [{ ...part, submission: null }, optional] })
        : url.endsWith("/preview")
          ? json(preview)
          : json({ part, owedCount: 1 }),
    )
    const result = await (
      await tools(h)
    )[SUBMIT_TASK_PERMISSION].execute(
      {},
      context(async () => undefined),
    )
    expect(output(result)).toContain("1 required task is still to hand in")
    expect(output(result)).not.toContain("Optional")
    expect(h.sent.filter((item) => item.url.endsWith("/student-view"))).toHaveLength(1)
  })

  test.each([false, true])(
    "returns the confirmed hand-in when stopped around the advisory read (before: %s)",
    async (before) => {
      const h = optionalHarness(null)
      const reading = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const controller = new AbortController()
      const tool = await tools({
        ...h,
        bridge: {
          ...h.bridge,
          promise: async (effect) => {
            if (h.sent.at(-1)?.url.endsWith("/hand-in")) {
              reading.resolve()
              await release.promise
            }
            const result = await h.bridge.promise(effect)
            if (before && h.sent.at(-1)?.url.endsWith("/hand-in")) controller.abort()
            return result
          },
        },
      })
      const pending = tool[SUBMIT_TASK_PERMISSION].execute(
        {},
        context(async () => undefined, controller.signal),
      )
      if (!before) {
        await reading.promise
        controller.abort()
      }
      // The advisory read remains pending; stopping must deliver the confirmed write without it.
      const first = await Promise.race([pending, Bun.sleep(250).then(() => "still waiting for the read")])
      release.resolve()
      await pending
      expect(output(first)).toStartWith("Handed in")
      expect(output(first)).not.toContain("Optional, not handed in")
      expect(JolliAssignmentCache.assignment(REQUEST.identity, "7", "40", Date.now())?.parts[0]?.submission).toEqual(
        part.submission,
      )
    },
  )

  test("never names the optional task just handed in, though the read after lags it", async () => {
    const optional = { id: 44, kind: "files", name: "Lab report", submission: null, owed: true, optional: true }
    const lagging = { ...assignment, parts: [{ ...part, submission: null, optional: true }, optional] }
    const h = harness((url) =>
      url.endsWith("/student-view")
        ? json(lagging)
        : url.endsWith("/preview")
          ? json(preview)
          : json({ part: { ...part, optional: true }, owedCount: 0 }),
    )
    JolliAssignmentCache.putList(REQUEST.identity, [], Date.now())
    const result = await (
      await tools(h)
    )[SUBMIT_TASK_PERMISSION].execute(
      {},
      context(async () => undefined),
    )
    expect(output(result)).toContain("Optional, not handed in: Task 2 (Lab report).")
    // The lagging read is kept, but with the hand-in's own answer for this task, and the list is read again.
    const kept = JolliAssignmentCache.assignment(REQUEST.identity, "7", "40", Date.now())
    expect(kept?.parts.find((item) => item.id === 42)?.submission).toEqual(part.submission)
    expect(JolliAssignmentCache.list(REQUEST.identity, Date.now())).toBeUndefined()
  })

  test("leaves out an optional task handed in elsewhere while the student was approving", async () => {
    const h = optionalHarness({ submittedAt: "2026-10-22T10:30:00Z" })
    const result = await (
      await tools(h)
    )[SUBMIT_TASK_PERMISSION].execute(
      {},
      context(async () => undefined),
    )
    expect(output(result)).not.toContain("Optional, not handed in")
  })

  test("an org-scoped task is previewed and handed in in its org, by the numeric ids", async () => {
    const h = harness(answerHandIn, {
      ...TASK_SESSION.metadata,
      jolli: { courseId: "acme:main:7", assistantId: "acme:main:13" },
    })
    await (
      await tools(h)
    )[SUBMIT_TASK_PERMISSION].execute(
      {},
      context(async () => undefined),
    )
    expect(h.sent.map((item) => item.url)).toEqual([
      "https://acme.jolli.ai/api/courses/7/assignments/40/student-view",
      "https://acme.jolli.ai/api/courses/7/assignments/40/parts/42/jolli-code/preview",
      "https://acme.jolli.ai/api/courses/7/assignments/40/parts/42/jolli-code/hand-in",
    ])
    expect(h.sent[2]?.body).toMatchObject({ publicSessionId: "ses_a" })
    expect(h.orgs).toEqual(["main", "main", "main"])
  })

  test("a bare task sends no scope", async () => {
    const h = harness(answerHandIn)
    await (
      await tools(h)
    )[SUBMIT_TASK_PERMISSION].execute(
      {},
      context(async () => undefined),
    )
    expect(h.orgs).toEqual([null, null, null])
  })

  /** ⚠ A NO FROM THE STUDENT IS AN ANSWER: nothing goes in, and the agent keeps talking. */
  test("hands nothing in when the student declines, and passes on what they said", async () => {
    for (const [error, said] of [
      [new PermissionV1.RejectedError(), undefined],
      [new PermissionV1.DeniedError({ ruleset: [] }), undefined],
      [new PermissionV1.CorrectedError({ feedback: "wait, one more test" }), "wait, one more test"],
    ] as const) {
      const h = harness(() => json(preview))
      const result = await (
        await tools(h)
      )[SUBMIT_TASK_PERMISSION].execute(
        {},
        context(async () => {
          throw error
        }),
      )
      expect(output(result)).toStartWith("The student declined. Nothing was handed in.")
      if (said) expect(output(result)).toContain(said)
      expect(h.sent).toHaveLength(2)
    }
  })

  /** ⚠ A RUN OR AN EDITOR THAT CANNOT ASK THE STUDENT SAYS WHERE TO HAND IN; THE AGENT PASSES IT ON. */
  test("a surface that cannot ask says where to hand in instead", async () => {
    const h = harness(() => json(preview))
    const result = await (
      await tools(h)
    )[SUBMIT_TASK_PERMISSION].execute(
      {},
      context(async () => {
        throw new PermissionV1.CorrectedError({ feedback: HAND_IN_ELSEWHERE })
      }),
    )
    expect(output(result)).toBe(`Nothing was handed in. ${HAND_IN_ELSEWHERE}`)
  })

  test("the session being stopped is not a decline", async () => {
    const h = harness(() => json(preview))
    const stopped = new Error("aborted")
    const run = (await tools(h))[SUBMIT_TASK_PERMISSION].execute(
      {},
      context(async () => {
        throw stopped
      }),
    )
    expect(
      await run.then(
        () => undefined,
        (error: unknown) => error,
      ),
    ).toBe(stopped)
  })

  /** ⚠ THE PREVIEW CAN TAKE A MINUTE AND A HALF; A TURN STOPPED MEANWHILE ASKS NOBODY. */
  test("a turn stopped during the preview asks nothing and hands nothing in", async () => {
    const stop = new AbortController()
    const h = harness(() => {
      stop.abort()
      return json(preview)
    })
    let asked = false
    const result = await (
      await tools(h)
    )[SUBMIT_TASK_PERMISSION].execute(
      {},
      context(async () => {
        asked = true
      }, stop.signal),
    )
    expect(output(result)).toBe("The student stopped this turn. Nothing was handed in.")
    expect(asked).toBe(false)
    expect(h.sent).toHaveLength(1)
  })

  /**
   * ⚠ ONLY A REFUSAL PROVES NOTHING WENT IN. A 5xx, a timeout or an unreadable answer may come after
   * the gateway kept the hand-in, so the tool reads the assignment again and answers from that.
   */
  describe("a hand-in the gateway did not confirm", () => {
    const notHandedIn = { ...part, submission: null, attempts: [] }
    const unsure = (reread: () => Response) =>
      harness((url) => {
        if (url.endsWith("/preview")) return json(preview)
        if (url.endsWith("/hand-in")) return json({}, 504)
        return reread()
      })
    const submit = async (h: ReturnType<typeof harness>) =>
      output(
        await (
          await tools(h)
        )[SUBMIT_TASK_PERMISSION].execute(
          {},
          context(async () => undefined),
        ),
      )

    test("is reported handed in when the assignment read again says it went in", async () => {
      const h = unsure(() => json(assignment))
      expect(await submit(h)).toStartWith("Handed in Lab 4: Linked lists · Task 2.")
      expect(h.sent.at(-1)?.url).toEndWith("/assignments/40/student-view")
    })

    test("is reported handed in when the teacher switched the task to participation meanwhile", async () => {
      const switched = {
        ...assignment,
        parts: [{ ...part, turnIn: { transcript: false, summary: false, reflection: false } }],
      }
      const reads = { count: 0 }
      const h = unsure(() => json(reads.count++ === 0 ? assignment : switched))
      expect(await submit(h)).toStartWith("Handed in Lab 4: Linked lists · Task 2.")
      expect(reads.count).toBe(2)
    })

    test("is reported not handed in when the assignment read again says so", async () => {
      const h = unsure(() =>
        json({ ...assignment, parts: [notHandedIn], progress: { ...assignment.progress, partsSubmitted: 0 } }),
      )
      expect(await submit(h)).toBe("Jolli couldn't be reached, so nothing was handed in. Try again in a minute.")
    })

    // At group work, a hand-in with no answer may have lost to a classmate's: no failure to reach Jolli, and no retry.
    test("is reported handed in by a classmate when the assignment read again names their session", async () => {
      const byBen = {
        ...part,
        attempts: [],
        submission: { attemptId: 9, submittedAt: "2026-10-22T10:00:00Z", othersSession: true, submittedByName: "Ben" },
      }
      const h = unsure(() => json({ ...assignment, parts: [byBen] }))
      const said = await submit(h)
      expect(said).toStartWith(
        "The task was already handed in for the group by Ben, from their own session, so this session was not handed in",
      )
      // Shared into the task chat, this session went in with that hand-in: nothing says it did not.
      expect(said).not.toContain("nothing from this session")
      expect(said).toContain("Don't call this tool again.")
    })

    test("names a classmate it cannot name as another member of the group", async () => {
      const byNobody = {
        ...part,
        attempts: [],
        submission: { attemptId: 9, submittedAt: "2026-10-22T10:00:00Z", othersSession: true, submittedByName: null },
      }
      const h = unsure(() => json({ ...assignment, parts: [byNobody] }))
      expect(await submit(h)).toStartWith(
        "The task was already handed in for the group by another member of the group,",
      )
    })

    test("tells the student to look first when the assignment cannot be read either", async () => {
      JolliAssignmentCache.keep(REQUEST.identity, "7", assignment as never, Date.now())
      const h = unsure(() => json({}, 503))
      const said = await submit(h)
      expect(said).toContain("Don't call this tool again yet")
      expect(said).not.toContain("Nothing was handed in")
      expect(JolliAssignmentCache.assignment(REQUEST.identity, "7", "40", Date.now())).toBeUndefined()
    })

    test("a refusal is taken at its word, without reading again", async () => {
      const h = harness((url) => (url.endsWith("/preview") ? json(preview) : json({}, 409)))
      expect(await submit(h)).toBe("Jolli refused the hand-in. Nothing was handed in.")
      expect(h.sent).toHaveLength(3)
    })
  })

  test("a refused preview is passed on in the gateway's words, and nothing is asked", async () => {
    const sentence = "Your reflection has to be in your own words. Type it in the chat, then ask me again."
    const h = harness(() => json({ code: "reflection_not_students", error: sentence }, 400))
    let asked = false
    const result = await (
      await tools(h)
    )[SUBMIT_TASK_PERMISSION].execute(
      { reflection: "my own summary" },
      context(async () => {
        asked = true
      }),
    )
    expect(output(result)).toBe(sentence)
    expect(asked).toBe(false)
  })

  test("a session no task started hands nothing in and asks nobody", async () => {
    const h = harness(() => json(preview), { jolli: { courseId: "7", assistantId: "13" } })
    const result = await (
      await tools(h)
    )[SUBMIT_TASK_PERMISSION].execute(
      {},
      context(async () => undefined),
    )
    expect(output(result)).toContain("wasn't started from an assignment task")
    expect(h.sent).toEqual([])
  })
})

describe("plugin.jolli-assignment: turning the assignment in", () => {
  test("asks with the assignment and its tasks, then turns it in", async () => {
    const h = harness((url) => json(url.endsWith("/turn-in") ? turnedIn(assignment) : assignment))
    const asked: Parameters<ToolContext["ask"]>[0][] = []
    const result = await (
      await tools(h)
    )[TURN_IN_PERMISSION].execute(
      {},
      context(async (request) => {
        asked.push(request)
      }),
    )
    expect(asked[0]?.permission).toBe(TURN_IN_PERMISSION)
    expect(asked[0]?.patterns[0]).toBe("Lab 4: Linked lists · Prof. Okafor")
    expect(asked[0]?.always).toEqual(["course 7 assignment 40"])
    expect(h.sent.map((item) => item.url)).toEqual([
      "https://acme.jolli.ai/api/courses/7/assignments/40/student-view",
      "https://acme.jolli.ai/api/courses/7/assignments/40/turn-in",
    ])
    expect(output(result)).toBe("Turned in Lab 4: Linked lists.")
  })

  test("turns nothing in when the student declines", async () => {
    const h = harness(() => json(assignment))
    const result = await (
      await tools(h)
    )[TURN_IN_PERMISSION].execute(
      {},
      context(async () => {
        throw new PermissionV1.RejectedError()
      }),
    )
    expect(output(result)).toStartWith("The student declined. Nothing was turned in.")
    expect(h.sent).toHaveLength(1)
  })
  test("a turn-in the gateway did not confirm is settled by reading the assignment again", async () => {
    let reads = 0
    const h = harness((url) => {
      if (url.endsWith("/turn-in")) return json({}, 504)
      reads += 1
      return json(reads === 1 ? assignment : turnedIn(assignment))
    })
    const result = await (
      await tools(h)
    )[TURN_IN_PERMISSION].execute(
      {},
      context(async () => undefined),
    )
    expect(output(result)).toBe("Turned in Lab 4: Linked lists.")
  })

  test("a failure says nothing was turned in, not handed in", async () => {
    for (const [answer, said] of [
      [() => json({}, 503), "Jolli couldn't be reached, so nothing was turned in. Try again in a minute."],
      [
        (url: string) => (url.endsWith("/turn-in") ? json({}, 400) : json(assignment)),
        "Jolli refused the turn-in. Nothing was turned in.",
      ],
    ] as const) {
      const h = harness(answer)
      const result = await (
        await tools(h)
      )[TURN_IN_PERMISSION].execute(
        {},
        context(async () => undefined),
      )
      expect(output(result)).toBe(said)
    }
  })
})

describe("plugin.jolli-assignment: a task that takes several chats", () => {
  const TOKEN = "a".repeat(43)
  const chat = {
    attemptId: 2,
    throughSeq: 77,
    handedInAt: "2026-10-21T16:10:00Z",
    title: "Fix insert",
    messageCount: 38,
    newerMessages: 0,
  }
  const other = { ...chat, attemptId: 3, throughSeq: 8, title: "Plan", messageCount: 4 }
  const heading = {
    previewToken: TOKEN,
    assignmentTitle: "Lab 4: Linked lists",
    taskTitle: "Task 1",
    dueAt: null,
    staffLabel: "Prof. Okafor and CS 310 staff",
  }
  const chatPreview: HandInChatPreview = {
    ...heading,
    messageCount: 38,
    throughSeq: 77,
    project: null,
    replaces: null,
    alreadyHandedIn: [other],
  }
  const submitPreview: SubmitChatsPreview = {
    ...heading,
    includes: { transcript: true, summary: true, reflection: false },
    chats: [other, chat],
    reflectionPrompt: null,
    reflection: null,
  }
  const open = {
    ...part,
    chatsHandedIn: "several",
    turnIn: { transcript: true, summary: true, reflection: false },
    attempts: [...part.attempts, { id: 3, conversationId: "ses_b", countedAt: "2026-10-21T10:00:00Z" }],
    handedInChats: [other],
    submission: null,
  }
  const withChat = { ...open, handedInChats: [other, chat] }
  const submitted = {
    ...withChat,
    submission: { attemptId: null, submittedAt: "2026-10-22T10:00:00Z", chats: [other, chat] },
  }
  const holding = (task: object, partsSubmitted = 0) => ({
    ...assignment,
    progress: { ...assignment.progress, partsSubmitted },
    parts: [task],
  })

  /** The gateway: what each read of the assignment answers in turn, and how each write does. */
  function gateway(reads: object[], write: () => Response) {
    const left = [...reads]
    return harness((url) => {
      if (url.endsWith("/student-view")) return json(left.length > 1 ? left.shift() : left[0])
      if (url.endsWith("/chats/preview")) return json(chatPreview)
      if (url.endsWith("/submit/preview")) return json(submitPreview)
      return write()
    })
  }

  async function run(h: ReturnType<typeof harness>, permission: string, args: { reflection?: string } = {}) {
    const asked: Parameters<ToolContext["ask"]>[0][] = []
    const result = await (
      await tools(h)
    )[permission].execute(
      args,
      context(async (request) => {
        asked.push(request)
      }),
    )
    return { asked, said: output(result), paths: h.sent.map((item) => item.url.split("/assignments/40")[1]) }
  }

  test("hands in this chat up to where its preview ended, and says the task is not submitted", async () => {
    const h = gateway([holding(open)], () => json({ part: withChat, owedCount: 1 }))
    JolliAssignmentCache.putList(REQUEST.identity, [], Date.now())

    const { asked, said, paths } = await run(h, HAND_IN_CHAT_PERMISSION)

    expect(asked).toHaveLength(1)
    expect(asked[0]?.permission).toBe(HAND_IN_CHAT_PERMISSION)
    expect(asked[0]?.patterns).toEqual([
      "Lab 4: Linked lists · Task 1 · Prof. Okafor and CS 310 staff",
      "This chat up to now: 38 messages",
      "Your teacher can read it up to here.",
      "Already handed in: 1 chat",
      "This doesn't submit the task: submit it when you're done.",
    ])
    expect(paths).toEqual(["/student-view", "/parts/42/jolli-code/chats/preview", "/parts/42/jolli-code/chats"])
    expect(h.sent.at(-1)?.body).toEqual({ publicSessionId: "ses_a", throughSeq: 77, previewToken: TOKEN })
    expect(said).toContain("up to here: the teacher can read it up to this point. The task is not submitted.")
    expect(said).toContain("Chats handed in at this task: 2.")
    // The next read of the assignment, and of the list, shows the chat handed in.
    expect(JolliAssignmentCache.list(REQUEST.identity, Date.now())).toBeUndefined()
    expect(JolliAssignmentCache.assignment(REQUEST.identity, "7", "40", Date.now())?.parts[0]).toMatchObject({
      handedInChats: [{ attemptId: 3 }, { attemptId: 2 }],
    })
  })

  test("asks nothing at a task that takes one chat, or one already submitted", async () => {
    const single = await run(
      gateway([holding({ ...part, submission: null })], () => json({}, 500)),
      HAND_IN_CHAT_PERMISSION,
    )
    expect(single.said).toStartWith("Nothing was handed in. This task takes one chat")
    const done = await run(
      gateway([holding(submitted, 1)], () => json({}, 500)),
      HAND_IN_CHAT_PERMISSION,
    )
    expect(done.said).toStartWith("Nothing was handed in. This task is already submitted")
    expect([...single.asked, ...done.asked]).toEqual([])
    expect([...single.paths, ...done.paths]).toEqual(["/student-view", "/student-view"])
  })

  test("a declined chat stays the student's, and nothing is sent", async () => {
    const h = gateway([holding(open)], () => json({}, 500))
    const result = await (
      await tools(h)
    )[HAND_IN_CHAT_PERMISSION].execute(
      {},
      context(async () => {
        throw new PermissionV1.RejectedError()
      }),
    )
    expect(output(result)).toStartWith("The student declined. Nothing was handed in.")
    expect(h.sent.some((item) => item.url.endsWith("/chats"))).toBe(false)
  })

  test("a chat whose hand-in had no answer is settled by reading the task again", async () => {
    const landed = await run(
      gateway([holding(open), holding(withChat)], () => json({}, 504)),
      HAND_IN_CHAT_PERMISSION,
    )
    expect(landed.said).toContain("Chats handed in at this task: 2.")

    // The copy that stands ends earlier than the preview: this hand-in is not the one that landed.
    const earlier = { ...open, handedInChats: [other, { ...chat, throughSeq: 40 }] }
    const lost = await run(
      gateway([holding(open), holding(earlier)], () => json({}, 504)),
      HAND_IN_CHAT_PERMISSION,
    )
    expect(lost.said).toBe("Jolli couldn't be reached, so nothing was handed in. Try again in a minute.")
  })

  test("a write the gateway finishes only after a first look is found by the second", async () => {
    const settle = (before: object, after: object, permission: string) =>
      run(
        gateway([before, before, after], () => json({}, 504)),
        permission,
      )

    const chatIn = await settle(holding(open), holding(withChat), HAND_IN_CHAT_PERMISSION)
    expect(chatIn.said).toContain("Chats handed in at this task: 2.")
    // Before the write, then the two looks after it.
    expect(chatIn.paths.filter((path) => path === "/student-view")).toHaveLength(3)
    expect((await settle(holding(withChat), holding(submitted, 1), SUBMIT_TASK_PERMISSION)).said).toStartWith(
      "Submitted Lab 4: Linked lists · Task 1 with 2 chats.",
    )
    const done = turnedIn(holding(submitted, 1))
    expect((await settle(holding(withChat), done, TURN_IN_PERMISSION)).said).toBe("Turned in Lab 4: Linked lists.")
  })

  test("a hand-in with no answer never counts the copy it was to replace as itself", async () => {
    // The student undid the end of the chat, so it now ends before the copy they handed in earlier.
    const undone = { ...chat, throughSeq: 120 }
    const settle = async (stands: object, write: () => Response, submission: object | null = null) => {
      const reads = [holding(open), holding({ ...open, handedInChats: [other, stands], submission })]
      return (
        await run(
          harness((url) => {
            if (url.endsWith("/student-view")) return json(reads.length > 1 ? reads.shift() : reads[0])
            if (url.endsWith("/chats/preview")) return json({ ...chatPreview, replaces: undone })
            return write()
          }),
          HAND_IN_CHAT_PERMISSION,
        )
      ).said
    }
    const answered = () => json({ part: { ...open, handedInChats: [other, chat] }, owedCount: 1 })

    expect(await settle(undone, () => json({}, 504))).toBe(
      "Jolli couldn't be reached, so nothing was handed in. Try again in a minute.",
    )
    // Submitted meanwhile with that copy, the task takes no more.
    const submission = { ...submitted.submission, chats: [other, undone], submittedByName: "Ben" }
    expect(await settle(undone, () => json({}, 504), submission)).toStartWith(
      "Nothing was handed in. The task was submitted by Ben before this chat's hand-in",
    )
    // This hand-in, or one made since past both, is in.
    expect(await settle(chat, () => json({}, 504))).toContain("Chats handed in at this task: 2.")
    expect(await settle({ ...chat, throughSeq: 130 }, () => json({}, 504))).toContain(
      "Chats handed in at this task: 2.",
    )
    expect(await settle(undone, answered)).toContain("Chats handed in at this task: 2.")
  })

  test("hands in nothing at a participation task, and leaves a task no longer there to the gateway", async () => {
    const turnIn = { transcript: false, summary: false, reflection: false }
    const counted = await run(
      gateway([holding({ ...open, turnIn, handedInChats: [] })], () => json({}, 500)),
      HAND_IN_CHAT_PERMISSION,
    )
    expect(counted.said).toStartWith(
      "Nothing to turn in. This task counts as submitted when you send your first message",
    )
    expect(counted.said).not.toContain("jolli_submit_task")

    const removed = harness((url) =>
      url.endsWith("/student-view")
        ? json(holding({ ...open, id: 99 }))
        : json({ code: "part_removed", error: "This task was removed from the assignment." }, 404),
    )
    const gone = await run(removed, HAND_IN_CHAT_PERMISSION)
    expect(gone.paths).toEqual(["/student-view", "/parts/42/jolli-code/chats/preview"])
    expect(gone.said).toBe("This task was removed from the assignment.")
    expect([...counted.asked, ...gone.asked]).toEqual([])
  })

  test("never says the teacher can read a chat at a task that doesn't ask for it", async () => {
    const turnIn = { transcript: false, summary: true, reflection: false }
    const { asked, said } = await run(
      gateway([holding({ ...open, turnIn })], () => json({ part: { ...withChat, turnIn }, owedCount: 1 })),
      HAND_IN_CHAT_PERMISSION,
    )
    expect(asked[0]?.patterns[2]).toStartWith("This task doesn't ask for the chat itself")
    expect(asked[0]?.patterns.join()).not.toContain("can read")
    expect(said).toContain("up to here. The task is not submitted.")
    expect(said).not.toContain("can read")
  })

  test("a group's chat is asked for as the group's", async () => {
    const h = harness((url) => {
      if (url.endsWith("/student-view")) return json(holding(open))
      if (url.endsWith("/chats/preview"))
        return json({
          ...chatPreview,
          group: {
            id: 5,
            name: "Team 5",
            members: [
              { id: 1, name: "Ana" },
              { id: 2, name: "Ben" },
            ],
          },
          alreadyHandedIn: [other, { ...other, attemptId: 9, othersSession: true, ownerId: 2, ownerName: "Ben" }],
        })
      return json({ part: withChat, owedCount: 1 })
    })
    expect((await run(h, HAND_IN_CHAT_PERMISSION)).asked[0]?.patterns.slice(3)).toEqual([
      "Already handed in: 2 chats, 1 of them by others in your group",
      "For your group: Team 5 (Ana, Ben)",
      "This doesn't submit the task: any of you can submit it, with this chat in it.",
    ])
  })

  test("a chat's hand-in with no answer says the task was submitted meanwhile, without the chat or with it", async () => {
    const settle = async (chats: object[], submittedByName?: string) => {
      const submission = { ...submitted.submission, chats, submittedByName }
      return (
        await run(
          gateway([holding(open), holding({ ...submitted, submission }, 1)], () => json({}, 504)),
          HAND_IN_CHAT_PERMISSION,
        )
      ).said
    }

    const without = await settle([other], "Ben")
    expect(without).toStartWith("Nothing was handed in. The task was submitted by Ben before this chat's hand-in")
    expect(without).toContain("Don't call this tool again.")
    // The next look at the assignment shows the submit.
    expect(JolliAssignmentCache.assignment(REQUEST.identity, "7", "40", Date.now())?.parts[0]).toMatchObject({
      submission: { submittedByName: "Ben" },
    })
    // An earlier copy of this chat went in: what the student just approved did not.
    expect(await settle([other, { ...chat, throughSeq: 40 }])).toStartWith(
      "Nothing was handed in. The task was submitted before this chat's hand-in",
    )

    const included = await settle([other, chat])
    expect(included).toContain(
      "The task has been submitted since, with this chat in it. Chats it was submitted with: 2.",
    )
    expect(included).not.toContain("not submitted")
  })

  test("a later copy of the chat that stands counts as handed in", async () => {
    const later = { ...open, handedInChats: [other, { ...chat, throughSeq: 90 }] }
    const { said } = await run(
      gateway([holding(open)], () => json({ part: later, owedCount: 1 })),
      HAND_IN_CHAT_PERMISSION,
    )
    expect(said).toContain("This chat is handed in for Lab 4: Linked lists · Task 1, up to here")
    expect(said).toContain("Chats handed in at this task: 2.")
  })

  test("an answered hand-in that doesn't show the chat is left for the student to check", async () => {
    const { said } = await run(
      gateway([holding(open)], () => json({ part: open, owedCount: 1 })),
      HAND_IN_CHAT_PERMISSION,
    )
    expect(said).toContain("Don't call this tool again yet")
  })

  /** Two tasks: this session's, which is submitted here, and another beside it. */
  async function submitBeside(beside: object, owedCount: number, group?: object) {
    const both = (task: object) => ({ ...holding(task), parts: [task, beside], ...(group && { group }) })
    const reads = [both(withChat), both(submitted)]
    return run(
      harness((url) => {
        if (url.endsWith("/student-view")) return json(reads.length > 1 ? reads.shift() : reads[0])
        if (url.endsWith("/submit/preview")) return json(submitPreview)
        return json({ part: submitted, owedCount })
      }),
      SUBMIT_TASK_PERMISSION,
    )
  }
  const second = {
    ...open,
    id: 43,
    assistantName: "Report Coach",
    attempts: [{ id: 6, conversationId: "ses_r", countedAt: "2026-10-21T10:00:00Z" }],
    handedInChats: [{ ...other, attemptId: 6 }],
  }

  test("a required task that holds chats is not still to hand in: the turn-in submits it", async () => {
    const { said } = await submitBeside(second, 1)
    expect(said).toContain("No required tasks are left to hand in for Lab 4: Linked lists")
    expect(said).toContain(
      "Turning the assignment in also submits, with the chats handed in there: Task 2 (Report Coach).",
    )

    // With another task still open besides, only that one is left.
    expect((await submitBeside(second, 2)).said).toContain("1 required task is still to hand in")
    // One with no chat handed in is the student's to do.
    const empty = await submitBeside({ ...second, handedInChats: [] }, 1)
    expect(empty.said).toContain("1 required task is still to hand in")
    expect(empty.said).not.toContain("Turning the assignment in")
  })

  test("a required task that holds chats and asks for a reflection is still the student's to submit", async () => {
    const turnIn = { transcript: true, summary: false, reflection: true }
    const { said } = await submitBeside({ ...second, turnIn }, 1)
    expect(said).toContain("1 required task is still to hand in")
    expect(said).toContain("To submit from its own chat, since it asks for a reflection: Task 2 (Report Coach).")
    expect(said).not.toContain("Turning the assignment in")
  })

  test("an optional task that holds chats is not submitted, never not handed in", async () => {
    const { said } = await submitBeside({ ...second, optional: true }, 0)
    expect(said).toContain("Optional, not submitted: Task 2 (Report Coach).")
    expect(said).not.toContain("Optional, not handed in")
  })

  test("where a group waits for every member, says what goes in once they are ready, not with the student's word", async () => {
    const group = {
      id: 5,
      name: "Team 5",
      members: [
        { id: 1, name: "Ana" },
        { id: 2, name: "Ben" },
      ],
      ready: [
        { id: 1, readyAt: null },
        { id: 2, readyAt: null },
      ],
    }
    const required = await submitBeside(second, 1, group)
    expect(required.said).toContain("ask the student whether they're ready to turn the whole assignment in")
    expect(required.said).toContain(
      "Once everyone in their group is ready, turning it in also submits, with the chats handed in there: Task 2 (Report Coach).",
    )
    expect(required.said).not.toContain("Turning the assignment in")

    const optional = await submitBeside({ ...second, optional: true }, 0, group)
    expect(optional.said).toContain("Any still open when it is turned in is left out.")
    expect(optional.said).not.toContain("Turning in now")
  })

  test("submitting the task sends every chat handed in, and no transcript of this one", async () => {
    const h = gateway([holding(withChat)], () => json({ part: submitted, owedCount: 0 }))

    const { asked, said, paths } = await run(h, SUBMIT_TASK_PERMISSION)

    expect(asked[0]?.permission).toBe(SUBMIT_TASK_PERMISSION)
    expect(asked[0]?.patterns[1]).toBe("2 chats go in, each as it was handed in:")
    expect(asked[0]?.metadata.chats).toEqual(submitPreview)
    expect(paths).toEqual(["/student-view", "/parts/42/jolli-code/submit/preview", "/parts/42/jolli-code/submit"])
    expect(h.sent.at(-1)?.body).toEqual({ publicSessionId: "ses_a", previewToken: TOKEN })
    expect(h.projectReads).toEqual([])
    expect(said).toStartWith("Submitted Lab 4: Linked lists · Task 1 with 2 chats. No required tasks are left")
  })

  test("submits nothing with no chat handed in, or once the task is submitted", async () => {
    const none = await run(
      gateway([holding({ ...open, handedInChats: [] })], () => json({}, 500)),
      SUBMIT_TASK_PERMISSION,
    )
    expect(none.said).toStartWith("Nothing was submitted. No chat is handed in at this task yet")
    const done = await run(
      gateway([holding(submitted, 1)], () => json({}, 500)),
      SUBMIT_TASK_PERMISSION,
    )
    expect(done.said).toStartWith("Nothing was submitted. This task is already submitted")
    expect([...none.asked, ...done.asked]).toEqual([])
  })

  test("a submit with no answer is confirmed, found not made, or left for the student to check", async () => {
    const landed = await run(
      gateway([holding(withChat), holding(submitted, 1)], () => json({}, 504)),
      SUBMIT_TASK_PERMISSION,
    )
    expect(landed.said).toStartWith("Submitted Lab 4: Linked lists · Task 1 with 2 chats.")
    const lost = await run(
      gateway([holding(withChat)], () => json({}, 504)),
      SUBMIT_TASK_PERMISSION,
    )
    expect(lost.said).toBe("Jolli couldn't be reached, so nothing was submitted. Try again in a minute.")

    let reads = 0
    const unread = harness((url) => {
      if (url.endsWith("/submit/preview")) return json(submitPreview)
      if (!url.endsWith("/student-view")) return json({}, 504)
      reads += 1
      return reads === 1 ? json(holding(withChat)) : json({}, 503)
    })
    expect((await run(unread, SUBMIT_TASK_PERMISSION)).said).toContain("Don't call this tool again yet")
    expect(JolliAssignmentCache.assignment(REQUEST.identity, "7", "40", Date.now())).toBeUndefined()
  })

  test("submitting or turning in from a chat that isn't handed in says it is left out", async () => {
    // Only the other chat is handed in: `ses_a`, where the student asks from, is not.
    const submit = harness((url) => {
      if (url.endsWith("/student-view")) return json(holding(open))
      if (url.endsWith("/submit/preview")) return json({ ...submitPreview, chats: [other] })
      return json({ part: submitted, owedCount: 0 })
    })
    expect((await run(submit, SUBMIT_TASK_PERMISSION)).asked[0]?.patterns).toContain(CHAT_LEFT_OUT)
    const turnIn = await run(
      gateway([holding(open)], () => json(holding(submitted, 1))),
      TURN_IN_PERMISSION,
    )
    expect(turnIn.asked[0]?.patterns.at(-1)).toBe(CHAT_LEFT_OUT)
    // Said once: it is not also counted among the others.
    expect(turnIn.asked[0]?.patterns.slice(0, -1).join()).not.toContain("left out")

    const included = await run(
      gateway([holding(withChat)], () => json({ part: submitted, owedCount: 0 })),
      SUBMIT_TASK_PERMISSION,
    )
    expect(included.asked[0]?.patterns).not.toContain(CHAT_LEFT_OUT)
    expect(included.asked[0]?.patterns.join()).not.toContain("left out")
  })

  test("submitting or turning in names the student's other chats that aren't handed in", async () => {
    // `ses_a`, where the student asks from, is handed in; the other chat is not.
    const only = { ...open, handedInChats: [chat] }
    const submit = harness((url) => {
      if (url.endsWith("/student-view")) return json(holding(only))
      if (url.endsWith("/submit/preview")) return json({ ...submitPreview, chats: [chat] })
      return json({ part: submitted, owedCount: 0 })
    })
    const asked = (await run(submit, SUBMIT_TASK_PERMISSION)).asked[0]?.patterns
    expect(asked).toContain("1 other chat of yours isn't handed in, so it's left out.")
    expect(asked).not.toContain(CHAT_LEFT_OUT)

    const turnIn = await run(
      gateway([holding(only)], () => json(holding(submitted, 1))),
      TURN_IN_PERMISSION,
    )
    expect(turnIn.asked[0]?.patterns[1]).toEndWith(" · 1 other chat of yours isn't handed in and is left out")
    expect(turnIn.asked[0]?.patterns).not.toContain(CHAT_LEFT_OUT)
  })

  test("a chat shared with the group is asked for as going in, never as left out", async () => {
    const shared = { ...open, groupChatId: "gch_a", myCards: [{ publicSessionId: "ses_a", state: "live" }] }
    const h = () =>
      harness((url) => {
        if (url.endsWith("/student-view")) return json(holding(shared))
        if (url.endsWith("/submit/preview")) return json({ ...submitPreview, chats: [other] })
        return json({}, 500)
      })
    for (const permission of [SUBMIT_TASK_PERMISSION, TURN_IN_PERMISSION]) {
      const { asked } = await run(h(), permission)
      expect(asked[0]?.patterns).toContain(CHAT_SHARED)
      expect(asked[0]?.patterns.join()).not.toContain("left out")
    }
  })

  test("a group's turn-in says the group chat, what is shared there and the summaries go with it", async () => {
    const group = {
      id: 5,
      name: "Team 5",
      members: [
        { id: 1, name: "Ana" },
        { id: 2, name: "Ben" },
      ],
    }
    const { asked } = await run(
      gateway([{ ...holding(withChat), group }], () => json({ ...holding(submitted, 1), group })),
      TURN_IN_PERMISSION,
    )
    expect(asked[0]?.patterns.slice(4)).toEqual([
      "An AI summary of each chat is made after you turn in.",
      "For your group: Team 5 (Ana, Ben)",
      "With each task submitted with this turn-in: what was written in its group chat, and the sessions shared there, a frozen one only as it stood when it was frozen",
    ])
  })

  test("a group's submit with no answer is told apart from a classmate's that landed first", async () => {
    const group = {
      id: 5,
      name: "Team 5",
      members: [
        { id: 1, name: "Ana" },
        { id: 2, name: "Ben" },
      ],
    }
    const submittedBy = (id: number, name: string) => ({
      ...holding({ ...submitted, submission: { ...submitted.submission, submittedBy: id, submittedByName: name } }, 1),
      group,
    })
    const settle = async (landed: object) => {
      const reads = [{ ...holding(withChat), group }, landed]
      const h = harness(
        (url) => {
          if (url.endsWith("/student-view")) return json(reads.length > 1 ? reads.shift() : reads[0])
          if (url.endsWith("/submit/preview")) return json(submitPreview)
          return json({}, 504)
        },
        undefined,
        "1",
      )
      return (await run(h, SUBMIT_TASK_PERMISSION)).said
    }

    expect(await settle(submittedBy(1, "Ana"))).toStartWith("Submitted Lab 4: Linked lists · Task 1 with 2 chats.")
    const lost = await settle(submittedBy(2, "Ben"))
    expect(lost).toStartWith(
      "The task was already submitted for the group by Ben, so this student's submit didn't go in",
    )
    // The next look at the assignment shows the classmate's submit.
    expect(JolliAssignmentCache.assignment(REQUEST.identity, "7", "40", Date.now())?.parts[0]).toMatchObject({
      submission: { submittedByName: "Ben" },
    })
  })

  describe("a group's work that waits for every member to say it's ready", () => {
    const AT = "2026-10-22T10:00:00Z"
    const team = (task: object, said: { ana?: boolean; ben?: boolean }, turnedInAt: string | null = null) => ({
      ...holding(task),
      progress: { ...assignment.progress, turnedInAt },
      group: {
        id: 5,
        name: "Team 5",
        members: [
          { id: 1, name: "Ana" },
          { id: 2, name: "Ben" },
        ],
        ready: [
          { id: 1, readyAt: said.ana ? AT : null },
          { id: 2, readyAt: said.ben ? AT : null },
        ],
      },
    })
    /** Ana's turn-in: what each read answers in turn, and how the turn-in does. */
    const turnIn = async (
      reads: object[],
      write: () => Response,
      student: { subject?: string; signIn?: Partial<GatewayRequest> } = { subject: "1" },
    ) => {
      const left = [...reads]
      const h = harness(
        (url) => {
          if (url.endsWith("/student-view")) return json(left.length > 1 ? left.shift() : left[0])
          if (url.endsWith("/turn-in")) return write()
          return json({}, 404)
        },
        undefined,
        student.subject,
        student.signIn,
      )
      return { ...(await run(h, TURN_IN_PERMISSION)), sent: h.sent }
    }
    const waiting =
      "Nothing is turned in yet. Tell the student: You're ready. Lab 4: Linked lists is turned in once Ben says ready too. They can take that back on the web until then."

    test("says one who isn't the last is ready, submitting nothing, and that it isn't turned in yet", async () => {
      const { asked, said, sent } = await turnIn([team(withChat, {})], () => json(team(withChat, { ana: true })))
      expect(asked[0]?.metadata).toMatchObject({ groupReady: true })
      expect(asked[0]?.patterns.slice(1)).toEqual([
        "Task 1 · CS 310 Lab Assistant · not submitted",
        "Not yet: Ben",
        "This says you're ready. It's turned in for Team 5 once Ben says ready too.",
      ])
      expect(sent.at(-1)?.body).toEqual({ expectedGroup: { id: 5, memberIds: [1, 2], turnsIn: false } })
      expect(said).toBe(waiting)
      // It is still to be turned in, with the student's word kept.
      const kept = JolliAssignmentCache.assignment(REQUEST.identity, "7", "40", Date.now())
      expect(kept?.progress.turnedInAt).toBeNull()
      expect(kept?.group?.ready?.[0]?.readyAt).toBe(AT)
    })

    test("turns it in for the last one, with the tasks it submits", async () => {
      const { asked, said, sent } = await turnIn([team(withChat, { ben: true })], () =>
        json(team(submitted, { ana: true, ben: true }, AT)),
      )
      expect(asked[0]?.patterns.slice(-2)).toEqual([
        "Ready: Ben · you're the last one",
        "This turns it in for Team 5 now.",
      ])
      expect(asked[0]?.metadata).not.toHaveProperty("groupReady")
      expect(sent.at(-1)?.body).toMatchObject({
        handIn: [{ partId: 42 }],
        expectedGroup: { id: 5, memberIds: [1, 2], turnsIn: true },
      })
      expect(said).toBe("Turned in Lab 4: Linked lists.")
    })

    test("asks nothing of a student who has said so already", async () => {
      const { asked, said, paths } = await turnIn([team(withChat, { ana: true })], () => json({}, 500))
      expect(asked).toEqual([])
      expect(said).toBe(waiting)
      expect(paths).toEqual(["/student-view"])
    })

    test("settles a turn-in with no answer by the student's own word", async () => {
      const landed = await turnIn([team(withChat, {}), team(withChat, { ana: true })], () => json({}, 504))
      expect(landed.said).toBe(waiting)
      // The first read after it already shows the student's word, so there is no second.
      expect(landed.paths).toEqual(["/student-view", "/turn-in", "/student-view"])
      const lost = await turnIn([team(withChat, {})], () => json({}, 504))
      expect(lost.said).not.toContain("You're ready")
    })

    test("never says it is turned in when only the student's word was kept", async () => {
      // The group began to wait for every member while the student read the approval, so nothing was said of it there.
      const before = { ...holding(withChat), group: { id: 5, name: "Team 5", members: [{ id: 1, name: "Ana" }] } }
      const meanwhile = await turnIn([before], () => json(team(withChat, { ana: true })))
      expect(meanwhile.asked[0]?.metadata).not.toHaveProperty("groupReady")
      expect(meanwhile.sent.at(-1)?.body).not.toHaveProperty("expectedGroup")
      expect(meanwhile.said).toBe(waiting)
      expect(JolliAssignmentCache.assignment(REQUEST.identity, "7", "40", Date.now())?.progress.turnedInAt).toBeNull()

      // Nor when whose word it was can't be read.
      const unknown = await turnIn([before], () => json(team(withChat, { ana: true })), {
        signIn: unread("student-unread"),
      })
      expect(unknown.said).toBe(
        "Nothing is turned in yet. Tell the student: You're marked as ready, but Lab 4: Linked lists isn't turned in. Check on the web who still has to say so.",
      )
    })

    test("doesn't say it waits for the others once it has closed", async () => {
      const closed = { ...team(withChat, { ana: true }), status: "closed" }
      const late =
        "Nothing is turned in. Tell the student: You're marked as ready, but Lab 4: Linked lists isn't turned in, and it isn't taking submissions now. Ask your teacher."
      expect((await turnIn([team(withChat, {})], () => json(closed))).said).toBe(late)
      // Nor with no answer, when the read after shows it.
      const unanswered = await turnIn([team(withChat, {}), closed], () => json({}, 504))
      expect(unanswered.said).toBe(late)
      expect(unanswered.paths).toEqual(["/student-view", "/turn-in", "/student-view"])
      // Closed from the start, there is nothing to approve or send.
      const before = await turnIn([closed], () => json({}, 500))
      expect(before.said).toBe(late)
      expect(before.asked).toEqual([])
      expect(before.paths).toEqual(["/student-view"])
    })

    test("with no answer and no telling whose word was kept, has the student look before trying again", async () => {
      const before = { ...holding(withChat), group: { id: 5, name: "Team 5", members: [{ id: 1, name: "Ana" }] } }
      const { said } = await turnIn([before, team(withChat, { ana: true })], () => json({}, 504), {
        signIn: unread("student-unread-no-answer"),
      })
      expect(said).toStartWith("Jolli didn't confirm the turn-in")
      expect(said).toContain("Don't call this tool again yet")
    })

    test("tells an earlier member of work still to submit, when asking and after", async () => {
      const left = "There is still work to submit before it can be turned in."
      const empty = { ...open, handedInChats: [] }
      const { asked, said } = await turnIn([team(empty, {})], () => json(team(empty, { ana: true })))
      expect(asked[0]?.patterns.at(-1)).toBe(left)
      expect(said).toBe(`${waiting} ${left}`)
    })
  })

  test("turning the assignment in submits the task with it, naming each chat at its cut", async () => {
    const h = gateway([holding(withChat)], () => json(turnedIn(holding(submitted, 1))))
    const { asked, said } = await run(h, TURN_IN_PERMISSION)
    expect(asked[0]?.patterns.slice(1, 4)).toEqual([
      "Task 1 · CS 310 Lab Assistant · 2 chats handed in, submitted with this turn-in",
      expect.stringMatching(/^- “Plan” · 4 messages · handed in Oct 2[12]$/),
      expect.stringMatching(/^- “Fix insert” · 38 messages · handed in Oct 2[12]$/),
    ])
    expect(h.sent.at(-1)?.body).toEqual({
      handIn: [
        {
          partId: 42,
          chats: [
            { attemptId: 3, throughSeq: 8 },
            { attemptId: 2, throughSeq: 77 },
          ],
        },
      ],
    })
    expect(said).toBe("Turned in Lab 4: Linked lists.")
  })

  describe("and every one of them", () => {
    const lastActivityAt = "2026-10-22T12:00:00Z"
    const every = {
      ...open,
      chatsHandedIn: "every",
      handedInChats: [],
      chatsToSubmit: [
        { ...other, lastActivityAt },
        { ...chat, lastActivityAt },
      ],
    }
    // The token carries where each chat the preview listed ends.
    const token = `${TOKEN}.3-8.2-77`
    const everyPreview = { ...submitPreview, previewToken: token, chats: every.chatsToSubmit }
    const submittedEvery = { ...submitted, chatsHandedIn: "every", handedInChats: [] }

    test("submitting sends them all with none handed in, this one's project too, and the token as it came", async () => {
      const h = harness((url) => {
        if (url.endsWith("/student-view")) return json(holding(every))
        if (url.endsWith("/submit/preview")) return json(everyPreview)
        return json({ part: submittedEvery, owedCount: 0 })
      })
      const { asked, said } = await run(h, SUBMIT_TASK_PERMISSION)

      expect(asked[0]?.patterns).toEqual([
        "Lab 4: Linked lists · Task 1 · Prof. Okafor and CS 310 staff",
        "Every chat you started from this task goes in as it stands now: 2 chats",
        expect.stringMatching(/^“Plan” · 4 messages · last active Oct 2[123]$/),
        expect.stringMatching(/^“Fix insert” · 38 messages · last active Oct 2[123]$/),
        "Your teacher can read each chat up to now.",
        "An AI summary of each chat is made after you submit.",
      ])
      // What a terminal's title says goes in.
      expect(asked[0]?.metadata).toMatchObject({ chats: everyPreview, everyChat: true })
      expect(h.projectReads).not.toEqual([])
      expect(h.sent.at(-1)?.body).toEqual({ publicSessionId: "ses_a", previewToken: token })
      expect(said).toStartWith("Submitted Lab 4: Linked lists · Task 1 with 2 chats.")
    })

    test("handing one in early says the submit takes them all", async () => {
      const { said } = await run(
        gateway([holding(every)], () => json({ part: { ...every, handedInChats: [chat] }, owedCount: 1 })),
        HAND_IN_CHAT_PERMISSION,
      )
      expect(said).toContain("Chats handed in at this task: 1. Submitting it hands in every chat started from it")
    })

    test("turning the assignment in names where each ends now", async () => {
      const h = gateway([holding(every)], () => json(turnedIn(holding(submittedEvery, 1))))
      const { asked } = await run(h, TURN_IN_PERMISSION)

      expect(asked[0]?.patterns[1]).toBe(
        "Task 1 · CS 310 Lab Assistant · submitted with this turn-in. Every chat you started from this task goes in as it stands now: 2 chats",
      )
      expect(asked[0]?.patterns.join()).not.toContain("left out")
      expect(h.sent.at(-1)?.body).toEqual({
        handIn: [
          {
            partId: 42,
            chats: [
              { attemptId: 3, throughSeq: 8 },
              { attemptId: 2, throughSeq: 77 },
            ],
          },
        ],
      })
    })

    test("after a submit, another such task is said to go in with the turn-in, handed in or not", async () => {
      const { said } = await submitBeside(
        { ...second, chatsHandedIn: "every", handedInChats: [], chatsToSubmit: second.handedInChats },
        1,
      )
      expect(said).toContain("No required tasks are left to hand in for Lab 4: Linked lists")
      expect(said).toContain(
        "Turning the assignment in also submits, with every chat started there, handed in or not: Task 2 (Report Coach).",
      )
    })
  })

  test("a task that asks for a reflection is submitted from its own chat before the turn-in", async () => {
    const reflecting = { ...withChat, turnIn: { transcript: true, summary: false, reflection: true } }
    const { asked, said } = await run(
      gateway([holding(reflecting)], () => json({}, 500)),
      TURN_IN_PERMISSION,
    )
    expect(said).toContain("Submit these from their own sessions first, since each asks for your reflection")
    expect(asked).toEqual([])
  })
})
