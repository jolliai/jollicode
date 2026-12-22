import { ProjectTrustPrompt } from "@opencode-ai/core/project/trust-prompt"
import { Match, Switch } from "solid-js"
import { useSync } from "../context/sync"
import { useTheme } from "../context/theme"
import { useDialog } from "../ui/dialog"
import { DialogTrust } from "./dialog-trust"

/** Stays on screen for as long as the project does not run everything it brings. */
export function TrustBadge() {
  const sync = useSync()
  const dialog = useDialog()
  const { theme } = useTheme()

  return (
    <Switch>
      <Match when={sync.trust.preparing}>
        {(step) => (
          <text flexShrink={0} fg={theme.textMuted}>
            {step() === "installing" ? "Installing the project's dependencies…" : "Checking the project…"}
          </text>
        )}
      </Match>
      <Match when={sync.trust.info && ProjectTrustPrompt.marked(sync.trust.info)}>
        <text flexShrink={0} fg={theme.warning} onMouseUp={() => dialog.replace(() => <DialogTrust />)}>
          △ Restricted <span style={{ fg: theme.textMuted }}>/trust</span>
        </text>
      </Match>
    </Switch>
  )
}
