import { createStore } from "solid-js/store"
import { useCommand } from "@/shell/commands/command"
import { usePlatform } from "@/runtime/platform/platform"
import { WindowsAppMenu } from "./windows-menu"

export default {
  title: "App/Desktop/Window menu",
  id: "app-desktop-window-menu",
}

function WindowMenuStory() {
  const [state, setState] = createStore({ action: "No action" })
  const command = useCommand()
  const platform = usePlatform()

  return (
    <div class="flex flex-col items-start gap-4">
      <div class="flex h-11 w-full items-center bg-v2-background-bg-deep px-2">
        <WindowsAppMenu
          variant="menubar"
          command={{
            ...command,
            options: [
              { id: "tab.new", title: "New session", keybind: "", editable: false },
              { id: "settings.open", title: "Settings", keybind: "", editable: false },
            ],
            trigger: (id) => setState("action", id),
          }}
          platform={{
            ...platform,
            runDesktopMenuAction: async (action) => setState("action", action),
          }}
        />
      </div>
      <output>{state.action}</output>
    </div>
  )
}

export const MenuBar = { render: () => <WindowMenuStory /> }
