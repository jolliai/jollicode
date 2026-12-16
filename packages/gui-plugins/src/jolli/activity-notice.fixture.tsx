import { OpenCode, type EventSubscribeOutput } from "@opencode/client/promise"
import { createData } from "@opencode/client/solid"
import type { Plugin } from "@opencode/plugin/gui"
import { BuiltinComposerPolicy, BuiltinSlot, builtinContext } from "@opencode/plugin/gui/builtin"
import type { Entry } from "@opencode/plugin/gui/host"
import { createSignal } from "solid-js"
import definition from "./index"
import setup from "./renderer"

type Read = "pending" | "none" | "hang"

const session = {
  id: "ses_course",
  projectID: "project",
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
  location: { directory: "/workspace" },
  metadata: { jolli: { courseId: "210", assistantId: "1" } },
}

/**
 * Runs the shipping renderer with a routed course session and the server's notice routes under the test's control. The
 * real dialogs, account menu and client data draw what the student sees.
 */
export function mountJolliActivityNotice(
  mount: (input: { definitions: readonly Entry[] }) => { release(): void; unmount(): void },
  options: { readonly sessions?: boolean } = {},
) {
  const [read, setRead] = createSignal<Read>("pending")
  const [ackFails, setAckFails] = createSignal(false)
  const reads: string[] = []
  const acknowledgements: unknown[] = []
  const hung: ((response: Response) => void)[] = []
  const listeners = new Set<(event: { name: EventSubscribeOutput["type"]; details: EventSubscribeOutput }) => void>()
  let policy: BuiltinComposerPolicy | undefined
  let footer: Extract<BuiltinSlot, { at: "sidebar.footer" }> | undefined
  let other: { close(): void } | undefined
  let openOther: (() => void) | undefined
  let signedIn: (() => boolean) | undefined
  let seq = 0
  let flagReads = 0

  const notice = { pending: true, version: 1, text: "", signIn: "sign-in-a" }

  const fixture: Plugin.Setup<typeof definition> = (ctx) => {
    const client = OpenCode.make({
      baseUrl: "http://jolli-activity-notice.fixture",
      fetch: Object.assign(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init)
          const url = new URL(request.url)
          const path = url.pathname

          if (path === "/api/experimental/jolli/tool-activity/notice" && request.method === "GET") {
            reads.push(url.searchParams.get("courseId") ?? "")
            const text = ctx.t("toolActivity.notice")

            if (read() === "none") return Response.json({ ...notice, text, pending: false })

            if (read() === "pending") return Response.json({ ...notice, text })
            const reply = Promise.withResolvers<Response>()
            hung.push(reply.resolve)

            return reply.promise
          }

          if (path === "/api/experimental/jolli/tool-activity/notice") {
            acknowledgements.push(await request.json())

            return ackFails() ? new Response(null, { status: 500 }) : Response.json({ acknowledged: true })
          }

          if (path === "/api/integration")
            return Response.json({
              location: { directory: "/workspace" },
              data: [
                { id: "jolli", name: "Jolli", methods: [], connections: [{ type: "credential", id: "credential-1" }] },
              ],
            })

          if (path === "/api/experimental/jolli/course")
            return Response.json({
              status: "ok",
              account: "account-1",
              viewer: { name: "Student A", email: "a@example.edu" },
              modelTiers: {},
              courses: [
                {
                  id: "210",
                  code: "CS 210",
                  title: "Computer Science",
                  kind: "code",
                  accent: 1,
                  assistantIds: ["1"],
                  status: "published",
                  entryState: "open",
                  endsOn: null,
                },
              ],
              assistants: [],
            })

          if (path === "/api/location") return Response.json({ directory: "/workspace" })

          if (path === "/api/experimental/flag") {
            flagReads += 1

            return Response.json({
              location: { directory: "/workspace" },
              data: { jolli_login: true, jolli_session: options.sessions ?? true },
            })
          }

          if (path === "/api/project") return Response.json([])

          if (path === `/api/session/${session.id}`) return Response.json({ data: session })

          if (path === "/api/session") return Response.json({ data: [] })

          // The task header asks whether the session is a task; it is not.
          if (path === "/api/rpc/jolli.course-task/get") return Response.json({ output: null })

          throw new Error(`Unexpected Jolli activity notice request: ${path}`)
        },
        { preconnect() {} },
      ),
    })

    const data = createData({
      api: () => client,
      directory: "/workspace",
      event: {
        on: () => () => {},
        listen: (handler) => {
          listeners.add(handler)

          return () => listeners.delete(handler)
        },
      },
    })

    const local = {
      id: "sidecar",
      name: "Local",
      url: "http://jolli-activity-notice.fixture",
      client,
      data,
      local: true,
      builtin: true,
      compatible: true,
      connected: true,
    }

    const builtin = builtinContext(ctx)

    const context = {
      ...ctx,
      ...builtin,
      servers: { list: () => [local.id], get: (id: string) => (id === local.id ? local : undefined) },
      sessions: {
        list: () => [],
        current: () => ({
          id: session.id,
          key: `${local.id}\n${session.id}`,
          tab: "course-tab",
          server: local,
          pending: false,
          location: { directory: "/workspace" },
          visit: {},
          project: undefined,
          listedProject: undefined,
          directory: "/workspace",
          local: true,
          background: [],
        }),
      },
      interactive: () => ({ rpc: client.rpc }),
      projects: () => [{ worktree: "/workspace" }],
      add: ((registry, item) => {
        if (registry.id === BuiltinComposerPolicy.id && !(item instanceof Function))
          // SAFETY: the registry identifies this contribution as the composer policy.
          policy = item as BuiltinComposerPolicy

        if (registry.id === BuiltinSlot.id && !(item instanceof Function)) {
          // SAFETY: the registry identifies this contribution as a built-in slot.
          const slot = item as BuiltinSlot

          if (slot.at === "sidebar.footer") footer = slot
        }

        return () => {}
      }) satisfies typeof ctx.add,
    }

    data.session.remember(session)
    setup(context)
    ctx.add(BuiltinSlot, { at: "window.bottom", render: () => footer?.render({}) })
    openOther = () => {
      other = ctx.dialogs.open(() => <ctx.ui.Dialog title="Other dialog" />)
    }

    signedIn = () => !!data.location.integration.list()?.[0]?.connections.length
  }

  const host = mount({
    definitions: [
      { ...definition, id: "jolli-activity-notice-fixture", windowEntry: async () => ({ default: fixture }) },
    ],
  })

  host.release()

  const emit = (type: "session.execution.started" | "session.execution.succeeded") => {
    seq += 1

    const details = {
      id: `evt_${seq}`,
      created: seq,
      type,
      durable: { aggregateID: session.id, seq, version: 1 as const },
      data: { sessionID: session.id },
    }

    listeners.forEach((listener) => listener({ name: type, details }))
  }

  return {
    ...host,
    ready: () => signedIn?.() === true && !!footer && !!policy,
    reads: () => [...reads],
    flagReads: () => flagReads,
    acknowledgements: () => [...acknowledgements],
    setRead: (value: Read) => setRead(value),
    setAckFails: (value: boolean) => setAckFails(value),
    // The hung reads answer: the notice is pending.
    answer: () => hung.splice(0).forEach((reply) => reply(Response.json({ ...notice, text: "Hung notice" }))),
    // A prompt the student sent: its run starts and ends.
    run: async () => {
      emit("session.execution.started")
      await new Promise((resolve) => setTimeout(resolve, 0))
      emit("session.execution.succeeded")
    },
    // Why the course session's composer would hold a send back; undefined lets it go.
    blocked: () =>
      policy?.blocked?.({
        target: { type: "session", server: "sidecar", sessionID: session.id, directory: "/workspace" },
        model: { providerID: "jolli-anthropic", modelID: "opus" },
        explicit: true,
        mode: "normal",
        text: "What is a proof?",
      }),
    openOther: () => openOther?.(),
    closeOther: () => other?.close(),
  }
}
