/**
 * THE STUDENT'S TODO ASSIGNMENTS, AS THE SIDEBAR LISTS THEM, AND ONE ASSIGNMENT AS ITS DIALOG AND A
 * TASK SESSION'S HEADER READ IT.
 *
 * ⚠ THE SIDECAR DOES THE WORK. `/jolli/assignment` has already picked the assignments to do, across
 * every course, and ordered them; `/jolli/assignment/:courseId/:assignmentId` has already found which
 * of a task's sessions is on this machine. This only holds the answers and says when to ask again.
 *
 * ⚠ A MODULE STORE, LIKE THE CATALOGUE'S. The sidebar is mounted at the router root, above every
 * provider, and the course bar inside a session; both read the same answers.
 *
 * ⚠ ASKED AGAIN WHEN A HAND-IN LANDS. The hand-in tools run in the sidecar, so the only thing this
 * renderer sees is the tool part completing; that is when the list's counts and a session's "Handed
 * in" label change, so that is when both are read again — past the sidecar's minute-long cache,
 * which the tool itself has already brought up to date.
 */

import type { Jolli } from "@opencode-ai/schema/jolli"
import { participationSubmitted, participationWorkBlocked } from "@opencode-ai/core/jolli/assignment-actions"
import {
  HAND_IN_PERMISSIONS,
  handedInBy,
  taskLabel,
  toRead,
  turnInGroup,
  turnInHandIn,
  type TaskBinding,
} from "@opencode-ai/core/jolli/assignment"
import { createEffect, createMemo, createSignal, on, onCleanup } from "solid-js"
import { makeEventListener } from "@solid-primitives/event-listener"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/context/language"
import { useServerSDK, type ServerSDK } from "@/context/server-sdk"
import { assignmentsGeneration, refreshAssignments, takeFresh } from "./assignment-refresh"
import { createAssignmentWatches } from "./assignment-watch"

export { refreshAssignments }

const [todo, setTodo] = createStore<{
  status: "loading" | Jolli.CatalogStatus
  assignments: Jolli.AssignmentSummary[]
}>({ status: "loading", assignments: [] })

/** List requests across every caller: the newest asked, the newest shown, and the fresh ones still out. */
let listAsked = 0
let listShown = 0
let freshOut = 0

/**
 * THE TODO LIST, KEPT CURRENT FOR WHOEVER CALLS THIS.
 *
 * ⚠ AN ANSWER THAT FAILED KEEPS THE LIST IT HAD. A dropped connection is not "nothing to do", and
 * clearing the section under the student would say it is.
 *
 * ⚠ AN ANSWER OLDER THAN THE ONE SHOWN IS DROPPED. A cached read and the fresh one a hand-in asks for can
 * cross on the way back, and the older list landing last would put back the counts the hand-in changed.
 * One older than a request still out is kept, though: that request may never answer.
 *
 * ⚠ A REQUEST MADE WHILE A FRESH ONE IS OUT IS FRESH TOO. The sidecar keeps the list only once a fresh
 * read has finished, so a cached read made meanwhile may answer from before it; asked past the cache,
 * the later request is at least as new as the earlier, which is what ordering by request relies on.
 */
export function useTodoAssignments() {
  const serverSDK = useServerSDK()
  createEffect(() => {
    const server = serverSDK()
    assignmentsGeneration()
    const fresh = takeFresh() || freshOut > 0
    const request = ++listAsked
    if (fresh) freshOut++
    void server.client.jolli
      .assignments(fresh ? { fresh: "true" } : undefined)
      .then((response) => {
        const data = response.data
        if (!data || request < listShown) return
        if (data.status === "unreachable" && todo.status === "ok") return
        listShown = request
        setTodo({ status: data.status, assignments: [...data.assignments] })
      })
      .catch(() => undefined)
      .finally(() => {
        if (fresh) freshOut--
      })
  })
  useHandInRefresh()
  return todo
}

/** "Task 2": a task's place among its assignment's, in the student's language. */
export function useTaskTitle() {
  const language = useLanguage()
  return (index: number) => language.t("dialog.assignment.task.title", { number: index + 1 })
}

/**
 * READ AGAIN WHEN A HAND-IN OR A TURN-IN COMPLETES, IN ANY SESSION THIS SERVER RUNS.
 *
 * ⚠ ONCE PER EVENT, HOWEVER MANY LISTEN — the same mark `useRefusalRefresh` leaves on an event.
 */
export function useHandInRefresh() {
  const serverSDK = useServerSDK()
  const stop = serverSDK().event.listen((e) => {
    const event = e.details
    if (event.type !== "message.part.updated") return
    const part = event.properties.part
    if (part.type !== "tool" || !HAND_IN_PERMISSIONS.has(part.tool) || part.state.status !== "completed") return
    if (answered.has(event)) return
    answered.add(event)
    refreshAssignments()
  })
  onCleanup(stop)
}

/** Events {@link useHandInRefresh} has already acted on. */
const answered = new WeakSet<object>()
const assignmentWatches = createAssignmentWatches()

/** One assignment as the sidecar answered it, or why it could not; `loading` until it has. */
export type AssignmentRead = { status: "loading" } | ReturnType<typeof toRead>

/** Read one assignment through the sidecar; `fresh` reaches past its minute-long cache. */
export async function readAssignment(
  client: ServerSDK["client"],
  courseId: string,
  assignmentId: string,
  fresh: boolean,
): Promise<ReturnType<typeof toRead>> {
  const response = await client.jolli
    .assignment({ courseId, assignmentId, ...(fresh ? { fresh: "true" as const } : {}) })
    .catch(() => undefined)
  return toRead(response?.data)
}

/**
 * Turn an assignment in through the sidecar, as the student was shown it: the tasks it submits with it go in with the
 * chats listed there. The answer is the assignment as it then stands.
 */
export async function turnIn(client: ServerSDK["client"], shown: Jolli.Assignment): Promise<AssignmentRead> {
  const response = await client.jolli
    .turnIn({
      courseId: shown.courseId,
      assignmentId: shown.id,
      handIn: turnInHandIn(shown),
      expectedGroup: turnInGroup(shown),
    })
    .catch(() => undefined)
  const read = toRead(response?.data)
  if (read.status === "ok") refreshAssignments()
  return read
}

/**
 * WHAT A TASK SESSION'S HEADER SAYS: WHICH TASK, AND WHETHER THIS IS THE SESSION HANDED IN FOR IT.
 *
 * ⚠ "HANDED IN" ONLY FOR THE SESSION THAT WAS. A task may have a session on another computer, or one
 * started again here; the label belongs to the one the teacher reads, which the gateway names.
 *
 * ⚠ READ ON EVERY HAND-IN, AND WHENEVER THE HEADER IS DRAWN AFRESH. A teacher who reopens the task
 * takes the label away within the sidecar's minute-long cache of the assignment.
 */
export function useTaskHeader(input: {
  courseId: () => string | undefined
  task: () => TaskBinding | undefined
  sessionID: () => string | undefined
}) {
  const serverSDK = useServerSDK()
  const taskTitle = useTaskTitle()
  useHandInRefresh()
  // The task binding is rebuilt whenever the session list changes; a new object for the same task must
  // not release the watch, which would drop its answer and read the assignment again.
  const target = createMemo(
    () => {
      const courseId = input.courseId()
      const task = input.task()
      const sessionID = input.sessionID()
      if (!courseId || !task || !sessionID) return undefined
      return { client: serverSDK().client, courseId, assignmentId: task.assignmentId, sessionID }
    },
    undefined,
    {
      equals: (a, b) =>
        a?.client === b?.client &&
        a?.courseId === b?.courseId &&
        a?.assignmentId === b?.assignmentId &&
        a?.sessionID === b?.sessionID,
    },
  )
  const watched = createMemo(() => {
    const key = target()
    if (!key) return undefined
    return assignmentWatches.acquire({
      ...key,
      generation: assignmentsGeneration,
      load: (fresh) => readAssignment(key.client, key.courseId, key.assignmentId, fresh),
      listen: (listener) => serverSDK().event.listen((e) => listener(e.details)),
    })
  })
  // The clock the due date is read against, so what closes then (sharing into the task chat) goes from a page left open
  // across it. It moves at the task's due date where the assignment stops there, at every read of the assignment (a due date
  // moved into the past), and when the window comes back (a timer is late after the machine sleeps).
  const [now, setNow] = createSignal(Date.now())
  createEffect(
    on(
      () => watched()?.(),
      () => setNow(Date.now()),
      { defer: true },
    ),
  )
  makeEventListener(window, "focus", () => setNow(Date.now()))
  makeEventListener(document, "visibilitychange", () => setNow(Date.now()))
  createEffect(() => {
    const answer = watched()?.()
    now()
    if (answer?.status !== "ok") return
    const task = answer.assignment.tasks.find((item) => item.partId === input.task()?.partId)
    const closesAt = task && taskClosesAt(answer.assignment, task)
    if (!closesAt) return
    const wait = Date.parse(closesAt) - Date.now()
    if (!(wait > 0)) return
    // A timer waits at most about 24.8 days; a later due date is waited for again from there.
    const timer = setTimeout(() => setNow(Date.now()), Math.min(wait + 1000, 2 ** 31 - 1))
    onCleanup(() => clearTimeout(timer))
  })
  return () => {
    const answer = watched()?.()
    const task = input.task()
    if (!task || answer?.status !== "ok") return undefined
    const index = answer.assignment.tasks.findIndex((item) => item.partId === task.partId)
    if (index < 0) return undefined
    const sessionID = input.sessionID()
    return {
      label: taskLabel(answer.assignment.title, taskTitle(index)),
      dueAt: answer.assignment.tasks[index].dueAt,
      handedIn: !!sessionID && handedInBy(answer.assignment, task, sessionID),
      submitted: participationSubmitted(answer.assignment.tasks[index]),
      workBlocked: participationWorkBlocked(answer.assignment, answer.assignment.tasks[index]),
      share: groupShareTarget(answer.assignment, answer.assignment.tasks[index], now(), sessionID),
      /** The fresh read this came from, by its number (`freshReadsStarted`); none from a cached one. */
      read: watched()?.read(),
    }
  }
}

/** Where a member's session at a group's Jolli Code task is shared to: the group's task chat at the task. */
export type GroupShareTarget = {
  assignmentId: string
  partId: string
  /** The task chat when a member has opened it; null until then, when sharing opens it first. */
  groupChatID: string | null
  groupName: string
  members: readonly string[]
  /** When the task chat stops taking messages, as the task stops taking work ({@link taskClosesAt}); null for never. */
  closesAt: string | null
  /**
   * Where the session stands in the chat already: live while a card lets the group read it as it goes on, frozen while
   * its cards only show it as it stood (a hand-in froze them, and a reopen did not undo that). Absent when no card
   * shares it, and from a gateway that predates hand-in snapshots.
   */
  card?: { state: "live" } | { state: "frozen"; frozenAt?: string }
}

/**
 * The task chat a session at `task` may be shared into, or undefined where there is none to share to: not group work,
 * not a Jolli Code task with a task chat (a gateway that predates task chats names none), a participation task, a
 * task the group has handed in or turned in, or a task past a due date the assignment stops at, whose chat takes no
 * more messages. The gateway decides the rest — that the session is the sender's own, at their current group — and
 * refuses anything else.
 *
 * @param now - epoch milliseconds the due date is compared with.
 * @param sessionID - the session on screen, whose own cards say where it stands in the chat.
 */
export function groupShareTarget(
  assignment: Jolli.Assignment,
  task: Jolli.AssignmentTask,
  now: number,
  sessionID?: string,
) {
  if (!assignment.group || task.place !== "jolli_code" || task.groupChatID === undefined) return undefined
  if (task.completionKind === "participation" || task.handedInAt !== null || assignment.turnedIn) return undefined
  const closesAt = taskClosesAt(assignment, task)
  if (closesAt !== null && Date.parse(closesAt) <= now) return undefined
  return {
    assignmentId: assignment.id,
    partId: task.partId,
    groupChatID: task.groupChatID,
    groupName: assignment.group.name,
    members: assignment.group.members,
    closesAt,
    ...cardOf(task, sessionID),
  } satisfies GroupShareTarget
}

/**
 * When a task stops taking work, where the assignment stops at its due date: the student's due date on the task or on
 * the assignment, whichever is first, as `projectAssignment` blocks its work. Null for never.
 */
function taskClosesAt(assignment: Jolli.Assignment, task: Jolli.AssignmentTask) {
  if (!assignment.stopAtDue) return null
  return (
    [assignment.dueAt, task.dueAt]
      .filter((date) => date != null)
      .toSorted((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null
  )
}

/** The session's standing in its task chat: live once any card of it is, else the latest freeze of its cards. */
function cardOf(task: Jolli.AssignmentTask, sessionID: string | undefined): Pick<GroupShareTarget, "card"> {
  const cards = (task.sharedCards ?? []).filter((card) => card.sessionID === sessionID)
  if (cards.length === 0) return {}
  if (cards.some((card) => card.state === "live")) return { card: { state: "live" } }
  const latest = cards.reduce((newest, card) => ((card.frozenAt ?? "") > (newest.frozenAt ?? "") ? card : newest))
  return { card: latest.frozenAt === undefined ? { state: "frozen" } : { state: "frozen", frozenAt: latest.frozenAt } }
}
