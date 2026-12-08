import { TOOL_ACTIVITY_ACCOUNT_NOTE, TOOL_ACTIVITY_NOTICE } from "@opencode-ai/core/jolli/tool-activity-event"

/**
 * THE ACTIVITY-REPORT DISCLOSURE: what Jolli Code may report to a student's school, in the notice dialog and the
 * account menu. The English is core's, byte for byte, so the desktop, the TUI and `run` cannot drift from it; every
 * other locale carries its own translation, inline in its dictionary.
 *
 * ⚠ THE TRANSLATIONS ARE OF ONE NOTICE VERSION. A change to core's notice raises its version; until every locale is
 * translated again and this number follows, the dialog shows the server's English rather than the old words in
 * another language. A test fails while the two differ.
 */
export const TOOL_ACTIVITY_NOTICE_TRANSLATED_VERSION = 1

export const TOOL_ACTIVITY_NOTICE_ENGLISH = {
  "jolli.toolActivity.title": "Course activity report",
  "jolli.toolActivity.notice": TOOL_ACTIVITY_NOTICE,
  "jolli.toolActivity.accountNote": TOOL_ACTIVITY_ACCOUNT_NOTE,
}

/** The notice body in the student's language, or the server's own text for a version not yet translated. */
export function noticeBody(
  notice: { readonly text: string; readonly version: number },
  translate: (key: "jolli.toolActivity.notice") => string,
): string {
  return notice.version === TOOL_ACTIVITY_NOTICE_TRANSLATED_VERSION
    ? translate("jolli.toolActivity.notice")
    : notice.text
}
