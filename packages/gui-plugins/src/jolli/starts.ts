// Drives the Start button of each draft whose assistant speaks first.
import { isInvalidRequestError, isForbiddenError, isLocationNotFoundError } from "@opencode/client"
import { Lookup } from "@opencode/jolli/lookup"
import type { ServerRef } from "@opencode/plugin/gui"
import { SessionID } from "@opencode/schema/session-id"
import { createMemo } from "solid-js"
import { createStore, produce } from "solid-js/store"
import { MAX_DRAFTS, type CourseStore } from "./course-store"
import {
  createStartState,
  transitionStart,
  type StartEffect,
  type StartEvent,
  type StartFailure,
  type StartState,
} from "./start-machine"

/**
 * How long a Start may wait for its answer. The gateway answers once the assistant has written its opening message;
 * past this, the start counts as unanswered and can be tried again under the same id.
 */
const START_TIMEOUT_MS = 3 * 60_000

export function createStarts(input: {
  readonly server: () => ServerRef | undefined
  readonly courses: CourseStore
  readonly opened: (draftID: string, sessionID: string) => void
  readonly notify: (failure: StartFailure) => void
  /** The plugin's lifetime: an answer that lands after it ended opens and notifies nothing. */
  readonly signal: AbortSignal
}) {
  const owner = createMemo((previous: { server: string; connection: string } | undefined) => {
    const server = input.server()?.id
    const connection = input.courses.connection()

    if (connection === null) return undefined
    // Integration data is briefly missing on reconnect. Keep the pending Start for the last confirmed connection.

    if (connection === undefined || !server) return !server || previous?.server === server ? previous : undefined

    return previous?.server === server && previous.connection === connection ? previous : { server, connection }
  })

  // A new sign-in starts with its own pending attempts and retry IDs.
  const starts = createMemo(() =>
    owner() ? createStore<{ drafts: Record<string, StartState> }>({ drafts: {} }) : undefined,
  )

  const dispatch = (
    draftID: string,
    event: StartEvent,
    request: (effect: StartEffect & { type: "request" }) => void,
  ) => {
    const current = starts()

    if (!current) return

    const [state, setState] = current
    const previous = state.drafts[draftID] ?? createStartState()
    const next = transitionStart(previous, event)

    if (next.state === previous && next.effects.length === 0) return
    // A whole new state each time, written last so the oldest drafts go first: a store merges into the object it holds.
    setState(
      produce((draft) => {
        delete draft.drafts[draftID]
        draft.drafts[draftID] = { ...next.state }
        Object.keys(draft.drafts)
          .slice(0, -MAX_DRAFTS)
          .forEach((stale) => delete draft.drafts[stale])
      }),
    )
    next.effects.forEach((effect) => {
      if (effect.type === "request") return request(effect)

      if (effect.type === "refresh") return void input.courses.refresh()
      input.notify(effect.failure)
    })
  }

  const start = (draftID: string, directory: string) => {
    const server = input.server()
    const binding = input.courses.draft.binding(draftID)
    const current = starts()

    if (!server || !binding || !current) return
    const assistant = input.courses.assistant(binding.assistantId)
    const preferred = Lookup.parseModelKey(assistant?.modelId)
    const key = [binding.courseId, binding.assistantId, directory].join("\n")

    dispatch(draftID, { type: "start", key, id: SessionID.create() }, (effect) => {
      const ownsReply = () => !input.signal.aborted && starts() === current
      const settle = (event: Extract<StartEvent, { attempt: number }>) => dispatch(draftID, event, () => undefined)

      void server.client.experimental.jolli.session
        .start(
          {
            id: effect.id,
            courseId: binding.courseId,
            assistantId: binding.assistantId,
            location: { directory },
            // The assistant's own model, so the session does not start on a model the course does not grant.
            model:
              preferred &&
              Lookup.isModelAllowed(assistant?.allowedModelIds ?? [], preferred.providerID, preferred.modelID)
                ? { providerID: preferred.providerID, id: preferred.modelID }
                : undefined,
          },
          { signal: AbortSignal.any([input.signal, AbortSignal.timeout(START_TIMEOUT_MS)]) },
        )
        .then(
          (answer) => {
            if (!ownsReply()) return

            if (answer.status === "started") {
              input.server()?.data.session.remember(answer.session)
              settle({ type: "started", attempt: effect.attempt })
              input.opened(draftID, answer.session.id)
              // The draft closes with its session open: nothing of its start is needed again.
              current[1](produce((draft) => void delete draft.drafts[draftID]))

              return
            }

            settle({
              type: "failed",
              attempt: effect.attempt,
              failure: answer.status === "refused" ? { kind: "refused", code: answer.code } : { kind: "unanswered" },
            })
          },
          (error) => {
            if (!ownsReply()) return
            // A declared rejection made nothing; anything else may have reached the gateway, so the id stays.
            const declared = isInvalidRequestError(error) || isForbiddenError(error) || isLocationNotFoundError(error)

            settle({
              type: "failed",
              attempt: effect.attempt,
              failure: declared
                ? { kind: "rejected", message: error instanceof Error ? error.message : undefined }
                : { kind: "unanswered" },
            })
          },
        )
    })
  }

  return {
    start,
    starting: (draftID: string) => starts()?.[0].drafts[draftID]?.type === "starting",
  }
}
