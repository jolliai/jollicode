// The school activity notice in the terminal, as v1's session route showed it (`util/tool-activity-notice.ts`):
// checked in the background when a course session opens and whenever a run starts in it, shown only into an empty
// dialog stack, and acknowledged only by its own confirm. The flow and its rules are in
// `@opencode/jolli/tool-activity-notice`.
import type { OpenCodeClient } from "@opencode/client"
import { TOOL_ACTIVITY_ACCOUNT_NOTE } from "@opencode/jolli/tool-activity-event"
import { JolliToolActivityNotice } from "@opencode/jolli/tool-activity-notice"
import { createEffect, createSignal, on } from "solid-js"
import type { useLog } from "../../context/log"
import { DialogAlert } from "../../ui/dialog-alert"
import type { useDialog } from "../../ui/dialog"

const TITLE = "Course activity report"

export function createActivityNotice(input: {
  readonly api: () => OpenCodeClient
  readonly dialog: ReturnType<typeof useDialog>
  readonly log: ReturnType<typeof useLog>
}) {
  const [state, setState] = createSignal<JolliToolActivityNotice.State>(JolliToolActivityNotice.initial)

  const driver = JolliToolActivityNotice.createDriver({
    // No client timeout, as in v1: nothing waits for the answer.
    read: async (courseId) => input.api().experimental.jolli.toolActivity.notice.get({ courseId }),
    acknowledge: async (body) => input.api().experimental.jolli.toolActivity.notice.acknowledge(body),
    // The dialog context calls `onClose` for esc, `clear()` and any dialog that replaces this one alike; the alert's
    // confirm runs before it clears, so the confirm is the first answer when the student gives it.
    show: (notice, answer) =>
      input.dialog.replace(
        () => <DialogAlert title={TITLE} message={notice.text} onConfirm={answer.confirmed} />,
        answer.closed,
      ),
    // Shown only into an empty stack, and every dialog replaces the stack: while it shows, it is the only dialog.
    hide: () => input.dialog.clear(),
    changed: setState,
    failed: (what, error) =>
      input.log.warn(`school activity notice could not be ${what === "read" ? "read" : "acknowledged"}`, {
        error: error instanceof Error ? error.name : "unknown",
      }),
  })

  // A pending notice goes on screen once no other dialog is open.
  createEffect(
    on(
      () => state().type === "waiting" && input.dialog.stack.length === 0,
      (free) => free && driver.dispatch({ type: "free" }),
    ),
  )

  return {
    /** Checks the notice for a course's org, in the background. */
    check: (courseId: string) => driver.dispatch({ type: "check", courseId }),
    /** Another sign-in: what was read or shown was for the previous one. */
    reset: () => driver.dispatch({ type: "reset" }),
    /** The pending notice when there is one, else what is reported where a school turns it on. */
    view: () => {
      if (JolliToolActivityNotice.viewable(state())) return driver.dispatch({ type: "view" })
      input.dialog.replace(() => <DialogAlert title={TITLE} message={TOOL_ACTIVITY_ACCOUNT_NOTE} />)
    },
  }
}
