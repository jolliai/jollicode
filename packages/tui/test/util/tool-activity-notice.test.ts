import { describe, expect, test } from "bun:test"
import { TOOL_ACTIVITY_NOTICE, TOOL_ACTIVITY_NOTICE_VERSION } from "@opencode-ai/core/jolli/tool-activity-event"
import {
  createToolActivityNotice,
  presentNotice,
  type ToolActivityNoticeClient,
} from "../../src/util/tool-activity-notice"

type Step = { readonly name: string; readonly input?: unknown }

/**
 * The TUI dialog context as `ui/dialog.tsx` behaves: `replace` and `clear` call `onClose` for every
 * dialog they remove, and the confirm calls its handler and then `clear`s.
 */
function fakeDialog() {
  const stack: { onClose?: () => void; confirm: () => void }[] = []
  function close() {
    for (const item of stack.splice(0)) item.onClose?.()
  }
  return {
    stack,
    replace(element: (register: (confirm: () => void) => void) => void, onClose?: () => void) {
      close()
      const item = { onClose, confirm: () => {} }
      element((confirm) => (item.confirm = confirm))
      stack.push(item)
    },
    /** The student presses enter or the ok button. */
    confirm() {
      stack.at(-1)?.confirm()
      close()
    },
    /** Esc, or anything that clears the dialogs. */
    clear: close,
  }
}

function setup() {
  const steps: Step[] = []
  const dialog = fakeDialog()
  const client = {
    jolli: {
      toolActivityNotice: async (input: unknown) => {
        steps.push({ name: "notice", input })
        return {
          data: {
            pending: true,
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
    show: (text) => {
      steps.push({ name: "show", input: text })
      return presentNotice(dialog, (confirmed) => (register: (confirm: () => void) => void) => register(confirmed))
    },
  })
  return { steps, dialog, notice }
}

async function shown(dialog: ReturnType<typeof fakeDialog>) {
  while (dialog.stack.length === 0) await Promise.resolve()
}

describe("tool activity notice in the TUI", () => {
  test("acknowledges the notice the student confirmed", async () => {
    const { steps, dialog, notice } = setup()

    const done = notice.check("acme:cs:12")
    await shown(dialog)
    dialog.confirm()
    await done

    expect(steps).toEqual([
      { name: "notice", input: { courseId: "acme:cs:12" } },
      { name: "show", input: TOOL_ACTIVITY_NOTICE },
      {
        name: "acknowledge",
        input: { courseId: "acme:cs:12", version: TOOL_ACTIVITY_NOTICE_VERSION, signIn: "sign-in-1" },
      },
    ])
  })

  test("leaves the notice pending when another dialog replaces it, and shows it again next time", async () => {
    const { steps, dialog, notice } = setup()

    const first = notice.check("12")
    await shown(dialog)
    dialog.replace(() => {})
    await first
    expect(steps.map((step) => step.name)).toEqual(["notice", "show"])

    dialog.clear()
    const second = notice.check("12")
    await shown(dialog)
    dialog.confirm()
    await second

    expect(steps.map((step) => step.name)).toEqual(["notice", "show", "notice", "show", "acknowledge"])
  })

  test("leaves the notice pending when it is closed without the confirm", async () => {
    const { steps, dialog, notice } = setup()

    const done = notice.check("12")
    await shown(dialog)
    dialog.clear()
    await done

    expect(steps.map((step) => step.name)).toEqual(["notice", "show"])
  })

  test("does not open over a dialog the student is using", async () => {
    const { steps, dialog, notice } = setup()
    dialog.replace(() => {})

    await notice.check("12")

    expect(steps.map((step) => step.name)).toEqual(["notice", "show"])
    expect(dialog.stack).toHaveLength(1)
  })

  test("a check for another course while one is running is asked once the first ends", async () => {
    const { steps, dialog, notice } = setup()

    const first = notice.check("acme:cs:12")
    await shown(dialog)
    const second = notice.check("other:cs:7")
    dialog.confirm()
    await first
    await shown(dialog)
    dialog.confirm()
    await second

    expect(steps.filter((step) => step.name !== "show").map((step) => [step.name, step.input])).toEqual([
      ["notice", { courseId: "acme:cs:12" }],
      ["acknowledge", { courseId: "acme:cs:12", version: TOOL_ACTIVITY_NOTICE_VERSION, signIn: "sign-in-1" }],
      ["notice", { courseId: "other:cs:7" }],
      ["acknowledge", { courseId: "other:cs:7", version: TOOL_ACTIVITY_NOTICE_VERSION, signIn: "sign-in-1" }],
    ])
  })

  test("asks nothing for a session with no course", async () => {
    const { steps, notice } = setup()

    await notice.check(undefined)

    expect(steps).toEqual([])
  })
})
