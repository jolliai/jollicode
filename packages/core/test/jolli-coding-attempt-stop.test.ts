import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { codingAttemptTracker, takeCodingAttemptStop } from "../src/jolli/coding-attempt-stop"

describe("coding attempt cancellation", () => {
  test("takes only the latest recorded attempt and only once", async () => {
    const tracker = codingAttemptTracker("latest-attempt")
    const reported: Array<string> = []
    tracker.record(Effect.sync(() => void reported.push("earlier")))
    tracker.record(Effect.sync(() => void reported.push("current")))

    await Effect.runPromise(takeCodingAttemptStop("latest-attempt"))
    tracker.record(Effect.sync(() => void reported.push("late continuation")))
    await Effect.runPromise(takeCodingAttemptStop("latest-attempt"))

    expect(reported).toEqual(["current"])
  })

  test("clears normally finished attempts without reporting a stop", async () => {
    const tracker = codingAttemptTracker("finished-attempt")
    const reported: Array<string> = []
    tracker.record(Effect.sync(() => void reported.push("finished")))
    tracker.clear()

    await Effect.runPromise(takeCodingAttemptStop("finished-attempt"))

    expect(reported).toEqual([])
  })

  test("an older runner's cleanup keeps the newer runner's attempt available", async () => {
    const older = codingAttemptTracker("overlapping-attempts")
    const newer = codingAttemptTracker("overlapping-attempts")
    const reported: Array<string> = []
    older.record(Effect.sync(() => void reported.push("older")))
    newer.record(Effect.sync(() => void reported.push("newer")))
    older.clear()

    await Effect.runPromise(takeCodingAttemptStop("overlapping-attempts"))

    expect(reported).toEqual(["newer"])
  })
})
