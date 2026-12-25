/** @jsxImportSource @opentui/solid */
import { afterEach, expect, test } from "bun:test"
import { createDefaultOpenTuiKeymap } from "@opentui/keymap/opentui"
import { testRender, useRenderer } from "@opentui/solid"
import type { PermissionRequest } from "@opencode-ai/sdk/v2"
import { onCleanup } from "solid-js"
import { ArgsProvider } from "../../src/context/args"
import { ExitProvider } from "../../src/context/exit"
import { KVProvider } from "../../src/context/kv"
import { LocationProvider } from "../../src/context/location"
import { PermissionProvider } from "../../src/context/permission"
import { ProjectProvider } from "../../src/context/project"
import { RouteProvider } from "../../src/context/route"
import { SDKProvider } from "../../src/context/sdk"
import { SyncProvider } from "../../src/context/sync"
import { ThemeProvider } from "../../src/context/theme"
import { TuiConfigProvider } from "../../src/config"
import { OpencodeKeymapProvider, registerOpencodeKeymap } from "../../src/keymap"
import { PermissionPrompt } from "../../src/routes/session/permission"
import { ToastProvider } from "../../src/ui/toast"
import { tmpdir } from "../fixture/fixture"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"
import { createEventSource, createFetch, directory } from "../fixture/tui-sdk"

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run()
})

async function open(
  asked: Pick<PermissionRequest, "permission" | "patterns"> & Partial<PermissionRequest>,
  size = { width: 100, height: 30 },
) {
  const tmp = await tmpdir()
  await Bun.write(`${tmp.path}/kv.json`, "{}")
  const config = createTuiResolvedConfig()
  const request: PermissionRequest = {
    id: "per_read",
    sessionID: "ses_read",
    metadata: {},
    always: ["*"],
    ...asked,
  }

  function Harness() {
    const renderer = useRenderer()
    const keymap = createDefaultOpenTuiKeymap(renderer)
    onCleanup(registerOpencodeKeymap(keymap, renderer, config))
    return (
      <TestTuiContexts paths={{ state: tmp.path }}>
        <OpencodeKeymapProvider keymap={keymap}>
          <ArgsProvider>
            <KVProvider>
              <ToastProvider>
                <TuiConfigProvider config={config}>
                  <RouteProvider initialRoute={{ type: "home" }}>
                    <SDKProvider
                      url="http://test"
                      directory={directory}
                      fetch={createFetch().fetch}
                      events={createEventSource().source}
                    >
                      <PermissionProvider>
                        <ProjectProvider>
                          <ExitProvider exit={() => {}}>
                            <SyncProvider>
                              <ThemeProvider mode="dark">
                                <LocationProvider location={{ directory }}>
                                  <box height={size.height} flexShrink={0}>
                                    <PermissionPrompt request={request} directory={directory} />
                                  </box>
                                </LocationProvider>
                              </ThemeProvider>
                            </SyncProvider>
                          </ExitProvider>
                        </ProjectProvider>
                      </PermissionProvider>
                    </SDKProvider>
                  </RouteProvider>
                </TuiConfigProvider>
              </ToastProvider>
            </KVProvider>
          </ArgsProvider>
        </OpencodeKeymapProvider>
      </TestTuiContexts>
    )
  }

  const app = await testRender(() => <Harness />, size)
  cleanup.push(
    () => tmp[Symbol.asyncDispose](),
    () => app.renderer.destroy(),
  )
  for (const _ of Array.from({ length: 100 })) {
    await app.renderOnce()
    const frame = app.captureCharFrame()
    if (frame.includes("Allow once")) return app
    await Bun.sleep(20)
  }
  throw new Error(`The request did not appear:\n${app.captureCharFrame()}`)
}

async function shown(patterns: string[]) {
  return (await open({ permission: "read", patterns })).captureCharFrame()
}

test("a request to read a file names the file on the disk when it has another name", async () => {
  expect(await shown(["settings.txt", "app/.env"])).toContain("On disk: app/.env")
  expect(await shown(["settings.txt"])).not.toContain("On disk")
})

/** The frame once the box has settled on what fits. */
async function frame(app: Awaited<ReturnType<typeof open>>) {
  for (const _ of Array.from({ length: 5 })) {
    await app.renderOnce()
    await Bun.sleep(5)
  }
  return app.captureCharFrame()
}

const handIn = (chats: number) => ({
  permission: "jolli_submit_task",
  metadata: { chats: {} },
  patterns: [
    "Project 2: Key-value store · Task 1 · due Oct 24 · Prof. Okafor and CS 310 staff",
    `${chats} chats go in, each as it was handed in:`,
    ...Array.from({ length: chats }, (_, index) => `“Chat ${index + 1}” · 42 messages · handed in Oct 21`),
    "2 other chats of yours aren't handed in, so they're left out.",
    "Reflection: “the empty list was the hardest bug”",
  ],
})

test("a hand-in longer than its box says there is more, and scrolls to its last line", async () => {
  const request = handIn(5)
  const app = await open(request, { width: 80, height: 24 })

  const first = await frame(app)
  // Each line shown is whole: none is drawn over another.
  expect(first).toContain("5 chats go in, each as it was handed in:")
  expect(first).toContain("“Chat 1” · 42 messages · handed in Oct 21")
  expect(first).not.toContain("Reflection:")
  expect(first).toContain("↑↓ scroll to read all of it")
  expect(first).toContain("Allow once")

  const seen = [first]
  for (const _ of Array.from({ length: 8 })) {
    app.mockInput.pressArrow("down")
    seen.push(await frame(app))
  }
  expect(seen.at(-1)).toContain("Reflection: “the empty list was the hardest bug”")
  expect(seen.at(-1)).toContain("Allow once")
  for (const line of request.patterns.slice(1)) expect(seen.some((shown) => shown.includes(line))).toBe(true)
})

test("a hand-in that fits shows every line and offers no scrolling", async () => {
  const request = handIn(2)
  const short = await frame(await open(request, { width: 100, height: 40 }))
  for (const line of request.patterns) expect(short).toContain(line)
  expect(short).not.toContain("↑↓")
})

test("a hand-in in full screen shows as much as the screen holds, whole", async () => {
  const request = handIn(5)
  const app = await open(request, { width: 80, height: 24 })
  expect(await frame(app)).toContain("↑↓ scroll to read all of it")

  app.mockInput.pressKey("f", { ctrl: true })
  const full = await frame(app)
  for (const line of request.patterns.slice(1)) expect(full).toContain(line)
  expect(full).not.toContain("↑↓")
  expect(full).toContain("Allow once")
})
