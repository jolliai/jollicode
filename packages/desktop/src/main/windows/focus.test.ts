import { expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { setVoiceCallActive, wireWindowThrottling } from "./focus"

function windowFixture(visible: boolean) {
  const state = { visible, minimized: false, destroyed: false }
  const changes: boolean[] = []

  const win = Object.assign(new EventEmitter(), {
    isVisible: () => state.visible,
    isMinimized: () => state.minimized,
    webContents: Object.assign(new EventEmitter(), {
      isDestroyed: () => state.destroyed,
      setBackgroundThrottling: (allowed: boolean) => changes.push(allowed),
    }),
  })

  return { state, win, changes }
}

test.each([{ visible: true }, { visible: false }])(
  "Windows renderer follows window visibility (visible=$visible)",
  (initial) => {
    const fixture = windowFixture(initial.visible)
    const win = fixture.win
    wireWindowThrottling(win, "win32")
    expect(fixture.changes).toEqual([!initial.visible])

    fixture.state.visible = true
    win.emit("show")
    win.emit("blur")
    expect(fixture.changes.at(-1)).toBe(false)

    fixture.state.minimized = true
    win.emit("minimize")
    expect(fixture.changes.at(-1)).toBe(true)
    fixture.state.visible = false
    win.emit("hide")
    fixture.state.minimized = false
    win.emit("restore")
    expect(fixture.changes.at(-1)).toBe(true)

    fixture.state.visible = true
    win.emit("show")
    expect(fixture.changes.at(-1)).toBe(false)
    fixture.state.destroyed = true
    fixture.state.visible = false
    win.emit("hide")
    expect(fixture.changes.at(-1)).toBe(false)
  },
)

test("a voice call keeps its own renderer active until hangup, even while minimized", () => {
  const call = windowFixture(true)
  const other = windowFixture(true)
  wireWindowThrottling(call.win, "win32")
  wireWindowThrottling(other.win, "win32")
  setVoiceCallActive(call.win.webContents, true)

  for (const item of [call, other]) {
    item.state.minimized = true
    item.win.emit("minimize")
  }

  expect(call.changes.at(-1)).toBe(false)
  expect(other.changes.at(-1)).toBe(true)
  setVoiceCallActive(call.win.webContents, false)
  expect(call.changes.at(-1)).toBe(true)

  call.state.minimized = false
  call.win.emit("restore")
  setVoiceCallActive(call.win.webContents, true)
  setVoiceCallActive(call.win.webContents, false)
  expect(call.changes.at(-1)).toBe(false)
})

test("without Windows visibility handling only a call disables throttling", () => {
  const fixture = windowFixture(true)
  setVoiceCallActive(fixture.win.webContents, true)
  setVoiceCallActive(fixture.win.webContents, false)
  expect(fixture.changes).toEqual([false, true])
})

test("restoring a minimized fullscreen window can omit both restore and show", () => {
  const fixture = windowFixture(true)
  wireWindowThrottling(fixture.win, "win32")
  fixture.state.minimized = true
  fixture.win.emit("minimize")
  expect(fixture.changes.at(-1)).toBe(true)
  fixture.state.minimized = false
  fixture.win.emit("enter-full-screen")
  expect(fixture.changes.at(-1)).toBe(false)
  setVoiceCallActive(fixture.win.webContents, true)
  fixture.state.visible = false
  fixture.win.emit("leave-full-screen")
  expect(fixture.changes.at(-1)).toBe(false)
})

test.each(["win32", "linux"] as const)("renderer loss ends the call without a hangup on %s", (platform) => {
  const fixture = windowFixture(true)
  wireWindowThrottling(fixture.win, platform)
  setVoiceCallActive(fixture.win.webContents, true)
  fixture.win.webContents.emit("render-process-gone")
  expect(fixture.changes.at(-1)).toBe(platform !== "win32")
  fixture.state.minimized = true
  fixture.win.emit("minimize")
  expect(fixture.changes.at(-1)).toBe(true)
})
