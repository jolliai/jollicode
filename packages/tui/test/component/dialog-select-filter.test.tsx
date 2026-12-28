/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { createDefaultOpenTuiKeymap } from "@opentui/keymap/opentui"
import { testRender, useRenderer } from "@opentui/solid"
import { createSignal, onCleanup, onMount } from "solid-js"
import { TuiConfigProvider } from "../../src/config"
import { KVProvider } from "../../src/context/kv"
import { ThemeProvider } from "../../src/context/theme"
import { OpencodeKeymapProvider, registerOpencodeKeymap } from "../../src/keymap"
import { DialogProvider, useDialog } from "../../src/ui/dialog"
import { DialogSelect, type DialogSelectProps } from "../../src/ui/dialog-select"
import { ToastProvider } from "../../src/ui/toast"
import { wait } from "../cli/cmd/tui/sync-fixture"
import { tmpdir } from "../fixture/fixture"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

async function open(directory: string, props: () => DialogSelectProps<string>) {
  await Bun.write(`${directory}/kv.json`, "{}")
  let mounted!: () => void
  const ready = new Promise<void>((resolve) => {
    mounted = resolve
  })
  function OpenDialog() {
    const dialog = useDialog()
    onMount(() => dialog.replace(() => <DialogSelect {...props()} />))
    return <box />
  }
  function Harness() {
    const renderer = useRenderer()
    const keymap = createDefaultOpenTuiKeymap(renderer)
    const config = createTuiResolvedConfig()
    onCleanup(registerOpencodeKeymap(keymap, renderer, config))
    onMount(mounted)
    return (
      <TestTuiContexts directory={directory} paths={{ home: directory, state: directory, worktree: directory }}>
        <OpencodeKeymapProvider keymap={keymap}>
          <TuiConfigProvider config={config}>
            <KVProvider>
              <ThemeProvider mode="dark">
                <ToastProvider>
                  <DialogProvider>
                    <OpenDialog />
                  </DialogProvider>
                </ToastProvider>
              </ThemeProvider>
            </KVProvider>
          </TuiConfigProvider>
        </OpencodeKeymapProvider>
      </TestTuiContexts>
    )
  }
  const app = await testRender(() => <Harness />, { width: 100, height: 24, kittyKeyboard: true })
  await ready
  // The filter input takes focus a tick after it mounts, and what is typed before then goes nowhere.
  await wait(() => !!app.renderer.currentFocusedEditor)
  return app
}

const THEMES = [
  { title: "Aura", value: "aura" },
  { title: "Nord", value: "nord" },
]

test("selects the first choice again after a filter that matched nothing is cleared", async () => {
  await using tmp = await tmpdir()
  const selected: string[] = []
  const app = await open(tmp.path, () => ({
    title: "Themes",
    options: THEMES,
    onSelect: (option) => selected.push(option.value),
  }))
  try {
    await app.mockInput.typeText("zzz")
    await Bun.sleep(10)
    await app.renderOnce()
    expect(app.captureCharFrame()).not.toContain("Aura")
    // Delete one key at a time, as a person does, so each filter's own reset runs before the next.
    for (const _ of "zzz") {
      app.mockInput.pressBackspace()
      await Bun.sleep(10)
    }
    await app.renderOnce()
    app.mockInput.pressEnter()
    expect(selected).toEqual(["aura"])
  } finally {
    app.renderer.destroy()
  }
})

test("says a filter matched nothing rather than why there are no choices", async () => {
  await using tmp = await tmpdir()
  const [options, setOptions] = createSignal(THEMES)
  const app = await open(tmp.path, () => ({
    title: "Themes",
    get options() {
      return options()
    },
    get emptyView() {
      return <text>Couldn't load themes</text>
    },
  }))
  try {
    await app.mockInput.typeText("zzz")
    await Bun.sleep(10)
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("No results found")
    expect(app.captureCharFrame()).not.toContain("Couldn't load themes")
    // With nothing to choose from, what was typed is not the reason.
    setOptions([])
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("Couldn't load themes")
    expect(app.captureCharFrame()).not.toContain("No results found")
  } finally {
    app.renderer.destroy()
  }
})

test("says so when a filter matches nothing in a list that drops its groups to filter", async () => {
  await using tmp = await tmpdir()
  const app = await open(tmp.path, () => ({ title: "Models", options: THEMES, flat: true }))
  try {
    await app.mockInput.typeText("zzz")
    await Bun.sleep(10)
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("No results found")
  } finally {
    app.renderer.destroy()
  }
})
