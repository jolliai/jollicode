import { ProjectTrustPrompt } from "@opencode-ai/core/project/trust-prompt"
import { ProjectTrustText } from "@opencode-ai/core/project/trust-text"
import type { ProjectTrustInfo } from "@opencode-ai/sdk/v2/client"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { ButtonV2 } from "@opencode-ai/ui/v2/button-v2"
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from "@opencode-ai/ui/v2/dialog-v2"
import { createEffect, createMemo, For, on, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/context/language"
import type { ServerSDK } from "@/context/server-sdk"
import { showToast } from "@/utils/toast"
import { projectTrustFor, trustActions, type TrustAction } from "./project-trust-model"

/** Long enough to notice that the list is another one. A click may have been on its way to the old one. */
const HOLD_MS = 1000

/** What the project wants to run, and what the user can do about it. */
export function ProjectTrustDialog(props: {
  server: ServerSDK
  directory: string
  /** Set when nobody opened this dialog. `left`: the project is not on screen any more. */
  question?: { left: () => boolean; gone: () => void }
}) {
  const dialog = useDialog()
  const language = useLanguage()
  const trust = projectTrustFor(props.server)
  const refs: { first?: HTMLButtonElement; hold?: ReturnType<typeof setTimeout> } = {}
  const [store, setStore] = createStore({
    // Replaced as a whole and never merged, because the user decides about exactly what is on screen.
    shown: { info: trust.info(props.directory) },
    notice: undefined as "updated" | "failed" | undefined,
    busy: false,
    held: false,
  })
  const info = () => store.shown.info
  const view = createMemo(() => {
    const value = info()
    return value && ProjectTrustPrompt.view(value)
  })
  const actions = createMemo(() => trustActions(view() ?? "unavailable"))

  const show = (next: ProjectTrustInfo, notice?: "updated") => {
    clearTimeout(refs.hold)
    setStore({ shown: { info: next }, notice, held: true })
    refs.hold = setTimeout(() => setStore("held", false), HOLD_MS)
    // Away from a button that would run what was just replaced.
    refs.first?.focus({ preventScroll: true })
  }

  onCleanup(trust.watch(props.directory))
  onCleanup(() => props.question?.gone())
  onCleanup(() => clearTimeout(refs.hold))
  createEffect(() => {
    if (props.question?.left()) dialog.closeOwn()
  })
  createEffect(
    on(
      () => trust.info(props.directory),
      (next) => {
        if (!next) return
        const question = ProjectTrustPrompt.view(next) === "question"
        if (props.question && (!question || next.declined)) return dialog.closeOwn()
        const previous = info()
        if (
          previous?.fingerprint === next.fingerprint &&
          previous?.state === next.state &&
          previous?.active === next.active
        )
          return
        const asked = question && previous && ProjectTrustPrompt.view(previous) === "question"
        show(next, asked && previous.fingerprint !== next.fingerprint ? "updated" : undefined)
      },
      { defer: true },
    ),
  )

  const title = createMemo(() => {
    switch (view()) {
      case "question":
        return language.t(info()?.changed ? "trust.question.changed" : "trust.question.title")
      case "problem":
        return language.t("trust.problem.title")
      case "pending":
      case "trusted":
        return language.t("trust.trusted.title")
      default:
        return language.t("trust.title")
    }
  })
  const text = createMemo((): string[] => {
    switch (view()) {
      case "question":
        return [language.t("trust.question.author"), language.t("trust.question.later")]
      case "problem":
        return [problem(info()?.problem, language.t)]
      case "pending":
        return [language.t("trust.pending")]
      case "trusted":
        return [language.t("trust.trusted.revoke")]
      case "reopen":
        return [language.t("trust.reopen")]
      case "plain":
        return [language.t("trust.plain")]
      case "unavailable":
        return [language.t("trust.unavailable")]
    }
    const status = trust.status(props.directory)
    if (!status) return [language.t("trust.preparing.checking")]
    return [language.t(status === "failed" ? "common.requestFailed" : "trust.unavailable")]
  })
  const label = (action: TrustAction) => language.t(action === "close" ? "common.close" : `trust.action.${action}`)

  const send = (client: ReturnType<ServerSDK["createClient"]>, action: Exclude<TrustAction, "close">) => {
    if (action === "revoke") return client.project.trust.revoke()
    return client.project.trust.decide({
      fingerprint: info()?.fingerprint,
      decision: action === "decline" ? "declined" : "trusted",
    })
  }
  async function run(action: TrustAction) {
    if (action === "close") return dialog.closeOwn()
    if (store.busy) return
    setStore("busy", true)
    const client = props.server.createClient({ directory: props.directory, throwOnError: false })
    const { data, error } = await send(client, action).catch((error: unknown) => ({ data: undefined, error }))
    setStore("busy", false)
    if (!data) {
      const changed = changedInfo(error)
      if (changed) return show(changed, "updated")
      return setStore("notice", "failed")
    }
    void trust.refresh(props.directory)
    dialog.closeOwn()
    if (action !== "trust" && action !== "reopen") return
    // The badge stays until the project is opened again, which a running reply holds up.
    const status = await client.session.status().catch(() => undefined)
    if (Object.values(status?.data ?? {}).every((item) => item.type === "idle")) return
    showToast({ title: language.t("trust.trusted.title"), description: language.t("trust.pending") })
  }

  return (
    <Dialog fit>
      <DialogHeader>
        <DialogTitle>{title()}</DialogTitle>
      </DialogHeader>
      <DialogBody class="flex w-full flex-col gap-4 px-4 pb-1 text-[13px] leading-5 text-v2-text-text-muted">
        <div dir="ltr" class="text-start font-mono text-[12px] [overflow-wrap:anywhere]">
          {ProjectTrustText.printable(props.directory)}
        </div>
        <Show when={store.notice}>
          {(notice) => (
            <p role="alert" class="text-v2-state-fg-warning">
              {language.t(notice() === "failed" ? "trust.failed" : "trust.question.updated")}
            </p>
          )}
        </Show>
        <Show when={info()?.items.length}>
          <ul
            // Scrolls on its own, so the keyboard has to reach it.
            tabindex="0"
            aria-label={language.t("trust.items")}
            class="flex max-h-[min(320px,calc(100vh-320px))] flex-col gap-2 overflow-y-auto rounded-[6px] border border-v2-border-border-muted p-3 focus-visible:outline focus-visible:outline-v2-border-border-focus"
          >
            <For each={info()?.items}>
              {(item) => (
                <li class="flex gap-3">
                  <span class="w-28 shrink-0">{language.t(`trust.kind.${item.kind}`)}</span>
                  {/* Spaces are kept: collapsed ones would make a command look like another one. */}
                  <span
                    dir="ltr"
                    class="min-w-0 flex-1 whitespace-pre-wrap text-start font-mono text-[12px] text-v2-text-text-base [overflow-wrap:anywhere]"
                  >
                    {ProjectTrustText.printable(item.detail ?? item.path)}
                    <Show when={item.detail}>
                      <span class="text-v2-text-text-muted"> ({ProjectTrustText.printable(item.path)})</span>
                    </Show>
                  </span>
                </li>
              )}
            </For>
          </ul>
        </Show>
        <div>
          <For each={text()}>{(line) => <p>{line}</p>}</For>
        </div>
      </DialogBody>
      <DialogFooter>
        <For each={actions()}>
          {(action, index) => (
            <ButtonV2
              ref={(element: HTMLButtonElement) => {
                if (index() === 0) refs.first = element
              }}
              type="button"
              variant={action === "trust" || action === "revoke" ? "warning" : "neutral"}
              autofocus={index() === 0}
              disabled={store.busy || (action === "trust" && store.held)}
              onClick={() => void run(action)}
            >
              {label(action)}
            </ButtonV2>
          )}
        </For>
      </DialogFooter>
    </Dialog>
  )
}

function changedInfo(error: unknown) {
  if (typeof error !== "object" || error === null || !("trust" in error)) return
  if (ProjectTrustPrompt.supported(error.trust)) return error.trust as ProjectTrustInfo
}

function problem(value: ProjectTrustInfo["problem"], t: ReturnType<typeof useLanguage>["t"]) {
  if (value?.reason === "database") return t("trust.problem.database")
  if (!value?.path) return t("trust.problem.files")
  const file = ProjectTrustText.printable(value.path)
  return t(value.reason === "too_large" ? "trust.problem.tooLarge" : "trust.problem.unreadable", { file })
}
