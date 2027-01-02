import { OpenCode } from "@opencode/client/promise"
import { createData } from "@opencode/client/solid"
import type { Plugin } from "@opencode/plugin/gui"
import { BuiltinSlot } from "@opencode/plugin/gui/builtin"
import type { Entry } from "@opencode/plugin/gui/host"
import { createSignal, Show } from "solid-js"
import { createStore } from "solid-js/store"
import AssignmentsDialog from "../assignments"
import { createAssignmentStarts } from "../assignment-starts"
import { createCourseStore } from "../course-store"
import definition from "../index"
import { createGroupChats } from "./chats"
import { createGroupFeedQueue } from "./feed"
import GroupWorkspace from "./workspace"

const OWNER = "task-chat-fixture"

const EXISTING = "school:math:chat2"

const CREATED = "school:math:chat1"

/** A gateway sentence long enough to wrap, with one word longer than the dialog is wide. */
export const LONG_REFUSAL =
  "Your group's task chat could not be opened because the school's gateway is reorganizing its groups; ask again in a moment or see https://school.jolli.ai/t/school/o/math/assignments/group-proofs/tasks/first-proof/group-chat-availability-notice"

type ChatState = {
  title: string
  /** The gateway answers this chat's read as unreachable. */
  unreachable: boolean
  refusal?: string
  boundary?: number
}

/**
 * The shipping assignment dialog, group chat page and group chat state over an in-page Jolli server, as the plugin
 * wires them: the dialog opens over another page through the host's dialogs, and a task row's chat opens on the page.
 */
export function mountTaskChat(
  mount: (input: { definitions: readonly Entry[] }) => { release(): void; unmount(): void },
  options: { readonly groupChat: boolean; readonly member?: number },
) {
  const gets: Record<string, number> = {}
  const [calls, setCalls] = createStore({ openTask: 0, list: 0, gets, released: 0 })
  const [page, setPage] = createSignal<string>()
  const [rows, setRows] = createSignal<readonly string[]>([])
  const chats = new Map<string, ChatState>([[EXISTING, { title: "Proof group · Second proof", unreachable: false }]])
  const transcripts: PromiseWithResolvers<Response>[] = []
  let failNextOpen = false
  let update: (() => void) | undefined

  const chat = async (id: string, state: ChatState) => ({
    id,
    title: state.title,
    viewerId: options.member ?? 1,
    courseId: "210",
    access: "participant",
    processing: false,
    group: {
      assignmentGroupId: 12,
      participants: [
        { userId: 1, name: "Ada" },
        { userId: 2, name: "Sam" },
      ],
      formerPeople: [],
      aliases: [],
      // Null is how the gateway says there is no refusal and no boundary.
      assignmentChat: {
        kind: "task",
        writeRefusal: state.refusal ? { code: state.refusal } : null,
        writeRefreshAfterMs: state.boundary ?? null,
      },
    },
    // Two independent browser contexts can read the same history through a Playwright route.
    messages: options.member ? await (await fetch(`/fixture/chats/${encodeURIComponent(id)}/messages`)).json() : [],
  })

  const answer = async (request: Request) => {
    const path = new URL(request.url).pathname
    const groupChat = "/api/experimental/jolli/group-chat"

    if (path === "/api/integration")
      return Response.json({
        location: { directory: "/workspace" },
        data: [{ id: "jolli", name: "Jolli", methods: [], connections: [{ type: "env", name: "fixture" }] }],
      })

    if (path === "/api/experimental/jolli/course")
      return Response.json({
        status: "ok",
        account: OWNER,
        viewer: { name: "Ada", email: "ada@example.com" },
        modelTiers: {},
        assistants: [],
        courses: [
          {
            id: "210",
            code: "MATH 210",
            title: "Proofs",
            kind: "code",
            accent: 2,
            assistantIds: [],
            status: "published",
            entryState: "open",
            endsOn: null,
          },
        ],
      })

    // The live event stream stays open and quiet: reads come only from the page and its follow.
    if (path.endsWith("/event"))
      return new Response(new ReadableStream<Uint8Array>(), { headers: { "Content-Type": "text/event-stream" } })

    if (
      request.method === "POST" &&
      path.startsWith("/api/experimental/jolli/course/") &&
      path.endsWith("/group-chat")
    ) {
      setCalls("openTask", (count) => count + 1)

      if (failNextOpen) {
        failNextOpen = false

        return Response.json({ status: "refused", httpStatus: 403, message: LONG_REFUSAL })
      }

      chats.set(CREATED, { title: "Proof group · First proof", unreachable: false })

      return Response.json({
        status: "ok",
        createdId: CREATED,
        createdUrl: "https://school.jolli.ai/t/school/o/math/chat/chat1",
      })
    }

    if (request.method === "GET" && path === groupChat) {
      setCalls("list", (count) => count + 1)

      return Response.json({
        status: "ok",
        source: "server",
        owner: OWNER,
        enabledCourseIds: ["210"],
        chats: [...chats].map(([id, state]) => ({
          id,
          title: state.title,
          courseId: "210",
          courseCode: "MATH 210",
          updatedAt: "2026-12-16T08:00:00.000Z",
          participantCount: 2,
          unreadCount: 0,
          processing: false,
          ownership: "group",
        })),
      })
    }

    const [, id, rest, operation] = path.slice(groupChat.length).split("/").map(decodeURIComponent)
    const state = id ? chats.get(id) : undefined

    if (request.method === "GET" && state && rest === undefined) {
      setCalls("gets", id, (count) => (count ?? 0) + 1)

      return Response.json(
        state.unreachable
          ? { status: "unreachable" }
          : { status: "ok", source: "server", owner: OWNER, chat: await chat(id, state) },
      )
    }

    if (options.member && state && rest === "messages" && request.method === "POST")
      return fetch(`/fixture/chats/${encodeURIComponent(id)}/messages`, { method: "POST", body: await request.text() })

    if (state && rest === "features")
      return Response.json({ status: "ok", resource: { input: true, readAloud: !!options.member } })

    if (state && rest === "voice" && request.method === "DELETE") {
      setCalls("released", (count) => count + 1)

      return new Response(null, { status: 204 })
    }

    if (state && rest === "voice" && request.method === "POST") {
      if (options.member)
        return fetch(`/fixture/chats/${encodeURIComponent(id)}/voice/${operation}`, {
          method: request.method,
          headers: request.headers,
          body: await request.arrayBuffer(),
          signal: request.signal,
        })
      const reply = Promise.withResolvers<Response>()
      transcripts.push(reply)

      return reply.promise
    }

    if (path.startsWith(groupChat)) return Response.json({ status: "ok" })

    throw new Error(`Unexpected task chat fixture request: ${request.method} ${path}`)
  }

  const setup: Plugin.Setup<typeof definition> = (ctx) => {
    const client = OpenCode.make({
      baseUrl: "http://jolli-task-chat.fixture",
      fetch: Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => answer(new Request(input, init)), {
        preconnect() {},
      }),
    })

    const data = createData({
      api: () => client,
      directory: "/workspace",
      event: { on: () => () => {}, listen: () => () => {} },
    })

    const server = {
      id: "sidecar",
      name: "Local",
      url: "http://jolli-task-chat.fixture",
      client,
      data,
      local: true,
      builtin: true,
      compatible: true,
      connected: true,
    }

    // Voice goes through the host's server fetch, as the app's own window answers it.
    const context = {
      ...ctx,
      serverFetch: (_server: string, path: string, init?: RequestInit) =>
        answer(new Request(new URL(path, server.url), init)),
    }

    const courses = createCourseStore({
      server: () => server,
      enabled: () => true,
      memory: ctx.stores.memory,
      signal: ctx.signal,
    })

    const groups = options.groupChat ? createGroupChats({ server, courses, feed: createGroupFeedQueue() }) : undefined
    const starts = createAssignmentStarts(ctx.signal)

    update = () => groups?.update()

    const call = async (method: string) => {
      const assignment = {
        id: "school:math:2",
        courseId: "210",
        courseCode: "MATH 210",
        title: "Group proofs",
        dueAt: null,
        stopAtDue: false,
        tasksHandedIn: 0,
        tasksTotal: 3,
      }

      if (method === "list") return { assignments: [assignment] }

      const task = (title: string, partId: string) => ({
        title,
        assistantId: "school:math:3",
        partId,
        model: { providerID: "fixture", id: "fixture" },
      })

      return {
        tasks: [
          { ...task("First proof", "school:math:5"), groupChatID: null },
          { ...task("Second proof", "school:math:6"), groupChatID: EXISTING },
          task("Solo practice", "school:math:7"),
        ],
        turnIn: { status: "blocked", message: "Complete the tasks first." },
      }
    }

    const openAssignments = () =>
      ctx.dialogs.open((dialog) => (
        <AssignmentsDialog
          dialog={dialog}
          call={call}
          starts={starts}
          startScope="fixture"
          initial={{ courseId: "210", id: "school:math:2" }}
          changed={() => {}}
          open={() => {}}
          groups={() => groups}
          openGroup={setPage}
        />
      ))

    ctx.add(BuiltinSlot, {
      at: "window.bottom",
      render: () => (
        <div data-testid="task-chat" class="flex h-[640px] w-[900px] flex-col gap-2 p-2">
          <div class="flex gap-2">
            <button onClick={openAssignments}>Open assignments</button>
            <button onClick={() => setRows(groups?.rows().map((row) => row.id) ?? [])}>Read chat list</button>
          </div>
          <output aria-label="Current page">{page() ?? "Another page"}</output>
          <output aria-label="Listed chats">{rows().join(",")}</output>
          <Show when={groups}>
            {(chats) => (
              <Show when={page()}>
                <GroupWorkspace
                  ctx={context}
                  server={server}
                  groups={chats()}
                  item={page()}
                  course={undefined}
                  open={setPage}
                  close={() => setPage(undefined)}
                />
              </Show>
            )}
          </Show>
        </div>
      ),
    })
    void data.location.integration.sync()
  }

  const host = mount({
    definitions: [{ ...definition, id: "jolli-task-chat-fixture", windowEntry: async () => ({ default: setup }) }],
  })

  host.release()

  const configure = (id: string, change: Partial<ChatState>) => {
    const state = chats.get(id)

    if (state) chats.set(id, { ...state, ...change })
  }

  return {
    ...host,
    calls: () => ({ ...calls, gets: { ...calls.gets } }),
    /** Shows a chat on the page, as the sidebar does, without asking for any read itself. */
    open: (id: string) => setPage(id),
    /** Leaves the group chat page. */
    leave: () => setPage(undefined),
    failNextOpen: () => {
      failNextOpen = true
    },
    configure,
    /** Asks for the chat list and the open chat again, as a live change would. */
    update: () => update?.(),
    /** Answers the oldest held transcription. */
    transcribe: (text: string) => transcripts.shift()?.resolve(Response.json({ text })),
    transcriptions: () => transcripts.length,
  }
}

export const TASK_CHATS = { existing: EXISTING, created: CREATED }
