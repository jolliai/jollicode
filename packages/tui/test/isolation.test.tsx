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
import { mkdir, symlink } from "node:fs/promises"
import path from "node:path"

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

test.each([
  ["this", ".jollicode/plugins/demo"],
  // Configured with a path that leaves the project.
  ["this", "../shared/demo"],
  ["another", ".jollicode/plugins/demo"],
] as const)("loads a project's plugins only while %s computer's service runs them: %s", async (computer, source) => {
  await using root = await tmpdir()
  const project = path.join(root.path, "project")
  const log = path.join(root.path, "log")
  const plugin = path.join(project, source)
  const write = (version: number) =>
    Bun.write(
      path.join(plugin, "tui.tsx"),
      `import { Plugin } from "@opencode/plugin/tui"
       import { appendFileSync } from "node:fs"
       const note = (text: string) => appendFileSync(${JSON.stringify(log)}, text + " ${version}\\n")
       note("loaded")
       export default Plugin.define({ id: "fixture.project", setup: async () => () => note("stopped") })`,
    )
  const logged = async (text: string) => {
    const until = Date.now() + 5_000
    while (
      (await Bun.file(log)
        .text()
        .catch(() => "")) !== text
    ) {
      if (Date.now() > until)
        throw new Error(
          `Plugin log is ${JSON.stringify(
            await Bun.file(log)
              .text()
              .catch(() => ""),
          )}`,
        )
      await Bun.sleep(10)
    }
  }
  await mkdir(path.join(project, ".git"), { recursive: true })
  await write(1)
  await symlink(path.join(import.meta.dir, "../node_modules"), path.join(root.path, "node_modules"), "junction")
  const location = { directory: project }
  let state = computer === "this" ? "restricted" : "trusted"
  let asked = 0
  const cwd = process.cwd()
  process.chdir(project)
  try {
    await using setup = await createAppFixture({
      interactiveTrust: computer === "this" ? () => Promise.reject(new Error("Unexpected decision")) : undefined,
      fetch: (url) => {
        if (url.pathname === "/api/experimental/flag") return json({ location, data: { same_user_isolation: false } })
        if (url.pathname === "/api/experimental/project-trust") asked = Date.now()
        if (url.pathname === "/api/experimental/project-trust")
          return json({ location, data: { available: true, active: state, state, declined: true, items: [] } })
        // The server keeps listing what it loaded before.
        if (url.pathname === "/api/plugin")
          return json({
            location,
            data: [
              {
                id: "fixture.project",
                source: { type: "local", path: plugin },
                features: { server: true, tui: true },
                state: { status: "active" },
              },
            ],
          })
      },
    })
    await setup.ready
    await setup.waitForFrame((frame) => frame.includes("commands"))
    expect(await Bun.file(log).exists()).toBe(false)
    if (computer === "another") return

    const decided = (next: string) => {
      state = next
      setup.events.emit({
        id: "evt_trust",
        created: 1,
        type: "experimental.projectTrust.updated",
        location,
        data: {},
      })
    }
    decided("trusted")
    await logged("loaded 1\n")
    // Loads are debounced by 100ms. One that already asked would still take the new file.
    while (Date.now() - asked < 300) await Bun.sleep(20)
    state = "restricted"
    await write(2)
    await logged("loaded 1\nstopped 1\n")
    decided("trusted")
    await logged("loaded 1\nstopped 1\nloaded 2\n")
  } finally {
    process.chdir(cwd)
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
