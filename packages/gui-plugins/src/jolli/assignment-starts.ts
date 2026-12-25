import { SessionID } from "@opencode/schema/session-id"
import { createStore, reconcile } from "solid-js/store"
import { transitionAssignmentStart, type AssignmentStartState } from "./assignment-start-machine"

/** Owned by the plugin, rather than a dialog that can close while Core is still starting its task. */
export function createAssignmentStarts(signal: AbortSignal) {
  const [tasks, setTasks] = createStore<Record<string, AssignmentStartState>>({})
  const state = (key: string): AssignmentStartState => tasks[key] ?? { type: "idle", attempt: 0 }

  return {
    state,
    observed(id: string) {
      Object.entries(tasks)
        .filter((entry) => entry[1].type !== "idle" && entry[1].id === id)
        .forEach((entry) =>
          setTasks(entry[0], reconcile(transitionAssignmentStart(entry[1], { type: "observed", id }))),
        )
    },
    /** `restart` begins another session beside the task's own: only one that failed is tried again with its id. */
    start(key: string, restart: boolean, call: (id: SessionID, signal: AbortSignal) => Promise<SessionID>) {
      if (signal.aborted) return
      const current = state(key)

      if (current.type === "starting") return

      // A completed but unlisted Session may have been deleted. Revalidate with Core using the same retry ID.
      const next = transitionAssignmentStart(current, { type: "start", id: SessionID.create() })

      if (next.type !== "starting") return
      setTasks(key, { ...next })

      return call(next.id, AbortSignal.any([signal, AbortSignal.timeout(30_000)])).then(
        (id) => {
          if (!signal.aborted)
            setTasks(
              key,
              reconcile(
                transitionAssignmentStart(
                  state(key),
                  restart
                    ? { type: "restarted", attempt: next.attempt }
                    : { type: "started", attempt: next.attempt, id },
                ),
              ),
            )

          return id
        },
        (cause: unknown) => {
          if (!signal.aborted)
            setTasks(key, reconcile(transitionAssignmentStart(state(key), { type: "failed", attempt: next.attempt })))
          throw cause
        },
      )
    },
  }
}

export type AssignmentStarts = ReturnType<typeof createAssignmentStarts>
