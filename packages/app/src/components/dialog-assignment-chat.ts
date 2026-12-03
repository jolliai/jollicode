import { Schema } from "effect"
import { Jolli } from "@opencode-ai/schema/jolli"
import type { ServerConnection } from "@/context/server"
import { decodeChatAnswer } from "@/jolli/group-chat"
import { groupChatGeneration } from "@/jolli/group-chat-state"
import { groupChatHref } from "@/utils/session-route"
import { taskGroupChatFailure } from "./dialog-assignment-lines"

/** Opens the chat while its originating dialog and sign-in still own the request. */
export async function openAssignmentGroupChat(input: {
  server: ServerConnection.Key
  chatID: Jolli.AssignmentTask["groupChatID"]
  current: () => boolean
  read: () => Promise<unknown>
  signOut: (server: ServerConnection.Key) => void
  notify: (failure: ReturnType<typeof taskGroupChatFailure>) => void
  close: () => void
  navigate: (href: string) => void
}) {
  if (!input.current()) return
  const generation = groupChatGeneration(input.server)
  const answer = Schema.is(Jolli.GroupChatID)(input.chatID)
    ? { status: "ok" as const, createdId: input.chatID }
    : await input
        .read()
        .then(decodeChatAnswer)
        .catch(() => undefined)
  if (generation !== groupChatGeneration(input.server) || !input.current()) return
  if (answer?.status === "signed-out") {
    input.signOut(input.server)
    return
  }
  if (answer?.status !== "ok" || !answer.createdId) {
    input.notify(taskGroupChatFailure(answer))
    return
  }
  input.close()
  input.navigate(groupChatHref(input.server, answer.createdId))
}
