import { describe, expect, mock, test } from "bun:test"
import { Jolli } from "@opencode-ai/schema/jolli"
import { ServerConnection } from "@/context/server"
import { applyGroupChatReset } from "@/jolli/group-chat-state"
import { groupChatHref } from "@/utils/session-route"
import { openAssignmentGroupChat } from "./dialog-assignment-chat"

const server = ServerConnection.Key.make("http://localhost:4096")
const chatID = Jolli.GroupChatID.make("school:course:chat-1")

function dialog() {
  const calls: string[] = []
  return {
    calls,
    options: {
      server,
      chatID: null,
      current: () => true,
      signOut: mock(),
      notify: mock(),
      close: () => calls.push("close"),
      navigate: (href: string) => calls.push(href),
    },
  }
}

describe("opening an assignment group chat from its dialog", () => {
  test("takes a known chat without asking the gateway and closes before navigating", async () => {
    const { options, calls } = dialog()
    const read = mock(async () => ({ status: "ok" }))
    await openAssignmentGroupChat({ ...options, chatID, read })
    expect(read).not.toHaveBeenCalled()
    expect(calls).toEqual(["close", groupChatHref(server, chatID)])
    expect(options.notify).not.toHaveBeenCalled()
  })

  test("closes and navigates to the chat returned by the gateway", async () => {
    const { options, calls } = dialog()
    await openAssignmentGroupChat({ ...options, read: async () => ({ status: "ok", createdId: chatID }) })
    expect(calls).toEqual(["close", groupChatHref(server, chatID)])
    expect(options.notify).not.toHaveBeenCalled()
    expect(options.signOut).not.toHaveBeenCalled()
  })

  test("signs out the server when the open response reports the account is gone", async () => {
    const { options, calls } = dialog()
    await openAssignmentGroupChat({ ...options, read: async () => ({ status: "signed-out" }) })
    expect(options.signOut).toHaveBeenCalledWith(server)
    expect(options.notify).not.toHaveBeenCalled()
    expect(calls).toEqual([])
  })

  test.each([
    ["refused", "dialog.assignment.task.groupChatNotAvailable"],
    ["revoked", "groupChat.revoked"],
  ])("notifies the student of a %s request and leaves the dialog in place", async (status, key) => {
    const { options, calls } = dialog()
    await openAssignmentGroupChat({ ...options, read: async () => ({ status, httpStatus: 404 }) })
    expect(options.notify).toHaveBeenCalledWith({ key, message: undefined })
    expect(options.signOut).not.toHaveBeenCalled()
    expect(calls).toEqual([])
  })

  test.each(["account reset", "dialog closes", "another dialog opens"])(
    "discards an in-flight open when %s",
    async (change) => {
      const { options, calls } = dialog()
      const pending = Promise.withResolvers<unknown>()
      const controller = new AbortController()
      const active = { dialog: "assignment" }
      const request = openAssignmentGroupChat({
        ...options,
        current: () => !controller.signal.aborted && active.dialog === "assignment",
        read: () => pending.promise,
      })
      if (change === "account reset") applyGroupChatReset(server, {})
      if (change === "dialog closes") controller.abort()
      if (change === "another dialog opens") active.dialog = "replacement"
      pending.resolve({ status: "ok", createdId: chatID })
      await request
      expect(calls).toEqual([])
      expect(options.notify).not.toHaveBeenCalled()
      expect(options.signOut).not.toHaveBeenCalled()
    },
  )
})
