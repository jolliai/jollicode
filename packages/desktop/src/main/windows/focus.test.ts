import { expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { setVoiceCallActive, wireWindowThrottling } from "./focus"

function windowFixture(visible: boolean) {
  const state = { visible, minimized: false, destroyed: false }
  const changes: boolean[] = []

  const win = Object.assign(new EventEmitter(), {
    isVisible: () => state.visible,
    isMinimized: () => state.minimized,
    webContents: {
      isDestroyed: () => state.destroyed,
      setBackgroundThrottling: (allowed: boolean) => changes.push(allowed),
    },
  })

  return { state, win, changes }
}

test.each([{ visible: true }, { visible: false }])(
  "Windows renderer follows window visibility (visible=$visible)",
  (initial) => {
    const fixture = windowFixture(initial.visible)
    const win = fixture.win
    wireWindowThrottling(win)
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
  wireWindowThrottling(call.win)
  wireWindowThrottling(other.win)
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
