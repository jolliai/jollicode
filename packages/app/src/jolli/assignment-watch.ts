import { createEffect, createRoot, onCleanup, type Accessor } from "solid-js"
import { createStore } from "solid-js/store"
import type { AssignmentRead } from "@opencode-ai/core/jolli/assignment"
import { assignmentSettledSession, createAssignmentRefresh } from "@opencode-ai/core/jolli/assignment-watch"

type WatchInput = {
  client: object
  courseId: string
  assignmentId: string
  sessionID: string
  generation: Accessor<number>
  load: (fresh: boolean) => Promise<AssignmentRead>
  listen: (listener: (event: { type: string; properties: unknown }) => void) => () => void
}

/** Fresh reads of any assignment this window has started, counted: each read past the cache takes the next number. */
let freshReads = 0

/**
 * How many fresh assignment reads this window has started so far. A read whose number ({@link createAssignmentWatches}'
 * `read`) is past it was started after now, past the sidecar's cache: what it answers was written by then.
 */
export function freshReadsStarted() {
  return freshReads
}

/** One read, event subscription and lifecycle clock per client/assignment, shared by both headers. */
export function createAssignmentWatches() {
  const clients = new WeakMap<object, Map<string, ReturnType<typeof watch>>>()
  function watch(input: WatchInput, remove: () => void) {
    return createRoot((dispose) => {
      // With the answer, the number of the fresh read that brought it; none for one the sidecar may answer from its cache.
      const [state, setState] = createStore<{ answer?: AssignmentRead; read?: number }>({})
      const sessions = new Map<string, number>()
      const refresh = createAssignmentRefresh(
        (fresh) => {
          const read = fresh ? ++freshReads : undefined
          return input
            .load(fresh)
            .catch(() => ({ status: "unreachable" as const }))
            .then((answer) => ({ answer, read }))
        },
        (taken) => {
          // Replaced whole: a path set would merge one answer's fields into the previous answer's.
          if (taken.answer.status !== "unreachable" || state.answer?.status !== "ok")
            setState({ answer: taken.answer, read: taken.read })
        },
      )
      createEffect(() => {
        input.generation()
        void refresh.refresh(true)
      })
      const stop = input.listen((event) => {
        const sessionID = assignmentSettledSession(event)
        if (sessionID && sessions.has(sessionID)) void refresh.refresh(true)
      })
      // An idle, read-only composer cannot emit a new turn when a teacher reopens its task.
      // Poll only its detail, and pause hidden windows; never poll the all-course TODO list.
      const visible = () => document.visibilityState !== "hidden"
      const focus = () => {
        if (visible()) void refresh.refresh()
      }
      const clock = setInterval(() => {
        if (visible()) void refresh.refresh()
      }, 30_000)
      window.addEventListener("focus", focus)
      document.addEventListener("visibilitychange", focus)
      onCleanup(() => {
        refresh.dispose()
        clearInterval(clock)
        window.removeEventListener("focus", focus)
        document.removeEventListener("visibilitychange", focus)
        stop()
      })
      return {
        answer: Object.assign(() => state.answer, {
          /** The number of the fresh read the answer came from ({@link freshReadsStarted}), if it came from one. */
          read: () => state.read,
        }),
        retain(sessionID: string) {
          sessions.set(sessionID, (sessions.get(sessionID) ?? 0) + 1)
          return () => {
            const left = (sessions.get(sessionID) ?? 1) - 1
            if (left) sessions.set(sessionID, left)
            if (!left) sessions.delete(sessionID)
            if (sessions.size) return
            remove()
            dispose()
          }
        },
      }
    })
  }
  return {
    acquire(input: WatchInput) {
      const entries = clients.get(input.client) ?? new Map<string, ReturnType<typeof watch>>()
      clients.set(input.client, entries)
      const key = JSON.stringify([input.courseId, input.assignmentId])
      const entry = entries.get(key) ?? watch(input, () => entries.delete(key))
      entries.set(key, entry)
      onCleanup(entry.retain(input.sessionID))
      return entry.answer
    },
  }
}
