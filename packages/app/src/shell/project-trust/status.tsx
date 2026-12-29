import { ProjectTrustPrompt } from "@opencode/util/project-trust-prompt"
import { ProjectTrustText } from "@opencode/util/project-trust-text"
import { uuid } from "@opencode/util/uuid"
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { showToast } from "@opencode/ui/toast"
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import type { ServerSDK } from "@/runtime/server/client"
import { formatServerError } from "@/runtime/server/errors"
import { type Action, type Event, type State, transition, view } from "./machine"

// Switching tabs mounts this again. What the user already dismissed has to outlast that.
const prompts = new WeakMap<ServerSDK, ReturnType<typeof ProjectTrustPrompt.create>>()

function promptFor(sdk: ServerSDK) {
  const known = prompts.get(sdk)

  if (known) return known

  const created = ProjectTrustPrompt.create()
  prompts.set(sdk, created)

  return created
}

export function ProjectTrustStatus(props: { sdk: ServerSDK; directory: string }) {
  const language = useLanguage()
  const dialog = useDialog()
  const id = uuid()
  const abort = new AbortController()
  const location = { directory: props.directory }
  const prompt = promptFor(props.sdk)
  const [state, setState] = createSignal<State>({ type: "checking", attempt: 0 })
  const dispatch = (event: Event) => setState((state) => transition(state, event))
  const display = createMemo(() => view(state()))
  const refresh = () => dispatch({ type: "refresh" })
  const events = props.sdk.event.location(props.directory)
  onCleanup(events.on("experimental.projectTrust.updated", refresh))
  onCleanup(events.on("location.shutdown", refresh))
  onCleanup(props.sdk.event.on("server.connected", refresh))
  onCleanup(() => {
    abort.abort()
    dispatch({ type: "disposed" })
    dialog.close(id)
  })

  createEffect(
    on(state, (next) => {
      const api = props.sdk.api.experimental.projectTrust

      if (next.type === "checking") {
        void api.get({ location }, { signal: abort.signal }).then(
          ({ data }) => {
            if (!ProjectTrustPrompt.supported(data)) return dispatch({ type: "failed", attempt: next.attempt })

            if (next.previous?.fingerprint !== data.fingerprint) prompt.loaded(props.directory)
            dispatch({ type: "loaded", attempt: next.attempt, report: data })
          },
          () => dispatch({ type: "failed", attempt: next.attempt }),
        )
      }

      if (next.type === "ready" && next.held) {
        const timer = setTimeout(() => dispatch({ type: "elapsed", attempt: next.attempt }), 1000)
        onCleanup(() => clearTimeout(timer))
      }

      if (next.type !== "saving") return

      const request =
        next.action === "revoke"
          ? api.revoke({ location })
          : (next.action === "trusted" && next.report.state === "restricted"
              ? (props.sdk.interactive?.experimental.projectTrust ?? api)
              : api
            ).decide({
              location,
              fingerprint: next.report.fingerprint!,
              decision: next.action,
            })

      void request.then(
        () => {
          if (next.action === "revoke" && next.report.fingerprint) {
            prompt.dismissed(props.directory, next.report.fingerprint)
          }

          dispatch({ type: "saved" })
          dialog.close(id)
        },
        (cause) => {
          if (abort.signal.aborted) return
          showToast({
            variant: "error",
            title: language.t("trust.failed"),
            description:
              next.action === "trusted" && next.report.state === "restricted" && !props.sdk.interactive
                ? "jollicode trust"
                : formatServerError(cause, language.t),
          })
          dispatch({ type: "failed", attempt: next.attempt })
        },
      )
    }),
  )

  createEffect(() => {
    const current = display()

    if (dialog.active || !current.canAsk || !current.report) return

    if (prompt.ask(props.directory, current.report)) open()
  })

  function open() {
    void dialog.show(
      () => (
        <TrustDialog
          display={display}
          directory={props.directory}
          choose={(action) => dispatch({ type: "choose", action })}
        />
      ),
      () => {
        // Leaving the project closes the question without an answer.
        if (abort.signal.aborted) return

        const fingerprint = display().report?.fingerprint

        if (fingerprint) prompt.dismissed(props.directory, fingerprint)
      },
      id,
      abort.signal,
    )
  }

  return (
    <Show when={display().report?.available && display().status !== "plain"}>
      <Button class="[app-region:no-drag]" variant="ghost" title={language.t("trust.title")} onClick={open}>
        {language.t(display().marked ? "trust.badge" : "trust.title")}
      </Button>
    </Show>
  )
}

function TrustDialog(props: {
  directory: string
  display: () => ReturnType<typeof view>
  choose: (action: Action) => void
}) {
  const language = useLanguage()
  const dialog = useDialog()

  const title = () => {
    switch (props.display().status) {
      case "question":
        return language.t(props.display().changed ? "trust.question.changed" : "trust.question.title")
      case "problem":
        return language.t("trust.problem.title")
      case "trusted":
        return language.t("trust.trusted.title")
      default:
        return language.t("trust.title")
    }
  }

  const description = () => {
    switch (props.display().status) {
      case "question":
        return [language.t("trust.question.author"), language.t("trust.question.later")].join(" ")
      case "trusted":
        return language.t("trust.trusted.revoke")
      case "problem":
        return problem()
      case "pending":
        return language.t("trust.pending")
      case "plain":
        return language.t("trust.plain")
      case "reopen":
        return language.t("trust.reopen")
      default:
        return language.t(props.display().checking ? "trust.preparing.checking" : "trust.unavailable")
    }
  }

  const problem = () => {
    const found = props.display().report?.problem
    const file = found?.path && ProjectTrustText.printable(found.path)

    if (found?.reason === "database") return language.t("trust.problem.database")

    if (!file) return language.t("trust.problem.files")

    return language.t(found.reason === "too_large" ? "trust.problem.tooLarge" : "trust.problem.unreadable", { file })
  }

  const label = (action: Action) => {
    if (action === "declined") return language.t("trust.action.decline")

    if (action === "revoke") return language.t("trust.action.revoke")

    return language.t(props.display().status === "question" ? "trust.action.trust" : "trust.action.reopen")
  }

  return (
    <Dialog fit>
      <DialogHeader>
        <DialogTitleGroup title={title()} description={description()} />
      </DialogHeader>
      <DialogBody class="flex min-h-0 flex-col gap-3">
        <div class="break-all font-mono text-12-regular">{ProjectTrustText.printable(props.directory)}</div>
        <Show when={props.display().changed}>
          <div role="status">{language.t("trust.question.updated")}</div>
        </Show>
        <ul class="max-h-[40vh] overflow-y-auto" aria-label={language.t("trust.items")}>
          <For each={props.display().report?.items}>
            {(item) => (
              <li class="flex flex-col gap-1 border-t border-v2-border-border-weak py-2">
                <span>{language.t(`trust.kind.${item.kind}`)}</span>
                <code class="whitespace-pre-wrap break-all">
                  {ProjectTrustText.printable(item.detail ?? item.path)}
                </code>
                <Show when={item.detail}>
                  <span class="break-all text-12-regular">{ProjectTrustText.printable(item.path)}</span>
                </Show>
              </li>
            )}
          </For>
        </ul>
      </DialogBody>
      <DialogFooter>
        <Show when={props.display().status !== "question"}>
          <Button variant="ghost" autofocus onClick={() => dialog.close()}>
            {language.t("common.close")}
          </Button>
        </Show>
        <For each={props.display().actions}>
          {(action) => (
            <Button
              variant={({ trusted: "contrast", revoke: "danger", declined: "ghost" } as const)[action]}
              autofocus={action === "declined"}
              disabled={props.display().disabled(action)}
              onClick={() => props.choose(action)}
            >
              {label(action)}
            </Button>
          )}
        </For>
      </DialogFooter>
    </Dialog>
  )
}
