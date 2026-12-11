import { OpenCode } from "@opencode/client/promise"
import { createData } from "@opencode/client/solid"
import { Command, type Plugin } from "@opencode/plugin/gui"
import { BuiltinSlot, builtinContext } from "@opencode/plugin/gui/builtin"
import type { Entry } from "@opencode/plugin/gui/host"
import { Jolli } from "@opencode/schema/jolli"
import { Schema } from "effect"
import { createSignal } from "solid-js"
import { createStore } from "solid-js/store"
import { createCourseStore } from "./course-store"
import definition from "./index"
import setup from "./renderer"
import { createStarts } from "./starts"

/** Drives the shipping commands and Start owner without rendering unrelated plugin slots. */
export function mountJolliActions(
  mount: (input: { definitions: readonly Entry[] }) => { release(): void; unmount(): void },
) {
  const [account, setAccount] = createSignal<string>()
  const [connection, setConnection] = createSignal<string | null>("credential-1")
  const [bound, setBound] = createSignal(false)

  const [calls, setCalls] = createStore<{ dialogs: number; refusals: number; opened: string[]; failures: number }>({
    dialogs: 0,
    refusals: 0,
    opened: [],
    failures: 0,
  })

  const pending: { id: string; reply: (response: Response) => void }[] = []
  let runAssignments: VoidFunction | undefined
  let starts: ReturnType<typeof createStarts> | undefined
  let courses: ReturnType<typeof createCourseStore> | undefined
  let data: ReturnType<typeof createData> | undefined
  let reconnect: ((online: boolean) => Promise<void>) | undefined

  const fixture: Plugin.Setup<typeof definition> = (ctx) => {
    const client = OpenCode.make({
      baseUrl: "http://jolli-actions.fixture",
      fetch: Object.assign(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init)
          const path = new URL(request.url).pathname

          if (path === "/api/integration")
            return Response.json({
              location: { directory: "/workspace" },
              data: [
                {
                  id: "jolli",
                  name: "Jolli",
                  methods: [],
                  connections: connection() ? [{ type: "credential", id: connection() }] : [],
                },
              ],
            })

          if (path === "/api/experimental/jolli/course")
            return Response.json({
              status: "ok",
              account: account(),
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
              assistants: [
                {
                  id: "1",
                  courseId: "210",
                  name: "Tutor",
                  kind: "code",
                  blurb: "",
                  icon: "Sparkles",
                  accent: 1,
                  instructions: "",
                  allowedModelIds: [],
                  guardrails: {},
                  coaching: {},
                  skills: [],
                  status: "live",
                },
              ],
            })

          if (path === "/api/experimental/jolli/session") {
            const payload = Schema.decodeUnknownSync(Jolli.StartPayload)(await request.json())

            if (!payload.id) throw new Error("Start must supply an idempotent session ID")
            const reply = Promise.withResolvers<Response>()
            pending.push({ id: payload.id, reply: reply.resolve })

            return reply.promise
          }

          if (path === "/api/location") return Response.json({ directory: "/workspace" })

          if (path === "/api/experimental/flag")
            return Response.json({
              location: { directory: "/workspace" },
              data: { jolli_login: true, jolli_session: true },
            })

          if (path === "/api/project") return Response.json([])

          if (path === "/api/session") return Response.json({ data: [] })

          if (path === "/api/rpc/jolli.course-task/list")
            return Response.json({
              output: {
                assignments: [
                  {
                    id: "a1",
                    courseId: "210",
                    courseCode: "CS 210",
                    title: "Binary trees",
                    dueAt: null,
                    stopAtDue: false,
                    tasksHandedIn: 0,
                    tasksTotal: 2,
                  },
                ],
              },
            })

          throw new Error(`Unexpected Jolli actions request: ${path}`)
        },
        { preconnect() {} },
      ),
    })

    const makeData = () =>
      createData({
        api: () => client,
        directory: "/workspace",
        event: { on: () => () => {}, listen: () => () => {} },
      })

    const live = makeData()
    const cold = makeData()
    const [activeData, setActiveData] = createSignal(live)
    const [online, setOnline] = createSignal(true)

    data = live
    reconnect = async (connected) => {
      setOnline(connected)

      if (!connected) {
        data = cold
        setActiveData(cold)

        return
      }

      await cold.location.integration.sync()
    }

    const local = {
      id: "sidecar",
      name: "Local",
      url: "http://jolli-actions.fixture",
      client,
      get data() {
        return activeData()
      },
      local: true,
      builtin: true,
      compatible: true,
      get connected() {
        return online()
      },
    }

    const remote = { ...local, id: "ssh", name: "SSH", builtin: false, local: false }

    // The host still supplies the context and stores; only its server/session boundary is controlled here.
    const builtin = builtinContext(ctx)
    let sidebar: Extract<BuiltinSlot, { at: "sidebar.section" }> | undefined

    const context = {
      ...ctx,
      ...builtin,
      servers: { list: () => [local.id, remote.id], get: (id: string) => (id === local.id ? local : remote) },
      sessions: {
        list: () => [],
        current: () => ({
          id: "remote-session",
          key: "ssh\nremote-session",
          tab: "remote-tab",
          server: remote,
          pending: false,
          location: { directory: "/remote" },
          visit: {},
          project: undefined,
          listedProject: undefined,
          directory: "/remote",
          local: true,
          background: [],
        }),
      },
      interactive: () => ({ rpc: client.rpc }),
      projects: () => [{ worktree: "/workspace" }],
      toast: {
        show: () => {
          setCalls("refusals", (count) => count + 1)

          return { dismiss() {} }
        },
      },
      dialogs: {
        ...ctx.dialogs,
        open: () => {
          setCalls("dialogs", (count) => count + 1)

          return { close() {} }
        },
      },
      add: ((registry, item) => {
        if (registry.id === Command.id) {
          // SAFETY: this token's item contract is Command, including reactive contributions.
          const read = item instanceof Function ? (item as () => Command | undefined) : () => item as Command
          const command = read()

          if (command?.id === "assignments")
            runAssignments = () => {
              void read()?.run()
            }
        }

        if (registry.id === BuiltinSlot.id && !(item instanceof Function)) {
          // SAFETY: the registry identifies this contribution as a built-in slot.
          const slot = item as BuiltinSlot

          if (slot.at === "sidebar.section") sidebar = slot
        }

        return () => {}
      }) satisfies typeof ctx.add,
    }

    setup(context)
    ctx.add(BuiltinSlot, {
      at: "window.bottom",
      render: () => sidebar?.render({}),
    })

    // The remote session changes metadata through the real client data controller.
    const rememberRemote = () =>
      live.session.remember({
        id: "remote-session",
        projectID: "project",
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: 0, updated: 0 },
        location: { directory: "/remote" },
        metadata: bound() ? { jolli: { courseId: "210", assistantId: "1" } } : {},
      })

    rememberRemote()
    remoteCourse = (value) => {
      setBound(value)
      rememberRemote()
    }

    courses = createCourseStore({
      server: () => local,
      enabled: () => true,
      memory: ctx.stores.memory,
      signal: ctx.signal,
    })
    starts = createStarts({
      server: () => local,
      courses,
      signal: ctx.signal,
      opened: (_draft, session) => setCalls("opened", (items) => [...items, session]),
      notify: () => setCalls("failures", (count) => count + 1),
    })
    void live.location.integration.sync()
  }

  let remoteCourse: ((value: boolean) => void) | undefined

  const host = mount({
    definitions: [{ ...definition, id: "jolli-actions-fixture", windowEntry: async () => ({ default: fixture }) }],
  })

  host.release()

  return {
    ...host,
    ready: () => !!courses?.catalog.loaded && courses.signedIn(),
    reconnect: (online: boolean) => reconnect?.(online),
    connection: () => courses?.connection(),
    calls: () => ({ ...calls, opened: [...calls.opened] }),
    assignments: (course: boolean) => {
      remoteCourse?.(course)
      runAssignments?.()
    },
    refresh: async (value?: string) => {
      setAccount(value)
      await courses?.refresh()
      courses?.draft.bind("draft", "210")
    },
    connect: async (value: string | null) => {
      setConnection(value)
      data?.location.integration.invalidate()
      await data?.location.integration.sync()
      courses?.draft.bind("draft", "210")
    },
    start: () => {
      courses?.draft.bind("draft", "210")
      starts?.start("draft", "/workspace")
    },
    starting: () => starts?.starting("draft") ?? false,
    ids: () => pending.map((item) => item.id),
    answer: (index: number, status: "started" | "unreachable") => {
      const attempt = pending[index]
      attempt.reply(
        Response.json(
          status === "unreachable"
            ? { status }
            : {
                status,
                opener: true,
                session: {
                  id: attempt.id,
                  projectID: "project",
                  cost: 0,
                  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
                  time: { created: 0, updated: 0 },
                  location: { directory: "/workspace" },
                },
              },
        ),
      )
    },
  }
}
