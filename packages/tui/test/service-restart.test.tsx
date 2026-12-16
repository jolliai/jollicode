import { InputRenderable } from "@opentui/core"
import { expect, test } from "bun:test"
import { createAppFixture } from "./fixture/app"
import { createEventStream, createFetch } from "./fixture/tui-client"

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

test("the TUI uses the service fetch for the initial event stream and its replacement", async () => {
  const initial = createEventStream()
  const first = Promise.withResolvers<boolean>()
  const second = Promise.withResolvers<boolean>()
  // A resubscription by the old SDK must not count as a connection to its replacement.
  const replacement = createFetch((url, request) => {
    if (url.pathname === "/api/event") second.resolve(request.headers.has("x-test-guard"))
  }, createEventStream())
  using server = Bun.serve({ port: 0, fetch: (request) => replacement.fetch(request) })
  await using setup = await createAppFixture({
    width: 110,
    height: 30,
    service: {
      fetch: Object.assign(
        (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
          const headers = new Headers(init?.headers)
          headers.set("x-test-guard", "1")
          return fetch(input, { ...init, headers })
        },
        { preconnect: fetch.preconnect },
      ),
      reconnect: async () => ({ url: server.url.toString() }),
    },
    fetch: (url, request) => {
      if (url.pathname !== "/api/event") return
      const response = initial.v2()
      first.resolve(request.headers.has("x-test-guard"))
      return response
    },
  })
  await setup.ready
  expect(await first.promise).toBe(true)
  initial.disconnect()
  expect(await second.promise).toBe(true)
})

test("a managed TUI reports its event stream so requests are verified while it is down", async () => {
  const stream = createEventStream()
  const changes: boolean[] = []
  const connected = Promise.withResolvers<void>()
  const dropped = Promise.withResolvers<void>()
  await using setup = await createAppFixture({
    width: 110,
    height: 30,
    service: {
      // Reconnection never finishes, so the stream stays down.
      reconnect: () => new Promise(() => {}),
      onStreamChange: (active) => {
        changes.push(active)
        if (active) connected.resolve()
        if (!active && changes.includes(true)) dropped.resolve()
      },
    },
    fetch: (url) => (url.pathname === "/api/event" ? stream.v2() : undefined),
  })
  await setup.ready
  await connected.promise
  // Until the first stream is up, nothing reports an owner change.
  expect(changes[0]).toBe(false)
  stream.disconnect()
  await dropped.promise
  expect(changes.at(-1)).toBe(false)
})
