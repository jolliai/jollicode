// Sharing a course session into its group's task chat: where it would go and whether it may, the request id a retry
// goes with, and the card this window posted until a read of the task names it. Ported from v1 #101 and #105
// (`jolli/share-to-group.ts`, `groupShareTarget` in `jolli/assignments.ts`).
import type { Storage } from "@opencode/plugin/gui"
import { Jolli } from "@opencode/schema/jolli"
import { uuid } from "@opencode/util/uuid"
import { Option, Schema } from "effect"
import { createSignal, getOwner, onCleanup } from "solid-js"
import type { GroupResult } from "./group/types"

type Key = "groupShare.failed" | "groupShare.unsupported" | "groupChat.refusal.sessionNotShareable"

/** Where a member's session at a group's Jolli Code task is shared to: the group's task chat at the task. */
export type GroupShareTarget = {
  readonly assignmentId: string
  readonly partId: string
  /** The task chat when a member has opened it; null until then, when sharing opens it first. */
  readonly groupChatID: string | null
  readonly groupName: string
  readonly members: readonly string[]
  /**
   * When the task chat stops taking messages, where the assignment stops at its due date: the student's due date on the
   * task or on the assignment, whichever is first. Null for never.
   */
  readonly closesAt: string | null
  /**
   * Where the session stands in the chat already: live while a card lets the group read it as it goes on, frozen while
   * its cards only show it as it stood. Absent when no card shares it, and from a gateway that predates snapshots.
   */
  readonly card?: GroupShareCard
}

export type GroupShareCard = { readonly state: "live" } | { readonly state: "frozen"; readonly frozenAt?: string }

type TaskRow = Pick<
  typeof Jolli.CourseTaskListing.Type,
  "partId" | "groupChatID" | "sharedCards" | "participation" | "dueAt"
> & {
  readonly standing?: typeof Jolli.CourseTaskStanding.Type
}

/**
 * The task chat a session at the task may be shared into, or undefined where there is none to share to: not group
 * work, a task with no task chat (a gateway that predates them names none), a participation, a task handed in or an
 * assignment turned in. The due date it stops at is the caller's to compare with the clock (`closesAt`). The gateway
 * decides the rest, that the session is the sender's own at their current group, and refuses anything else.
 */
export function groupShareTarget(input: {
  readonly assignmentId: string
  readonly task: TaskRow
  readonly assignment?: typeof Jolli.CourseAssignmentChoice.Type
  readonly group?: typeof Jolli.CourseAssignmentGroup.Type
  readonly sessionID: string
}): GroupShareTarget | undefined {
  const group = input.group
  const task = input.task

  if (!group?.name || !group.members || task.groupChatID === undefined || task.participation) return

  if (task.standing?.handedInAt || input.assignment?.turnedInAt) return

  return {
    assignmentId: input.assignmentId,
    partId: task.partId,
    groupChatID: task.groupChatID,
    groupName: group.name,
    members: group.members,
    // As `projectAssignment` blocks the task's work. An older Core sends no task date, so the assignment's applies.
    closesAt: input.assignment?.stopAtDue
      ? ([input.assignment.dueAt, task.dueAt]
          .filter((date) => date != null)
          .toSorted((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null)
      : null,
    card: cardOf(task.sharedCards ?? [], input.sessionID),
  }
}

/** The session's standing in its task chat: live once any card of it is, else the latest freeze of its cards. */
function cardOf(
  all: readonly (typeof Jolli.AssignmentSharedCard.Type)[],
  sessionID: string,
): GroupShareCard | undefined {
  const cards = all.filter((card) => card.sessionID === sessionID)

  if (cards.length === 0) return undefined

  if (cards.some((card) => card.state === "live")) return { state: "live" }

  return {
    state: "frozen",
    frozenAt: cards.reduce((newest, card) => ((card.frozenAt ?? "") > (newest.frozenAt ?? "") ? card : newest))
      .frozenAt,
  }
}

/** Whether the task chat has stopped taking messages by the clock now: its due date, where it stops there, passed. */
export function shareClosed(target: Pick<GroupShareTarget, "closesAt">) {
  return target.closesAt !== null && Date.parse(target.closesAt) <= Date.now()
}

/** How long a share's request id is kept for a retry after a post with no answer. */
export const SHARE_REQUEST_KEPT_MS = 10 * 60 * 1000

/**
 * How long a share waits for the kept request ids before it goes without them. A store whose read failed never loads,
 * and the window can't tell it from a slow one. Past it, ids are kept in this window only: its own retries reuse them,
 * while another window's share, which can't see them, goes with a new id.
 */
export const SHARE_REQUESTS_LOAD_MS = 5_000

const decodeChatID = Schema.decodeUnknownOption(Jolli.GroupChatID)

const KeptRequests = Schema.Record(Schema.String, Schema.Struct({ id: Schema.String, at: Schema.Number }))

/** A card this window posted: when, the chat it went into, and how many task reads had started by then. */
type PostedCard = { readonly at: number; readonly chatID: string; readonly readsBefore: number }

/**
 * The window's sharing: one share at a time, the request ids shares go with (kept in storage every window reads), and
 * the card of each session this window posted until a read of its task says where it stands.
 */
export function createGroupShares(storage: Storage) {
  const kept = storage.store("groupShare.requests", { schema: KeptRequests, initial: {} })
  // Ids taken while the store has not loaded. A write then would wait for the load and land over the id another window
  // keeps for the same key, so they stay here; this window's retries find them first.
  const local = new Map<string, { readonly id: string; readonly at: number }>()
  const [sharing, setSharing] = createSignal(false)
  const [posted, setPosted] = createSignal<ReadonlyMap<string, PostedCard>>(new Map())
  const [waited, setWaited] = createSignal(false)
  const deadline = setTimeout(() => setWaited(true), SHARE_REQUESTS_LOAD_MS)

  if (getOwner()) onCleanup(() => clearTimeout(deadline))

  const forget = (sessionID: string) => {
    if (!posted().has(sessionID)) return
    setPosted((held) => new Map([...held].filter(([key]) => key !== sessionID)))
  }

  return {
    sharing,
    setSharing,
    /**
     * The kept request ids have loaded, or {@link SHARE_REQUESTS_LOAD_MS} passed without them. Until then no share may
     * start: an id taken before them would miss the one another window keeps for the same session and chat, and post a
     * second card. Past the deadline sharing goes on without that guard rather than stay off with no word of why.
     */
    ready: () => kept.ready() || waited(),
    /**
     * The request id a session's share into a chat is posted with, kept until the gateway answers that the card is
     * posted, for at most {@link SHARE_REQUEST_KEPT_MS}. A share sent again in that time, a retry after no answer or
     * another window's, goes with the same id, and the gateway answers it with the card the first one wrote rather than
     * writing a second, which would keep the group reading the session after the sharer withdraws the first.
     *
     * ⚠ The gateway answers a repeated id with the card it wrote even when that card has been withdrawn since. So the id
     * is kept only briefly, and a withdrawal does not let it go: a share still out when the withdrawal lands would
     * otherwise post a second card on its retry. Telling a withdrawn card as shared is the safe side: nobody reads what
     * the sharer did not mean them to. Take one only once {@link ready}: taken while the ids have not loaded, it is a new
     * one, kept in this window only, so another window's share does not find it.
     */
    requests(where: { readonly server: string; readonly chatID: string; readonly sessionID: string }) {
      const key = `${where.server}:${where.chatID}:${where.sessionID}`

      return {
        take() {
          const now = Date.now()

          Array.from(local)
            .filter(([, value]) => now - value.at >= SHARE_REQUEST_KEPT_MS)
            .forEach(([entry]) => local.delete(entry))
          const found = local.get(key) ?? kept.value?.[key]

          if (found && now - found.at < SHARE_REQUEST_KEPT_MS) return found.id
          const id = uuid()

          if (!kept.ready()) {
            local.set(key, { id, at: now })

            return id
          }

          // Changes only this key and the expired ones: a whole-store set would replace ids other windows keep.
          kept.update((draft) => {
            Object.entries(draft)
              .filter(([, value]) => now - value.at >= SHARE_REQUEST_KEPT_MS)
              .forEach(([entry]) => delete draft[entry])
            draft[key] = { id, at: now }
          })

          return id
        },
        settle() {
          // An id kept here never reached the store, whose entry for the key is another window's. Unloaded, a delete
          // would wait for the load and take that window's id too.
          if (local.delete(key) || !kept.ready()) return

          kept.update((draft) => {
            delete draft[key]
          })
        },
      }
    },
    /** Notes that a card of the session was just posted, so it reads as shared before its task is read again. */
    markShared(sessionID: string, chatID: string, readsBefore: number) {
      setPosted((held) => new Map(held).set(sessionID, { at: Date.now(), chatID, readsBefore }))
    },
    /**
     * Lets the session's posted card go once a read says where it stands: one naming it live, or any read started after
     * the post, which may find the card frozen by a classmate's hand-in or withdrawn on the web.
     */
    settle(value: { readonly sessionID: string; readonly card?: GroupShareCard; readonly read: number }) {
      const mark = posted().get(value.sessionID)

      if (mark && (value.card?.state === "live" || value.read > mark.readsBefore)) forget(value.sessionID)
    },
    /** Lets the session's posted card go: a read said where it stands, or this window withdrew it. */
    forget,
    /**
     * Where the session stands in its chat: as its task was last read, or live while a card this window posted is
     * unread, for {@link SHARE_REQUEST_KEPT_MS} at most should no read come through. Share is off meanwhile, so a slow
     * or failed read can't post a second live card on another click.
     */
    standing(sessionID: string, card: GroupShareCard | undefined): GroupShareCard | undefined {
      if (card?.state === "live") return card
      const mark = posted().get(sessionID)

      return mark && Date.now() - mark.at < SHARE_REQUEST_KEPT_MS ? { state: "live" } : card
    },
    /** The chat a card of the session this window posted went into, while no read has named it. */
    postedChatID(sessionID: string) {
      return posted().get(sessionID)?.chatID
    },
  }
}

export type GroupShares = ReturnType<typeof createGroupShares>

/** How a share ended. */
export type GroupShareOutcome =
  | { readonly kind: "shared"; readonly chatID: Jolli.GroupChatID }
  /** The task chat could not be opened: nothing was posted. */
  | { readonly kind: "open-failed"; readonly answer: GroupResult | undefined }
  | { readonly kind: "post-failed"; readonly answer: GroupResult | undefined }
  /** The account's chats changed while the share was out, or its sign-in went: whatever answered is not this one's. */
  | { readonly kind: "stale" }

/**
 * Posts a session's card into its group's task chat, opening the chat first when no member has yet. The card goes
 * with the session's kept request id, let go once the gateway answers that it is posted.
 */
export async function shareSessionToGroup(input: {
  readonly groupChatID: string | null
  readonly requests: (chatID: Jolli.GroupChatID) => { take(): string; settle(): void }
  /** The account's chats the share began with are still the ones on screen. */
  readonly current: () => boolean
  readonly open: () => Promise<GroupResult | undefined>
  readonly post: (chatID: Jolli.GroupChatID, clientRequestId: string) => Promise<GroupResult | undefined>
}): Promise<GroupShareOutcome> {
  // The first member to open the task chat makes it; until then the task names none and the gateway is asked.
  const known = Option.getOrUndefined(decodeChatID(input.groupChatID))
  const opened = known ? undefined : await input.open()

  if (!input.current() || opened?.status === "signed-out") return { kind: "stale" }
  const target = known ?? (opened?.status === "ok" ? Option.getOrUndefined(decodeChatID(opened.createdId)) : undefined)

  if (!target) return { kind: "open-failed", answer: opened }
  const requests = input.requests(target)
  const posted = await input.post(target, requests.take())

  if (posted?.status === "ok") requests.settle()

  if (!input.current() || posted?.status === "signed-out") return { kind: "stale" }

  if (posted?.status !== "ok") return { kind: "post-failed", answer: posted }

  return { kind: "shared", chatID: target }
}

/**
 * How a card's post that did not go through is told: the plugin's words for the refusal it knows, else the gateway's
 * sentence, else that the session could not be shared. A bare 400 is a gateway that predates cards: it drops the
 * session and turns down the empty message. With no answer the card may have been posted; sharing again goes with the
 * same request id, so the gateway answers with that card instead of a second.
 */
export function groupShareFailure(
  answer: GroupResult | undefined,
): { readonly key: Key } | { readonly message: string } {
  if (answer?.status !== "refused") return { key: "groupShare.failed" }

  if (answer.code === "session_not_shareable") return { key: "groupChat.refusal.sessionNotShareable" }

  if (answer.httpStatus === 400 && answer.code === undefined) return { key: "groupShare.unsupported" }

  return answer.message ? { message: answer.message } : { key: "groupShare.failed" }
}
