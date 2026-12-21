import type { App, BrowserWindow, WebContents } from "electron"

export type FocusableWindow = Pick<BrowserWindow, "isMinimized" | "restore" | "show" | "focus">

// On Windows, covering a window during startup or OAuth can stall both the first
// paint and the renderer's integration updates. A covered window is still open.
export function wireWindowThrottling(
  win: Pick<BrowserWindow, "isVisible" | "isMinimized"> & {
    webContents: Pick<WebContents, "setBackgroundThrottling" | "isDestroyed">
    on(event: "show" | "hide" | "minimize" | "restore", listener: () => void): void
  },
) {
  const sync = () => {
    if (win.webContents.isDestroyed()) return
    win.webContents.setBackgroundThrottling(!win.isVisible() || win.isMinimized())
  }

  win.on("show", sync)
  win.on("hide", sync)
  win.on("minimize", sync)
  win.on("restore", sync)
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
