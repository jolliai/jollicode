import { describe, expect, test } from "bun:test"
import { Jolli } from "@opencode-ai/schema/jolli"
import { freshReadsStarted } from "./assignment-watch"
import { groupShareTarget } from "./assignments"
import {
  forgetShared,
  groupShareFailure,
  markShared,
  postedChatID,
  settleShared,
  SHARE_REQUEST_KEPT_MS,
  sharedStanding,
  shareRequests,
  shareSessionToGroup,
} from "./share-to-group"

const NOW = Date.parse("2026-12-07T12:00:00.000Z")

const task: Jolli.AssignmentTask = {
  partId: "42",
  title: "Task 1",
  name: "Tutor",
  assistantId: "21",
  assistantBlurb: null,
  place: "jolli_code",
  handedInAt: null,
  handedInSessionID: null,
  groupChatID: null,
  owed: true,
  local: null,
  elsewhere: false,
}
const assignment: Jolli.Assignment = {
  id: "40",
  courseId: "7",
  courseCode: "CS101",
  title: "Linked lists",
  dueAt: null,
  stopAtDue: false,
  tasksHandedIn: 0,
  tasksTotal: 1,
  description: "",
  authorName: null,
  group: { name: "Team 3", members: ["Ana", "Ben", "Chen"] },
  turnedIn: false,
  readyToTurnIn: false,
  tasks: [task],
}

describe("sharing a session with its group", () => {
  test("a group's Jolli Code task with a task chat shares into it, opened or not yet", () => {
    expect(groupShareTarget(assignment, task, NOW)).toEqual({
      assignmentId: "40",
      partId: "42",
      groupChatID: null,
      groupName: "Team 3",
      members: ["Ana", "Ben", "Chen"],
      closesAt: null,
    })
    expect(groupShareTarget(assignment, { ...task, groupChatID: "school:course:chat-1" }, NOW)?.groupChatID).toBe(
      "school:course:chat-1",
    )
  })

  test("nothing to share to off group work, off a task chat, at participation, or once handed or turned in", () => {
    const { groupChatID: _omitted, ...withoutChat } = task
    for (const [value, at] of [
      [{ ...assignment, group: undefined }, task],
      [assignment, { ...task, place: "web" as const }],
      // A gateway that predates task chats names none.
      [assignment, withoutChat],
      [assignment, { ...task, completionKind: "participation" as const }],
      [assignment, { ...task, handedInAt: "2026-12-07T15:00:00.000Z" }],
      [{ ...assignment, turnedIn: true }, task],
    ] as const)
      expect(groupShareTarget(value, at, NOW)).toBeUndefined()
  })

  test("nothing to share to past a due date the assignment stops at; a due date it does not stop at is no bar", () => {
    const past = "2026-12-07T11:59:00.000Z"
    expect(groupShareTarget({ ...assignment, dueAt: past, stopAtDue: true }, task, NOW)).toBeUndefined()
    expect(groupShareTarget({ ...assignment, dueAt: past, stopAtDue: false }, task, NOW)).toBeDefined()
    const open = groupShareTarget({ ...assignment, dueAt: "2026-12-07T12:01:00.000Z", stopAtDue: true }, task, NOW)
    // Where it stops, the band carries when, for a click to check against the clock then.
    expect(open?.closesAt).toBe("2026-12-07T12:01:00.000Z")
    expect(groupShareTarget({ ...assignment, dueAt: past, stopAtDue: false }, task, NOW)?.closesAt).toBeNull()
  })

  test("a task's own due date closes its chat before the assignment's", () => {
    const stops = { ...assignment, dueAt: "2026-12-09T12:00:00.000Z", stopAtDue: true }
    expect(groupShareTarget(stops, { ...task, dueAt: "2026-12-07T11:59:00.000Z" }, NOW)).toBeUndefined()
    expect(groupShareTarget(stops, { ...task, dueAt: "2026-12-07T12:01:00.000Z" }, NOW)?.closesAt).toBe(
      "2026-12-07T12:01:00.000Z",
    )
    expect(groupShareTarget(stops, task, NOW)?.closesAt).toBe(stops.dueAt)
  })

  test("a task never outlasts the assignment's stop, whatever its own date says", () => {
    const stops = { ...assignment, dueAt: "2026-12-07T12:01:00.000Z", stopAtDue: true }
    const later = { ...task, dueAt: "2026-12-10T12:00:00.000Z" }
    expect(groupShareTarget(stops, later, NOW)?.closesAt).toBe(stops.dueAt)
    expect(groupShareTarget(stops, { ...task, dueAt: null }, NOW)?.closesAt).toBe(stops.dueAt)
    const past = { ...stops, dueAt: "2026-12-07T11:59:00.000Z" }
    expect(groupShareTarget(past, later, NOW)).toBeUndefined()
    expect(groupShareTarget(past, { ...task, dueAt: null }, NOW)).toBeUndefined()
    expect(groupShareTarget({ ...past, stopAtDue: false }, later, NOW)?.closesAt).toBeNull()
  })

  test("says where the session on screen stands in the chat: live over frozen, else its latest freeze", () => {
    const shared = (sharedCards: Jolli.AssignmentTask["sharedCards"]) => ({ ...task, sharedCards })
    expect(groupShareTarget(assignment, task, NOW, "ses_a")).not.toHaveProperty("card")
    expect(
      groupShareTarget(
        assignment,
        shared([
          { sessionID: "ses_a", state: "frozen", frozenAt: "2026-12-01T10:00:00.000Z" },
          { sessionID: "ses_a", state: "live" },
        ]),
        NOW,
        "ses_a",
      )?.card,
    ).toEqual({ state: "live" })
    expect(
      groupShareTarget(
        assignment,
        shared([
          { sessionID: "ses_a", state: "frozen", frozenAt: "2026-12-01T10:00:00.000Z" },
          { sessionID: "ses_a", state: "frozen", frozenAt: "2026-12-03T10:00:00.000Z" },
          { sessionID: "ses_b", state: "live" },
        ]),
        NOW,
        "ses_a",
      )?.card,
    ).toEqual({ state: "frozen", frozenAt: "2026-12-03T10:00:00.000Z" })
    // Another session's card says nothing of this one.
    expect(
      groupShareTarget(assignment, shared([{ sessionID: "ses_b", state: "live" }]), NOW, "ses_a"),
    ).not.toHaveProperty("card")
  })
})

/** A `localStorage` stand-in, shared by every "window" a test opens on it. */
function memoryStorage() {
  const items = new Map<string, string>()
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
    size: () => items.size,
  }
}

const CHAT = Jolli.GroupChatID.make("school:course:chat-1")

function at(server: string, chatID: string, sessionID: string) {
  return { server, chatID, sessionID }
}

describe("a session this app just shared", () => {
  test("reads as shared before its task is read again, so Share stays off and no second card goes out", () => {
    const now = () => NOW
    markShared("ses-posted", CHAT, now)
    expect(sharedStanding({ sessionID: "ses-posted" }, now)).toEqual({ state: "live" })
    // A read from before the post, naming only an earlier freeze, does not turn Share back on.
    expect(sharedStanding({ sessionID: "ses-posted", card: { state: "frozen", frozenAt: "2026-12-01" } }, now)).toEqual(
      { state: "live" },
    )
    expect(sharedStanding({ sessionID: "ses-other" }, now)).toBeUndefined()
    forgetShared("ses-posted")
  })

  test("keeps the chat it was posted into, which a share that opened the chat knows before any read names it", () => {
    markShared("ses-posted", CHAT)
    expect(postedChatID("ses-posted")).toBe(CHAT)
    expect(postedChatID("ses-other")).toBeUndefined()
    forgetShared("ses-posted")
    expect(postedChatID("ses-posted")).toBeUndefined()
  })

  test("is settled by a read naming it live, or by any fresh read started after the post, frozen or gone", () => {
    const frozen = { state: "frozen", frozenAt: "2026-12-07T12:30:00.000Z" } as const
    const before = freshReadsStarted()
    markShared("ses-posted", CHAT, () => NOW)
    // No fresh read since the post: what it says predates the card, frozen or not.
    settleShared({ sessionID: "ses-posted", card: frozen, read: before })
    settleShared({ sessionID: "ses-posted", card: frozen })
    expect(sharedStanding({ sessionID: "ses-posted", card: frozen }, () => NOW)).toEqual({ state: "live" })
    // A classmate's hand-in froze it before this window saw it live: the read after the post says so.
    settleShared({ sessionID: "ses-posted", card: frozen, read: before + 1 })
    expect(sharedStanding({ sessionID: "ses-posted", card: frozen }, () => NOW)).toEqual(frozen)
    markShared("ses-posted", CHAT, () => NOW)
    settleShared({ sessionID: "ses-posted", card: { state: "live" }, read: before })
    expect(postedChatID("ses-posted")).toBeUndefined()
  })

  test("is let go once this app withdraws it, and after a while at most", () => {
    markShared("ses-posted", CHAT, () => NOW)
    forgetShared("ses-posted")
    expect(sharedStanding({ sessionID: "ses-posted" }, () => NOW)).toBeUndefined()
    markShared("ses-posted", CHAT, () => NOW)
    expect(sharedStanding({ sessionID: "ses-posted" }, () => NOW + SHARE_REQUEST_KEPT_MS)).toBeUndefined()
    forgetShared("ses-posted")
  })
})

describe("a share's request id", () => {
  test("is a chat's own: the same session shared into another chat goes with another id", () => {
    const storage = memoryStorage()
    const first = shareRequests(at("server-a", CHAT, "ses_abc"), storage).take()
    expect(shareRequests(at("server-a", "school:course:chat-2", "ses_abc"), storage).take()).not.toBe(first)
  })

  test("is the same for every share of a session until it settles, in any window, and new after", () => {
    const storage = memoryStorage()
    const first = shareRequests(at("server-a", CHAT, "ses_abc"), storage).take()
    expect(shareRequests(at("server-a", CHAT, "ses_abc"), storage).take()).toBe(first)
    expect(shareRequests(at("server-a", CHAT, "ses_other"), storage).take()).not.toBe(first)
    expect(shareRequests(at("server-b", CHAT, "ses_abc"), storage).take()).not.toBe(first)
    shareRequests(at("server-a", CHAT, "ses_abc"), storage).settle()
    expect(shareRequests(at("server-a", CHAT, "ses_abc"), storage).take()).not.toBe(first)
  })

  test("is kept for a while only: a gateway answers a repeated id with its card even once withdrawn", () => {
    const storage = memoryStorage()
    const clock = { value: 1_000 }
    const requests = () => shareRequests(at("server-a", CHAT, "ses_abc"), storage, () => clock.value)
    const first = requests().take()
    clock.value += SHARE_REQUEST_KEPT_MS - 1
    expect(requests().take()).toBe(first)
    clock.value += 1
    const next = requests().take()
    expect(next).not.toBe(first)
    // The new id is kept from now.
    clock.value += SHARE_REQUEST_KEPT_MS - 1
    expect(requests().take()).toBe(next)
  })

  test("a kept value that can't be read is replaced", () => {
    const storage = memoryStorage()
    storage.setItem(`jollicode.groupShare.request:server-a:${CHAT}:ses_abc`, "not json")
    const id = shareRequests(at("server-a", CHAT, "ses_abc"), storage).take()
    expect(id).not.toBe("not json")
    expect(shareRequests(at("server-a", CHAT, "ses_abc"), storage).take()).toBe(id)
  })

  test("is a fresh one each time when storage refuses", () => {
    const refusing = {
      getItem: () => {
        throw new Error("denied")
      },
      setItem: () => {
        throw new Error("denied")
      },
      removeItem: () => {
        throw new Error("denied")
      },
    }
    const requests = shareRequests(at("server-a", CHAT, "ses_abc"), refusing)
    expect(requests.take()).not.toBe(requests.take())
    expect(() => requests.settle()).not.toThrow()
  })
})

describe("sharing a session into its group's task chat", () => {
  function share(input: {
    groupChatID?: string | null
    storage?: ReturnType<typeof memoryStorage>
    open?: () => Promise<Jolli.GroupChatAnswer | undefined>
    post?: (chatID: string, clientRequestId: string) => Promise<Jolli.GroupChatAnswer | undefined>
    generation?: () => number
  }) {
    const storage = input.storage ?? memoryStorage()
    const sent: { chatID: string; clientRequestId: string }[] = []
    const opened: number[] = []
    const outcome = shareSessionToGroup({
      groupChatID: input.groupChatID === undefined ? CHAT : input.groupChatID,
      requests: (chatID) => shareRequests(at("server-a", chatID, "ses_abc"), storage),
      generation: input.generation ?? (() => 0),
      open: async () => {
        opened.push(1)
        return input.open ? input.open() : { status: "ok", createdId: CHAT }
      },
      post: async (chatID, clientRequestId) => {
        sent.push({ chatID, clientRequestId })
        return input.post ? input.post(chatID, clientRequestId) : { status: "ok" }
      },
    })
    return { outcome, sent, opened }
  }

  test("posts into the task chat the task names, without opening it", async () => {
    const run = share({})
    expect(await run.outcome).toEqual({ kind: "shared", chatID: CHAT })
    expect(run.opened).toEqual([])
    expect(run.sent.map((item) => item.chatID)).toEqual([CHAT])
  })

  test("opens the task chat first when no member has, and posts nothing when it can't be opened", async () => {
    const opening = share({ groupChatID: null })
    expect(await opening.outcome).toEqual({ kind: "shared", chatID: CHAT })
    expect(opening.opened).toEqual([1])

    const refused: Jolli.GroupChatAnswer = { status: "refused", httpStatus: 403 }
    const failed = share({ groupChatID: null, open: async () => refused })
    expect(await failed.outcome).toEqual({ kind: "open-failed", answer: refused })
    expect(failed.sent).toEqual([])
  })

  test("a retry after no answer goes with the same request id; one after the card is posted with a new one", async () => {
    const storage = memoryStorage()
    const lost = share({ storage, post: async () => undefined })
    expect(await lost.outcome).toEqual({ kind: "post-failed", answer: undefined })
    const refused = share({ storage, post: async () => ({ status: "refused", httpStatus: 503 }) })
    expect((await refused.outcome).kind).toBe("post-failed")
    const retried = share({ storage })
    expect(await retried.outcome).toEqual({ kind: "shared", chatID: CHAT })
    const id = lost.sent[0].clientRequestId
    expect(refused.sent[0].clientRequestId).toBe(id)
    expect(retried.sent[0].clientRequestId).toBe(id)
    expect(storage.size()).toBe(0)

    const again = share({ storage })
    await again.outcome
    expect(again.sent[0].clientRequestId).not.toBe(id)
  })

  test("a lost sign-in at either step is told as signed out", async () => {
    expect(await share({ groupChatID: null, open: async () => ({ status: "signed-out" }) }).outcome).toEqual({
      kind: "signed-out",
    })
    expect(await share({ post: async () => ({ status: "signed-out" }) }).outcome).toEqual({ kind: "signed-out" })
  })

  test("an answer that arrives after the server's sign-in changed is dropped, at either step", async () => {
    const counter = { value: 0 }
    const generation = () => counter.value
    const opening = share({
      groupChatID: null,
      generation,
      open: async () => {
        counter.value++
        return { status: "ok", createdId: CHAT }
      },
    })
    expect(await opening.outcome).toEqual({ kind: "stale" })
    expect(opening.sent).toEqual([])

    const storage = memoryStorage()
    const posting = share({
      storage,
      generation,
      post: async () => {
        counter.value++
        return { status: "ok" }
      },
    })
    expect(await posting.outcome).toEqual({ kind: "stale" })
    // The card was posted all the same: its request id is let go.
    expect(storage.size()).toBe(0)
  })
})

describe("a card's post that did not go through", () => {
  test("is told in the app's words when it knows the refusal, else the server's, else as not shared", () => {
    expect(groupShareFailure({ status: "refused", httpStatus: 400, code: "session_not_shareable" })).toEqual({
      key: "groupChat.refusal.sessionNotShareable",
    })
    expect(groupShareFailure({ status: "refused", httpStatus: 400, code: "new_code", message: "Not now." })).toEqual({
      key: "session.groupShare.failed",
      message: "Not now.",
    })
    for (const answer of [undefined, { status: "unreachable" as const }])
      expect(groupShareFailure(answer)).toEqual({ key: "session.groupShare.failed" })
    // A gateway that predates cards drops the session and turns down the empty message.
    expect(groupShareFailure({ status: "refused", httpStatus: 400, message: "Message is required" })).toEqual({
      key: "session.groupShare.unsupported",
    })
  })
})
