/**
 * TELL THE STUDENT ABOUT THE ACTIVITY REPORT ONCE PER ORG, BEFORE ANYTHING IS CAPTURED.
 *
 * Asks the sidecar whether the notice for a course's org is still pending, shows it if it is, and
 * acknowledges that version once the student dismisses it. The words are the server's; the dialog
 * shows them in the student's language when that version has been translated.
 *
 * ⚠ IT NEVER HOLDS UP THE PROMPT. `check` returns at once and runs in the background; a failed read
 * or acknowledgement is ignored, and the notice comes back on the next check. Nothing is captured
 * until the student has acknowledged it.
 *
 * ⚠ ONE CHECK AT A TIME. The session page checks when a bound session opens and on every submit, and
 * those can overlap; a second notice on top of the first would be acknowledged twice. A check for
 * another course waits for the running one, and then runs.
 */
import type { OpencodeClient } from "@opencode-ai/sdk/v2"

export type ToolActivityNoticeClient = {
  readonly jolli: Pick<OpencodeClient["jolli"], "toolActivityNotice" | "toolActivityNoticeAcknowledge">
}

export type ToolActivityNoticeInput = {
  readonly client: () => ToolActivityNoticeClient
  /** Shows the notice. Resolves true once the student dismissed it, false if it never reached them. */
  readonly show: (notice: { readonly text: string; readonly version: number }) => Promise<boolean>
}

export function createToolActivityNotice(input: ToolActivityNoticeInput) {
  /** The latest check and the course it is for; a check for another course runs after it. */
  let busy: { readonly courseId: string; readonly done: Promise<void> } | undefined

  async function run(courseId: string) {
    const client = input.client()
    const answer = await client.jolli.toolActivityNotice({ courseId })
    const notice = answer.data
    if (!notice?.pending || typeof notice.version !== "number" || !notice.signIn) return
    if (!(await input.show({ text: notice.text, version: notice.version }))) return
    // The sign-in it was shown to: a dismissal never counts for a student who signed in since.
    await client.jolli.toolActivityNoticeAcknowledge({ courseId, version: notice.version, signIn: notice.signIn })
  }

  /** Starts a check for `courseId`'s org; an unbound session has nothing to check. Resolves when done. */
  function check(courseId: string | undefined): Promise<void> {
    if (!courseId) return Promise.resolve()
    if (busy?.courseId === courseId) return busy.done
    // Another course's check is still running: this one waits its turn rather than being dropped, so the course
    // the student moved to is still asked about, and two notices never stack.
    const done: Promise<void> = (busy?.done ?? Promise.resolve())
      .then(() => run(courseId))
      .catch(() => undefined)
      .finally(() => {
        if (busy?.done === done) busy = undefined
      })
    busy = { courseId, done }
    return done
  }

  return { check }
}

/** What the notice dialog reports back: the student dismissed it, or it left the screen without that. */
export type NoticeOutcome = { readonly dismissed: () => void; readonly gone: () => void }

/** The slice of `@opencode-ai/ui`'s dialog context the notice uses. */
export type NoticeDialog<E> = {
  readonly active: unknown
  show(element: E, onClose?: () => void): unknown
}

/**
 * SHOWS THE NOTICE AND SAYS WHETHER THE STUDENT SAW IT.
 *
 * ⚠ ONLY THE BUTTON COUNTS AS SEEN, AS IN THE TUI. Esc, the overlay, or another dialog replacing it
 * close the notice without the student confirming it: not seen, and it comes back on the next check.
 * The button reports `dismissed` before it closes the dialog, and the first answer wins.
 *
 * ⚠ NEVER OVER A DIALOG THE STUDENT IS USING. That counts as not seen, and the next submit asks again.
 */
export function presentNotice<E>(dialog: NoticeDialog<E>, element: (outcome: NoticeOutcome) => E): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    if (dialog.active) return resolve(false)
    dialog.show(element({ dismissed: () => resolve(true), gone: () => resolve(false) }), () => resolve(false))
  })
}
