import { InputRenderable, TextareaRenderable } from "@opentui/core"
import { expect, test } from "bun:test"
import { createAppFixture } from "../fixture/app"
import { directory, json } from "../fixture/tui-client"

test("the trust dialog resets to opening without running when the project changes", async () => {
  const decisions: unknown[] = []
  let fingerprint = "first"
  await using app = await createAppFixture({
    config: { animations: false },
    fetch: async (url, request) => {
      if (url.pathname !== "/api/experimental/project-trust") return
      if (request.method === "POST") {
        decisions.push(await request.json())
        return new Response(null, { status: 204 })
      }
      return json({
        location: { directory },
        data: {
          active: "restricted",
          state: "restricted",
          available: true,
          declined: decisions.length > 0,
          fingerprint,
          items: [{ kind: "plugin", path: `plugins/${fingerprint}.ts` }],
        },
      })
    },
  })
  await app.ready
  await app.waitForFrame((frame) => frame.includes("plugins/first.ts") && frame.includes("Don't run, open anyway"))
  app.mockInput.pressTab()
  app.mockInput.pressEnter()
  await app.renderOnce()
  expect(decisions).toEqual([])
  fingerprint = "second"
  app.events.emit({
    id: "evt_change",
    created: 0,
    type: "experimental.projectTrust.updated",
    location: { directory },
    data: {},
  })
  await app.waitForFrame((frame) => frame.includes("plugins/second.ts") && frame.includes("new list"))
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => !frame.includes("plugins/second.ts"))
  expect(decisions).toEqual([{ fingerprint: "second", decision: "declined" }])
})

test("closing the dialog while trust is being removed does not bring the question back", async () => {
  const response = Promise.withResolvers<Response>()
  const state = { trusted: true, reads: 0 }
  await using app = await createAppFixture({
    config: { animations: false },
    fetch: async (url, request) => {
      if (url.pathname !== "/api/experimental/project-trust") return
      if (request.method === "DELETE") {
        state.trusted = false
        return response.promise
      }
      if (!state.trusted) state.reads++
      const trust = state.trusted ? "trusted" : "restricted"
      return json({
        location: { directory },
        data: {
          active: trust,
          state: trust,
          available: true,
          declined: false,
          fingerprint: "first",
          items: [{ kind: "plugin", path: "plugins/first.ts" }],
        },
      })
    },
  })
  await app.ready
  await app.waitFor(() => app.renderer.currentFocusedEditor instanceof TextareaRenderable)
  app.mockInput.pressKey("p", { ctrl: true })
  await app.waitFor(() => app.renderer.currentFocusedEditor instanceof InputRenderable)
  await app.mockInput.typeText("Project trust")
  await app.waitForFrame((frame) => /Project trust\s+System/.test(frame))
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("Stop trusting"))
  app.mockInput.pressTab()
  app.mockInput.pressEnter()
  while (state.trusted) await Bun.sleep(1)
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => !frame.includes("Stop trusting"))
  app.events.emit({
    id: "evt_revoked",
    created: 0,
    type: "experimental.projectTrust.updated",
    location: { directory },
    data: {},
  })
  while (!state.reads) await Bun.sleep(1)
  await app.waitForVisualIdle({ quietFrames: 3 })
  expect(app.captureCharFrame()).not.toContain("Don't run, open anyway")
  response.resolve(new Response(null, { status: 204 }))
})
