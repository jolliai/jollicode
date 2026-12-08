/**
 * THE ACTIVITY-REPORT NOTICE ON THE SESSION PAGE.
 *
 * Checked when a bound session opens and on every submit; see `jolli/tool-activity-notice.ts` for the
 * flow and for which ways of leaving the dialog count as seen. The body is the server's notice, in the
 * student's language when its version has been translated.
 */
import { Button } from "@opencode-ai/ui/button"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { Dialog } from "@opencode-ai/ui/dialog"
import { createEffect, on, onCleanup } from "solid-js"
import { useLanguage } from "@/context/language"
import { useServerSDK } from "@/context/server-sdk"
import { useCourseSession } from "@/jolli/session-binding"
import { createToolActivityNotice, presentNotice, type NoticeOutcome } from "@/jolli/tool-activity-notice"
import { noticeBody } from "@/i18n/tool-activity-notice-copy"

function DialogToolActivityNotice(props: { notice: { text: string; version: number }; outcome: NoticeOutcome }) {
  const dialog = useDialog()
  const language = useLanguage()
  // Closed or replaced before the student pressed the button: not seen, so not acknowledged.
  onCleanup(props.outcome.gone)

  function dismiss() {
    props.outcome.dismissed()
    dialog.close()
  }

  return (
    <Dialog title={language.t("jolli.toolActivity.title")} description={noticeBody(props.notice, language.t)} fit>
      <div class="flex justify-end gap-2 pl-6 pr-2.5 pb-3">
        <Button variant="primary" size="large" onClick={dismiss}>
          {language.t("common.continue")}
        </Button>
      </div>
    </Dialog>
  )
}

export function useToolActivityNotice() {
  const dialog = useDialog()
  const serverSDK = useServerSDK()
  const binding = useCourseSession()

  function show(notice: { text: string; version: number }) {
    return presentNotice(dialog, (outcome) => () => <DialogToolActivityNotice notice={notice} outcome={outcome} />)
  }

  const notice = createToolActivityNotice({ client: () => serverSDK().client, show })
  /** Only an open session's course: a draft has captured nothing yet, and its first submit opens one. */
  const courseId = () => (binding.locked() ? binding.current()?.courseId : undefined)

  createEffect(on(courseId, (id) => void notice.check(id)))

  return {
    /** Checks again; called on submit and never awaited. */
    check() {
      void notice.check(courseId())
    },
  }
}
