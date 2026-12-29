import type { ProjectTrustReport } from "@opencode/client/promise"
import { ProjectTrustPrompt } from "@opencode/util/project-trust-prompt"

export type Action = "trusted" | "declined" | "revoke"

export type State =
  | { type: "checking"; attempt: number; previous?: ProjectTrustReport }
  | { type: "ready"; attempt: number; report: ProjectTrustReport; held: boolean; changed: boolean }
  | { type: "saving"; attempt: number; report: ProjectTrustReport; action: Action }
  | { type: "failed"; attempt: number }
  | { type: "disposed" }

export type Event =
  | { type: "refresh" }
  | { type: "loaded"; attempt: number; report: ProjectTrustReport }
  | { type: "elapsed"; attempt: number }
  | { type: "choose"; action: Action }
  | { type: "saved" }
  | { type: "failed"; attempt: number }
  | { type: "disposed" }

export function transition(state: State, event: Event): State {
  if (state.type === "disposed") return state

  switch (event.type) {
    case "disposed":
      return event
    case "refresh":
      if (state.type === "saving") return state

      return { type: "checking", attempt: state.attempt + 1, previous: view(state).report }
    case "loaded": {
      if (state.type !== "checking" || state.attempt !== event.attempt) return state
      const changed = !!state.previous && state.previous.fingerprint !== event.report.fingerprint

      return { type: "ready", attempt: state.attempt, report: event.report, held: true, changed }
    }

    case "elapsed":
      return state.type === "ready" && event.attempt === state.attempt ? { ...state, held: false } : state
    case "choose":
      if (state.type !== "ready" || !view(state).actions.includes(event.action)) return state

      if (event.action === "trusted" && (state.held || !state.report.fingerprint)) return state

      return { type: "saving", attempt: state.attempt + 1, report: state.report, action: event.action }
    case "saved":
      return state.type === "saving" ? { type: "checking", attempt: state.attempt + 1 } : state
    case "failed":
      if (state.attempt !== event.attempt) return state

      if (state.type === "saving") return { type: "checking", attempt: state.attempt + 1, previous: state.report }

      return state.type === "checking" ? { type: "failed", attempt: state.attempt } : state
  }
}

export function view(state: State) {
  const report = state.type === "checking" ? state.previous : "report" in state ? state.report : undefined
  const status = report ? ProjectTrustPrompt.view(report) : "unavailable"

  const actions: Action[] =
    status === "question"
      ? ["declined", "trusted"]
      : status === "trusted"
        ? ["revoke"]
        : status === "pending" || status === "reopen"
          ? ["trusted"]
          : []

  return {
    report,
    status,
    actions,
    checking: state.type === "checking",
    canAsk: state.type === "ready",
    marked: report && ProjectTrustPrompt.marked(report),
    changed: state.type === "ready" && state.changed,
    disabled: (action: Action) => state.type !== "ready" || (action === "trusted" && state.held),
  }
}
