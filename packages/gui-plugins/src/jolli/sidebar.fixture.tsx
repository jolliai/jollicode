import { OpenCode, type EventSubscribeOutput } from "@opencode/client/promise"
import { createData } from "@opencode/client/solid"
import { BuiltinSlot } from "@opencode/plugin/gui/builtin"
import type { Plugin } from "@opencode/plugin/gui"
import type { Entry } from "@opencode/plugin/gui/host"
import { createStore } from "solid-js/store"
import definition from "./index"
import { createCourseStore } from "./course-store"
import { createCourseScope } from "./scope"
import { createSidebarNavigation, JolliSidebar } from "./sidebar"
import { JolliSidebarFooter } from "./footer"

/**
 * Renders the shipping sidebar with the real plugin context, stores, UI components and client data. The first
 * `failingLists` assignment lists fail, as Core's course-task RPC does while its plugin still loads on a cold location;
 * `pluginUpdated` then sends the event Core sends once it has loaded. With `holdLists`, every list waits for
 * `releaseLists`, so the event can arrive while one is in flight.
 */
export function mountJolliSidebar(
  mount: (input: { definitions: readonly Entry[] }) => { release(): void; unmount(): void },
  options: {
    readonly failingLists?: number
    readonly holdLists?: boolean
    readonly total?: number
    readonly multipleOrgs?: boolean
  } = {},
) {
  const listeners = new Set<(event: { name: EventSubscribeOutput["type"]; details: EventSubscribeOutput }) => void>()
  let failing = options.failingLists ?? 0
  let seq = 0
  let releaseLists = () => {}

  const held = options.holdLists ? new Promise<void>((resolve) => (releaseLists = resolve)) : undefined

  const [calls, setCalls] = createStore({
    assignments: 0,
    refreshAssignments: 0,
    search: 0,
    newSession: 0,
    addProject: 0,
  })

  const setup: Plugin.Setup<typeof definition> = (ctx) => {
    const client = OpenCode.make({
      baseUrl: "http://jolli-sidebar.fixture",
      fetch: Object.assign(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const path = new URL(new Request(input, init).url).pathname

          if (path === "/api/integration")
            return Response.json({
              location: { directory: "/workspace" },
              data: [{ id: "jolli", name: "Jolli", methods: [], connections: [{ type: "env", name: "fixture" }] }],
            })

          if (path === "/api/experimental/jolli/course")
            return Response.json({
              status: "ok",
              account: "sidebar-fixture",
              viewer: { name: "Dr. Flyer Li", email: "flyer@example.com" },
              modelTiers: {},
              assistants: [],
              courses: (options.multipleOrgs ? ["school:arts:210", "school:science:210"] : ["210"]).map((id) => ({
                id,
                code: "CS 210",
                title: "Computer Science",
                kind: "code",
                accent: 2,
                assistantIds: [],
                status: "published",
                entryState: "open",
                endsOn: null,
              })),
            })

          if (path === "/api/session" || path === "/api/experimental/jolli/session")
            return Response.json({ location: { directory: "/workspace" }, data: [] })

          throw new Error(`Unexpected sidebar fixture request: ${path}`)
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

    const server = {
      id: "sidecar",
      name: "Local",
      url: "http://jolli-sidebar.fixture",
      client,
      data,
      local: true,
      builtin: true,
      compatible: true,
      connected: true,
    }

    const courses = createCourseStore({
      server: () => server,
      enabled: () => true,
      memory: ctx.stores.memory,
      signal: ctx.signal,
    })

    const scope = createCourseScope({ ctx, server: () => server, courses })

    const navigation = createSidebarNavigation({
      ctx,
      server: () => server,
      scope,
      groups: () => undefined,
      openGroup: () => {},
    })

    void data.location.integration.sync()
    ctx.add(BuiltinSlot, {
      at: "window.bottom",
      render: () => (
        <div data-testid="jolli-sidebar" class="flex min-h-[700px] w-[320px] flex-col bg-v2-background-bg-base p-2">
          <JolliSidebar
            ctx={ctx}
            navigation={navigation}
            server={server}
            courses={courses}
            scope={scope}
            openGroup={() => {}}
            startGroup={() => {}}
            assignmentList={async () => {
              setCalls("refreshAssignments", (count) => count + 1)

              // Whether this list fails is settled when it is asked, as Core answers from what has loaded by then.
              const fails = failing > 0

              if (fails) failing -= 1

              await held

              if (fails) throw new Error("RPC is unavailable: jolli.course-task")

              return Array.from({ length: options.total ?? 1 }, (_, index) => ({
                id: `a${index + 1}`,
                courseId: "210",
                courseCode: "CS 210",
                title: options.total ? `Assignment ${index + 1}` : "Binary trees",
                dueAt: "2026-12-13T12:00:00Z",
                stopAtDue: false,
                tasksHandedIn: 0,
                tasksTotal: 2,
              }))
            }}
            newDraft={() => {}}
            newSession={() => setCalls("newSession", (count) => count + 1)}
            search={() => setCalls("search", (count) => count + 1)}
            label={(session) => session.title ?? session.id}
            assignmentsVersion={() => 0}
            assignments={() => setCalls("assignments", (count) => count + 1)}
          />
          <div class="flex-1" />
          <JolliSidebarFooter
            ctx={ctx}
            courses={courses}
            projects={() => [{ worktree: "/workspace", name: "Default Project" }]}
            openProject={() => {}}
            addProject={() => setCalls("addProject", (count) => count + 1)}
            settings={() => {}}
            help={() => {}}
            activity={() => {}}
            signOut={() => {}}
          />
        </div>
      ),
    })
  }

  const host = mount({
    definitions: [{ ...definition, id: "jolli-sidebar-fixture", windowEntry: async () => ({ default: setup }) }],
  })

  host.release()

  const pluginUpdated = () => {
    seq += 1

    const details = { id: `evt_${seq}`, created: seq, type: "plugin.updated" as const, data: {} }

    listeners.forEach((listener) => listener({ name: details.type, details }))
  }

  return { ...host, calls: () => ({ ...calls }), pluginUpdated, releaseLists: () => releaseLists() }
}
