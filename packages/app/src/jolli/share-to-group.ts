import { createEffect, createSignal } from "solid-js"
import { Option, Schema } from "effect"
import { useNavigate } from "@solidjs/router"
import { Jolli } from "@opencode-ai/schema/jolli"
import { useServerSDK } from "@/context/server-sdk"
import { ServerConnection } from "@/context/server"
import { useLanguage } from "@/context/language"
import { useConfirmation } from "@/components/external-link-confirm"
import { taskGroupChatFailure } from "@/components/dialog-assignment-lines"
import { groupChatHref } from "@/utils/session-route"
import { showToast } from "@/utils/toast"
import { useCourseSession } from "./session-binding"
import { decodeChatAnswer, groupChatRefusal, useGroupChatAccount, type GroupChatMessageKey } from "./group-chat"
import { groupChatGeneration } from "./group-chat-state"
import { refreshAssignments } from "./assignment-refresh"
import { freshReadsStarted } from "./assignment-watch"
import type { GroupShareTarget } from "./assignments"

/**
 * One share at a time in this window. Another window has its own; what keeps two windows, or a retry after an answer
 * that never arrived, from posting two cards is the request id they share ({@link shareRequests}).
 */
const [sharing, setSharing] = createSignal(false)

/** A card this app posted: when, the chat it went into, and how many fresh assignment reads had started by then. */
type PostedCard = { at: number; chatID: Jolli.GroupChatID; readsBefore: number }

/**
 * The card this app last posted of each session, by session id, until a read of its task started after the post
 * answers where it stands. The request id is let go once the card is posted ({@link shareRequests}), so a Share left on
 * until then — a slow or failed read — would post a second live card on another click, and withdrawing one would leave
 * the group reading the session through the other. Held for {@link SHARE_REQUEST_KEPT_MS} at most, should no read
 * come through: a gateway that names no cards, say, would otherwise keep Share off for the rest of the run.
 */
const [posted, setPosted] = createSignal<ReadonlyMap<string, PostedCard>>(new Map())

/** Notes that a card of the session was just posted into the chat, so it reads as shared before its task is read again. */
export function markShared(sessionID: string, chatID: Jolli.GroupChatID, now = Date.now) {
  setPosted((held) => new Map(held).set(sessionID, { at: now(), chatID, readsBefore: freshReadsStarted() }))
}

/**
 * Lets the session's posted card go once a read says where it stands: one naming it live, or any fresh read started
 * after the post — the card frozen by a classmate's hand-in, or withdrawn on the web, before this window saw it live.
 */
export function settleShared(value: { sessionID: string; card?: GroupShareTarget["card"]; read?: number }) {
  const mark = posted().get(value.sessionID)
  if (!mark) return
  if (value.card?.state === "live" || (value.read !== undefined && value.read > mark.readsBefore))
    forgetShared(value.sessionID)
}

/** The chat a card of the session this app posted went into, while no read has said where it stands. */
export function postedChatID(sessionID: string) {
  return posted().get(sessionID)?.chatID
}

/** Lets the session's posted card go: a read said where it stands, or this app withdrew it. */
export function forgetShared(sessionID: string) {
  if (!posted().has(sessionID)) return
  setPosted((held) => {
    const next = new Map(held)
    next.delete(sessionID)
    return next
  })
}

/** Where the session stands in its chat: as its task was last read, or live while a card this app posted is unread. */
export function sharedStanding(
  value: { sessionID: string; card?: GroupShareTarget["card"] },
  now = Date.now,
): GroupShareTarget["card"] {
  if (value.card?.state === "live") return value.card
  const mark = posted().get(value.sessionID)
  return mark !== undefined && now() - mark.at < SHARE_REQUEST_KEPT_MS ? { state: "live" } : value.card
}

/** The storage a share's request id is kept in: the window's `localStorage`, which every window of the app reads. */
type ShareRequestStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">

/** How long a share's request id is kept for a retry after a post with no answer. */
export const SHARE_REQUEST_KEPT_MS = 10 * 60 * 1000

/**
 * The request id a session's share into a chat is posted with, kept until the gateway answers that the card is
 * posted, for at most {@link SHARE_REQUEST_KEPT_MS}. A share sent again in that time — a retry after no answer, or
 * another window's — goes with the same id, and the gateway answers it with the card the first one wrote rather than
 * writing a second. A second standing card would keep the group reading the session after the sharer withdraws the
 * first. The gateway matches an id within its chat, and so does this.
 *
 * ⚠ The gateway answers a repeated id with the card it wrote even when that card has been withdrawn since, and says
 * nothing of it. So the id is not kept for long: a post with no answer whose card went through, was withdrawn (on the
 * web, or in a chat here) and is shared again within the time is told as shared though nothing new was posted. That is
 * the safe side: nobody reads what the sharer did not mean them to. A withdrawal does not let the id go: a share
 * still out when the withdrawal lands would then post a second card on its retry. A gateway that refused a second
 * standing card of a session in a chat would take this away.
 *
 * Once the card is posted the id is let go, so sharing again later posts a new card.
 */
export function shareRequests(
  where: { server: string; chatID: string; sessionID: string },
  storage: ShareRequestStorage | undefined = typeof localStorage === "object" ? localStorage : undefined,
  now = Date.now,
) {
  const key = `jollicode.groupShare.request:${where.server}:${where.chatID}:${where.sessionID}`
  return {
    /** The id to post with: the one a share still unsettled went with, else a new one, kept before it goes out. */
    take() {
      const kept = Option.getOrUndefined(
        Schema.decodeUnknownOption(Schema.fromJsonString(KeptRequest))(quietly(() => storage?.getItem(key))),
      )
      if (kept && now() - kept.at < SHARE_REQUEST_KEPT_MS) return kept.id
      const id = crypto.randomUUID()
      quietly(() => storage?.setItem(key, JSON.stringify({ id, at: now() })))
      return id
    },
    settle() {
      quietly(() => storage?.removeItem(key))
    },
  }
}

const KeptRequest = Schema.Struct({ id: Schema.String, at: Schema.Number })

/** Storage that refuses (full, or off in a private window) leaves a share to a fresh id, as before there was one. */
function quietly<T>(run: () => T) {
  try {
    return run()
  } catch {
    return undefined
  }
}

/**
 * How a card's post that did not go through is told: the app's own words for a refusal it knows, else the server's
 * sentence, else that the session could not be shared. A bare 400 is a gateway that predates cards: it drops the
 * session and turns down the empty message, whose "Message is required" would make no sense here. With no answer the
 * card may have been posted; sharing again goes with the same request id ({@link shareRequests}), so the gateway
 * answers with that card instead of a second.
 */
export function groupShareFailure(answer: Jolli.GroupChatAnswer | undefined): {
  key: GroupChatMessageKey | "session.groupShare.failed" | "session.groupShare.unsupported"
  message?: string
} {
  if (answer?.status === "refused" && answer.httpStatus === 400 && answer.code === undefined)
    return { key: "session.groupShare.unsupported" }
  const refusal = answer ? groupChatRefusal(answer, "send") : undefined
  if (refusal && refusal.key !== "groupChat.sendFailed") return refusal
  return refusal?.message
    ? { key: "session.groupShare.failed", message: refusal.message }
    : { key: "session.groupShare.failed" }
}

/** How a share ended, for the hook to tell. */
export type GroupShareOutcome =
  | { kind: "shared"; chatID: Jolli.GroupChatID }
  | { kind: "signed-out" }
  /** The task chat could not be opened: nothing was posted. */
  | { kind: "open-failed"; answer: Jolli.GroupChatAnswer | undefined }
  | { kind: "post-failed"; answer: Jolli.GroupChatAnswer | undefined }
  /** The server's sign-in changed while the share was out: whatever it answered belongs to the account before. */
  | { kind: "stale" }

/**
 * Posts a session's card into its group's task chat, opening the chat first when no member has yet. The card goes
 * with the session's kept request id ({@link shareRequests}), let go once the gateway answers that it is posted.
 */
export async function shareSessionToGroup(input: {
  groupChatID: string | null
  /** The kept request id of a share into the chat ({@link shareRequests}). */
  requests: (chatID: Jolli.GroupChatID) => ReturnType<typeof shareRequests>
  /** The server's sign-in, as a count of resets ({@link groupChatGeneration}). */
  generation: () => number
  open: () => Promise<Jolli.GroupChatAnswer | undefined>
  post: (chatID: Jolli.GroupChatID, clientRequestId: string) => Promise<Jolli.GroupChatAnswer | undefined>
}): Promise<GroupShareOutcome> {
  const generation = input.generation()
  // The first member to open the task chat makes it; until then the task names none and the gateway is asked.
  const opened = Schema.is(Jolli.GroupChatID)(input.groupChatID)
    ? { status: "ok" as const, createdId: input.groupChatID }
    : await input.open()
  if (generation !== input.generation()) return { kind: "stale" }
  if (opened?.status === "signed-out") return { kind: "signed-out" }
  if (opened?.status !== "ok" || !opened.createdId) return { kind: "open-failed", answer: opened }
  const chatID = opened.createdId
  const requests = input.requests(chatID)
  const posted = await input.post(chatID, requests.take())
  if (posted?.status === "ok") requests.settle()
  if (generation !== input.generation()) return { kind: "stale" }
  if (posted?.status === "signed-out") return { kind: "signed-out" }
  if (posted?.status !== "ok") return { kind: "post-failed", answer: posted }
  return { kind: "shared", chatID }
}

/**
 * Sharing the session on screen with its group: a card in the group's task chat at the task, which the group reads
 * read only. Offered only on a session bound to a group's Jolli Code task the group has not handed in, before a due
 * date it stops at (`header().share`); the gateway decides the rest and its refusal is told.
 *
 * @param header - the session's task header (`useTaskHeader`), read for where the session would be shared to.
 */
export function useShareToGroup(header: () => { share?: GroupShareTarget; read?: number } | undefined) {
  const binding = useCourseSession()
  const serverSDK = useServerSDK()
  const language = useLanguage()
  const confirm = useConfirmation()
  const navigate = useNavigate()
  const account = useGroupChatAccount()
  const target = () => {
    const share = header()?.share
    const courseId = binding.current()?.courseId
    const id = binding.sessionID()
    if (!share || !courseId || !id || !binding.locked()) return undefined
    // The local session's id is its conversation's public id on the gateway.
    const sessionID = Option.getOrUndefined(Schema.decodeUnknownOption(Jolli.SharedSessionID)(id))
    return sessionID ? { ...share, courseId, sessionID, read: header()?.read } : undefined
  }
  // A read that says where the card stands takes over from the card this app posted: from then on the reads say.
  createEffect(() => {
    const value = target()
    if (value) settleShared(value)
  })

  /**
   * Whether the task's due date, where it stops taking work, has passed by the clock now. The band's own clock moves at
   * the due date, but a timer is late after a sleep, so a click asks the clock again rather than be refused after
   * confirming.
   */
  const closed = (value: GroupShareTarget) => {
    if (value.closesAt === null || !(Date.parse(value.closesAt) <= Date.now())) return false
    showToast({ variant: "error", title: language.t("dialog.assignment.refusal.stopped") })
    return true
  }

  const share = async () => {
    const value = target()
    if (!value || sharing() || sharedStanding(value)?.state === "live" || closed(value)) return
    const confirmed = await confirm({
      title: language.t("session.groupShare.confirmTitle", { group: value.groupName }),
      detail: language.t("session.groupShare.confirmDetail", {
        group: value.groupName,
        members: value.members.join(", "),
      }),
      confirm: language.t("session.groupShare.confirm"),
    })
    // Read again as it stands now: another click, or another window whose card a read here has since named, may have
    // shared it while this was being confirmed; the session or task on screen may have changed; or the task closed.
    const current = target()
    if (
      !confirmed ||
      sharing() ||
      !current ||
      current.sessionID !== value.sessionID ||
      current.courseId !== value.courseId ||
      current.assignmentId !== value.assignmentId ||
      current.partId !== value.partId ||
      sharedStanding(current)?.state === "live" ||
      closed(current)
    )
      return
    setSharing(true)
    try {
      const sdk = serverSDK()
      const server = ServerConnection.key(sdk.server)
      const outcome = await shareSessionToGroup({
        groupChatID: current.groupChatID,
        requests: (chatID) => shareRequests({ server, chatID, sessionID: current.sessionID }),
        generation: () => groupChatGeneration(server),
        open: () =>
          sdk.client.jolli
            .groupTaskChatOpen({
              courseId: current.courseId,
              assignmentId: current.assignmentId,
              partId: current.partId,
            })
            .then((response) => decodeChatAnswer(response.data))
            .catch(() => undefined),
        post: (chatID, clientRequestId) =>
          sdk.client.jolli
            .groupChatPost({ chatID, message: "", clientRequestId, sharedSessionId: current.sessionID })
            .then((response) => decodeChatAnswer(response.data))
            .catch(() => undefined),
      })
      switch (outcome.kind) {
        case "stale":
          return
        case "signed-out":
          return account.signOut(server)
        case "open-failed": {
          const failure = taskGroupChatFailure(outcome.answer)
          showToast({
            variant: "error",
            title:
              failure.message ?? language.t(failure.key, { title: language.t("dialog.assignment.task.groupChat") }),
          })
          return
        }
        case "post-failed": {
          const failure = groupShareFailure(outcome.answer)
          showToast({ variant: "error", title: failure.message ?? language.t(failure.key) })
          return
        }
        case "shared":
          // Shared from now, before Share is let go below, into the chat it was posted in — which a share that opened
          // the chat knows before the task read again names it; that read confirms it.
          markShared(current.sessionID, outcome.chatID)
          refreshAssignments()
          showToast({
            variant: "success",
            title: language.t("session.groupShare.done", { group: current.groupName }),
            actions: [
              {
                label: language.t("session.groupShare.openChat"),
                onClick: () => navigate(groupChatHref(server, outcome.chatID)),
              },
            ],
          })
      }
    } finally {
      setSharing(false)
    }
  }

  /** Opens the task chat the session is shared in, where its card can be withdrawn. */
  const openChat = () => {
    const value = target()
    const chatID =
      Option.getOrUndefined(Schema.decodeUnknownOption(Jolli.GroupChatID)(value?.groupChatID)) ??
      (value ? postedChatID(value.sessionID) : undefined)
    if (chatID) navigate(groupChatHref(ServerConnection.key(serverSDK().server), chatID))
  }

  return {
    /**
     * The group the session would be shared with, its members' names, and where the session stands in its chat
     * already, while it may be shared.
     */
    group: () => {
      const value = target()
      return value ? { name: value.groupName, members: value.members, card: sharedStanding(value) } : undefined
    },
    sharing,
    share,
    openChat,
  }
}
