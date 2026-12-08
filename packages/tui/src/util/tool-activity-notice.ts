/**
 * TELL THE STUDENT ABOUT THE ACTIVITY REPORT ONCE PER ORG, BEFORE ANYTHING IS CAPTURED.
 *
 * Asks the server whether the notice for a course's org is still pending, shows the server's text if
 * it is, and acknowledges that version only once the student confirms it. The text is the server's, so
 * every surface shows the same words.
 *
 * ⚠ IT NEVER HOLDS UP THE PROMPT. A check runs in the background; a failed read or acknowledgement is
 * ignored and the notice comes back next time. Nothing is captured until it has been acknowledged.
 *
 * ⚠ ONE CHECK AT A TIME, so a submit during the first check cannot stack a second notice. A check for
 * another course waits for the running one, and then runs.
 */
import type { OpencodeClient } from "@opencode-ai/sdk/v2"

export type ToolActivityNoticeClient = {
  readonly jolli: Pick<OpencodeClient["jolli"], "toolActivityNotice" | "toolActivityNoticeAcknowledge">
}

export type ToolActivityNoticeInput = {
  readonly client: () => ToolActivityNoticeClient
  /** Shows the text. Resolves true once the student confirmed it, false if it left the screen otherwise. */
  readonly show: (text: string) => Promise<boolean>
}

export function createToolActivityNotice(input: ToolActivityNoticeInput) {
  /** The latest check and the course it is for; a check for another course runs after it. */
  let busy: { readonly courseId: string; readonly done: Promise<void> } | undefined

  async function run(courseId: string) {
    const client = input.client()
    const answer = await client.jolli.toolActivityNotice({ courseId })
    const notice = answer.data
    if (!notice?.pending || typeof notice.version !== "number" || !notice.signIn) return
    if (!(await input.show(notice.text))) return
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

/** The slice of the TUI's dialog context the notice uses. */
export type NoticeDialog<E> = {
  readonly stack: readonly unknown[]
  replace(element: E, onClose?: () => void): void
}

/**
 * SHOWS THE NOTICE AND SAYS WHETHER THE STUDENT CONFIRMED IT.
 *
 * ⚠ ONLY THE CONFIRM COUNTS AS SEEN. The TUI dialog context calls `onClose` alike for esc, for
 * `clear()` and for every dialog that replaces this one — the course gate replaces dialogs from an
 * effect — so `onClose` cannot tell a student's dismissal from the notice being pushed off screen.
 * Anything but the confirm leaves the notice pending, and the next mount or submit shows it again.
 * The confirm fires before the dialog clears itself, so the first answer is the right one.
 *
 * ⚠ NEVER OVER A DIALOG THE STUDENT IS USING. That counts as not seen, too.
 */
export function presentNotice<E>(dialog: NoticeDialog<E>, element: (confirmed: () => void) => E): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    if (dialog.stack.length > 0) return resolve(false)
    dialog.replace(
      element(() => resolve(true)),
      () => resolve(false),
    )
  })
}
