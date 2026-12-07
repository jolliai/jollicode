// The full-window sign-in screen, as v1's Desktop showed it (`desktop/src/renderer/onboarding.tsx`): the app stays
// behind it while the person is signed out, while Jolli cannot be reached, and while none of their courses use Jolli
// Code. It sits under the app's dialogs and toasts, so the sign-in's own questions and errors show above it.
import type { Plugin } from "@opencode/plugin/gui"
import { Splash } from "@opencode/ui/logo"
import { createSignal, Match, Show, Switch } from "solid-js"
import type definition from "./index"

type Ctx = Parameters<Plugin.Setup<typeof definition>>[0]

// The screen's main action, as v1 drew it: a tall, wide button the eye finds first.
const CTA = "h-11 min-w-64 px-8 text-[15px] rounded-lg shadow-sm"

/** Why the app stays behind the screen. */
export type CoverReason = "signedOut" | "unreachable" | "noCourses"

export function SignInCover(props: {
  readonly ctx: Ctx
  readonly reason: CoverReason
  readonly signingIn: boolean
  readonly signIn: () => void
  readonly cancel: () => void
  /** Reads the courses again, bypassing the server's cache. Resolves once the read settles. */
  readonly recheck: () => Promise<void>
  readonly switchAccount: () => void
}) {
  const ctx = props.ctx
  const [checking, setChecking] = createSignal(false)

  const recheck = () => {
    if (checking()) return
    setChecking(true)
    void props.recheck().finally(() => setChecking(false))
  }

  const title = () => {
    if (props.reason === "noCourses") return ctx.t("cover.noCourses.title")

    if (props.reason === "unreachable") return ctx.t("cover.unreachable.title")

    return ctx.t("cover.signIn.title")
  }

  const body = () => {
    if (props.reason === "noCourses") return ctx.t("gate.noCourses")

    if (props.reason === "unreachable") return ctx.t("gate.unreachable")

    return ctx.t("cover.signIn.body")
  }

  return (
    <div
      data-component="jolli-sign-in-cover"
      role="dialog"
      aria-modal="true"
      aria-label={title()}
      class="fixed inset-0 z-[45] flex flex-col items-center justify-center gap-6 bg-v2-background-bg-base px-6"
    >
      <Splash class="h-20 w-16" />
      <div class="flex flex-col items-center gap-2 text-center">
        <h1 class="text-[18px] font-medium text-v2-text-text-base">{title()}</h1>
        <p class="max-w-sm text-14-regular text-v2-text-text-secondary">{body()}</p>
      </div>
      <Switch>
        <Match when={props.reason !== "signedOut"}>
          <div class="flex flex-col items-center gap-3">
            <ctx.ui.Button variant="contrast" size="large" class={CTA} busy={checking()} onClick={recheck}>
              {ctx.t("course.checkAgain")}
            </ctx.ui.Button>
            <ctx.ui.Button
              size="small"
              variant="ghost-muted"
              disabled={checking() || props.signingIn}
              onClick={props.switchAccount}
            >
              {ctx.t("account.switch")}
            </ctx.ui.Button>
          </div>
        </Match>
        <Match when={true}>
          <div class="flex flex-col items-center gap-3">
            <ctx.ui.Button variant="contrast" size="large" class={CTA} busy={props.signingIn} onClick={props.signIn}>
              {props.signingIn ? ctx.t("cover.signIn.waiting") : ctx.t("cover.signIn.action")}
            </ctx.ui.Button>
            {/* Closing the browser tab tells nobody: without a way out, the person waits for the attempt's deadline. */}
            <Show when={props.signingIn}>
              <p class="max-w-sm text-center text-12-regular text-v2-text-text-tertiary">
                {ctx.t("cover.signIn.hint")}
              </p>
              <ctx.ui.Button size="small" variant="ghost-muted" onClick={props.cancel}>
                {ctx.t("cover.signIn.cancel")}
              </ctx.ui.Button>
            </Show>
          </div>
        </Match>
      </Switch>
    </div>
  )
}
