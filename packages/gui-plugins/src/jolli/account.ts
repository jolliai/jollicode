// Drives the sign-in machine and signs out: the requests, the dialogs and the browser step at the edge.
import type { Plugin, ServerRef } from "@opencode/plugin/gui"
import { createSignal, onCleanup } from "solid-js"
import { JOLLI_INTEGRATION, type CourseStore } from "./course-store"
import type definition from "./index"
import {
  createSignInState,
  signingIn,
  SIGN_IN_POLL_MS,
  transitionSignIn,
  type SignInEffect,
  type SignInEvent,
} from "./sign-in-machine"

type Ctx = Parameters<Plugin.Setup<typeof definition>>[0]

/** How long one read of the sign-in attempt may take. */
const STATUS_TIMEOUT_MS = 15_000

export function createAccount(input: {
  readonly ctx: Ctx
  readonly server: () => ServerRef | undefined
  readonly courses: CourseStore
  /** Brings this window back once the browser step is done. */
  readonly focus: () => void
}) {
  const ctx = input.ctx
  const [state, setState] = createSignal(createSignInState())
  // The pending poll's timer, cleared when the plugin goes away.
  const timers = new Set<ReturnType<typeof setTimeout>>()

  const dispatch = (event: SignInEvent, origin?: ServerRef) => {
    const next = transitionSignIn(state(), event)

    if (next.state === state() && next.effects.length === 0) return
    setState(next.state)
    next.effects.forEach((effect) => run(effect, origin))
  }

  onCleanup(() => {
    timers.forEach(clearTimeout)
    dispatch({ type: "disposed" })
  })

  const failureTitle = (effect: Extract<SignInEffect, { type: "failed" }>) => {
    if (effect.reason === "legacy") return ctx.t("signIn.legacyChanged")

    if (effect.reason === "timeout") return ctx.t("signIn.timedOut")

    return effect.message ?? ctx.t("signIn.failed")
  }

  const run = (effect: SignInEffect, origin?: ServerRef) => {
    const server = origin ?? input.server()

    if (effect.type === "deadline") {
      const timer = setTimeout(() => {
        timers.delete(timer)
        dispatch({ type: "timed-out", attempt: effect.attempt })
      }, effect.ms)

      timers.add(timer)

      return
    }

    if (effect.type === "open") return ctx.system.openExternal(effect.url)

    if (effect.type === "failed")
      return void ctx.toast.show({
        variant: "error",
        title: failureTitle(effect),
      })

    if (effect.type === "signed-in") {
      ctx.toast.show({ variant: "success", title: ctx.t("signIn.done") })
      input.focus()
      void input.courses.refresh()

      return
    }

    if (effect.type === "confirm")
      return void ctx.dialogs
        .confirm({
          title: ctx.t("signIn.legacy.title"),
          description: [ctx.t("signIn.legacy.description", { path: effect.backupPath ?? "" }), effect.message]
            .filter(Boolean)
            .join("\n\n"),
          confirm: ctx.t("signIn.legacy.confirm"),
          cancel: ctx.t("signIn.legacy.cancel"),
          danger: true,
        })
        .then((accepted) => dispatch({ type: "confirm.answered", attempt: effect.attempt, accepted }))

    if (effect.type === "ask.code")
      return void ctx.dialogs
        .prompt({ title: ctx.t("signIn.code.title"), description: ctx.t("signIn.code.description") })
        .then((code) => dispatch({ type: "code.entered", attempt: effect.attempt, code }))

    if (!server) {
      if (effect.type === "cancel") return
      dispatch({ type: "failed", attempt: effect.attempt, message: undefined })

      return
    }

    const client = server.client

    if (effect.type === "cancel")
      return void client.integration.oauth
        .cancel({ integrationID: JOLLI_INTEGRATION, attemptID: effect.attemptID })
        .catch(() => undefined)

    // The client rejects with an Error that carries the server's message.
    const failed = (error: Error) =>
      dispatch({
        type: "failed",
        attempt: effect.attempt,
        message: error instanceof Error && error.message ? error.message : undefined,
      })

    if (effect.type === "preflight") {
      // As the CLI does: only an integration with a managed-credential policy has an older account to move in.
      void client.experimental.credential
        .policies()
        .then(async (policies) => {
          if (!policies.some((policy) => policy.integrationID === JOLLI_INTEGRATION))
            return dispatch({ type: "preflight.ready", attempt: effect.attempt })

          const answer = await client.experimental.credential.preflight({
            integrationID: JOLLI_INTEGRATION,
            confirmation: effect.confirmation,
          })

          if (answer.status === "ready") return dispatch({ type: "preflight.ready", attempt: effect.attempt })
          dispatch({
            type: "preflight.confirm",
            attempt: effect.attempt,
            challenge: answer.challenge,
            backupPath: answer.backupPath,
            message: answer.message,
          })
        })
        .catch(failed)

      return
    }

    if (effect.type === "connect")
      return void client.integration.oauth.connect({ integrationID: JOLLI_INTEGRATION, methodID: "oauth" }).then(
        (answer) =>
          dispatch(
            {
              type: "connect.started",
              attempt: effect.attempt,
              attemptID: answer.data.attemptID,
              url: answer.data.url,
              paste: answer.data.mode === "code",
            },
            server,
          ),
        failed,
      )

    if (effect.type === "complete")
      return void client.integration.oauth
        .complete({ integrationID: JOLLI_INTEGRATION, attemptID: effect.attemptID, code: effect.code })
        .then(() => dispatch({ type: "poll.pending", attempt: effect.attempt }), failed)

    const timer = setTimeout(() => {
      timers.delete(timer)
      void client.integration.oauth
        // One read may not hang the attempt: it fails like the server answering with an error.
        .status(
          { integrationID: JOLLI_INTEGRATION, attemptID: effect.attemptID },
          { signal: AbortSignal.timeout(STATUS_TIMEOUT_MS) },
        )
        .then((answer) => {
          const status = answer.data

          if (status.status === "pending") return dispatch({ type: "poll.pending", attempt: effect.attempt })

          if (status.status === "complete") return dispatch({ type: "poll.complete", attempt: effect.attempt })
          dispatch({
            type: "failed",
            attempt: effect.attempt,
            message: status.status === "failed" ? status.message : undefined,
          })
        }, failed)
    }, SIGN_IN_POLL_MS)

    timers.add(timer)
  }

  const signOut = async (options: { readonly switching: boolean }) => {
    const server = input.server()

    if (!server) return

    const confirmed = await ctx.dialogs.confirm({
      title: ctx.t("account.signOut.title"),
      description: ctx.t("account.signOut.description"),
      confirm: ctx.t("account.signOut.confirm"),
      cancel: ctx.t("account.signOut.cancel"),
      danger: true,
    })

    // The plugin may have unloaded while the dialog was open.
    if (!confirmed || ctx.signal.aborted) return

    const done = await server.client.experimental.credential.logout({ integrationID: JOLLI_INTEGRATION }).then(
      () => true,
      () => false,
    )

    if (ctx.signal.aborted) return
    ctx.toast.show(
      done
        ? { variant: "success", title: ctx.t("account.signedOut") }
        : { variant: "error", title: ctx.t("account.signOutFailed") },
    )
    void input.courses.refresh()

    if (done && options.switching) dispatch({ type: "start" })
  }

  return {
    signIn: () => dispatch({ type: "start" }),
    signingIn: () => signingIn(state()),
    /** Stops waiting for the browser, and withdraws the attempt the server holds. */
    cancel: () => dispatch({ type: "cancelled" }),
    signOut,
  }
}
