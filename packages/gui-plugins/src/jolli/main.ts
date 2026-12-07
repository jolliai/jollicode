import { app } from "electron"
import type { Plugin } from "@opencode/plugin/gui/main"
import { JolliMain } from "./contract"

const setup: Plugin.MainSetup = (ctx) => {
  ctx.provide(JolliMain, {
    focusWindow: async (_, caller) => {
      const window = ctx.windows.get(caller.window)

      if (!window || window.isDestroyed()) return

      if (window.isMinimized()) window.restore()
      window.show()

      // macOS does not hand focus to a window of a background app without stealing it.
      if (process.platform === "darwin") app.focus({ steal: true })

      window.focus()
    },
  })
}

export default setup
