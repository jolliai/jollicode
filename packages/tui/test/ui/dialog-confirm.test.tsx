/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { onMount, type JSX } from "solid-js"
import { ConfigProvider } from "../../src/config"
import { Keymap } from "../../src/context/keymap"
import { ThemeProvider } from "../../src/context/theme"
import { DialogProvider, useDialog } from "../../src/ui/dialog"
import { DialogConfirm } from "../../src/ui/dialog-confirm"
import { ToastProvider } from "../../src/ui/toast"
import { emptyThemeSource, tmpdir } from "../fixture/fixture"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

const mount = (state: string, view: () => JSX.Element) =>
  testRender(
    () => (
      <TestTuiContexts directory={state} paths={{ state }}>
        <ConfigProvider config={createTuiResolvedConfig({ animations: false })}>
          <ThemeProvider mode="dark" source={emptyThemeSource}>
            <Keymap.Provider>
              <ToastProvider>
                <DialogProvider>{view()}</DialogProvider>
              </ToastProvider>
            </Keymap.Provider>
          </ThemeProvider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 80, height: 24, kittyKeyboard: true },
  )

test("only a press and release on the same button answers, not a drag that ends there or outside the dialog", async () => {
  await using temporary = await tmpdir()
  const answers: string[] = []
  const lines = Array.from({ length: 20 }, (_, index) => `“Chat ${index + 1}” · 42 messages`)

  function View() {
    const dialog = useDialog()
    onMount(() =>
      dialog.replace(
        () => (
          <DialogConfirm
            title="Turn in assignment"
            message={lines.join("\n")}
            initial="cancel"
            scroll
            label={{ cancel: "Cancel", confirm: "Turn in" }}
            onConfirm={() => answers.push("confirm")}
            onCancel={() => answers.push("cancel")}
          />
        ),
        () => answers.push("closed"),
      ),
    )
    return <box />
  }

  const app = await mount(temporary.path, () => <View />)
  try {
    app.renderer.start()
    const shown = await app.waitForFrame((frame) => frame.includes("scroll ↑↓") && frame.includes("Turn In"))
    const rows = shown.split("\n")
    const at = (text: string) => {
      const y = rows.findIndex((row) => row.includes(text))
      return { x: rows[y]!.indexOf(text), y }
    }
    const [body, button] = [at("“Chat 1”"), at("Turn In")]
    // The scrollbar runs down the message's right edge, over the button.
    const bar = { x: rows[body.y]!.indexOf("█"), y: body.y }

    await app.mockMouse.drag(bar.x, bar.y, button.x + 2, button.y)
    expect(answers).toEqual([])
    await app.mockMouse.drag(body.x, body.y, button.x + 2, button.y)
    app.renderer.clearSelection()
    expect(answers).toEqual([])
    await app.mockMouse.drag(bar.x, bar.y, bar.x + 8, bar.y)
    expect(answers).toEqual([])
    await app.mockMouse.moveTo(button.x + 2, button.y)
    await app.mockMouse.drag(button.x + 2, button.y, body.x, body.y)
    expect(answers).toEqual([])
    // Nor does that press count towards a later drag.
    await app.mockMouse.drag(bar.x, bar.y, button.x + 2, button.y)
    expect(answers).toEqual([])

    await app.mockMouse.click(button.x + 2, button.y)
    expect(answers[0]).toBe("confirm")
  } finally {
    app.renderer.destroy()
  }
})

test("a button drawn under a mouse at rest isn't selected until the mouse moves on it", async () => {
  await using temporary = await tmpdir()
  const answers: string[] = []
  const opened: { dialog?: ReturnType<typeof useDialog> } = {}
  const open = () =>
    opened.dialog?.replace(() => (
      <DialogConfirm
        title="Turn in assignment"
        message="Turn in Lab 4?"
        initial="cancel"
        label={{ cancel: "Cancel", confirm: "Turn in" }}
        onConfirm={() => answers.push("confirm")}
        onCancel={() => answers.push("cancel")}
      />
    ))

  function View() {
    opened.dialog = useDialog()
    return <box />
  }

  const app = await mount(temporary.path, () => <View />)
  try {
    app.renderer.start()
    await app.waitForFrame(() => opened.dialog !== undefined)
    open()
    const rows = (await app.waitForFrame((frame) => frame.includes("Turn In"))).split("\n")
    const y = rows.findIndex((row) => row.includes("Turn In"))
    const x = rows[y]!.indexOf("Turn In") + 2
    app.mockInput.pressEnter()
    await app.waitForFrame((frame) => !frame.includes("Turn In"))
    expect(answers).toEqual(["cancel"])

    // The mouse rests where the button will be, then the dialog opens under it.
    await app.mockMouse.moveTo(x, y)
    open()
    await app.waitForFrame((frame) => frame.includes("Turn In"))
    await app.waitForVisualIdle()
    app.mockInput.pressEnter()
    await app.waitForFrame((frame) => !frame.includes("Turn In"))
    expect(answers).toEqual(["cancel", "cancel"])

    // Moving it on the button still selects it.
    open()
    await app.waitForFrame((frame) => frame.includes("Turn In"))
    await app.mockMouse.moveTo(x + 1, y)
    app.mockInput.pressEnter()
    await app.waitForFrame((frame) => !frame.includes("Turn In"))
    expect(answers).toEqual(["cancel", "cancel", "confirm"])
  } finally {
    app.renderer.destroy()
  }
})
