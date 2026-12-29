import type { App, BrowserWindow, WebContents } from "electron"

export type FocusableWindow = Pick<BrowserWindow, "isMinimized" | "restore" | "show" | "focus">

type Renderer = Pick<WebContents, "setBackgroundThrottling" | "isDestroyed">

const calls = new WeakMap<Renderer, (active: boolean) => void>()

export function setVoiceCallActive(contents: Renderer, active: boolean) {
  const update = calls.get(contents)

  if (update) return update(active)
  contents.setBackgroundThrottling(!active)
}

// On Windows, covering a window during startup or OAuth can stall both the first
// paint and the renderer's integration updates. Only throttle a hidden or
// minimized window, and never interrupt an active voice call.
export function wireWindowThrottling(
  win: Pick<BrowserWindow, "isVisible" | "isMinimized"> & {
    webContents: Renderer & { on(event: "render-process-gone", listener: () => void): void }
    on(
      event: "show" | "hide" | "minimize" | "restore" | "enter-full-screen" | "leave-full-screen",
      listener: () => void,
    ): void
  },
  platform: NodeJS.Platform,
) {
  const contents = win.webContents

  // A replacement renderer can reuse these contents without the old call ever hanging up.
  contents.on("render-process-gone", () => {
    if (!contents.isDestroyed()) setVoiceCallActive(contents, false)
  })

  if (platform !== "win32") return

  let inCall = false

  const sync = () => {
    if (contents.isDestroyed()) return
    contents.setBackgroundThrottling(!inCall && (!win.isVisible() || win.isMinimized()))
  }

  calls.set(contents, (active) => {
    inCall = active
    sync()
  })
  win.on("show", sync)
  win.on("hide", sync)
  win.on("minimize", sync)
  win.on("restore", sync)
  // Windows restores a minimized fullscreen window by entering fullscreen again.
  win.on("enter-full-screen", sync)
  win.on("leave-full-screen", sync)
  sync()
}

export function showWindow(win: Pick<FocusableWindow, "isMinimized" | "restore" | "show"> | null | undefined) {
  if (!win) return

  if (win.isMinimized()) win.restore()
  win.show()
}

export function focusWindow(
  win: Pick<FocusableWindow, "isMinimized" | "restore" | "focus"> | null | undefined,
  app: Pick<App, "focus">,
) {
  if (!win) return

  if (win.isMinimized()) win.restore()

  if (process.platform === "darwin") app.focus({ steal: true })
  win.focus()
}
