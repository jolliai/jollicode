import { expect, jest, test } from "bun:test"
import { Jolli } from "@opencode/schema/jolli"
import type { Storage } from "@opencode/plugin/gui"
import {
  createGroupShares,
  groupShareFailure,
  groupShareTarget,
  SHARE_REQUESTS_LOAD_MS,
  shareSessionToGroup,
} from "./share-to-group"
import type { GroupResult } from "./group/types"

const CHAT = Jolli.GroupChatID.make("school:math:chat1")

// A share's request ids, as the window keeps them: one per chat, settled once a card is posted.
function requests() {
  const kept = new Map<string, string>()
  const settled: string[] = []

  return {
    settled,
    take: (chatID: string) => ({
      take: () => kept.get(chatID) ?? kept.set(chatID, `request-${kept.size + 1}`).get(chatID) ?? "",
      settle: () => void (settled.push(chatID), kept.delete(chatID)),
    }),
  }
}

test("opens the task chat only when no member has, and a retry after no answer posts with the same request", async () => {
  const kept = requests()
  const opened: string[] = []
  const posts: [string, string][] = []
  const answers: (GroupResult | undefined)[] = [undefined, { status: "ok" }]

  const share = (groupChatID: string | null) =>
    shareSessionToGroup({
      groupChatID,
      requests: kept.take,
      current: () => true,
      open: async () => (opened.push("open"), { status: "ok", createdId: CHAT }),
      post: async (chatID, request) => (posts.push([chatID, request]), answers.shift()),
    })

  expect(await share(null)).toEqual({ kind: "post-failed", answer: undefined })
  expect(await share(CHAT)).toEqual({ kind: "shared", chatID: CHAT })
  expect(opened).toEqual(["open"])
  expect(posts).toEqual([
    [CHAT, "request-1"],
    [CHAT, "request-1"],
  ])
  expect(kept.settled).toEqual([CHAT])
})

test("a share whose account changed while it was out tells nothing, and a chat that did not open posts nothing", async () => {
  const kept = requests()
  const posts: string[] = []
  const post = async (chatID: string) => (posts.push(chatID), { status: "ok" as const })

  expect(
    await shareSessionToGroup({
      groupChatID: CHAT,
      requests: kept.take,
      current: () => posts.length === 0,
      open: async () => undefined,
      post,
    }),
  ).toEqual({ kind: "stale" })

  const refused = { status: "refused", httpStatus: 403, message: "The task chat is closed." } as const

  expect(
    await shareSessionToGroup({
      groupChatID: null,
      requests: kept.take,
      current: () => true,
      open: async () => refused,
      post,
    }),
  ).toEqual({ kind: "open-failed", answer: refused })
  expect(posts).toEqual([CHAT])
})

// Window storage as `Persisted` documents it: undefined until loaded, writes wait for load and apply in call order,
// `set` replaces the whole value and `update` edits it in place.
function loadingStorage(stored: Record<string, { id: string; at: number }>) {
  const writes: ((value: typeof stored) => typeof stored)[] = []
  const state = { loaded: false, value: stored }

  // SAFETY: the window's sharing reads only `store` and its `value`, `ready`, `set` and `update`.
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- see SAFETY above
  const storage = {
    store: () => {
      const write = (apply: (typeof writes)[number]) => {
        if (!state.loaded) return void writes.push(apply)

        state.value = apply(state.value)
      }

      return {
        get value() {
          return state.loaded ? state.value : undefined
        },
        ready: () => state.loaded,
        set: (next: typeof stored) => write(() => next),
        update: (mutate: (draft: typeof stored) => void) =>
          write((value) => {
            const draft = structuredClone(value)

            mutate(draft)

            return draft
          }),
      }
    },
  } as unknown as Storage

  return {
    storage,
    load: () => {
      state.loaded = true
      state.value = writes.splice(0).reduce((value, apply) => apply(value), state.value)
    },
    stored: () => state.value,
  }
}

test("no share starts before the kept ids load, and one then reuses the id another window keeps", () => {
  // Window A posted a card with no answer yet and keeps its request id.
  const kept = loadingStorage({ "server:chat:s1": { id: "request-a", at: Date.now() } })
  const shares = createGroupShares(kept.storage)
  const same = shares.requests({ server: "server", chatID: "chat", sessionID: "s1" })
  const other = shares.requests({ server: "server", chatID: "chat", sessionID: "s2" })

  // Taken now, an id would miss window A's and post a second card.
  expect(shares.ready()).toBe(false)

  kept.load()

  expect(shares.ready()).toBe(true)
  expect(same.take()).toBe("request-a")

  // Another session's share writes its own id and leaves window A's.
  const id = other.take()

  expect(kept.stored()).toEqual({
    "server:chat:s1": { id: "request-a", at: expect.any(Number) },
    "server:chat:s2": { id, at: expect.any(Number) },
  })

  other.settle()

  expect(Object.keys(kept.stored())).toEqual(["server:chat:s1"])
})

test("a store whose read failed lets shares go after the load deadline, and a retry in the window reuses its id", () => {
  jest.useFakeTimers()

  try {
    // A failed read never loads: `ready()` stays false.
    const kept = loadingStorage({})
    const shares = createGroupShares(kept.storage)
    const same = shares.requests({ server: "server", chatID: "chat", sessionID: "s1" })
    const other = shares.requests({ server: "server", chatID: "chat", sessionID: "s2" })

    jest.advanceTimersByTime(SHARE_REQUESTS_LOAD_MS - 1)
    expect(shares.ready()).toBe(false)

    jest.advanceTimersByTime(1)
    expect(shares.ready()).toBe(true)

    // A retry after no answer goes with the first id, so the gateway answers with the card it wrote.
    const first = same.take()

    expect(same.take()).toBe(first)
    expect(other.take()).not.toBe(first)

    // Once posted, the id is let go: a later share goes with a new one.
    same.settle()

    expect(same.take()).not.toBe(first)
  } finally {
    jest.useRealTimers()
  }
})

test("ids taken past the load deadline stay in the window and leave the id another window keeps", () => {
  jest.useFakeTimers()

  try {
    // Window A posted a card with no answer yet; this window's read of its id is slow.
    const stored = { "server:chat:s1": { id: "request-a", at: Date.now() } }
    const kept = loadingStorage(stored)
    const shares = createGroupShares(kept.storage)
    const same = shares.requests({ server: "server", chatID: "chat", sessionID: "s1" })

    jest.advanceTimersByTime(SHARE_REQUESTS_LOAD_MS)
    const first = same.take()

    same.settle()
    const second = same.take()

    kept.load()

    // Nothing this window took or let go waited for the load to land over window A's id.
    expect(kept.stored()).toEqual(stored)
    // This window's retry still goes with the id its post went with.
    expect(same.take()).toBe(second)
    expect(second).not.toBe(first)

    // Letting it go leaves window A's id, which this window never wrote.
    same.settle()

    expect(kept.stored()).toEqual(stored)
  } finally {
    jest.useRealTimers()
  }
})

test("tells a refused share in the plugin's words, the gateway's, or as one to try again", () => {
  expect(groupShareFailure({ status: "refused", httpStatus: 403, code: "session_not_shareable" })).toEqual({
    key: "groupChat.refusal.sessionNotShareable",
  })
  // A gateway that predates cards drops the session and refuses the empty message.
  expect(groupShareFailure({ status: "refused", httpStatus: 400, message: "Message is required" })).toEqual({
    key: "groupShare.unsupported",
  })
  expect(groupShareFailure({ status: "refused", httpStatus: 409, code: "x", message: "Ask later." })).toEqual({
    message: "Ask later.",
  })
  expect(groupShareFailure(undefined)).toEqual({ key: "groupShare.failed" })
  expect(groupShareFailure({ status: "unreachable" })).toEqual({ key: "groupShare.failed" })
})

test("a task's chat closes at its own due date or the assignment's, whichever is first, and never where work isn't stopped", () => {
  const dueAt = "2026-12-20T09:00:00.000Z"
  const own = "2026-12-13T09:00:00.000Z"

  const closesAt = (stopAtDue: boolean, taskDue?: string | null) =>
    groupShareTarget({
      assignmentId: "a1",
      sessionID: "s1",
      task: { partId: "p1", groupChatID: null, dueAt: taskDue },
      group: { id: 1, name: "Team 3", members: ["Ana"], lines: [], submitted: [] },
      assignment: {
        id: "a1",
        courseId: "c1",
        courseCode: "MATH",
        title: "Practice",
        dueAt,
        stopAtDue,
        tasksHandedIn: 0,
        tasksTotal: 1,
      },
    })?.closesAt

  expect(closesAt(true, own)).toBe(own)
  expect(closesAt(true)).toBe(dueAt)
  expect(closesAt(true, null)).toBe(dueAt)
  expect(closesAt(true, "2026-12-27T09:00:00.000Z")).toBe(dueAt)
  expect(closesAt(false, own)).toBeNull()
})
