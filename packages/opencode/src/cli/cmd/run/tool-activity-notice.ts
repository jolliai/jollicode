import type { OpencodeClient } from "@opencode-ai/sdk/v2"

/**
 * TELL THE STUDENT ABOUT THE ACTIVITY REPORT BEFORE `run` SENDS ANYTHING.
 *
 * Keyed by the org-scoped course id, because the notice is acknowledged per org: the server reads the
 * org from the id, and a bare id means the home org. The text is the server's, so every surface shows
 * the same words.
 *
 * ⚠ IT NEVER STOPS A RUN. A failed read or acknowledgement is ignored: the notice comes back next
 * time, and nothing is captured until it has been acknowledged.
 *
 * ⚠ ONLY A NOTICE PRINTED TO A TERMINAL COUNTS AS SEEN. With stderr redirected (`2>/dev/null`, a log
 * file, a pipe) nobody may have read it, so it is printed but not acknowledged: nothing is captured,
 * and it is shown again until a run in a terminal, the terminal UI or the desktop app shows it.
 */
export type NoticeClient = {
  readonly jolli: Pick<OpencodeClient["jolli"], "toolActivityNotice" | "toolActivityNoticeAcknowledge">
}

export async function toolActivityNotice(
  client: NoticeClient,
  courseId: string | undefined,
  onScreen = process.stderr.isTTY === true,
) {
  // An unbound session reports nothing, so there is nothing to tell.
  if (!courseId) return
  await show(client, courseId, onScreen).catch(() => undefined)
}

async function show(client: NoticeClient, courseId: string, onScreen: boolean) {
  const answer = await client.jolli.toolActivityNotice({ courseId })
  const notice = answer.data
  if (!notice?.pending || typeof notice.version !== "number" || !notice.signIn) return
  process.stderr.write(notice.text + "\n")
  if (!onScreen) return
  // The sign-in it was shown to: a dismissal never counts for a student who signed in since.
  await client.jolli.toolActivityNoticeAcknowledge({ courseId, version: notice.version, signIn: notice.signIn })
}

export * as RunToolActivityNotice from "./tool-activity-notice"
