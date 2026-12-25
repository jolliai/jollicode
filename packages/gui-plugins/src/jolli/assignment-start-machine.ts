import type { Session } from "@opencode/schema/session"

/** A task's start survives its dialog, including the id needed after an unanswered request. */
export type AssignmentStartState =
  | { readonly type: "idle"; readonly attempt: number; readonly id?: Session.ID }
  | { readonly type: "starting"; readonly attempt: number; readonly id: Session.ID; readonly observed?: true }
  | { readonly type: "started"; readonly attempt: number; readonly id: Session.ID }

type Event =
  | { readonly type: "start"; readonly id: Session.ID }
  | { readonly type: "started"; readonly attempt: number; readonly id: Session.ID }
  /** A session begun beside the task's own is there: the next one asked for is another, never this one again. */
  | { readonly type: "restarted"; readonly attempt: number }
  | { readonly type: "failed"; readonly attempt: number }
  | { readonly type: "observed"; readonly id: string }

export function transitionAssignmentStart(state: AssignmentStartState, event: Event): AssignmentStartState {
  if (event.type === "observed") {
    if (state.type === "idle" || state.id !== event.id) return state

    if (state.type === "starting") return { ...state, observed: true }

    return { type: "idle", attempt: state.attempt, id: state.id }
  }

  if (event.type === "start") {
    if (state.type === "starting") return state

    return { type: "starting", attempt: state.attempt + 1, id: state.id ?? event.id }
  }

  if (state.type !== "starting" || state.attempt !== event.attempt) return state

  if (event.type === "restarted") return { type: "idle", attempt: state.attempt }

  if (event.type === "started")
    return state.observed
      ? { type: "idle", attempt: state.attempt, id: event.id }
      : { type: "started", attempt: state.attempt, id: event.id }

  return { type: "idle", attempt: state.attempt, id: state.id }
}
