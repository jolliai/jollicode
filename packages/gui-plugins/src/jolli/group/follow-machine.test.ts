import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test"
import { createGroupFollow, followRead, initialFollow, transitionFollow } from "./follow-machine"
import type { GroupChat, GroupResult } from "./types"

const CHAT = "school:course:chat"

/** A follow on one chat whose reads and watches are counted; a watch it asks for goes out as the feed's would. */
function counted() {
  const asked = { reads: 0, watches: 0 }
  const page = { visible: true }

  const follow = createGroupFollow({
    read: () => asked.reads++,
    watch: () => {
      asked.watches++
      follow.dispatch({ type: "watching", chat: CHAT })
    },
    visible: () => page.visible,
  })

  follow.dispatch({ type: "start", chat: CHAT })

  return {
    asked,
    page,
    read: (result: GroupResult | undefined) => follow.dispatch(followRead(CHAT, result)),
    watching: () => follow.dispatch({ type: "watching", chat: CHAT }),
    watched: (ok: boolean) => follow.dispatch({ type: "watched", chat: CHAT, ok }),
    follow,
  }
}

function chat(access: GroupChat["access"], writeRefreshAfterMs: number | null = null): GroupChat {
  return {
    id: CHAT,
    title: "Task chat",
    viewerId: 1,
    courseId: "school:course:1",
    access,
    processing: false,
    group: {
      participants: [],
      formerPeople: [],
      aliases: [],
      assignmentChat: { kind: "task", writeRefreshAfterMs },
    },
    messages: [],
  }
}

const reached: GroupResult = { status: "ok", source: "server", chat: chat("participant") }

const unreachable: GroupResult = { status: "unreachable" }

const boundary = (delay: number | null, access: GroupChat["access"] = "participant"): GroupResult => ({
  status: "ok",
  source: "server",
  chat: chat(access, delay),
})

describe("an open group chat reading and following its chat again on its own", () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  test("a read that did not get through is read again, sooner at first", () => {
    const page = counted()
    page.read(unreachable)
    jest.advanceTimersByTime(1_999)
    expect(page.asked.reads).toBe(0)
    jest.advanceTimersByTime(1)
    expect(page.asked.reads).toBe(1)
    page.read(undefined)
    jest.advanceTimersByTime(3_999)
    expect(page.asked.reads).toBe(1)
    jest.advanceTimersByTime(1)
    expect(page.asked.reads).toBe(2)
    page.read(reached)
    jest.advanceTimersByTime(120_000)
    expect(page.asked.reads).toBe(2)
  })

  test("an offline copy and a refusal that passes count as not reached; a lasting refusal does", () => {
    for (const result of [
      { status: "ok", source: "cache", chat: chat("participant") },
      { status: "refused", httpStatus: 429 },
      { status: "refused", httpStatus: 403, code: "account_changed" },
    ] satisfies GroupResult[]) {
      expect(followRead(CHAT, result)).toMatchObject({ reached: false })
    }

    expect(followRead(CHAT, { status: "refused", httpStatus: 403, code: "not_allowed" })).toMatchObject({
      reached: true,
    })
  })

  test("backs off to a minute at most", () => {
    const page = counted()
    const waits: number[] = []

    for (let round = 0; round < 7; round++) {
      page.read(unreachable)
      const before = page.asked.reads
      const started = Date.now()
      jest.advanceTimersToNextTimer()
      expect(page.asked.reads).toBe(before + 1)
      waits.push(Date.now() - started)
    }

    expect(waits).toEqual([2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000])
  })

  test("a first watch that failed is asked again with the read, even though the read got through", () => {
    const page = counted()
    page.read(reached)
    page.watching()
    page.watched(false)
    jest.advanceTimersByTime(2_000)
    expect(page.asked).toEqual({ reads: 1, watches: 1 })
    // The read answers before the watch does: the wait is neither reset nor started again.
    page.read(reached)
    page.watched(true)
    jest.advanceTimersByTime(120_000)
    expect(page.asked).toEqual({ reads: 1, watches: 1 })
  })

  test("a watch that keeps failing backs off while reads keep getting through", () => {
    const page = counted()
    page.read(reached)
    page.watching()
    const waits: number[] = []

    for (let round = 0; round < 4; round++) {
      page.watched(false)
      const before = page.asked.watches
      const started = Date.now()
      jest.advanceTimersToNextTimer()
      expect(page.asked.watches).toBe(before + 1)
      waits.push(Date.now() - started)
      page.read(reached)
    }

    expect(waits).toEqual([2_000, 4_000, 8_000, 16_000])
  })

  test("a closed chat asks nothing more until another one starts", () => {
    const page = counted()
    page.read(unreachable)
    page.follow.dispatch({ type: "stop" })
    page.watched(false)
    page.read(unreachable)
    jest.advanceTimersByTime(120_000)
    expect(page.asked).toEqual({ reads: 0, watches: 0 })
    page.follow.dispatch({ type: "start", chat: CHAT })
    page.read(unreachable)
    jest.advanceTimersByTime(2_000)
    expect(page.asked).toEqual({ reads: 1, watches: 0 })
  })

  test("answers for another chat change nothing", () => {
    const page = counted()
    page.follow.dispatch(followRead("school:course:other", unreachable))
    page.follow.dispatch({ type: "watched", chat: "school:course:other", ok: false })
    jest.advanceTimersByTime(120_000)
    expect(page.asked).toEqual({ reads: 0, watches: 0 })
  })

  test("reads again at the current write boundary once, even if a newer read moves it", () => {
    const page = counted()
    page.read(boundary(3_000, "owner"))
    jest.advanceTimersByTime(500)
    page.read(boundary(3_000, "owner"))
    jest.advanceTimersByTime(2_999)
    expect(page.asked.reads).toBe(0)
    jest.advanceTimersByTime(1)
    expect(page.asked.reads).toBe(1)
    jest.advanceTimersByTime(5_000)
    expect(page.asked.reads).toBe(1)
  })

  test("a null boundary cancels a scheduled read", () => {
    const page = counted()
    page.read(boundary(3_000))
    page.read(boundary(null))
    jest.advanceTimersByTime(3_000)
    expect(page.asked.reads).toBe(0)
  })

  test("closing the chat cancels its pending write boundary", () => {
    const page = counted()
    page.read(boundary(3_000))
    page.follow.dispatch({ type: "stop" })
    page.read(boundary(3_000))
    jest.advanceTimersByTime(3_000)
    expect(page.asked.reads).toBe(0)
    page.follow.dispatch({ type: "start", chat: CHAT })
    page.read(boundary(3_000))
    jest.advanceTimersByTime(3_000)
    expect(page.asked.reads).toBe(1)
  })

  test("a reader does not wait for a write boundary and cancels the former participant's timer", () => {
    const page = counted()
    page.read(boundary(3_000))
    page.read(boundary(3_000, "reader"))
    jest.advanceTimersByTime(60_000)
    expect(page.asked.reads).toBe(0)
  })

  test("a boundary that stays due backs off until the server gives a new boundary", () => {
    const page = counted()

    for (const [index, expected] of [2_000, 4_000, 8_000].entries()) {
      page.read(boundary(0))
      jest.advanceTimersByTime(expected - 1)
      expect(page.asked.reads).toBe(index)
      jest.advanceTimersByTime(1)
      expect(page.asked.reads).toBe(index + 1)
    }

    page.read(boundary(3_000))
    jest.advanceTimersByTime(3_000)
    expect(page.asked.reads).toBe(4)
  })

  test("a hidden page waits to be shown instead of reading", () => {
    const page = counted()
    page.page.visible = false
    page.read(unreachable)
    jest.advanceTimersByTime(2_000)
    expect(page.asked.reads).toBe(0)
    page.read(boundary(0))
    jest.advanceTimersByTime(60_000)
    expect(page.asked.reads).toBe(0)
    page.page.visible = true
    page.follow.dispatch({ type: "shown" })
    expect(page.asked.reads).toBe(1)
    page.follow.dispatch({ type: "shown" })
    expect(page.asked.reads).toBe(1)
  })
})

describe("the follow machine", () => {
  test("a stopped follow ignores every answer and timer, writing no new state", () => {
    const state = initialFollow()

    for (const event of [
      followRead(CHAT, unreachable),
      { type: "watched", chat: CHAT, ok: false },
      { type: "elapsed", timer: "retry", hidden: false },
      { type: "shown" },
      { type: "stop" },
    ] as const) {
      const result = transitionFollow(state, event)
      expect(result.state).toBe(state)
      expect(result.effects).toEqual([])
    }
  })
})
