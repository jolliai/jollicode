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

async function shown(patterns: string[]) {
  const tmp = await tmpdir()
  await Bun.write(`${tmp.path}/kv.json`, "{}")
  const config = createTuiResolvedConfig()
  const request: PermissionRequest = {
    id: "per_read",
    sessionID: "ses_read",
    permission: "read",
    patterns,
    metadata: {},
    always: ["*"],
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
                                  <PermissionPrompt request={request} directory={directory} />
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

  const app = await testRender(() => <Harness />, { width: 100, height: 30 })
  cleanup.push(
    () => tmp[Symbol.asyncDispose](),
    () => app.renderer.destroy(),
  )
  for (const _ of Array.from({ length: 100 })) {
    await app.renderOnce()
    const frame = app.captureCharFrame()
    if (frame.includes("Allow once")) return frame
    await Bun.sleep(20)
  }
  throw new Error(`The request did not appear:\n${app.captureCharFrame()}`)
}

test("a request to read a file names the file on the disk when it has another name", async () => {
  expect(await shown(["settings.txt", "app/.env"])).toContain("On disk: app/.env")
  expect(await shown(["settings.txt"])).not.toContain("On disk")
})
