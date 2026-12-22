import { ProjectTrustPrompt } from "@opencode-ai/core/project/trust-prompt"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { ButtonV2 } from "@opencode-ai/ui/v2/button-v2"
import { TooltipV2 } from "@opencode-ai/ui/v2/tooltip-v2"
import { makeEventListener } from "@solid-primitives/event-listener"
import { createEffect, createMemo, createSignal, Match, on, onCleanup, Switch } from "solid-js"
import { useLanguage } from "@/context/language"
import { useSDK } from "@/context/sdk"
import { useServerSDK } from "@/context/server-sdk"
import { ProjectTrustDialog } from "./project-trust-dialog"
import { projectTrustFor } from "./project-trust-model"

/**
 * THE TRUST OF THE PROJECT ON SCREEN. Marks one that does not run everything it brings, for as long as that is so, and
 * asks about it once nothing else on screen waits for the user.
 */
export function ProjectTrustStatus() {
  const dialog = useDialog()
  const language = useLanguage()
  const serverSDK = useServerSDK()
  const sdk = useSDK()
  const target = createMemo(() => ({ server: serverSDK(), directory: sdk().directory }), undefined, {
    equals: (a, b) => a.server === b.server && a.directory === b.directory,
  })
  const question: { leave?: () => void } = {}
  const trust = createMemo(() => projectTrustFor(target().server))
  const info = createMemo(() => trust().info(target().directory))

  const marked = createMemo(() => {
    const value = info()
    return !!value && ProjectTrustPrompt.marked(value)
  })

  createEffect(on(target, ({ directory }) => onCleanup(trust().watch(directory))))
  // Files change while the user is in their editor.
  makeEventListener(window, "focus", () => void trust().refresh(target().directory))
  createEffect(() => {
    if (!info() || dialog.active) return
    if (trust().ask(target().directory)) ask()
  })
  createEffect(on(target, () => onCleanup(() => question.leave?.())))

  function ask() {
    const state = trust()
    const { server, directory } = target()
    const [left, setLeft] = createSignal(false)
    const outcome = { closed: false }
    // The page goes away with its tab, and the dialog would stay behind and ask about a project that is not on screen.
    question.leave = () => void setLeft(true)
    void dialog.show(
      () => (
        <ProjectTrustDialog
          server={server}
          directory={directory}
          question={{ left, gone: () => outcome.closed || state.replaced(directory) }}
        />
      ),
      () => {
        outcome.closed = true
        if (left()) return state.replaced(directory)
        state.dismissed(directory)
      },
    )
  }

  return (
    <Switch>
      <Match when={trust().preparing(target().directory)}>
        {(step) => (
          <span role="status" class="shrink-0 text-[12px] text-v2-text-text-muted">
            {language.t(`trust.preparing.${step()}`)}
          </span>
        )}
      </Match>
      <Match when={marked()}>
        <TooltipV2 class="shrink-0" placement="bottom" value={language.t("trust.badge.description")}>
          <ButtonV2
            type="button"
            size="small"
            variant="warning"
            data-action="project-trust"
            onClick={() => void dialog.show(() => <ProjectTrustDialog {...target()} />)}
          >
            {language.t("trust.badge")}
          </ButtonV2>
        </TooltipV2>
      </Match>
    </Switch>
  )
}
