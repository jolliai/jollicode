/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { onMount } from "solid-js"
import { Config } from "../../../src/config"
import { Keymap } from "../../../src/context/keymap"
import { ThemeProvider } from "../../../src/context/theme"
import { DialogProvider, useDialog } from "../../../src/ui/dialog"
import { DialogPrompt } from "../../../src/ui/dialog-prompt"
import { Link } from "../../../src/ui/link"
import { ToastProvider } from "../../../src/ui/toast"
import { emptyThemeSource, tmpdir } from "../../fixture/fixture"
import { TestTuiContexts } from "../../fixture/tui-environment"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"

// A sign-in link as long as Jolli's: its callback and state make it about 265 characters.
const nonce = "a".repeat(64)
const url = `https://app.jolli.ai/login?${new URLSearchParams({
  cli_callback: `http://127.0.0.1:53124/callback?state=${nonce}`,
  state: nonce,
  client: "jollicode",
  client_version: "2.4.3",
})}`

// 80x24 is the default terminal; before the description scrolled, the field sat on the last row and the submit
// action fell off the screen.
test.each([
  [80, 24],
  [60, 20],
])("a long prompt description scrolls so the field and submit stay on a %ix%i terminal", async (width, height) => {
  await using tmp = await tmpdir()
  function Open() {
    const dialog = useDialog()
    onMount(() =>
      dialog.replace(() => (
        <DialogPrompt
          title="Sign in to Jolli"
          placeholder="Redirect URL"
          onConfirm={() => {}}
          description={() => (
            <box gap={1}>
              <text>Complete sign-in in your browser, or paste the full callback URL into this terminal.</text>
              <Link href={url} />
              <text wrapMode="word">
                Waiting for authorization… Press enter to open the link. If the browser can't reach this machine, paste
                the URL it was redirected to.
              </text>
            </box>
          )}
        />
      )),
    )
    return null
  }
  const app = await testRender(
    () => (
      <TestTuiContexts directory={tmp.path} paths={{ home: tmp.path, state: tmp.path, worktree: tmp.path }}>
        <Config.ConfigProvider config={createTuiResolvedConfig()}>
          <Keymap.Provider>
            <ThemeProvider mode="dark" source={emptyThemeSource}>
              <ToastProvider>
                <DialogProvider>
                  <Open />
                </DialogProvider>
              </ToastProvider>
            </ThemeProvider>
          </Keymap.Provider>
        </Config.ConfigProvider>
      </TestTuiContexts>
    ),
    { width, height },
  )
  try {
    // Poll with a wall-clock deadline: the dialog opens after mount, not on a frame we can await.
    const deadline = Date.now() + 2000
    while (!app.captureCharFrame().includes("Sign in to Jolli") && Date.now() < deadline) {
      await app.renderOnce()
      await Bun.sleep(10)
    }
    await app.renderOnce()
    const frame = app.captureCharFrame()
    expect(frame).toContain("Sign in to Jolli")
    expect(frame).toContain("Redirect URL")
    expect(frame).toMatch(/submit/i)
  } finally {
    app.renderer.destroy()
  }
})
