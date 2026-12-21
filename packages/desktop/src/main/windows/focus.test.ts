import { expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { wireWindowThrottling } from "./focus"

test.each([{ visible: true }, { visible: false }])(
  "Windows renderer follows window visibility (visible=$visible)",
  (initial) => {
    const state = { visible: initial.visible, minimized: false, destroyed: false }
    const changes: boolean[] = []
    const win = Object.assign(new EventEmitter(), {
      isVisible: () => state.visible,
      isMinimized: () => state.minimized,
      webContents: {
        isDestroyed: () => state.destroyed,
        setBackgroundThrottling: (allowed: boolean) => changes.push(allowed),
      },
    })

    wireWindowThrottling(win)
    expect(changes).toEqual([!initial.visible])
    if (!initial.visible) {
      state.visible = true
      win.emit("show")
    }
    win.emit("blur")
    expect(changes.at(-1)).toBe(false)

    state.minimized = true
    win.emit("minimize")
    expect(changes.at(-1)).toBe(true)
    state.visible = false
    win.emit("hide")
    state.minimized = false
    win.emit("restore")
    expect(changes.at(-1)).toBe(true)
    state.visible = true
    win.emit("show")
    expect(changes.at(-1)).toBe(false)
    state.destroyed = true
    state.visible = false
    win.emit("hide")
    expect(changes.at(-1)).toBe(false)
  },
)
