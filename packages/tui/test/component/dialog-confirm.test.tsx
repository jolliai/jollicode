/** @jsxImportSource @opentui/solid */
import { afterEach, expect, test } from "bun:test"
import { createDefaultOpenTuiKeymap } from "@opentui/keymap/opentui"
import { testRender, useRenderer } from "@opentui/solid"
import { onCleanup } from "solid-js"
import { ClipboardProvider } from "../../src/context/clipboard"
import { KVProvider } from "../../src/context/kv"
import { ThemeProvider } from "../../src/context/theme"
import { TuiConfigProvider } from "../../src/config"
import { OpencodeKeymapProvider, registerOpencodeKeymap } from "../../src/keymap"
import { DialogProvider, useDialog } from "../../src/ui/dialog"
import { DialogConfirm } from "../../src/ui/dialog-confirm"
import { ToastProvider } from "../../src/ui/toast"
import { tmpdir } from "../fixture/fixture"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run()
})

/** The dialog on a terminal of 80 by 24, with what the student answered. */
async function ask(message: string) {
  const tmp = await tmpdir()
  await Bun.write(`${tmp.path}/kv.json`, "{}")
  const config = createTuiResolvedConfig()
  const refs = {} as { dialog: ReturnType<typeof useDialog> }

  function View() {
    refs.dialog = useDialog()
    return <box />
  }

  function Harness() {
    const renderer = useRenderer()
    const keymap = createDefaultOpenTuiKeymap(renderer)
    onCleanup(registerOpencodeKeymap(keymap, renderer, config))
    return (
      <TestTuiContexts paths={{ state: tmp.path }}>
        <OpencodeKeymapProvider keymap={keymap}>
          <KVProvider>
            <TuiConfigProvider config={config}>
              <ThemeProvider mode="dark">
                <ToastProvider>
                  <ClipboardProvider>
                    <DialogProvider>
                      <View />
                    </DialogProvider>
                  </ClipboardProvider>
                </ToastProvider>
              </ThemeProvider>
            </TuiConfigProvider>
          </KVProvider>
        </OpencodeKeymapProvider>
      </TestTuiContexts>
    )
  }

  const app = await testRender(() => <Harness />, { width: 80, height: 24 })
  cleanup.push(
    () => tmp[Symbol.asyncDispose](),
    () => app.renderer.destroy(),
  )
  /** The frame once the dialog has settled on what fits. */
  const frame = async () => {
    for (const _ of Array.from({ length: 5 })) {
      await app.renderOnce()
      await Bun.sleep(5)
    }
    return app.captureCharFrame()
  }
  for (const _ of Array.from({ length: 100 })) {
    if (refs.dialog) break
    await app.renderOnce()
    await Bun.sleep(20)
  }
  const answer = DialogConfirm.show(refs.dialog, "Turn in Project 2: Key-value store?", message)
  return { app, answer, frame }
}

test("a message longer than the screen has room for scrolls to its last word, its buttons always in sight", async () => {
  const words = Array.from({ length: 160 }, (_, index) => `word${index + 1}`)
  const { app, answer, frame } = await ask(words.join(" "))

  const first = await frame()
  expect(first).toContain("Turn in Project 2: Key-value store?")
  expect(first).toContain("word1 ")
  expect(first).not.toContain("word160")
  expect(first).toContain("↑↓ scroll to read all of it")
  expect(first).toContain("Confirm")

  const seen = [first]
  for (const _ of Array.from({ length: 20 })) {
    app.mockInput.pressArrow("down")
    seen.push(await frame())
  }
  expect(seen.at(-1)).toContain("word160")
  expect(seen.at(-1)).toContain("Confirm")
  // No line is skipped on the way.
  for (const word of words) expect(seen.some((shown) => new RegExp(`\\b${word}\\b`).test(shown))).toBe(true)

  app.mockInput.pressEnter()
  expect(await answer).toBe(true)
})

test("only a press and release on the same button answers, not a drag that ends there or outside the dialog", async () => {
  const { app, answer, frame } = await ask(Array.from({ length: 160 }, (_, index) => `word${index + 1}`).join(" "))
  const lines = (await frame()).split("\n")
  const at = (text: string) => {
    const y = lines.findIndex((line) => line.includes(text))
    return { x: lines[y].indexOf(text), y }
  }
  const [title, body, confirm] = [at("Turn in Project 2"), at("word1 "), at("Confirm")]
  // The scrollbar runs down the message's right edge, over the button.
  const bar = { x: title.x + 55, y: body.y }
  const answers: unknown[] = []
  void answer.then((value) => answers.push(value))

  await app.mockMouse.drag(bar.x, bar.y, confirm.x + 2, confirm.y)
  expect(await frame()).toContain("Confirm")
  await app.mockMouse.drag(body.x, body.y, confirm.x + 2, confirm.y)
  app.renderer.clearSelection()
  expect(await frame()).toContain("Confirm")
  await app.mockMouse.drag(bar.x, bar.y, bar.x + 8, bar.y)
  expect(await frame()).toContain("Confirm")
  await app.mockMouse.moveTo(confirm.x + 2, confirm.y)
  await app.mockMouse.drag(confirm.x + 2, confirm.y, body.x, body.y)
  expect(await frame()).toContain("Confirm")
  // Nor does that press count towards a later drag.
  await app.mockMouse.drag(bar.x, bar.y, confirm.x + 2, confirm.y)
  expect(await frame()).toContain("Confirm")
  expect(answers).toEqual([])

  await app.mockMouse.click(confirm.x + 2, confirm.y)
  expect(await answer).toBe(true)
})

test("a message that fits is shown whole, and offers no scrolling", async () => {
  const { frame } = await ask("Are you sure you want to share it?")
  const shown = await frame()
  expect(shown).toContain("Are you sure you want to share it?")
  expect(shown).toContain("Confirm")
  expect(shown).not.toContain("↑↓")
})
