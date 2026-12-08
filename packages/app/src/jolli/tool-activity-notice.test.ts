import { describe, expect, test } from "bun:test"
import { TOOL_ACTIVITY_NOTICE, TOOL_ACTIVITY_NOTICE_VERSION } from "@opencode-ai/core/jolli/tool-activity-event"
import {
  createToolActivityNotice,
  presentNotice,
  type NoticeOutcome,
  type ToolActivityNoticeClient,
} from "./tool-activity-notice"

type Step = { readonly name: string; readonly input?: unknown }

function fake(options: { pending?: boolean; read?: () => Promise<unknown>; seen?: boolean } = {}) {
  const steps: Step[] = []
  const client = {
    jolli: {
      toolActivityNotice: async (input: unknown) => {
        steps.push({ name: "notice", input })
        if (options.read) return options.read()
        return {
          data: {
            pending: options.pending ?? true,
            version: TOOL_ACTIVITY_NOTICE_VERSION,
            text: TOOL_ACTIVITY_NOTICE,
            signIn: "sign-in-1",
          },
        }
      },
      toolActivityNoticeAcknowledge: async (input: unknown) => {
        steps.push({ name: "acknowledge", input })
        return { data: undefined }
      },
    },
  } as unknown as ToolActivityNoticeClient
  const notice = createToolActivityNotice({
    client: () => client,
    show: async (notice) => {
      steps.push({ name: "show", input: notice })
      return options.seen ?? true
    },
  })
  return { notice, steps }
}

describe("tool activity notice on the session page", () => {
  test("shows the server's notice and acknowledges that version once dismissed", async () => {
    const { notice, steps } = fake()

    await notice.check("acme:cs:12")

    expect(steps).toEqual([
      { name: "notice", input: { courseId: "acme:cs:12" } },
      { name: "show", input: { text: TOOL_ACTIVITY_NOTICE, version: TOOL_ACTIVITY_NOTICE_VERSION } },
      {
        name: "acknowledge",
        input: { courseId: "acme:cs:12", version: TOOL_ACTIVITY_NOTICE_VERSION, signIn: "sign-in-1" },
      },
    ])
  })

  test("does not acknowledge a notice that never reached the student", async () => {
    const { notice, steps } = fake({ seen: false })

    await notice.check("12")

    expect(steps.map((step) => step.name)).toEqual(["notice", "show"])
  })

  test("shows nothing once the notice was acknowledged", async () => {
    const { notice, steps } = fake({ pending: false })

    await notice.check("12")

    expect(steps.map((step) => step.name)).toEqual(["notice"])
  })

  test("asks nothing for a session with no course", async () => {
    const { notice, steps } = fake()

    await notice.check(undefined)

    expect(steps).toEqual([])
  })

  test("ignores a read that fails, and asks again next time", async () => {
    let failing = true
    const { notice, steps } = fake({
      read: async () => {
        if (failing) throw new Error("offline")
        return {
          data: {
            pending: true,
            version: TOOL_ACTIVITY_NOTICE_VERSION,
            text: TOOL_ACTIVITY_NOTICE,
            signIn: "sign-in-1",
          },
        }
      },
    })

    await notice.check("12")
    failing = false
    await notice.check("12")

    expect(steps.map((step) => step.name)).toEqual(["notice", "notice", "show", "acknowledge"])
  })

  test("a check while one is running shows the notice once", async () => {
    const { notice, steps } = fake()

    await Promise.all([notice.check("12"), notice.check("12")])

    expect(steps.map((step) => step.name)).toEqual(["notice", "show", "acknowledge"])
  })

  test("a check for another course while one is running runs after it, not never", async () => {
    const { notice, steps } = fake()

    await Promise.all([notice.check("acme:cs:12"), notice.check("other:cs:7")])

    expect(steps.filter((step) => step.name === "notice").map((step) => step.input)).toEqual([
      { courseId: "acme:cs:12" },
      { courseId: "other:cs:7" },
    ])
  })
})

/**
 * The UI dialog context as `@opencode-ai/ui/context/dialog` behaves: `close` (button, esc, overlay)
 * calls `onClose` and then disposes; `show` disposes whatever was open without calling `onClose`.
 * Disposing runs the notice component's cleanup, which reports `gone`.
 */
function fakeUiDialog() {
  const stack: { onClose?: () => void; dispose: () => void }[] = []
  return {
    get active() {
      return stack.at(-1)
    },
    show(element: (dispose: (gone: () => void) => void) => void, onClose?: () => void) {
      for (const item of stack.splice(0)) item.dispose()
      const item = { onClose, dispose: () => {} }
      element((gone) => (item.dispose = gone))
      stack.push(item)
    },
    close() {
      const item = stack.pop()
      item?.onClose?.()
      item?.dispose()
    },
  }
}

function present(dialog: ReturnType<typeof fakeUiDialog>) {
  let outcome: NoticeOutcome | undefined
  const seen = presentNotice(dialog, (given) => {
    outcome = given
    return (register: (gone: () => void) => void) => register(given.gone)
  })
  return { seen, outcome: () => outcome }
}

describe("tool activity notice dialog outcomes", () => {
  test("the button counts as seen", async () => {
    const dialog = fakeUiDialog()
    const { seen, outcome } = present(dialog)

    outcome()?.dismissed()
    dialog.close()

    expect(await seen).toBe(true)
  })

  test("esc or the overlay closing it counts as not seen", async () => {
    const dialog = fakeUiDialog()
    const { seen } = present(dialog)

    dialog.close()

    expect(await seen).toBe(false)
  })

  test("another dialog replacing it counts as not seen", async () => {
    const dialog = fakeUiDialog()
    const { seen } = present(dialog)

    dialog.show(() => {})

    expect(await seen).toBe(false)
  })

  test("a dialog already open counts as not seen, and stays open", async () => {
    const dialog = fakeUiDialog()
    dialog.show(() => {})
    const open = dialog.active

    const { seen } = present(dialog)

    expect(await seen).toBe(false)
    expect(dialog.active).toBe(open)
  })
})
