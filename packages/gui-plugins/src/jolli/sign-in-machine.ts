// Signing in to Jolli from the app: the legacy-account preflight the CLI runs before its OAuth, then the native
// integration OAuth, whose browser step the person finishes outside the app. The host's connect dialog is not used:
// it exists only where a composer is mounted, and it does not run the preflight.

/** How long to wait between two reads of the sign-in attempt. */
export const SIGN_IN_POLL_MS = 1_000

/** How long the browser step may take before the attempt is withdrawn, so a sign-in left unfinished never hangs. */
export const SIGN_IN_WAIT_MS = 10 * 60_000

export type SignInState =
  | { readonly type: "idle"; readonly attempt: number }
  /** Asking the server whether an older account must be moved in first; `confirmed` once the person agreed. */
  | { readonly type: "preflight"; readonly attempt: number; readonly confirmed: boolean }
  /** The person reviews the backup and the old clients they must stop. */
  | { readonly type: "confirming"; readonly attempt: number; readonly challenge: string }
  | { readonly type: "connecting"; readonly attempt: number }
  /** The browser is open; the server finishes the sign-in through its own loopback. */
  | { readonly type: "waiting"; readonly attempt: number; readonly attemptID: string }
  /** The browser is open; the person pastes the code it shows. */
  | { readonly type: "pasting"; readonly attempt: number; readonly attemptID: string }
  | { readonly type: "disposed" }

export type SignInEvent =
  | { readonly type: "start" }
  | { readonly type: "preflight.ready"; readonly attempt: number }
  | {
      readonly type: "preflight.confirm"
      readonly attempt: number
      readonly challenge: string | undefined
      readonly backupPath: string | undefined
      readonly message: string | undefined
    }
  | { readonly type: "confirm.answered"; readonly attempt: number; readonly accepted: boolean }
  | {
      readonly type: "connect.started"
      readonly attempt: number
      readonly attemptID: string
      readonly url: string
      readonly paste: boolean
    }
  | { readonly type: "code.entered"; readonly attempt: number; readonly code: string | undefined }
  | { readonly type: "poll.pending"; readonly attempt: number }
  | { readonly type: "poll.complete"; readonly attempt: number }
  /** The browser step outlasted `SIGN_IN_WAIT_MS`. */
  | { readonly type: "timed-out"; readonly attempt: number }
  | { readonly type: "failed"; readonly attempt: number; readonly message: string | undefined }
  /** The person stopped waiting, as the sign-in screen's Cancel does. */
  | { readonly type: "cancelled" }
  | { readonly type: "disposed" }

export type SignInEffect =
  | { readonly type: "preflight"; readonly attempt: number; readonly confirmation: string | undefined }
  | {
      readonly type: "confirm"
      readonly attempt: number
      readonly backupPath: string | undefined
      readonly message: string | undefined
    }
  | { readonly type: "connect"; readonly attempt: number }
  | { readonly type: "open"; readonly url: string }
  | { readonly type: "ask.code"; readonly attempt: number }
  | { readonly type: "complete"; readonly attempt: number; readonly attemptID: string; readonly code: string }
  | { readonly type: "poll"; readonly attempt: number; readonly attemptID: string }
  /** Ends the attempt with `timed-out` once `ms` pass; a later attempt makes it a no-op. */
  | { readonly type: "deadline"; readonly attempt: number; readonly ms: number }
  | { readonly type: "cancel"; readonly attemptID: string }
  | { readonly type: "signed-in" }
  /**
   * `message` is the server's; undefined shows the plugin's own. `reason` says why the plugin's own: `legacy` when the
   * old account changed meanwhile, `timeout` when the browser step never finished.
   */
  | { readonly type: "failed"; readonly message: string | undefined; readonly reason?: "legacy" | "timeout" }

export type SignInTransition = { readonly state: SignInState; readonly effects: readonly SignInEffect[] }

export function createSignInState(): SignInState {
  return { type: "idle", attempt: 0 }
}

export function signingIn(state: SignInState) {
  return state.type !== "idle" && state.type !== "disposed"
}

export function transitionSignIn(state: SignInState, event: SignInEvent): SignInTransition {
  // Core can create the listener before the window has the attempt ID it needs to cancel it.
  if (
    event.type === "connect.started" &&
    (state.type === "disposed" || state.type === "idle" || event.attempt !== state.attempt)
  )
    return { state, effects: [{ type: "cancel", attemptID: event.attemptID }] }

  if (state.type === "disposed") return same(state)

  if (event.type === "disposed") return { state: { type: "disposed" }, effects: cancelled(state) }

  // Results of the attempt that arrive later find it ended and change nothing.
  if (event.type === "cancelled")
    return signingIn(state)
      ? { state: { type: "idle", attempt: state.attempt }, effects: cancelled(state) }
      : same(state)

  if (event.type === "start") {
    // Signing in again while the browser step is still out withdraws that attempt and starts over: the person may
    // have closed the tab, and nothing else would end it before the deadline.
    if (state.type !== "idle" && state.type !== "waiting") return same(state)
    const attempt = state.attempt + 1

    return {
      state: { type: "preflight", attempt, confirmed: false },
      effects: [...cancelled(state), { type: "preflight", attempt, confirmation: undefined }],
    }
  }

  // A result for an attempt that already ended changes nothing.
  if (state.type === "idle" || event.attempt !== state.attempt) return same(state)
  const attempt = state.attempt

  if (event.type === "failed")
    return {
      state: { type: "idle", attempt },
      effects: [...cancelled(state), { type: "failed", message: event.message }],
    }

  if (state.type === "preflight") {
    if (event.type === "preflight.ready")
      return { state: { type: "connecting", attempt }, effects: [{ type: "connect", attempt }] }

    if (event.type !== "preflight.confirm") return same(state)

    // The person agreed to move the old account in, and it changed again before the move: start over.
    if (state.confirmed || !event.challenge)
      return {
        state: { type: "idle", attempt },
        effects: [{ type: "failed", message: undefined, reason: "legacy" }],
      }

    return {
      state: { type: "confirming", attempt, challenge: event.challenge },
      effects: [{ type: "confirm", attempt, backupPath: event.backupPath, message: event.message }],
    }
  }

  if (state.type === "confirming") {
    if (event.type !== "confirm.answered") return same(state)

    // Declining moves nothing and starts no sign-in.
    if (!event.accepted) return { state: { type: "idle", attempt }, effects: [] }

    return {
      state: { type: "preflight", attempt, confirmed: true },
      effects: [{ type: "preflight", attempt, confirmation: state.challenge }],
    }
  }

  if (state.type === "connecting") {
    if (event.type !== "connect.started") return same(state)

    if (event.paste)
      return {
        state: { type: "pasting", attempt, attemptID: event.attemptID },
        effects: [
          { type: "open", url: event.url },
          { type: "ask.code", attempt },
        ],
      }

    return {
      state: { type: "waiting", attempt, attemptID: event.attemptID },
      effects: [
        { type: "open", url: event.url },
        { type: "poll", attempt, attemptID: event.attemptID },
        { type: "deadline", attempt, ms: SIGN_IN_WAIT_MS },
      ],
    }
  }

  if (state.type === "pasting") {
    if (event.type !== "code.entered") return same(state)

    if (!event.code?.trim())
      return { state: { type: "idle", attempt }, effects: [{ type: "cancel", attemptID: state.attemptID }] }

    return {
      state: { type: "waiting", attempt, attemptID: state.attemptID },
      effects: [
        { type: "complete", attempt, attemptID: state.attemptID, code: event.code.trim() },
        { type: "deadline", attempt, ms: SIGN_IN_WAIT_MS },
      ],
    }
  }

  if (event.type === "poll.pending") return { state, effects: [{ type: "poll", attempt, attemptID: state.attemptID }] }

  if (event.type === "poll.complete") return { state: { type: "idle", attempt }, effects: [{ type: "signed-in" }] }

  if (event.type === "timed-out")
    return {
      state: { type: "idle", attempt },
      effects: [...cancelled(state), { type: "failed", message: undefined, reason: "timeout" }],
    }

  return same(state)
}

function same(state: SignInState): SignInTransition {
  return { state, effects: [] }
}

// An attempt the server already holds is withdrawn when the sign-in ends early.
function cancelled(state: SignInState): SignInEffect[] {
  return state.type === "waiting" || state.type === "pasting" ? [{ type: "cancel", attemptID: state.attemptID }] : []
}
