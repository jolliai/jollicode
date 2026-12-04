// Opens a course session on the gateway before the student's first prompt; replaces v1's
// `session.jolliStart` call in the composer. See specs/v2/jolli-tui.md.
import { startRefusalMessage } from "@opencode/jolli/refusal"
import {
  isForbiddenError,
  isInvalidRequestError,
  isLocationNotFoundError,
  type OpenCodeClient,
  type SessionInfo,
} from "@opencode/client"
import { SessionID } from "@opencode/schema/session-id"
import { createSignal } from "solid-js"
import { systemClock, type Clock, type CourseBinding } from "./course-store"

export const START_FAILED = "Couldn't start the chat. Try again."

/**
 * How long a started session waits for its `session.created` echo before it is used. The echo marks the
 * new session's message reads as complete; using the session before it arrives lets those reads race the
 * live events that build it.
 */
export const ECHO_WAIT_MS = 2_000

type StartResult = Awaited<ReturnType<OpenCodeClient["experimental"]["jolli"]["session"]["start"]>>

export type StartRequest = {
  readonly location: { readonly directory: string; readonly workspaceID?: string }
  readonly agent: string
  readonly model: { readonly providerID: string; readonly id: string; readonly variant?: string }
  readonly takeID?: () => string | undefined
  /** Gives a command-line ID back when the start it was used for opened nothing. */
  readonly restoreID?: (id: string) => void
}

export function createCourseStart(input: {
  readonly api: () => OpenCodeClient
  /** Subscribes to session creation echoes; returns the unsubscribe function. */
  readonly onCreated: (handler: (sessionID: string) => void) => () => void
  readonly remember: (info: SessionInfo) => void
  /** Whether the data layer already holds a session; a retried start of one gets no new creation echo. */
  readonly known?: (sessionID: string) => boolean
  readonly draft: () => CourseBinding | undefined
  readonly refresh: () => void
  readonly notify: (message: string, variant: "warning" | "error") => void
  readonly clock?: Clock
}) {
  const clock = input.clock ?? systemClock
  const [starting, setStarting] = createSignal(false)
  // A start that got no answer is retried under the same ID: the gateway may have opened the conversation
  // anyway, and asked again under that ID it answers with it. A different binding or folder is a different
  // conversation, and the server refuses to reuse an ID for one.
  let retry: { readonly key: string; readonly id: string; readonly restore?: (id: string) => void } | undefined
  // Drops the retry ID once a start opened nothing; a command-line ID goes back for a later attempt unless the ID
  // itself was the problem.
  const drop = (restore: boolean) => {
    const dropped = retry
    retry = undefined
    if (restore) dropped?.restore?.(dropped.id)
  }

  async function start(request: StartRequest) {
    const draft = input.draft()
    if (!draft) return undefined
    const key = [
      draft.courseId,
      draft.assistantId,
      request.location.directory,
      request.location.workspaceID ?? "",
    ].join("\n")
    // Another binding or folder abandons the held ID without giving it back: the attempt that holds it may have
    // created a Session for the old binding even though it answered `unreachable`.
    const reused = retry?.key === key ? retry : undefined
    const taken = reused ? undefined : request.takeID?.()
    const id = reused?.id ?? taken ?? SessionID.create()
    retry = { key, id, restore: reused?.restore ?? (taken ? request.restoreID : undefined) }
    const known = input.known?.(id) ?? false
    setStarting(true)
    const echo = Promise.withResolvers<void>()
    const unsubscribe = input.onCreated((sessionID) => sessionID === id && echo.resolve())
    try {
      const result = await input
        .api()
        .experimental.jolli.session.start({
          id,
          location: request.location,
          agent: request.agent,
          model: request.model,
          courseId: draft.courseId,
          assistantId: draft.assistantId,
        })
        .then(
          (value) => ({ value }) as const,
          (error: unknown) => ({ error }) as const,
        )
      if ("error" in result) return failed(result.error)
      return await settle(result.value, known ? Promise.resolve() : echo.promise)
    } finally {
      unsubscribe()
      setStarting(false)
    }
  }

  async function settle(result: StartResult, echoed: Promise<void>) {
    if (result.status === "started") {
      retry = undefined
      const cancel = Promise.withResolvers<void>()
      const stop = clock.schedule(cancel.resolve, ECHO_WAIT_MS)
      await Promise.race([echoed, cancel.promise])
      stop()
      input.remember(result.session)
      return result.session.id
    }
    if (result.status === "refused") {
      // A refusal opened nothing on the gateway; the next attempt is a new conversation.
      drop(true)
      input.refresh()
      input.notify(startRefusalMessage(result.code) ?? START_FAILED, "warning")
      return undefined
    }
    input.notify(START_FAILED, "error")
    return undefined
  }

  function failed(error: unknown) {
    // A declared rejection (a reused ID for another course, a switched-off feature, a folder that no longer exists)
    // made nothing; anything else may have reached the gateway, so the ID is kept for the retry. An invalid request
    // means the ID already belongs to another Session: given back, every later start would take it and fail again.
    const declared = isInvalidRequestError(error) || isForbiddenError(error) || isLocationNotFoundError(error)
    if (declared) drop(!isInvalidRequestError(error))
    input.notify(declared && error.message ? error.message : START_FAILED, "error")
    return undefined
  }

  return { starting, start }
}
