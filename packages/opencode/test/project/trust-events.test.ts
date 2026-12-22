import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { GlobalBus } from "../../src/bus/global"
import { TrustEvents } from "../../src/project/trust-events"
import { it } from "../lib/effect"

describe("TrustEvents.report", () => {
  it.live("tells the user in the terminal what they wait for before there is a screen", () =>
    Effect.gen(function* () {
      const lines: string[] = []
      const emit = (step: TrustEvents.Step) =>
        GlobalBus.emit("event", {
          directory: "/p",
          payload: { type: "project.preparing", properties: { directory: "/p", step } },
        })
      const result = yield* Effect.promise(() =>
        TrustEvents.report(
          async () => {
            emit("installing")
            emit("done")
            return "config"
          },
          (line) => lines.push(line),
        ),
      )
      expect(result).toBe("config")
      emit("checking")
      expect(lines).toEqual(["Installing the project's dependencies…"])
    }),
  )
})
