// The school activity notice on the desktop app, as v1's session page showed it (`pages/session/
// tool-activity-notice-dialog.tsx`): checked in the background when a course session opens and whenever a run starts in
// it, shown only when no other dialog is open, and acknowledged only by its own button. The flow and its rules are in
// `@opencode/jolli/tool-activity-notice`.
import type { DialogHandle, Plugin, ServerRef } from "@opencode/plugin/gui"
import { courseBindingOf } from "@opencode/jolli/binding"
import { JolliToolActivityNotice } from "@opencode/jolli/tool-activity-notice"
import { createKeyed } from "@opencode/plugin/gui"
import { createSignal, getOwner, onCleanup, runWithOwner } from "solid-js"
import type { CourseStore } from "./course-store"
import en from "./i18n/en"
import type definition from "./index"

type Ctx = Parameters<Plugin.Setup<typeof definition>>[0]

export function createActivityNotice(input: {
  readonly ctx: Ctx
  readonly server: () => ServerRef | undefined
  readonly courses: CourseStore
}) {
  const ctx = input.ctx
  const [state, setState] = createSignal<JolliToolActivityNotice.State>(JolliToolActivityNotice.initial)
  // The dialog the driver opened, so another sign-in can close it.
  const [open, setOpen] = createSignal<DialogHandle>()
  // A dialog closes with the owner that opened it. The driver opens one from a check or a read's answer, so it opens
  // under the plugin's own owner, which outlives both.
  const owner = getOwner()

  const client = () => {
    const local = input.server()

    if (!local) throw new Error("The desktop's own server is not connected")

    return local.client.experimental.jolli.toolActivity.notice
  }

  const driver = JolliToolActivityNotice.createDriver({
    // No client timeout, as in v1: nothing waits for the answer.
    read: async (courseId) => client().get({ courseId }),
    acknowledge: async (body) => client().acknowledge(body),
    show: (notice, answer) =>
      setOpen(
        runWithOwner(owner, () =>
          ctx.dialogs.open((dialog) => (
            <NoticeDialog
              ctx={ctx}
              body={body(notice.text)}
              confirm={() => {
                answer.confirmed()
                dialog.close()
              }}
              gone={answer.closed}
            />
          )),
        ),
      ),
    hide: () => open()?.close(),
    changed: setState,
    failed: (what, error) =>
      console.warn(`Jolli: the school activity notice could not be ${what === "read" ? "read" : "acknowledged"}`, {
        error: error instanceof Error ? error.name : "unknown",
      }),
  })

  // The routed course session: a root session of the local server, bound to a course, for a signed-in student.
  const course = () => {
    const session = ctx.sessions.current()
    const local = input.server()

    if (!session || !local || session.server.id !== local.id || !input.courses.signedIn()) return undefined
    const info = local.data.session.get(session.id)
    const courseId = info && !info.parentID ? courseBindingOf(info)?.courseId : undefined

    return courseId
      ? { key: session.key, courseId, running: local.data.session.status(session.id) !== "idle" }
      : undefined
  }

  const same = (previous: { key: string; courseId: string }, next: { key: string; courseId: string }) =>
    previous.key === next.key && previous.courseId === next.courseId

  // When the session opens, and again each time a run starts in it: a prompt the student sent starts one.
  createKeyed(course, (current) => driver.dispatch({ type: "check", courseId: current.courseId }), { equals: same })
  createKeyed(
    () => {
      const current = course()

      return current?.running ? current : undefined
    },
    (current) => driver.dispatch({ type: "check", courseId: current.courseId }),
    { equals: same },
  )

  // A pending notice goes on screen once no other dialog is open.
  createKeyed(
    () => state().type === "waiting" && !ctx.dialogs.active(),
    () => driver.dispatch({ type: "free" }),
  )

  return {
    /** The account menu's entry: the pending notice when there is one, else what may be reported if it is turned on. */
    view: () => {
      if (JolliToolActivityNotice.viewable(state())) return driver.dispatch({ type: "view" })
      runWithOwner(owner, () =>
        ctx.dialogs.open((dialog) => (
          <NoticeDialog ctx={ctx} body={ctx.t("toolActivity.accountNote")} confirm={dialog.close} gone={() => {}} />
        )),
      )
    },
    /** Another sign-in: what was read or shown was for the previous one. */
    reset: () => driver.dispatch({ type: "reset" }),
  }

  // The server's words in the student's language when they are the words this build translated; otherwise, as for a
  // newer notice version, the server's English.
  function body(text: string) {
    return text === en["toolActivity.notice"] ? ctx.t("toolActivity.notice") : text
  }
}

function NoticeDialog(props: {
  readonly ctx: Ctx
  readonly body: string
  /** The button: the only way that counts as seen. */
  readonly confirm: () => void
  /** Closed by any means, the button included; only the first answer counts. */
  readonly gone: () => void
}) {
  onCleanup(props.gone)

  return (
    <props.ctx.ui.Dialog
      title={props.ctx.t("toolActivity.title")}
      description={props.body}
      footer={
        <props.ctx.ui.Button variant="contrast" autofocus onClick={props.confirm}>
          {props.ctx.t("toolActivity.continue")}
        </props.ctx.ui.Button>
      }
    />
  )
}
