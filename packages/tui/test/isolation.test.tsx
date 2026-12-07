import { beforeEach, expect, test } from "bun:test"
import { TextareaRenderable } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { onMount } from "solid-js"
import { ClientProvider, useClient } from "../src/context/client"
import { takeDraft } from "../src/component/prompt/draft-stash"
import { createAppFixture } from "./fixture/app"
import { copyPlugin, tmpdir } from "./fixture/fixture"
import { createApi, createEventStream, createFetch, directory, json } from "./fixture/tui-client"
import { TestTuiContexts } from "./fixture/tui-environment"

beforeEach(() => {
  takeDraft(undefined)
})

test("queries isolation before evaluating an external TUI plugin", async () => {
  await using state = await tmpdir()
  await using plugin = await copyPlugin("setup-keymap")
  const marker = `${state.path}/plugin-loaded`
  await Bun.write(
    plugin.entry,
    `await Bun.write(${JSON.stringify(marker)}, "loaded")\n${await Bun.file(plugin.entry).text()}`,
  )
  const requested = Promise.withResolvers<void>()
  const response = Promise.withResolvers<Response>()
  await using setup = await createAppFixture({
    state: state.path,
    config: { animations: false, plugins: [plugin.directory] },
    fetch: (url) => {
      if (url.pathname !== "/api/experimental/flag") return
      requested.resolve()
      return response.promise.then((response) => response.clone())
    },
  })
  try {
    await requested.promise
    expect(await Bun.file(marker).exists()).toBe(false)
    response.resolve(json({ location: { directory }, data: { same_user_isolation: false } }))
    await setup.ready
    await setup.waitForFrame((frame) => frame.includes("Fixture ready generation 1"))
    expect(await Bun.file(marker).text()).toBe("loaded")
  } finally {
    response.resolve(json({ location: { directory }, data: { same_user_isolation: false } }))
  }
})

test.each(["enabled", "missing", "unavailable"] as const)(
  "keeps builtins and skips external TUI plugins when isolation is %s",
  async (state) => {
    await using root = await tmpdir()
    await using plugin = await copyPlugin("setup-keymap")
    const marker = `${root.path}/plugin-loaded`
    await Bun.write(
      plugin.entry,
      `await Bun.write(${JSON.stringify(marker)}, "loaded")\n${await Bun.file(plugin.entry).text()}`,
    )
    await using setup = await createAppFixture({
      state: root.path,
      config: { animations: false, plugins: [plugin.directory] },
      fetch: (url) => {
        if (url.pathname !== "/api/experimental/flag") return
        if (state === "unavailable") return new Response("Unavailable", { status: 503 })
        return json({
          location: { directory },
          data: state === "enabled" ? { same_user_isolation: true } : {},
        })
      },
    })
    await setup.ready
    await setup.waitForFrame((frame) => frame.includes("commands"))
    expect(await Bun.file(marker).exists()).toBe(false)
    expect(setup.captureCharFrame()).not.toContain("Fixture ready generation 1")
    await setup.waitFor(() => setup.renderer.currentFocusedRenderable instanceof TextareaRenderable)
    await setup.mockInput.typeText("/plugins")
    await setup.waitForFrame((frame) => frame.includes("/plugins"))
    setup.mockInput.pressEnter()
    await setup.waitForFrame((frame) => frame.includes("show internal"))
  },
)

test("applies builtin plugin preferences in isolation", async () => {
  await using setup = await createAppFixture({
    config: { animations: false, plugins: ["-opencode.*", "opencode.plugins"] },
    fetch: (url) => {
      if (url.pathname !== "/api/experimental/flag") return
      return json({ location: { directory }, data: { same_user_isolation: true } })
    },
  })
  await setup.ready
  await setup.waitFor(() => setup.renderer.currentFocusedRenderable instanceof TextareaRenderable)
  await setup.mockInput.typeText("/plugins")
  await setup.waitForFrame((frame) => frame.includes("/plugins"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("show internal"))
  setup.mockInput.pressKey("a", { ctrl: true })
  await setup.waitForFrame((frame) => frame.includes("hide internal"))
  await setup.mockInput.typeText("opencode.stats")
  await setup.waitForFrame((frame) => frame.split("\n").some((row) => /opencode\.stats\s+inactive/.test(row)))
})

test.each(["managed", "direct"] as const)(
  "requires restarting an unisolated TUI before reconnecting to an isolated %s service",
  async (mode) => {
    const events = createEventStream()
    const connected = Promise.withResolvers<void>()
    const restarted = Promise.withResolvers<void>()
    const requests: string[] = []
    const next = createFetch((url) => {
      requests.push(url.pathname)
      if (url.pathname !== "/api/experimental/flag") return
      return json({ location: { directory }, data: { same_user_isolation: true } })
    }, events)
    const initial = mode === "managed" ? createFetch(undefined, events) : next
    let client!: ReturnType<typeof useClient>
    const setup = await testRender(
      () => (
        <TestTuiContexts>
          <ClientProvider
            api={createApi(initial.fetch)}
            isolation={{
              active: false,
              onRestartRequired: () => {
                setup.renderer.destroy()
                restarted.resolve()
              },
            }}
            service={
              mode === "managed"
                ? {
                    reconnect: async () => ({ api: createApi(next.fetch) }),
                    restart: async () => {},
                  }
                : undefined
            }
          >
            <Probe
              ready={(value) => {
                client = value
                client.event.on("server.connected", () => connected.resolve())
              }}
            />
          </ClientProvider>
        </TestTuiContexts>
      ),
      { width: 80, height: 24 },
    )
    try {
      await connected.promise
      requests.length = 0
      client.connection.internal.resync("Check replacement service")
      await restarted.promise
      expect(requests).toEqual(["/api/experimental/flag"])
    } finally {
      setup.renderer.destroy()
    }
  },
)

test.each(["unavailable", "missing", "rejected", "timeout"] as const)(
  "keeps the previous API after %s isolation discovery until a reconnect confirms it is enabled",
  async (failure) => {
    const events = createEventStream()
    const connected = Promise.withResolvers<void>()
    const reconnected = Promise.withResolvers<void>()
    const restarted = Promise.withResolvers<void>()
    const requests: string[] = []
    let enabled = false
    const replacement = createApi(
      createFetch((url) => {
        requests.push(url.pathname)
        if (url.pathname !== "/api/experimental/flag") return
        if (enabled) return json({ location: { directory }, data: { same_user_isolation: true } })
        if (failure === "unavailable") return new Response("Unavailable", { status: 503 })
        if (failure === "missing") return json({ location: { directory }, data: {} })
        throw failure === "timeout" ? new DOMException("Timed out", "TimeoutError") : new Error("Connection reset")
      }, events).fetch,
    )
    const initial = createApi(createFetch(undefined, events).fetch)
    let client!: ReturnType<typeof useClient>
    let connections = 0
    let restarts = 0
    const setup = await testRender(
      () => (
        <TestTuiContexts>
          <ClientProvider
            api={initial}
            isolation={{
              active: false,
              onRestartRequired: () => {
                restarts++
                setup.renderer.destroy()
                restarted.resolve()
              },
            }}
            service={{ reconnect: async () => ({ api: replacement }), restart: async () => {} }}
          >
            <Probe
              ready={(value) => {
                client = value
                client.event.on("server.connected", () => {
                  connections++
                  if (connections === 1) connected.resolve()
                  if (connections === 2) reconnected.resolve()
                })
              }}
            />
          </ClientProvider>
        </TestTuiContexts>
      ),
      { width: 80, height: 24 },
    )
    try {
      await connected.promise
      client.connection.internal.resync("Check unavailable replacement service")
      await Promise.race([
        reconnected.promise,
        restarted.promise.then(() => {
          throw new Error("An unknown isolation policy must not restart the TUI")
        }),
      ])
      expect(client.api).toBe(initial)
      expect(restarts).toBe(0)
      expect(requests).toEqual(["/api/experimental/flag"])
      enabled = true
      client.connection.internal.resync("Check confirmed isolation policy")
      await restarted.promise
      expect(restarts).toBe(1)
      expect(requests).toEqual(["/api/experimental/flag", "/api/experimental/flag"])
    } finally {
      setup.renderer.destroy()
    }
  },
)

test("reconnects normally when the replacement service remains unisolated", async () => {
  const events = createEventStream()
  const connected = Promise.withResolvers<void>()
  const reconnected = Promise.withResolvers<void>()
  const requests: string[] = []
  const calls = createFetch((url) => {
    requests.push(url.pathname)
    return undefined
  }, events)
  const replacement = createApi(calls.fetch)
  let client!: ReturnType<typeof useClient>
  let restarts = 0
  let connections = 0
  const setup = await testRender(
    () => (
      <TestTuiContexts>
        <ClientProvider
          api={createApi(createFetch(undefined, events).fetch)}
          isolation={{ active: false, onRestartRequired: () => restarts++ }}
          service={{ reconnect: async () => ({ api: replacement }), restart: async () => {} }}
        >
          <Probe
            ready={(value) => {
              client = value
              client.event.on("server.connected", () => {
                connections++
                if (connections === 1) connected.resolve()
                if (connections === 2) reconnected.resolve()
              })
            }}
          />
        </ClientProvider>
      </TestTuiContexts>
    ),
    { width: 80, height: 24 },
  )
  try {
    await connected.promise
    client.connection.internal.resync("Check replacement service")
    await reconnected.promise
    expect(requests).toEqual(["/api/experimental/flag", "/api/event"])
    expect(client.api).toBe(replacement)
    expect(restarts).toBe(0)
  } finally {
    setup.renderer.destroy()
  }
})

function Probe(props: { ready: (client: ReturnType<typeof useClient>) => void }) {
  const client = useClient()
  onMount(() => props.ready(client))
  return <box />
}
