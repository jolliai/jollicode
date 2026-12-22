import { Approver } from "@opencode-ai/core/permission/approver"
import { describe, expect } from "bun:test"
import { Effect, Fiber, Scope } from "effect"
import { TestClock } from "effect/testing"
import { it } from "./lib/effect"

const client = (directory?: string, sessions?: readonly string[]) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make()
    yield* Approver.connect({ directory, sessions }).pipe(Scope.provide(scope))
    return Scope.close(scope, Effect.runSyncExit(Effect.void))
  })

/** Whether waiting for an answer in `directory` ended within `duration`. */
const ends = (duration: string, directory = "/a") =>
  Effect.gen(function* () {
    const fiber = yield* Approver.absent({ directory }).pipe(Effect.forkChild({ startImmediately: true }))
    yield* TestClock.adjust(duration as "1 second")
    const ended = fiber.pollUnsafe() !== undefined
    yield* Fiber.interrupt(fiber)
    return ended
  })

// Clients are known to the whole process and each test has its own clock, so each test has its own directory, and the one
// with a client for every directory comes last.
describe("clients that answer permission requests", () => {
  it.effect("nobody answers when none ever connected, or only one for another directory", () =>
    Effect.gen(function* () {
      expect(yield* ends("0 seconds")).toBe(true)
      const leave = yield* client("/b")
      expect(yield* ends("0 seconds")).toBe(true)
      yield* leave
    }),
  )

  it.effect("the last one that left may come back within 30 seconds", () =>
    Effect.gen(function* () {
      const first = yield* client("/c")
      const second = yield* client("/c")
      const waiting = yield* Approver.absent({ directory: "/c" }).pipe(Effect.forkChild({ startImmediately: true }))
      yield* first
      yield* TestClock.adjust("5 minutes")
      yield* second
      yield* TestClock.adjust("29 seconds")
      expect(waiting.pollUnsafe()).toBeUndefined()

      const third = yield* client("/c")
      yield* TestClock.adjust("5 minutes")
      expect(waiting.pollUnsafe()).toBeUndefined()

      yield* third
      yield* TestClock.adjust("10 seconds")
      // Asked while nobody is connected, but someone was a moment ago.
      expect(yield* ends("19 seconds", "/c")).toBe(false)
      expect(waiting.pollUnsafe()).toBeUndefined()
      yield* TestClock.adjust("1 second")
      yield* Fiber.join(waiting)
      expect(yield* ends("0 seconds", "/c")).toBe(true)
    }),
  )

  it.effect("a client that shows some sessions answers for those only", () =>
    Effect.gen(function* () {
      const leave = yield* client(undefined, ["a"])
      expect(yield* Approver.present({ directory: "/s", sessions: ["a"] })).toBe(true)
      expect(yield* Approver.present({ directory: "/s", sessions: ["child", "a"] })).toBe(true)
      expect(yield* Approver.present({ directory: "/s", sessions: ["b"] })).toBe(false)
      expect(yield* Approver.present({ directory: "/s" })).toBe(false)
      yield* leave
      yield* TestClock.adjust("1 minute")
      expect(yield* Approver.present({ directory: "/s", sessions: ["a"] })).toBe(false)
    }),
  )

  it.effect("a client answers only the kind of request that its route is for", () =>
    Effect.gen(function* () {
      const asked = { directory: "/n", sessions: ["n"] }
      const older = yield* client("/n")
      expect(yield* Approver.present(asked)).toBe(true)
      expect(yield* Approver.present({ ...asked, native: true })).toBe(false)
      yield* older
      yield* TestClock.adjust("1 minute")
      const scope = yield* Scope.make()
      yield* Approver.connect({ directory: "/n", native: true }).pipe(Scope.provide(scope))
      expect(yield* Approver.present(asked)).toBe(false)
      expect(yield* Approver.present({ ...asked, native: true })).toBe(true)
      yield* Scope.close(scope, Effect.runSyncExit(Effect.void))
      yield* TestClock.adjust("1 minute")
      expect(yield* Approver.present({ ...asked, native: true })).toBe(false)
    }),
  )

  it.effect("tells another server which clients there are, and when that changes", () =>
    Effect.gen(function* () {
      const elsewhere = new Set(["c"])
      const select = (sessions: readonly string[]) => Effect.sync(() => sessions.filter((id) => !elsewhere.has(id)))
      const next = (value: string | undefined) =>
        Approver.changedFrom(value, select).pipe(Effect.forkChild({ startImmediately: true }))
      // Longer than the clients of the tests before this one may come back.
      yield* TestClock.adjust("1 minute")
      expect(yield* Approver.forwarded(select)).toBeUndefined()
      const none = yield* next(undefined)
      // It gets the events of one directory of this server only.
      yield* client("/d")
      const other = yield* client(undefined, ["c"])
      expect(yield* Approver.forwarded(select)).toBeUndefined()
      expect(none.pollUnsafe()).toBeUndefined()
      const leave = yield* client(undefined, ["b", "a"])
      yield* Fiber.join(none)
      expect(yield* Approver.forwarded(select)).toBe("a,b")
      expect(Approver.declared({ "x-jolli-approver": "a,b" })).toEqual({ sessions: ["a", "b"] })
      const moved = yield* next("a,b")
      elsewhere.clear()
      yield* Approver.reselect
      yield* Fiber.join(moved)
      expect(yield* Approver.forwarded(select)).toBe("a,b,c")
      yield* other
      const some = yield* next("a,b,c")
      const all = yield* client()
      yield* Fiber.join(some)
      expect(yield* Approver.forwarded(select)).toBe("1")
      expect(Approver.declared({ "x-jolli-approver": "1" })).toEqual({})
      expect(Approver.declared({})).toBeUndefined()
      yield* leave
      const gone = yield* next("1")
      yield* all
      yield* TestClock.adjust("29 seconds")
      expect(gone.pollUnsafe()).toBeUndefined()
      yield* TestClock.adjust("1 second")
      yield* Fiber.join(gone)
      expect(yield* Approver.forwarded(select)).toBeUndefined()
    }),
  )

  it.effect("a connected client is waited for without a limit", () =>
    Effect.gen(function* () {
      for (const directory of [undefined, "/a"]) {
        const leave = yield* client(directory)
        expect(yield* ends("10 days")).toBe(false)
        yield* leave
        yield* TestClock.adjust("1 minute")
      }
    }),
  )
})
