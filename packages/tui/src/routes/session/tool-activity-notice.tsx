/**
 * THE ACTIVITY-REPORT NOTICE ON THE SESSION ROUTE.
 *
 * Checked when a bound session opens and on every submit; see `util/tool-activity-notice.ts` for the
 * flow and for why only the confirm acknowledges it. The body is the server's text.
 */
import { Brand } from "@opencode-ai/core/brand"
import { useDialog } from "../../ui/dialog"
import { DialogAlert } from "../../ui/dialog-alert"
import { useSDK } from "../../context/sdk"
import { createToolActivityNotice, presentNotice } from "../../util/tool-activity-notice"

export function useToolActivityNotice() {
  const sdk = useSDK()
  const dialog = useDialog()

  function show(text: string) {
    return presentNotice(dialog, (confirmed) => () => (
      <DialogAlert title={Brand.name} message={text} onConfirm={confirmed} />
    ))
  }

  const notice = createToolActivityNotice({ client: () => sdk.client, show })

  return {
    /** Starts a check for `courseId`'s org; never awaited. */
    check(courseId: string | undefined) {
      void notice.check(courseId)
    },
  }
}
