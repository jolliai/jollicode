import { InputRenderable } from "@opentui/core"
import { expect, test } from "bun:test"
import { createAppFixture } from "./fixture/app"

test.each([false, true])("Restart service reports a reused owner instead of success (reused=%s)", async (reused) => {
  const calls: string[] = []
  await using setup = await createAppFixture({
    width: 110,
    height: 30,
    service: {
      reconnect: async () => ({ url: "http://127.0.0.1:1" }),
      restart: async (options) => {
        calls.push("restart")
        if (reused) options?.onReuse?.("0.1.2")
      },
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("commands"))
  setup.mockInput.pressKey("p", { ctrl: true })
  await setup.waitForFrame(
    (frame) => frame.includes("Commands") && setup.renderer.currentFocusedRenderable instanceof InputRenderable,
  )
  await setup.mockInput.typeText("Restart service")
  await setup.waitForFrame((frame) => frame.includes("Restart service"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) =>
    reused
      ? frame.includes("0.1.2 was reused; it was not") && frame.includes("restarted.")
      : frame.includes("Service restarted"),
  )
  expect(calls).toEqual(["restart"])
  if (reused) expect(setup.captureCharFrame()).not.toContain("Service restarted")
})
