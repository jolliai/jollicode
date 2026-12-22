/** @jsxImportSource @opentui/solid */
import { afterEach, describe, expect, test } from "bun:test"
import { createDefaultOpenTuiKeymap } from "@opentui/keymap/opentui"
import { testRender, useRenderer } from "@opentui/solid"
import type { ProjectTrustInfo } from "@opencode-ai/sdk/v2"
import { onCleanup } from "solid-js"
import { ArgsProvider } from "../../src/context/args"
import { ClipboardProvider } from "../../src/context/clipboard"
import { ExitProvider } from "../../src/context/exit"
import { KVProvider } from "../../src/context/kv"
import { PermissionProvider } from "../../src/context/permission"
import { ProjectProvider } from "../../src/context/project"
import { RouteProvider, useRoute } from "../../src/context/route"
import { SDKProvider } from "../../src/context/sdk"
import { SyncProvider } from "../../src/context/sync"
import { ThemeProvider } from "../../src/context/theme"
import { TuiConfigProvider } from "../../src/config"
import { createPluginRuntime, PluginRuntimeProvider } from "../../src/plugin/runtime"
import { OpencodeKeymapProvider, registerOpencodeKeymap } from "../../src/keymap"
import { DialogProvider, useDialog } from "../../src/ui/dialog"
import { ToastProvider, Toast } from "../../src/ui/toast"
import { DialogTrust } from "../../src/component/dialog-trust"
import { TrustBadge } from "../../src/component/trust-badge"
import { useTrustPrompt } from "../../src/component/trust-prompt"
import { tmpdir } from "../fixture/fixture"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createEventSource, createFetch, directory, json } from "../fixture/tui-sdk"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

const restricted: ProjectTrustInfo = {
  available: true,
  active: "restricted",
  state: "restricted",
  declined: false,
  changed: false,
  fingerprint: "one",
  items: [
    { kind: "plugin", path: ".jollicode/plugin/a.ts" },
    {
      kind: "mcp",
      path: "jollicode.json",
      detail: "run\u001b[2J me --with a very long list of arguments that ends in LAST",
    },
  ],
}

/** The project of a session that was started in another directory than the terminal. */
const elsewhere = "/tmp/elsewhere"
const sessions = [
  { id: "ses_elsewhere", directory: elsewhere, title: "elsewhere", time: { created: 1, updated: 1 } },
  { id: "ses_here", directory, title: "here", time: { created: 1, updated: 1 } },
]

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run()
})

async function mount(initial: ProjectTrustInfo, size = { width: 100, height: 40 }, pluginProjects: string[] = []) {
  const plugins = createPluginRuntime()
  plugins.update({ projects: pluginProjects })
  const tmp = await tmpdir()
  await Bun.write(`${tmp.path}/kv.json`, "{}")
  const events = createEventSource()
  const server = {
    info: initial,
    elsewhere: { ...initial, state: "plain", active: "plain", items: [], fingerprint: undefined } as ProjectTrustInfo,
    requests: [] as { method: string; body?: unknown }[],
    directories: [] as (string | null)[],
    respond: undefined as (() => Response | Promise<Response>) | undefined,
  }
  const calls = createFetch((url, request) => {
    if (url.pathname === "/session") return json(sessions)
    if (url.pathname !== "/project/trust") return undefined
    const asked = url.searchParams.get("directory")
    const method = request?.method ?? "GET"
    if (method === "GET") return json(asked === elsewhere ? server.elsewhere : server.info)
    return (async () => {
      server.directories.push(asked)
      server.requests.push({ method, body: method === "POST" ? await request?.json() : undefined })
      return server.respond?.() ?? json(server.info)
    })()
  })
  const config = createTuiResolvedConfig()
  const refs = {} as { dialog: ReturnType<typeof useDialog>; route: ReturnType<typeof useRoute> }

  function View() {
    refs.dialog = useDialog()
    refs.route = useRoute()
    useTrustPrompt()
    return (
      <box>
        <TrustBadge />
        <Toast />
      </box>
    )
  }

  function Harness() {
    const renderer = useRenderer()
    const keymap = createDefaultOpenTuiKeymap(renderer)
    onCleanup(registerOpencodeKeymap(keymap, renderer, config))
    return (
      <TestTuiContexts paths={{ state: tmp.path }}>
        <ClipboardProvider>
          <OpencodeKeymapProvider keymap={keymap}>
            <ArgsProvider>
              <KVProvider>
                <ToastProvider>
                  <TuiConfigProvider config={config}>
                    <PluginRuntimeProvider value={plugins}>
                      <RouteProvider initialRoute={{ type: "home" }}>
                        <SDKProvider url="http://test" directory={directory} fetch={calls.fetch} events={events.source}>
                          <PermissionProvider>
                            <ProjectProvider>
                              <ExitProvider exit={() => {}}>
                                <SyncProvider>
                                  <ThemeProvider mode="dark">
                                    <DialogProvider>
                                      <View />
                                    </DialogProvider>
                                  </ThemeProvider>
                                </SyncProvider>
                              </ExitProvider>
                            </ProjectProvider>
                          </PermissionProvider>
                        </SDKProvider>
                      </RouteProvider>
                    </PluginRuntimeProvider>
                  </TuiConfigProvider>
                </ToastProvider>
              </KVProvider>
            </ArgsProvider>
          </OpencodeKeymapProvider>
        </ClipboardProvider>
      </TestTuiContexts>
    )
  }

  const app = await testRender(() => <Harness />, size)
  cleanup.push(
    () => tmp[Symbol.asyncDispose](),
    () => app.renderer.destroy(),
  )
  const frame = async () => {
    await app.renderOnce()
    return app.captureCharFrame()
  }
  const until = async (check: (text: string) => boolean) => {
    const start = Date.now()
    while (!check(await frame())) {
      if (Date.now() - start > 3000) throw new Error(`timed out, last frame:\n${await frame()}`)
      await Bun.sleep(5)
    }
    return frame()
  }
  const emit = (type: string, properties: object, from = directory) =>
    events.emit({ directory: from, payload: { id: "evt_test", type, properties } } as never)
  return { app, server, events, refs, frame, until, emit }
}

const title = "This project wants to run code on your computer"

describe("project trust in the terminal", () => {
  test("asks about a restricted project, lists everything in full and does not run by default", async () => {
    const { app, server, until, frame } = await mount(restricted)
    const text = await until((frame) => frame.includes(title))
    expect(text).toContain(directory)
    expect(text).toContain(".jollicode/plugin/a.ts")
    expect(text).toContain("\\u001b[2J")
    expect(text).toContain("LAST")
    expect(text).toContain("Only trust it if you trust its author.")
    const lines = text.split("\n")
    const row = (part: string) => lines.findIndex((line) => line.includes(part))
    expect(row("Only trust it") - row("LAST")).toBe(2)
    expect(text).toContain("Later changes to other scripts and packages it uses will not ask again.")
    server.info = { ...restricted, declined: true }
    app.mockInput.pressEnter()
    await until((frame) => !frame.includes(title))
    expect(server.requests).toEqual([{ method: "POST", body: { fingerprint: "one", decision: "declined" } }])
    expect(await frame()).toContain("Restricted")
  })

  test("trusts exactly what it showed", async () => {
    const { app, server, until } = await mount({ ...restricted, changed: true })
    await until((frame) => frame.includes("What this project wants to run has changed"))
    app.mockInput.pressArrow("right")
    server.info = { ...restricted, state: "trusted" }
    app.mockInput.pressEnter()
    await until((frame) => frame.includes("Trusted."))
    expect(server.requests).toEqual([{ method: "POST", body: { fingerprint: "one", decision: "trusted" } }])
  })

  test("shows the new list when the project changed meanwhile, with not running as the default again", async () => {
    const { app, server, until } = await mount(restricted)
    await until((frame) => frame.includes(title))
    const next = { ...restricted, fingerprint: "two", items: [{ kind: "tool" as const, path: "tool/new.ts" }] }
    server.info = next
    server.respond = () => json({ _tag: "ProjectTrustChangedError", message: "changed", trust: next }, { status: 409 })
    app.mockInput.pressArrow("right")
    app.mockInput.pressEnter()
    const text = await until((frame) => frame.includes("tool/new.ts"))
    expect(text).toContain("The project changed while you were deciding.")
    server.respond = undefined
    // Meant for the list that was there a moment ago.
    app.mockInput.pressArrow("right")
    app.mockInput.pressEnter()
    await Bun.sleep(100)
    expect(server.requests).toHaveLength(1)
    app.mockInput.pressArrow("left")
    app.mockInput.pressEnter()
    await until((frame) => !frame.includes("tool/new.ts"))
    expect(server.requests.at(-1)).toEqual({ method: "POST", body: { fingerprint: "two", decision: "declined" } })
  })

  test("does not ask again about a question that the user closed", async () => {
    const { app, server, until, emit, frame } = await mount(restricted)
    await until((frame) => frame.includes(title))
    app.mockInput.pressEscape()
    await until((frame) => !frame.includes(title))
    expect(server.requests).toEqual([])
    emit("server.instance.disposed", { directory })
    await Bun.sleep(100)
    expect(await frame()).not.toContain(title)
  })

  test("waits for another dialog and asks after it", async () => {
    const { refs, until } = await mount(restricted)
    await until((frame) => frame.includes(title))
    refs.dialog.replace(() => <text>another dialog</text>)
    await until((frame) => frame.includes("another dialog") && !frame.includes(title))
    refs.dialog.clear()
    await until((frame) => frame.includes(title))
  })

  test("stays quiet about a plain project and marks new content in it", async () => {
    const plain = { ...restricted, active: "plain" as const, state: "plain" as const, items: [] }
    const { server, until, emit, frame } = await mount(plain)
    await Bun.sleep(100)
    expect(await frame()).not.toContain("Restricted")
    server.info = { ...restricted, active: "plain" }
    emit("project.trust.updated", { directory })
    expect(await until((frame) => frame.includes("Restricted"))).not.toContain(title)
  })

  test("removes trust and says what that does not undo", async () => {
    const trusted = { ...restricted, active: "trusted" as const, state: "trusted" as const }
    const { app, server, refs, until } = await mount(trusted)
    await Bun.sleep(100)
    refs.dialog.replace(() => <DialogTrust />)
    const text = await until((frame) => frame.includes("Stop trusting"))
    expect(text).toContain("what it has already run is not undone")
    server.info = { ...restricted, declined: true }
    app.mockInput.pressArrow("right")
    app.mockInput.pressEnter()
    await until((frame) => frame.includes("Restricted") && !frame.includes("Stop trusting"))
    expect(server.requests).toEqual([{ method: "DELETE", body: undefined }])
  })

  // What the server says first is not what the terminal did when it started: the trust can have changed in between.
  for (const active of ["trusted", "restricted"] as const) {
    // Trust belongs to the whole repository, so the session can be in another directory of it than the plugins.
    for (const projects of [["/repo"], ["/other", "/repo"], [], ["/other"], [directory]]) {
      const loaded = projects.includes("/repo")
      test(`terminal plugins of ${projects.join(" and ") || "no project"} loaded, first heard of as ${active}: ${loaded ? "asks" : "does not ask"} for a restart when trust is removed`, async () => {
        const items = [...restricted.items, { kind: "tui_plugin" as const, path: ".jollicode/tui.json" }]
        const info = { ...restricted, items, root: "/repo" }
        const { app, server, refs, emit, until } = await mount({ ...info, declined: true, active }, undefined, projects)
        await Bun.sleep(100)
        server.info = { ...info, active: "trusted", state: "trusted" }
        emit("project.trust.updated", { directory })
        await Bun.sleep(100)
        refs.dialog.replace(() => <DialogTrust />)
        await until((frame) => frame.includes("Stop trusting"))
        server.info = { ...info, declined: true }
        app.mockInput.pressArrow("right")
        app.mockInput.pressEnter()
        const text = (await until((frame) => frame.includes("Trust removed."))).replace(/[\s┃]+/g, " ")
        expect(text.includes("Restart Jolli Code to stop its terminal plugins.")).toBe(loaded)
      })
    }
  }

  test("does not say that terminal plugins run when they were never loaded", async () => {
    const items = [...restricted.items, { kind: "tui_plugin" as const, path: ".jollicode/tui.json" }]
    const { app, server, refs, emit, until } = await mount({ ...restricted, items })
    await until((frame) => frame.includes("Trust and run"))
    server.info = { ...restricted, items, active: "trusted", state: "trusted" }
    app.mockInput.pressArrow("right")
    app.mockInput.pressEnter()
    await until((frame) => frame.includes("Trusted."))
    emit("project.trust.updated", { directory })
    refs.dialog.replace(() => <DialogTrust />)
    await until((frame) => frame.includes("Stop trusting"))
    server.info = { ...restricted, items, declined: true }
    app.mockInput.pressArrow("right")
    app.mockInput.pressEnter()
    expect(await until((frame) => frame.includes("Trust removed."))).not.toContain("Restart")
  })

  test("cannot trust a project that it cannot read", async () => {
    const broken = { ...restricted, items: [], fingerprint: undefined, problem: { reason: "too_large" as const } }
    const { refs, until, frame } = await mount(broken)
    await until((frame) => frame.includes("Restricted"))
    expect(await frame()).not.toContain(title)
    refs.dialog.replace(() => <DialogTrust />)
    const text = await until((frame) => frame.includes("too much content to check"))
    expect(text).not.toContain("Trust and run")
  })

  test("says what the user waits for", async () => {
    const { until, emit } = await mount({ ...restricted, declined: true })
    await until((frame) => frame.includes("Restricted"))
    emit("project.preparing", { directory, step: "installing" })
    await until((frame) => frame.includes("Installing the project's dependencies"))
    emit("project.preparing", { directory, step: "done" })
    await until((frame) => !frame.includes("Installing"))
  })

  test("follows only what happens in the project on screen, and starts over when the connection was lost", async () => {
    const { server, until, emit, frame } = await mount({ ...restricted, declined: true })
    await until((frame) => frame.includes("Restricted"))
    emit("project.preparing", { directory: elsewhere, step: "installing" }, elsewhere)
    await Bun.sleep(50)
    expect(await frame()).not.toContain("Installing")
    emit("project.preparing", { directory, step: "installing" })
    await until((frame) => frame.includes("Installing"))
    // The event that it is done went by without anybody listening, as did the one about trust.
    server.info = { ...restricted, active: "trusted", state: "trusted" }
    emit("server.connected", {}, "global")
    await until((frame) => !frame.includes("Installing") && !frame.includes("Restricted"))
  })

  test("is about the project of the open session", async () => {
    const { app, server, refs, until, frame } = await mount({
      ...restricted,
      state: "plain",
      active: "plain",
      items: [],
    })
    server.elsewhere = restricted
    await Bun.sleep(100)
    expect(await frame()).not.toContain("Restricted")
    refs.route.navigate({ type: "session", sessionID: "ses_elsewhere" })
    const text = await until((frame) => frame.includes(title))
    expect(text).toContain(elsewhere)
    expect(text).not.toContain(directory)
    server.elsewhere = { ...restricted, state: "trusted" }
    app.mockInput.pressArrow("right")
    app.mockInput.pressEnter()
    await until((frame) => frame.includes("Trusted."))
    expect(server.directories).toEqual([elsewhere])
  })

  test("takes back its question when the user leaves the project, and asks again when they return", async () => {
    const { server, refs, until } = await mount(restricted)
    await until((frame) => frame.includes(title))
    refs.route.navigate({ type: "session", sessionID: "ses_elsewhere" })
    await until((frame) => !frame.includes(title) && !frame.includes("Restricted"))
    refs.route.navigate({ type: "session", sessionID: "ses_here" })
    await until((frame) => frame.includes(title))
    expect(server.requests).toEqual([])
  })

  test("asks again when something other than the user closed the question", async () => {
    const { app, server, refs, until, frame } = await mount(restricted)
    await until((frame) => frame.includes(title))
    // The course dialog that signing in opens and closes at once.
    refs.dialog.replace(() => <text>another dialog</text>)
    refs.dialog.clear()
    await Bun.sleep(50)
    await until((frame) => frame.includes(title))
    refs.dialog.clear()
    await Bun.sleep(50)
    await until((frame) => frame.includes(title))
    app.mockInput.pressKey("c", { ctrl: true })
    await until((frame) => !frame.includes(title))
    await Bun.sleep(50)
    expect(await frame()).not.toContain(title)
    expect(server.requests).toEqual([])
  })

  test("leaves another dialog alone when its answer comes late", async () => {
    const { app, server, refs, until, frame } = await mount(restricted)
    await until((frame) => frame.includes(title))
    const answer = Promise.withResolvers<Response>()
    server.respond = () => answer.promise
    app.mockInput.pressEnter()
    while (!server.requests.length) await Bun.sleep(5)
    refs.dialog.replace(() => <text>another dialog</text>)
    await until((frame) => frame.includes("another dialog"))
    server.info = { ...restricted, declined: true }
    answer.resolve(json(server.info))
    await Bun.sleep(100)
    expect(await frame()).toContain("another dialog")
  })

  test("says when the saved decisions cannot be read, and does not mark a project that runs with trust", async () => {
    const failed = { ...restricted, active: "trusted" as const, problem: { reason: "database" as const } }
    const { refs, until, frame } = await mount(failed)
    await Bun.sleep(100)
    expect(await frame()).not.toContain("Restricted")
    refs.dialog.replace(() => <DialogTrust />)
    expect(await until((frame) => frame.includes("could not be read"))).not.toContain("Trust and run")
  })

  test("fits a small terminal", async () => {
    const items = Array.from({ length: 40 }, (_, index) => ({ kind: "tool" as const, path: `tool/${index}.ts` }))
    const { app, until } = await mount({ ...restricted, items }, { width: 60, height: 20 })
    const text = await until((frame) => frame.includes(title.slice(0, 30)))
    expect(text).toContain("Trust and run")
    expect(text).not.toContain("tool/39.ts")
    for (const _ of items) app.mockInput.pressArrow("down")
    await until((frame) => frame.includes("tool/39.ts"))
  })
})
