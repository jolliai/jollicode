// The Start button of an assistant that speaks first. Its chat opens on the gateway before the session exists, so a
// retry must reuse the same session id: the gateway answers an id it already opened instead of opening another.
// Ordinary course chats need none of this; the draft creates their session and the first prompt opens them.

/** A start's retry id, kept for the course, assistant and directory it was made for. */
export type StartRetry = { readonly key: string; readonly id: string }

export type StartState =
  | { readonly type: "idle"; readonly attempt: number; readonly retry: StartRetry | undefined }
  | { readonly type: "starting"; readonly attempt: number; readonly retry: StartRetry }

export type StartFailure =
  /** The server answered `unreachable`, or the request never got an answer: the same id is tried again. */
  | { readonly kind: "unanswered" }
  /** The gateway refused the start. */
  | { readonly kind: "refused"; readonly code: string | undefined }
  /** The server rejected the request itself; the id may belong to another session, so it is not reused. */
  | { readonly kind: "rejected"; readonly message: string | undefined }

export type StartEvent =
  | { readonly type: "start"; readonly key: string; readonly id: string }
  | { readonly type: "started"; readonly attempt: number }
  | { readonly type: "failed"; readonly attempt: number; readonly failure: StartFailure }

export type StartEffect =
  | { readonly type: "request"; readonly attempt: number; readonly id: string }
  | { readonly type: "refresh" }
  | { readonly type: "notify"; readonly failure: StartFailure }

export type StartTransition = { readonly state: StartState; readonly effects: readonly StartEffect[] }

export function createStartState(): StartState {
  return { type: "idle", attempt: 0, retry: undefined }
}

export function transitionStart(state: StartState, event: StartEvent): StartTransition {
  if (event.type === "start") {
    if (state.type === "starting") return { state, effects: [] }
    const attempt = state.attempt + 1
    // A new course, assistant or directory drops the old id: the gateway would refuse it for another binding.
    const retry = state.retry?.key === event.key ? state.retry : { key: event.key, id: event.id }

    return { state: { type: "starting", attempt, retry }, effects: [{ type: "request", attempt, id: retry.id }] }
  }

  if (state.type !== "starting" || event.attempt !== state.attempt) return { state, effects: [] }

  if (event.type === "started")
    return { state: { type: "idle", attempt: state.attempt, retry: undefined }, effects: [] }

  const failure = event.failure
  const retry = failure.kind === "unanswered" ? state.retry : undefined

  return {
    state: { type: "idle", attempt: state.attempt, retry },
    effects:
      failure.kind === "refused" ? [{ type: "refresh" }, { type: "notify", failure }] : [{ type: "notify", failure }],
  }
}
