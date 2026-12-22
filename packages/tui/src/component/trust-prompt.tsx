import { ProjectTrustPrompt } from "@opencode-ai/core/project/trust-prompt"
import { createEffect } from "solid-js"
import { useSync } from "../context/sync"
import { useDialog } from "../ui/dialog"
import { DialogTrust } from "./dialog-trust"

/** Asks about the open project once nothing else is on screen that waits for the user. */
export function useTrustPrompt() {
  const sync = useSync()
  const dialog = useDialog()
  const prompt = ProjectTrustPrompt.create()

  const seen = new Map<string, number>()
  // Going to another project and back does not open it again.
  createEffect(() => {
    const directory = sync.trust.target?.directory
    const loads = sync.trust.loads
    if (directory === undefined || loads === undefined || seen.get(directory) === loads) return
    seen.set(directory, loads)
    prompt.loaded(directory)
  })
  createEffect(() => {
    const target = sync.trust.target
    const info = sync.trust.info
    if (!target || !info || sync.status !== "complete" || dialog.stack.length) return
    const { directory } = target
    if (!prompt.ask(directory, info)) return
    dialog.replace(
      () => <DialogTrust asking />,
      (by) => {
        if (by !== "user") return prompt.replaced(directory)
        const fingerprint = sync.trust.answer(target)?.info?.fingerprint
        if (fingerprint) prompt.dismissed(directory, fingerprint)
      },
    )
  })
}
