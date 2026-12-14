import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { usePlugin } from "@opencode/plugin/gui"
import { PluginContext } from "@opencode/plugin/gui/host"
import { onMount } from "solid-js"
import { createStore, produce } from "solid-js/store"
import { DialogReleaseNotes, type Highlight } from "./whats-new"

const highlights: Highlight[] = [
  { title: "Split panes", description: "Work on two sessions side by side." },
  { title: "Voice input", description: "Talk to the agent instead of typing." },
  { title: "Session tabs", description: "Keep the sessions you use most open." },
]

function Open(props: { highlights: Highlight[] }) {
  const dialog = useDialog()
  const [preference, setPreference] = createStore({ enabled: true })

  function updatePreference(update: (draft: { enabled: boolean }) => void) {
    setPreference(produce(update))
  }

  // The opt-out is visible in the story without writing the app's real settings.
  const context = Object.create(usePlugin(), {
    stores: { value: { releaseNotes: { update: updatePreference } } },
  })

  const open = () =>
    dialog.show(() => (
      <PluginContext.Provider value={context}>
        <DialogReleaseNotes highlights={props.highlights} dialog={{ close: () => dialog.close() }} />
      </PluginContext.Provider>
    ))

  onMount(open)

  return (
    <div>
      <Button onClick={open}>Open What's New</Button>
      <output class="ml-3">{preference.enabled ? "Release notes enabled" : "Release notes disabled"}</output>
    </div>
  )
}

export default { title: "App/Dialogs/What's New", id: "app-dialog-whats-new" }

export const Paged = { render: () => <Open highlights={highlights} /> }

export const Single = { render: () => <Open highlights={highlights.slice(0, 1)} /> }
