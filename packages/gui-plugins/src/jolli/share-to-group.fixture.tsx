import { OpenCode } from "@opencode/client/promise"
import { createData } from "@opencode/client/solid"
import { createKeyed, createLatest, type MountedSession, type Plugin, type ToastOptions } from "@opencode/plugin/gui"
import { BuiltinSlot } from "@opencode/plugin/gui/builtin"
import type { Entry } from "@opencode/plugin/gui/host"
import { createSignal, For, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { createCourseStore } from "./course-store"
import { createGroupChats } from "./group/chats"
import { createGroupFeedQueue } from "./group/feed"
import { voiceWav } from "./group/voice-wav"
import GroupWorkspace from "./group/workspace"
import definition from "./index"
import { createCourseScope } from "./scope"
import { createSidebarNavigation, JolliSidebar } from "./sidebar"
import { createShares } from "./share"
import SharePanel from "./share-panel"
import { createGroupShares } from "./share-to-group"
import { readTaskHeading } from "./task"

const OWNER = "share-to-group-fixture"

const CHAT = "school:math:chat1"

const SESSION = "ses_fixture1"

/** A session title long enough to wrap, with one word longer than the card is wide. */
export const LONG_TITLE =
  "Proof by induction that every tree with n vertices has n-1 edges, https://school.jolli.ai/t/school/o/math/assignments/group-proofs/tasks/first-proof/notes"

type Card = {
  messageId: number
  request: string
  state: "live" | "frozen" | "withdrawn"
  messageCount: number
  frozenAt?: string
}

/**
 * The shipping Share panel and group chat page over an in-page Jolli server, as the plugin wires them: the session's
 * task is read through the course-task RPC, a share posts a card into the group's task chat (opening it first), and the
 * chat shows the card, its read-only session and its withdrawal. Toasts are kept on the page to read.
 */
export function mountShareToGroup(
  mount: (input: { definitions: readonly Entry[] }) => { release(): void; unmount(): void },
) {
  const [calls, setCalls] = createStore({
    openTask: 0,
    reads: 0,
    posts: new Array<string>(),
    withdrawals: 0,
    segments: new Array<number>(),
    stopped: 0,
  })

  const [sidebar, setSidebar] = createSignal(false)
  const [page, setPage] = createSignal<string>()
  const [toasts, setToasts] = createSignal<readonly ToastOptions[]>([])
  // The window's kept request ids read as still loading until released, as a store still reading over IPC does.
  const [storageHeld, setStorageHeld] = createSignal(false)
  const cards: Card[] = []

  const gateway = {
    chat: false,
    replies: 0,
    /** Task reads name no chat, as for a course in the student's own org, whose id carries no org to name it in. */
    unnamed: false,
    handedIn: false,
    locked: false,
    dropNextPost: false,
    refuseNextWithdraw: false,
    refuseNextRead: false,
    // SAFETY: only widens the initial undefined to the held read a test sets later; nothing is narrowed.
    heldReads: undefined as PromiseWithResolvers<void> | undefined,
  }

  let refresh: (() => void) | undefined
  let update: (() => void) | undefined

  const message = (card: Card) => ({
    kind: "message",
    id: card.messageId,
    seq: card.messageId,
    turnId: card.messageId,
    role: "user",
    content: "",
    authorId: 1,
    timestamp: "2026-12-19T08:00:00.000Z",
    payload: {
      sharedSession:
        card.state === "withdrawn"
          ? { publicSessionId: "", ownerId: 1, state: "withdrawn" }
          : {
              publicSessionId: SESSION,
              ownerId: 1,
              title: LONG_TITLE,
              state: card.state,
              messageCount: card.messageCount,
              // An undefined time drops out of the JSON answer.
              frozenAt: card.frozenAt,
            },
    },
  })

  const sharedSession = () => ({
    title: LONG_TITLE,
    ownerName: "Ada",
    assistantName: "Proof tutor",
    messages: [
      { id: 1, role: "user", content: "Where do I start the induction?", timestamp: "2026-12-19T07:00:00.000Z" },
      {
        id: 2,
        role: "assistant",
        content: "Start from a single vertex. " + "长消息".repeat(120),
        timestamp: "2026-12-19T07:01:00.000Z",
      },
    ],
  })

  const answer = async (request: Request) => {
    const path = new URL(request.url).pathname
    const groupChat = "/api/experimental/jolli/group-chat"

    if (path === "/api/session" || path === "/api/experimental/jolli/session") return Response.json({ data: [] })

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

    if (path.endsWith("/event"))
      return new Response(new ReadableStream<Uint8Array>(), { headers: { "Content-Type": "text/event-stream" } })

    if (path === `/api/experimental/jolli/session/${SESSION}/share`)
      return Response.json({
        status: "unsynced",
        courseId: "210",
        courseCode: "MATH 210",
        readers: [],
        members: [],
        classSize: 0,
        roster: "ok",
      })

    if (
      request.method === "POST" &&
      path.startsWith("/api/experimental/jolli/course/") &&
      path.endsWith("/group-chat")
    ) {
      setCalls("openTask", (count) => count + 1)
      gateway.chat = true

      return Response.json({ status: "ok", createdId: CHAT })
    }

    if (request.method === "GET" && path === groupChat)
      return Response.json({
        status: "ok",
        source: "server",
        owner: OWNER,
        enabledCourseIds: ["210"],
        chats: gateway.chat
          ? [
              {
                id: CHAT,
                title: "Proof group · First proof",
                courseId: "210",
                courseCode: "MATH 210",
                updatedAt: "2026-12-19T08:00:00.000Z",
                participantCount: 2,
                unreadCount: 0,
                processing: false,
                ownership: "group",
              },
            ]
          : [],
      })

    const [, id, rest, item, action] = path.slice(groupChat.length).split("/").map(decodeURIComponent)

    if (id !== CHAT || !gateway.chat) {
      if (path.startsWith(groupChat)) return Response.json({ status: "ok" })

      throw new Error(`Unexpected share fixture request: ${request.method} ${path}`)
    }

    if (request.method === "GET" && rest === undefined)
      return Response.json({
        status: "ok",
        source: "server",
        owner: OWNER,
        chat: {
          id: CHAT,
          title: "Proof group · First proof",
          viewerId: 1,
          webBaseUrl: "https://school.jolli.ai/t/school/o/math",
          courseId: "210",
          access: "participant",
          processing: false,
          locked: gateway.locked,
          group: {
            assignmentGroupId: 12,
            participants: [
              { userId: 1, name: "Ada" },
              { userId: 2, name: "Sam" },
            ],
            formerPeople: [],
            aliases: [],
            assignmentChat: { kind: "task", writeRefusal: null, writeRefreshAfterMs: null },
          },
          messages: [
            ...cards.map(message),
            ...Array.from({ length: gateway.replies }, (_, index) => ({
              kind: "message",
              id: 1000 + index,
              seq: 1000 + index,
              turnId: 1000 + index,
              role: "assistant",
              content: "Proof step " + (index + 1) + ".",
              timestamp: "2026-12-19T08:01:00.000Z",
            })),
          ],
        },
      })

    if (request.method === "POST" && rest === "messages") {
      // SAFETY: the only poster is the plugin's own groupChat.post, which sends this body.
      const body = (await request.json()) as { clientRequestId: string; sharedSessionId?: string }
      setCalls("posts", (posts) => [...posts, body.clientRequestId])

      // The gateway answers a request it has seen with the card it wrote then, never a second.
      if (body.sharedSessionId === SESSION && !cards.some((card) => card.request === body.clientRequestId))
        cards.push({ messageId: cards.length + 1, request: body.clientRequestId, state: "live", messageCount: 4 })

      if (gateway.dropNextPost) {
        gateway.dropNextPost = false

        return Response.json({ status: "unreachable" })
      }

      return Response.json({ status: "ok" })
    }

    if (request.method === "GET" && rest === "shared-session") {
      const readable = item === SESSION && cards.some((card) => card.state !== "withdrawn") && !gateway.refuseNextRead

      gateway.refuseNextRead = false

      return Response.json(
        readable
          ? { status: "ok", sharedSession: sharedSession() }
          : { status: "refused", httpStatus: 404, code: "shared_session_not_found" },
      )
    }

    if (request.method === "POST" && rest === "cards" && action === "withdraw") {
      setCalls("withdrawals", (count) => count + 1)
      const card = cards.find((entry) => entry.messageId === Number(item))

      if (gateway.refuseNextWithdraw || gateway.locked || !card) {
        gateway.refuseNextWithdraw = false

        return Response.json({ status: "refused", httpStatus: 403, code: "card_not_withdrawable" })
      }

      card.state = "withdrawn"

      return Response.json({ status: "ok" })
    }

    if (rest === "voice" && item === "read-aloud") {
      const body = await request.json()

      if (body.messageId !== 999 + gateway.replies || (body.segment === 1 && body.narrationVersion !== "sample"))
        return new Response(null, { status: 400 })
      setCalls("segments", (segments) => [...segments, body.segment])

      return new Response(voiceWav([new Float32Array(4800)], 16000), {
        headers: { "X-Voice-Narration-Version": "sample", "X-Voice-Segment-Count": "2" },
      })
    }

    if (rest === "voice" && item === "session" && request.method === "DELETE") {
      setCalls("stopped", (count) => count + 1)

      return new Response(null, { status: 204 })
    }

    if (rest === "features")
      return Response.json({ status: "ok", resource: { input: true, readAloud: gateway.replies > 0 } })

    return Response.json({ status: "ok" })
  }

  // The course-task RPC as Core answers it for the session's task at a group's assignment.
  const call = async (method: string) => {
    if (method === "get") return { assignmentId: "school:math:2", partId: "school:math:5" }

    await gateway.heldReads?.promise
    // Counted as answered: a read held back has not told the panel anything yet.
    setCalls("reads", (count) => count + 1)

    const standing = cards.filter((card) => card.state !== "withdrawn")

    const task = {
      title: "Task 1 · First proof",
      partId: "school:math:5",
      groupChatID: gateway.chat && !gateway.unnamed ? CHAT : null,
      // The RPC answer is decoded as it is, so a card with no freeze leaves the key out rather than holding undefined.
      sharedCards: standing.map((card) => {
        const shared: Pick<Card, "state" | "frozenAt"> & { sessionID: string } = {
          sessionID: SESSION,
          state: card.state,
        }

        if (card.frozenAt) shared.frozenAt = card.frozenAt

        return shared
      }),
    }

    return {
      assignment: {
        id: "school:math:2",
        courseId: "210",
        courseCode: "MATH 210",
        title: "Group proofs",
        dueAt: null,
        stopAtDue: false,
        tasksHandedIn: gateway.handedIn ? 1 : 0,
        tasksTotal: 1,
      },
      group: { id: 12, name: "Proof group", members: ["Ada", "Sam"], lines: [], submitted: [] },
      tasks: gateway.handedIn
        ? []
        : [{ ...task, assistantId: "school:math:3", model: { providerID: "fixture", id: "fixture" } }],
      unavailable: gateway.handedIn
        ? [
            {
              ...task,
              standing: { kind: "handed-in", optional: false, handedInAt: "2026-12-19T09:00:00.000Z" },
              readOnly: true,
            },
          ]
        : [],
      turnIn: { status: "blocked", message: "Complete the tasks first." },
    }
  }

  const setup: Plugin.Setup<typeof definition> = (ctx) => {
    const client = OpenCode.make({
      baseUrl: "http://jolli-share-to-group.fixture",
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
      url: "http://jolli-share-to-group.fixture",
      client,
      data,
      local: true,
      builtin: true,
      compatible: true,
      connected: true,
    }

    // Toasts are kept on the page, where the test reads them and runs their actions.
    const context = {
      ...ctx,
      serverFetch: (_server: string, path: string, init?: RequestInit) =>
        answer(new Request(new URL(path, server.url), init)),
      toast: {
        show: (options: ToastOptions) => {
          setToasts((shown) => [...shown, options])

          return { dismiss() {} }
        },
      },
    }

    const courses = createCourseStore({
      server: () => server,
      enabled: () => true,
      memory: ctx.stores.memory,
      signal: ctx.signal,
    })

    const groups = createGroupChats({ server, courses, feed: createGroupFeedQueue() })

    const scope = createCourseScope({ ctx, server: () => server, courses })

    const navigation = createSidebarNavigation({
      ctx,
      server: () => server,
      scope,
      groups: () => groups,
      openGroup: setPage,
    })

    const groupShares = createGroupShares({
      ...ctx.storage,
      store: (key, options) => {
        const store = ctx.storage.store(key, options)

        return {
          get value() {
            return storageHeld() ? undefined : store.value
          },
          ready: () => !storageHeld() && store.ready(),
          update: store.update,
          set: store.set,
        }
      },
    })

    const [tick, setTick] = createSignal(0)
    let reads = 0

    refresh = () => setTick((value) => value + 1)
    update = () => groups.update()

    // The routed session's task, read as the plugin reads it, numbered by when each read started.
    const task = createLatest(tick, async () => {
      const read = ++reads
      const heading = await readTaskHeading({ call, sessionID: SESSION, courseId: "210" })

      return heading ? { courseId: "210", heading, read } : undefined
    })

    createKeyed(
      () => task.latest,
      (latest) => groupShares.settle({ sessionID: SESSION, card: latest.heading.share?.card, read: latest.read }),
    )

    // SAFETY: the Share panel reads only the session's key, id and server.
    // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- see SAFETY above
    const session = { key: "sidecar\u0000ses_fixture1", id: SESSION, server } as unknown as MountedSession

    ctx.add(BuiltinSlot, {
      at: "window.bottom",
      render: () => (
        <div data-testid="share-to-group" class="flex h-[720px] w-[1000px] gap-2 p-2">
          <div class="flex w-[320px] shrink-0 flex-col gap-2">
            <output aria-label="Current page">{page() ?? "Another page"}</output>
            <ul aria-label="Toasts">
              <For each={toasts()}>
                {(toast) => (
                  <li>
                    <span>{toast.title}</span>
                    <For each={toast.actions}>
                      {(action) => <button onClick={() => action.run()}>{action.label}</button>}
                    </For>
                  </li>
                )}
              </For>
            </ul>
            <Show when={sidebar()}>
              <div data-testid="group-sidebar">
                <JolliSidebar
                  ctx={ctx}
                  navigation={navigation}
                  courses={courses}
                  scope={scope}
                  groups={groups}
                  server={server}
                  openGroup={setPage}
                  startGroup={() => {}}
                  assignmentList={undefined}
                  newDraft={() => {}}
                  newSession={() => {}}
                  search={() => {}}
                  label={(session) => session.title ?? session.id}
                  assignmentsVersion={() => 0}
                  assignments={() => {}}
                />
              </div>
            </Show>
            <SharePanel
              ctx={context}
              session={session}
              shares={createShares()}
              account={OWNER}
              courses={courses}
              group={{
                shares: groupShares,
                chats: () => groups,
                task: () => task.latest,
                refresh: () => setTick((value) => value + 1),
                open: setPage,
              }}
            />
          </div>
          <Show when={page()}>
            <GroupWorkspace
              ctx={context}
              server={server}
              groups={groups}
              item={page()}
              course={undefined}
              open={setPage}
              close={() => setPage(undefined)}
              withdrew={(sessionID) => {
                groupShares.forget(sessionID)
                refresh?.()
              }}
            />
          </Show>
        </div>
      ),
    })
    void data.location.integration.sync()
  }

  const host = mount({
    definitions: [{ ...definition, id: "jolli-share-to-group-fixture", windowEntry: async () => ({ default: setup }) }],
  })

  host.release()

  return {
    ...host,
    calls: () => ({ ...calls, posts: [...calls.posts], segments: [...calls.segments] }),
    cards: () => cards.map((card) => card.state),
    /** The next post's card goes through, but its answer never arrives. */
    dropNextPost: () => {
      gateway.dropNextPost = true
    },
    /** The gateway turns down the next withdrawal. */
    refuseNextWithdraw: () => {
      gateway.refuseNextWithdraw = true
    },
    /** The gateway turns down the next read of a card's session. */
    refuseNextRead: () => {
      gateway.refuseNextRead = true
    },
    /** Task reads stop naming the task chat, as for a course in the student's own org. */
    unnameChat: () => {
      gateway.unnamed = true
    },
    /** The kept request ids read as still loading until released. */
    holdStorage: () => setStorageHeld(true),
    releaseStorage: () => setStorageHeld(false),
    /** Task reads wait until released, as a slow gateway's would. */
    reply: (count: number) => {
      gateway.replies += count
      update?.()
    },
    appendMessage: () => {
      for (const card of cards) if (card.state === "live") card.messageCount++
    },
    holdReads: () => {
      gateway.heldReads = Promise.withResolvers<void>()
    },
    releaseReads: () => {
      gateway.heldReads?.resolve()
      gateway.heldReads = undefined
    },
    /**
     * The group hands the task in: every standing card is frozen as of then and the chat is locked. A reopened task
     * (`handedIn` false) can be shared again.
     */
    handIn: (handedIn: boolean) => {
      cards.forEach((card) => {
        if (card.state === "live") Object.assign(card, { state: "frozen", frozenAt: "2026-12-19T09:00:00.000Z" })
      })
      gateway.handedIn = handedIn
      gateway.locked = handedIn
    },
    /** Reads the task and the chat again, as the plugin does when the session goes idle or a live change comes. */
    refresh: () => {
      refresh?.()
      update?.()
    },
    sidebar: () => {
      setPage(undefined)
      setSidebar(true)
      update?.()
    },
    open: (id: string) => setPage(id),
  }
}

export const SHARE_FIXTURE = { chat: CHAT, session: SESSION }
