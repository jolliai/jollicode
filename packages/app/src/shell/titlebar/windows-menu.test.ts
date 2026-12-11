import { expect, test } from "bun:test"
import { windowsMenuAccelerator } from "./windows-menu"
import { transitionDesktopMenuBar } from "./windows-menu-machine"

test("resolves the new window accelerator only with its modifiers", () => {
  expect(windowsMenuAccelerator(new KeyboardEvent("keydown", { key: "N", ctrlKey: true, shiftKey: true }))).toBe(
    "window.new",
  )
  expect(windowsMenuAccelerator(new KeyboardEvent("keydown", { key: "N" }))).toBeUndefined()
})

test("resolves Ctrl+Shift+W to close the window and leaves Ctrl+W to tabs", () => {
  expect(windowsMenuAccelerator(new KeyboardEvent("keydown", { key: "W", ctrlKey: true, shiftKey: true }))).toBe(
    "window.close",
  )
  expect(windowsMenuAccelerator(new KeyboardEvent("keydown", { key: "w", ctrlKey: true }))).toBeUndefined()
})

test.each(["v", "c", "x", "a", "A", "z", "y"])("leaves Ctrl+%s to the focused editor", (key) => {
  expect(windowsMenuAccelerator(new KeyboardEvent("keydown", { key, ctrlKey: true }))).toBeUndefined()
})

test("the desktop menu bar switches menus only while active and ignores the previous menu closing", () => {
  const closed = { status: "closed" } as const

  expect(transitionDesktopMenuBar(closed, { type: "hovered", menu: "file" })).toBe(closed)

  const file = transitionDesktopMenuBar(closed, { type: "opened", menu: "file" })

  expect(file).toEqual({ status: "open", menu: "file" })

  const edit = transitionDesktopMenuBar(file, { type: "hovered", menu: "edit" })

  expect(edit).toEqual({ status: "open", menu: "edit" })
  expect(transitionDesktopMenuBar(edit, { type: "closed", menu: "file" })).toBe(edit)
  expect(transitionDesktopMenuBar(edit, { type: "closed", menu: "edit" })).toEqual(closed)
})
