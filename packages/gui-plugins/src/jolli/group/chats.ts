import { createKeyed, createLatest, type ServerRef } from "@opencode/plugin/gui"
import { Jolli } from "@opencode/schema/jolli"
import { Option, Schema } from "effect"
import { batch, createMemo, createSignal, onCleanup } from "solid-js"
import { READ_TIMEOUT_MS, type CourseStore } from "../course-store"
import type { createGroupFeedQueue } from "./feed"
import { createGroupFollow, followRead } from "./follow-machine"
import type { GroupResult } from "./types"

const chatID = Schema.decodeUnknownOption(Jolli.GroupChatID)

/** One authenticated directory and stream shared by the sidebar and the current group route. */
export function createGroupChats(props: {
  readonly server: ServerRef
  readonly courses: CourseStore
  readonly feed: ReturnType<typeof createGroupFeedQueue>
}) {
  const api = () => props.server.client.experimental.jolli.groupChat
  const [item, select] = createSignal<string>()

  const selected = () => Option.getOrUndefined(chatID(item()))
  const [revision, setRevision] = createSignal(0)
  const [listTick, setListTick] = createSignal(0)
  const [chatTick, setChatTick] = createSignal(0)
  const [streamTick, setStreamTick] = createSignal(0)
  const [live, setLive] = createSignal(false)
  const [watch, setWatch] = createSignal<() => void>()
  const [revoked, setRevoked] = createSignal<ReadonlySet<string>>(new Set())

  const activeChat = () => {
    const id = selected()

    if (id && !revoked().has(id)) return id
  }

  const [partial, setPartial] = createSignal("")
  let listTimer: ReturnType<typeof setTimeout> | undefined
  let chatTimer: ReturnType<typeof setTimeout> | undefined

  const signalOf = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(READ_TIMEOUT_MS)])

  // The open chat is read and watched again on its own when either did not get through, and at its write boundary.
  const follow = createGroupFollow({
    read: () => setChatTick((value) => value + 1),
    watch: () => (live() ? watch()?.() : setStreamTick((value) => value + 1)),
    visible: () => document.visibilityState === "visible",
  })

  const shown = () => {
    if (document.visibilityState === "visible") follow.dispatch({ type: "shown" })
  }

  document.addEventListener("visibilitychange", shown)
  onCleanup(() => document.removeEventListener("visibilitychange", shown))

  const reset = () =>
    batch(() => {
      setRevision((value) => value + 1)
      setRevoked(new Set<string>())
      setPartial("")
    })

  const refreshList = () => {
    listTimer ??= setTimeout(() => {
      listTimer = undefined
      setListTick((value) => value + 1)
    }, 250)
  }

  const refreshChat = () => {
    chatTimer ??= setTimeout(() => {
      chatTimer = undefined
      setChatTick((value) => value + 1)
    }, 250)
  }

  const list = createLatest(
    () => ({ revision: revision(), tick: listTick(), client: props.server.client }),
    async (key, signal) => ({
      revision: key.revision,
      result: await key.client.experimental.jolli.groupChat.list({}, { signal: signalOf(signal) }),
    }),
  )

  const opened = createLatest(
    () => {
      const id = selected()

      return id && !revoked().has(id)
        ? { id, revision: revision(), tick: chatTick(), client: props.server.client }
        : undefined
    },
    async (key, signal) => {
      const result = await key.client.experimental.jolli.groupChat
        .get({ chatID: key.id }, { signal: signalOf(signal) })
        .catch((cause: unknown) => {
          if (!signal.aborted) follow.dispatch(followRead(key.id, undefined))
          throw cause
        })

      if (!signal.aborted) follow.dispatch(followRead(key.id, result))

      return { id: key.id, revision: key.revision, result }
    },
  )

  const listing = createMemo(() => (list.latest?.revision === revision() ? list.latest.result : undefined))
  const owner = () => listing()?.owner

  const revoke = (id: string) => {
    setRevoked((previous) => new Set([...previous, id]))

    if (id === selected()) setPartial("")
  }

  const accept = (result: GroupResult, id?: string) => {
    if (result.status === "signed-out") {
      reset()
      void props.courses.refresh()
    }

    if (result.status === "revoked" && id) revoke(id)

    return result.status === "ok"
  }

  // A list response has no user data after the server loses its account.
  createKeyed(
    () => listing()?.status === "signed-out",
    () => void props.courses.refresh(),
  )

  const room = createMemo(() => {
    const id = selected()
    const entry = opened.latest
    const current = id && entry?.id === id && entry.revision === revision() ? entry.result : undefined

    // A valid list and open must identify the same viewer. This also catches a missed reset during reconnection.
    return id && !revoked().has(id) && owner() && current?.owner === owner() && current?.status === "ok"
      ? current
      : undefined
  })

  createKeyed(() => {
    const entry = opened.latest

    if (entry && entry.id === selected() && entry.revision === revision() && entry.result.status === "revoked")
      return entry.id
  }, revoke)
  createKeyed(
    () => {
      const chat = activeChat()

      if (chat) return { chat, revision: revision() }
    },
    (key) => {
      follow.dispatch({ type: "start", chat: key.chat })
      onCleanup(() => follow.dispatch({ type: "stop" }))
    },
    { equals: (previous, next) => previous.chat === next.chat && previous.revision === next.revision },
  )
  createKeyed(
    () => ({ id: activeChat(), watch: watch() }),
    (active) => {
      setPartial("")
      active.watch?.()
    },
  )
  createKeyed(
    () => (props.server.connected ? { client: props.server.client, attempt: streamTick() } : undefined),
    ({ client }) => {
      const connection = new AbortController()
      void props.feed({
        client,
        signal: connection.signal,
        current: activeChat,
        selectWatch: (select) => setWatch(() => select),
        list: refreshList,
        refresh: refreshChat,
        reset,
        revoked: revoke,
        connection: setLive,
        watching: (chat) => follow.dispatch({ type: "watching", chat }),
        watched: (chat, ok) => follow.dispatch({ type: "watched", chat, ok }),
        answer: (event) => {
          if (event.reset) setPartial("")

          if (event.content) setPartial((text) => (text + event.content).slice(-64_000))
        },
      })
      onCleanup(() => {
        connection.abort()
        setWatch(undefined)
      })
    },
  )
  onCleanup(() => {
    clearTimeout(listTimer)
    clearTimeout(chatTimer)
  })
  createKeyed(
    () => !room()?.chat?.processing,
    () => setPartial(""),
  )

  const rows = createMemo(() => {
    const result = listing()

    return result?.owner ? (result.chats ?? []).filter((chat) => !revoked().has(chat.id)) : []
  })

  const enabledCourses = () =>
    props.courses.catalog.courses.filter((entry) => listing()?.enabledCourseIds?.includes(entry.id))

  const retry = () => {
    refreshList()
    refreshChat()

    if (!live()) setStreamTick((value) => value + 1)
  }

  const update = () => {
    refreshList()
    refreshChat()
  }

  /** Opens the group's task chat at a task, which the gateway makes the first time; an opened chat joins the list. */
  const openTask = async (
    input: { readonly courseId: string; readonly assignmentId: string; readonly partId: string },
    signal: AbortSignal,
  ) => {
    const response = await api().openTask(input, { signal: signalOf(signal) })

    if (!signal.aborted && accept(response) && response.createdId) refreshList()

    return response
  }

  return {
    server: props.server,
    api,
    select,
    selected,
    rows,
    room,
    live,
    listing,
    opened,
    enabledCourses,
    partial,
    accept,
    retry,
    update,
    openTask,
  }
}

export type GroupChats = ReturnType<typeof createGroupChats>
