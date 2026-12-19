import { describe, expect, test } from "bun:test"
import { JolliToolActivityNotice } from "../src/tool-activity-notice.js"

type State = JolliToolActivityNotice.State
type Event = JolliToolActivityNotice.Event

const notice = (courseId: string, signIn = "sign-in-a"): JolliToolActivityNotice.Pending => ({
  courseId,
  version: 1,
  text: "Jolli Code sends your school an activity report.",
  signIn,
})

/** Replays events from the initial state, keeping every effect in order. */
function replay(events: readonly Event[], from: State = JolliToolActivityNotice.initial) {
  return events.reduce(
    (result, event) => {
      const next = JolliToolActivityNotice.transition(result.state, event)

      return { state: next.state, effects: [...result.effects, ...next.effects] }
    },
    { state: from, effects: [] as JolliToolActivityNotice.Effect[] },
  )
}

describe("checks", () => {
  test("a pending notice waits for a screen without dialogs, and only its confirm acknowledges it", () => {
    const result = replay([
      { type: "check", courseId: "org:101" },
      { type: "read", attempt: 1, notice: notice("org:101") },
      { type: "free" },
      { type: "confirmed", attempt: 1 },
      { type: "acknowledged", attempt: 1, recorded: true },
    ])

    expect(result.effects).toEqual([
      { type: "read", attempt: 1, courseId: "org:101" },
      { type: "show", attempt: 1, notice: notice("org:101") },
      { type: "acknowledge", attempt: 1, notice: notice("org:101") },
    ])
    expect(result.state).toEqual({ type: "idle", attempt: 1, dismissed: undefined })
  })

  test("a notice closed without its confirm is not acknowledged and stays viewable", () => {
    const result = replay([
      { type: "check", courseId: "org:101" },
      { type: "read", attempt: 1, notice: notice("org:101") },
      { type: "free" },
      { type: "closed", attempt: 1 },
    ])

    expect(result.effects.map((effect) => effect.type)).toEqual(["read", "show"])
    expect(JolliToolActivityNotice.viewable(result.state)).toEqual(notice("org:101"))

    const viewed = replay([{ type: "view" }, { type: "confirmed", attempt: 2 }], result.state)

    expect(viewed.effects).toEqual([
      { type: "show", attempt: 2, notice: notice("org:101") },
      { type: "acknowledge", attempt: 2, notice: notice("org:101") },
    ])
  })

  test("a refused or failed acknowledgement keeps the notice for the next check and the view-again entry", () => {
    const result = replay([
      { type: "check", courseId: "org:101" },
      { type: "read", attempt: 1, notice: notice("org:101") },
      { type: "free" },
      { type: "confirmed", attempt: 1 },
      { type: "acknowledged", attempt: 1, recorded: false },
    ])

    expect(result.state).toEqual({ type: "idle", attempt: 1, dismissed: notice("org:101") })
    expect(replay([{ type: "check", courseId: "org:101" }], result.state).effects).toEqual([
      { type: "read", attempt: 2, courseId: "org:101" },
    ])
  })

  test("nothing pending, or a failed read, ends the check without a dialog", () => {
    const result = replay([
      { type: "check", courseId: "org:101" },
      { type: "read", attempt: 1, notice: undefined },
      { type: "free" },
      { type: "view" },
    ])

    expect(result.effects).toEqual([{ type: "read", attempt: 1, courseId: "org:101" }])
    expect(result.state).toEqual({ type: "idle", attempt: 1, dismissed: undefined })
  })

  test("a check for the course in hand joins it, and one for another course runs after it", () => {
    const result = replay([
      { type: "check", courseId: "org:101" },
      { type: "check", courseId: "org:101" },
      { type: "check", courseId: "other:7" },
      { type: "check", courseId: "other:7" },
      { type: "read", attempt: 1, notice: notice("org:101") },
      { type: "free" },
      { type: "check", courseId: "org:101" },
      { type: "confirmed", attempt: 1 },
      { type: "acknowledged", attempt: 1, recorded: true },
    ])

    expect(result.effects).toEqual([
      { type: "read", attempt: 1, courseId: "org:101" },
      { type: "show", attempt: 1, notice: notice("org:101") },
      { type: "acknowledge", attempt: 1, notice: notice("org:101") },
      { type: "read", attempt: 2, courseId: "other:7" },
    ])
  })
})

describe("stale answers and exits", () => {
  test("another sign-in drops the read in flight and closes the notice on screen", () => {
    const reading = replay([{ type: "check", courseId: "org:101" }, { type: "reset" }])

    expect(replay([{ type: "read", attempt: 1, notice: notice("org:101") }], reading.state).state).toEqual(
      reading.state,
    )

    const showing = replay([
      { type: "check", courseId: "org:101" },
      { type: "read", attempt: 1, notice: notice("org:101") },
      { type: "free" },
      { type: "reset" },
      // The dialog the reset closed reports its own close, and a late confirm, under its old attempt.
      { type: "closed", attempt: 1 },
      { type: "confirmed", attempt: 1 },
    ])

    expect(showing.effects.map((effect) => effect.type)).toEqual(["read", "show", "hide"])
    expect(showing.state).toEqual({ type: "idle", attempt: 2 })
  })

  test("a confirm closes its dialog afterwards, and that close changes nothing", () => {
    const result = replay([
      { type: "check", courseId: "org:101" },
      { type: "read", attempt: 1, notice: notice("org:101") },
      { type: "free" },
      { type: "confirmed", attempt: 1 },
      { type: "closed", attempt: 1 },
    ])

    expect(result.state.type).toBe("acknowledging")
  })

  test("an event that does not apply returns the same state object", () => {
    const state = JolliToolActivityNotice.initial

    for (const event of [
      { type: "free" },
      { type: "view" },
      { type: "confirmed", attempt: 0 },
      { type: "closed", attempt: 0 },
      { type: "acknowledged", attempt: 0, recorded: true },
      { type: "read", attempt: 0, notice: undefined },
    ] satisfies Event[])
      expect(JolliToolActivityNotice.transition(state, event).state).toBe(state)
  })
})

describe("answers", () => {
  test("only a pending notice with a sign-in to hand back is shown", () => {
    const answer = { pending: true, version: 1, text: "notice", signIn: "sign-in-a" }

    expect(JolliToolActivityNotice.pendingOf("org:101", answer)).toEqual({
      courseId: "org:101",
      version: 1,
      text: "notice",
      signIn: "sign-in-a",
    })
    expect(JolliToolActivityNotice.pendingOf("org:101", { ...answer, pending: false })).toBeUndefined()
    expect(JolliToolActivityNotice.pendingOf("org:101", { ...answer, signIn: null })).toBeUndefined()
  })

  test("the driver hands back the sign-in it read, and a failed read or acknowledgement is only reported", async () => {
    const acknowledged: unknown[] = []
    const failures: string[] = []
    const shown: Array<{ confirmed: () => void; closed: () => void }> = []
    const reads = [
      Promise.reject(new Error("offline")),
      Promise.resolve({ pending: true, version: 1, text: "notice", signIn: "sign-in-a" }),
    ]
    const driver = JolliToolActivityNotice.createDriver({
      read: () => reads.shift() ?? Promise.reject(new Error("unexpected read")),
      acknowledge: (input) => {
        acknowledged.push(input)

        return acknowledged.length === 1 ? Promise.reject(new Error("busy")) : Promise.resolve({ acknowledged: true })
      },
      show: (_, answer) => void shown.push(answer),
      hide: () => {},
      changed: () => {},
      failed: (what) => void failures.push(what),
    })

    driver.dispatch({ type: "check", courseId: "org:101" })
    await Bun.sleep(0)
    expect(driver.state()).toMatchObject({ type: "idle" })

    driver.dispatch({ type: "check", courseId: "org:101" })
    await Bun.sleep(0)
    driver.dispatch({ type: "free" })
    shown[0].confirmed()
    shown[0].closed()
    await Bun.sleep(0)
    expect(driver.state()).toMatchObject({ type: "idle", dismissed: { signIn: "sign-in-a" } })

    driver.dispatch({ type: "view" })
    shown[1].confirmed()
    await Bun.sleep(0)
    expect(acknowledged).toEqual([
      { courseId: "org:101", version: 1, signIn: "sign-in-a" },
      { courseId: "org:101", version: 1, signIn: "sign-in-a" },
    ])
    expect(failures).toEqual(["read", "acknowledge"])
    expect(driver.state()).toEqual({ type: "idle", attempt: 3, dismissed: undefined })
  })
})
