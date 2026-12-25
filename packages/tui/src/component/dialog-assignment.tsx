/**
 * `/assignment`: THE ASSIGNMENTS TO DO, THEN ONE ASSIGNMENT'S TASKS — WHERE A TASK'S SESSION IS
 * STARTED, CONTINUED, AND THE ASSIGNMENT TURNED IN.
 *
 * ⚠ TWO LEVELS, LIKE THE DESKTOP'S SIDEBAR AND DIALOG. The list is the sidecar's — open, not turned in,
 * with a task worked in Jolli Code, due soonest first — and an assignment's tasks are all listed, the
 * web ones included, so it reads whole; a web task only says where it is done.
 *
 * ⚠ A TASK'S SESSION IS CONTINUED BEFORE IT IS STARTED AGAIN, AND ONLY HERE. A terminal works in the
 * folder it was launched in, so a session of the task that lives in another folder is pointed to rather
 * than opened, and nothing new is started beside it: a task takes one session handed in.
 *
 * ⚠ STARTING GOES HOME. The task's session is a new one; asked from inside another session, the draft is
 * staged on the home screen, whose composer then offers Start.
 */

import { Jolli } from "@opencode-ai/schema/jolli"
import {
  chatsWithTurnIn,
  isParticipation,
  firstHandInAction,
  frozenShares,
  holdsChats,
  openOptionalTasks,
  submitsWithTurnIn,
  taskActionsOf,
  taskMention,
  taskStandingOf,
  type TaskStandingKind,
} from "@opencode-ai/core/jolli/assignment-actions"
import { taskDraftOf, toRead, turnInHandIn } from "@opencode-ai/core/jolli/assignment"
import { parseGroupChatID } from "@opencode-ai/core/jolli/org-scoped-id"
import { isJolliOriginAllowed } from "@opencode-ai/core/jolli/origin"
import { Schema } from "effect"
import open from "open"
import { createMemo, createResource, createSignal, onCleanup } from "solid-js"
import { useAssignmentRead } from "../context/assignments"
import { useJolli } from "../context/jolli"
import { useRoute } from "../context/route"
import { useSDK } from "../context/sdk"
import { useSync } from "../context/sync"
import { Locale } from "../util/locale"
import { useTheme } from "../context/theme"
import { DialogConfirm } from "../ui/dialog-confirm"
import { DialogSelect } from "../ui/dialog-select"
import { useDialog } from "../ui/dialog"
import { useToast } from "../ui/toast"
import { taskOrderCopy } from "../util/task-order"

/** "Oct 24, 11:59 PM", in the terminal's own locale. */
function when(instant: string) {
  return new Date(instant).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  })
}

const STANDING = {
  submitted: "Submitted",
  "handed-in": "Handed in",
  "not-owed": "No longer needed",
  missed: "Closed · Not submitted",
  web: "Do this task on the web",
  waiting: "Waiting",
  "in-progress": "In progress",
  elsewhere: "Started on another computer",
  "not-started": "Not started",
} satisfies Record<TaskStandingKind, string>

/** Where a task stands, as its row says it: "Optional · Not started" for an optional task not begun. */
export function taskStatus(task: Jolli.AssignmentTask, at: (instant: string) => string, locale?: string) {
  const standing = taskStandingOf(task)
  if (standing.kind === "waiting" && task.orderWait) {
    const copy = taskOrderCopy(task.orderWait.taskName, locale)
    return standing.optional ? copy.optionalSubmitFirst : copy.submitFirst
  }
  // At group work, any member may hand a task in for the group: a classmate's says who, or that a classmate did.
  const label =
    (standing.kind === "handed-in" || standing.kind === "submitted") && task.handedInByClassmate
      ? `Handed in by ${task.handedInByName ?? "a group member"}`
      : STANDING[standing.kind]
  const when = task.handedInAt ? `${label} ${at(task.handedInAt)}` : label
  // At a task that takes several chats: how many are handed in, which says the task is still to be submitted.
  const chats = task.handedInChats?.length
  const words = chats ? `${when} · ${chats} ${chats === 1 ? "chat" : "chats"} handed in` : when
  return standing.optional ? `Optional · ${words}` : words
}

/** Beginning another session beside a task's own: a new practice session, or one more chat where it takes several. */
export function anotherSession(task: Pick<Jolli.AssignmentTask, "title" | "name" | "chatsHandedIn">) {
  if (task.chatsHandedIn === "several")
    return { title: `New chat · ${task.title} · ${task.name}`, description: "Start another chat for this task" }
  return { title: `Restart ${task.title} · ${task.name}`, description: "Start a new practice session" }
}

/** What the student does before the turn-in, where the list of tasks alone doesn't show it. */
const FIRST_HAND_IN = {
  reflect:
    "Some tasks have chats handed in but also ask for a reflection. Submit them before turning in this assignment: ask for it in one of their chats.",
  submit:
    "Some optional tasks have chats handed in but aren't submitted. Submit at least one before turning in this assignment: ask for it in one of its chats.",
  participate:
    "Send a message in at least one optional task before turning in this assignment. It counts as submitted automatically.",
  "hand-in": "Hand in at least one optional task before turning in this assignment.",
} as const satisfies Record<NonNullable<ReturnType<typeof firstHandInAction>>, string>

/** What the Turn in row says of the tasks: which are in, how many it submits itself, and the optional ones left out. */
export function turnInDescription(assignment: Pick<Jolli.Assignment, "tasks" | "tasksTotal">) {
  const submits = assignment.tasks.filter(submitsWithTurnIn).length
  const optional = openOptionalTasks(assignment)
  const skipped = optional.length
  const left = `${skipped} optional ${skipped === 1 ? "isn't" : "aren't"} ${optional.some(holdsChats) ? "submitted" : "handed in"}`
  if (submits > 0)
    return [
      `Also submits ${submits} ${submits === 1 ? "task" : "tasks"} with the chats handed in`,
      ...(skipped > 0 ? [left] : []),
    ].join(" · ")
  if (skipped === 0) return "Every task is handed in"
  // An assignment of optional tasks alone is ready once one of them is in, as the gateway has it.
  return `${assignment.tasksTotal === 0 ? "No task is required" : "Every required task is handed in"} · ${left}`
}

/**
 * The tasks a turn-in submits with it: how many chats go in with each, what of the student's stays out, and what else
 * goes in — at group work the group chat with what is shared there, a frozen session only up to its freeze, and
 * afterwards the chats' summaries.
 */
export function submitsLine(
  assignment: Pick<Jolli.Assignment, "tasks" | "group">,
  titleOf: (sessionID: string) => string | undefined = () => undefined,
) {
  const submits = assignment.tasks.filter(submitsWithTurnIn)
  if (submits.length === 0) return undefined
  const lines = submits.map((task) => {
    const { chats, newerMessages, notHandedIn } = chatsWithTurnIn(task)
    const out = [
      ...(newerMessages > 0 ? [`${newerMessages} newer ${newerMessages === 1 ? "message" : "messages"}`] : []),
      ...(notHandedIn > 0
        ? [
            `${notHandedIn} of your chats not handed in${named((task.chatsNotHandedIn ?? []).map((id) => quotedTitle(titleOf(id))))}`,
          ]
        : []),
    ]
    const going = (task.handedInChats ?? []).map((chat) =>
      chat.byName ? `${chat.byName}'s chat` : quotedTitle(chat.title),
    )
    return `${taskMention(task)} with ${chats} ${chats === 1 ? "chat" : "chats"}${named(going)}${out.length > 0 ? `, leaving out ${out.join(" and ")}` : ""}`
  })
  const frozen = submits.flatMap(frozenShares)
  const [are, them] = frozen.length === 1 ? ["is", "it"] : ["are", "them"]
  return [
    `This also submits ${lines.join("; ")}.`,
    ...(assignment.group ? ["What was written in the group chat, and the sessions shared there, go in too."] : []),
    ...(frozen.length > 0
      ? [
          `${frozen.length} of your sessions shared there ${are} frozen${named(frozen.map((chat) => quotedTitle(titleOf(chat.sessionID))))}: what you wrote in ${them} since is left out unless you share ${them} again or hand ${them} in.`,
        ]
      : []),
    ...(submits.some((task) => task.submitMakesSummary) ? ["An AI summary of each chat is made afterwards."] : []),
  ].join(" ")
}

function quotedTitle(title: string | null | undefined) {
  return title ? `“${Locale.truncate(title, 30)}”` : undefined
}

/** The first chats of a count, by name, and how many more: " (“Plan”, “Fix insert”, Ben's chat and 2 more)". */
function named(chats: readonly (string | undefined)[]) {
  const names = chats.filter((name) => name !== undefined).slice(0, 3)
  if (names.length === 0) return ""
  const more = chats.length - names.length
  return ` (${names.join(", ")}${more > 0 ? ` and ${more} more` : ""})`
}

/** The dialog's title: the assignment, and at group work the group it is the work of ("Lab 3 · Team 3: Ana, Ben"). */
export function titleOf(assignment: Jolli.Assignment | undefined) {
  if (!assignment) return "Assignment"
  if (!assignment.group) return assignment.title
  const members = assignment.group.members.join(", ")
  return `${assignment.title} · ${assignment.group.name}${members ? `: ${members}` : ""}`
}

/** How much of an assignment is handed in: "1/2 tasks handed in · 0/1 optional", or "1/2 optional tasks handed in". */
export function taskCount(assignment: Jolli.AssignmentSummary) {
  const optional = assignment.optionalTotal
    ? `${assignment.optionalHandedIn ?? 0}/${assignment.optionalTotal} optional`
    : undefined
  if (assignment.tasksTotal === 0 && optional) return `${optional} tasks handed in`
  return [`${assignment.tasksHandedIn}/${assignment.tasksTotal} tasks handed in`, optional].filter(Boolean).join(" · ")
}

export function DialogAssignments() {
  const sdk = useSDK()
  const dialog = useDialog()
  const { theme } = useTheme()
  const [list] = createResource(async () => {
    const response = await sdk.client.jolli.assignments({ fresh: "true" }).catch(() => undefined)
    return response?.data
  })
  const options = createMemo(() =>
    (list()?.assignments ?? []).map((assignment) => ({
      value: assignment,
      title: assignment.title,
      description: [
        assignment.courseCode,
        assignment.dueAt ? `due ${when(assignment.dueAt)}` : undefined,
        taskCount(assignment),
      ]
        .filter(Boolean)
        .join(" · "),
    })),
  )
  return (
    <DialogSelect
      title="Assignments"
      options={options()}
      emptyView={
        <box paddingLeft={4} paddingRight={4}>
          <text fg={theme.textMuted}>
            {list.loading
              ? "Loading your assignments…"
              : list()?.status === "ok"
                ? "Nothing to do in Jolli Code right now."
                : "Couldn't reach Jolli. Try /assignment again in a moment."}
          </text>
        </box>
      }
      onSelect={(option) => {
        dialog.replace(() => <DialogAssignmentTasks courseId={option.value.courseId} assignmentId={option.value.id} />)
      }}
    />
  )
}

type TaskChoice = { kind: "task" | "restart" | "group-chat"; task: Jolli.AssignmentTask } | { kind: "turn-in" }

export function DialogAssignmentTasks(props: { courseId: string; assignmentId: string }) {
  const sdk = useSDK()
  const sync = useSync()
  const jolli = useJolli()
  const route = useRoute()
  const dialog = useDialog()
  const toast = useToast()
  const { theme } = useTheme()
  const read = useAssignmentRead(props)
  const [openingChat, setOpeningChat] = createSignal(false)
  let mounted = true
  onCleanup(() => {
    mounted = false
  })
  const assignment = () => {
    const answer = read()
    return answer?.status === "ok" ? answer.assignment : undefined
  }
  const failure = () => {
    const answer = read()
    return answer?.status === "refused" && answer.message
      ? answer.message
      : "Couldn't reach Jolli. Try /assignment again in a moment."
  }
  /** The folder this terminal works in: where a task's session can be continued, and a new one starts. */
  const here = () => sync.path.directory || sdk.directory

  const firstHandIn = createMemo(() => {
    const found = assignment()
    const action = found && firstHandInAction(found)
    return action && FIRST_HAND_IN[action]
  })

  const options = createMemo(() => {
    const found = assignment()
    if (!found) return []
    const tasks = found.tasks.flatMap((task) => {
      const actions = taskActionsOf(found, task)
      return [
        {
          value: { kind: "task", task } as TaskChoice,
          title: `${task.title} · ${task.name}`,
          description: [
            taskStatus(task, when),
            task.dueAt ? `Due ${when(task.dueAt)}` : undefined,
            task.requiresExplicitSubmit === false && actions.canContinue ? "Continue practicing" : undefined,
          ]
            .filter(Boolean)
            .join(" · "),
          descriptionBelow: true,
          disabled:
            task.place === "web" || (!task.local && task.orderWait !== undefined) || (!task.owed && !task.handedInAt),
        },
        ...(actions.canRestart
          ? [
              {
                value: { kind: "restart", task } as TaskChoice,
                ...anotherSession(task),
                disabled: false,
              },
            ]
          : []),
        // At group work, the group's task chat: the terminal has no group chat of its own, so it opens on the web.
        ...(task.groupChatID !== undefined
          ? [
              {
                value: { kind: "group-chat", task } as TaskChoice,
                title: `Open group chat · ${task.name}`,
                description: "Talk it over with your group in the browser",
                disabled: openingChat(),
              },
            ]
          : []),
      ]
    })
    const turnIn = found.readyToTurnIn
      ? [
          {
            value: { kind: "turn-in" } as TaskChoice,
            title: "Turn in",
            description: turnInDescription(found),
          },
        ]
      : []
    return [...tasks, ...turnIn]
  })

  const choose = async (choice: TaskChoice) => {
    if (openingChat()) return
    const found = assignment()
    if (!found) return
    if (choice.kind === "turn-in") return turnIn(found)
    if (choice.kind === "group-chat") return openGroupChat(choice.task)
    const task = choice.task
    if (task.place === "web") return
    if (choice.kind !== "restart" && task.local) {
      if (task.local.directory !== here()) {
        toast.show({
          message: `This task's session is in ${task.local.directory}. Open jollicode there to continue it.`,
          variant: "warning",
          duration: 8000,
        })
        return
      }
      dialog.clear()
      route.navigate({ type: "session", sessionID: task.local.sessionID })
      return
    }
    const actions = taskActionsOf(found, task)
    if (task.orderWait) {
      toast.show({ message: taskOrderCopy(task.orderWait.taskName).refusal, variant: "info" })
      return
    }
    if (!actions.canStart && !actions.canRestart) {
      toast.show({
        // Only a hand-in or a turn-in is the teacher's to reopen; a closed window or paused agent is not, and
        // a participation receipt never blocks work on its own.
        message:
          (task.handedInAt && !isParticipation(task)) || found.turnedIn
            ? "This task is read-only. Ask your teacher to reopen it to work on it again."
            : "This task isn't open for work right now.",
        variant: "info",
      })
      return
    }
    const draft = taskDraftOf(found, task)
    if (!draft) return
    dialog.clear()
    if (route.data.type !== "home") route.navigate({ type: "home" })
    jolli.draft.setTask(draft)
  }

  /**
   * Opens the group's task chat on the web. The first member to open it makes it, so until then the task names no chat
   * and the gateway is asked for one. The sidecar provides its browser destination in either case.
   */
  const openGroupChat = async (task: Jolli.AssignmentTask) => {
    if (openingChat()) return
    setOpeningChat(true)
    const existing = Schema.is(Jolli.GroupChatID)(task.groupChatID) ? task.groupChatID : undefined
    const answer =
      task.groupChatUrl || existing
        ? undefined
        : (
            await sdk.client.jolli
              .groupTaskChatOpen({ courseId: props.courseId, assignmentId: props.assignmentId, partId: task.partId })
              .catch(() => undefined)
          )?.data
    if (!mounted) return

    const destination = task.groupChatUrl ?? (answer?.status === "ok" ? answer.createdUrl : undefined)
    const opened = existing ?? (answer?.status === "ok" ? answer.createdId : undefined)
    const chatID = Schema.is(Jolli.GroupChatID)(opened) ? opened : undefined
    // An older sidecar reached via attach may provide only the ID.
    const legacy =
      !destination && chatID ? (await sdk.client.jolli.groupChat({ chatID }).catch(() => undefined))?.data : undefined
    if (!mounted) return

    const url =
      destination ??
      (chatID && legacy?.chat?.webBaseUrl
        ? `${legacy.chat.webBaseUrl}/chat/${encodeURIComponent(parseGroupChatID(chatID).publicId)}`
        : undefined)
    if (!url || !isJolliOriginAllowed(url)) {
      setOpeningChat(false)
      const refusal = legacy ?? answer
      const message =
        refusal?.status === "signed-out"
          ? "Signed out. Press /login to sign in again."
          : refusal?.status === "refused" && refusal.code === "assistant_instructors_only"
            ? "The agent for this task is only available to instructors. Please contact your teacher."
            : refusal?.status === "revoked"
              ? refusal.message || "You no longer have access to this group chat."
              : refusal?.status === "refused" && refusal.httpStatus === 404 && !refusal.code
                ? "The group chat for this task isn't available."
                : refusal?.status === "refused" && refusal.message
                  ? refusal.message
                  : "Couldn't open the group chat. Try again."
      toast.show({ message, variant: "warning", duration: 8000 })
      return
    }
    await open(url).then(
      () => {
        if (mounted) dialog.clear()
      },
      () => {
        if (!mounted) return
        setOpeningChat(false)
        toast.show({ message: "Couldn't open the browser. Try again.", variant: "warning", duration: 8000 })
      },
    )
  }

  /**
   * ⚠ CONFIRMED HERE, NOT THROUGH A PERMISSION PROMPT. The student chose Turn in themselves; the
   * confirmation says what it means, and their answer is the approval.
   */
  const turnIn = async (found: Jolli.Assignment) => {
    const skipped = openOptionalTasks(found)
    const submits = submitsLine(found, (sessionID) => sync.session.get(sessionID)?.title)
    const ok = await DialogConfirm.show(
      dialog,
      `Turn in ${found.title}?`,
      [
        `${found.authorName ?? "Your teacher"} can review it once it's turned in. You can't hand in more unless they reopen it.`,
        ...(submits ? [submits] : []),
        ...(skipped.length > 0
          ? [
              `Optional, not ${skipped.some(holdsChats) ? "submitted" : "handed in"}: ${skipped.map(taskMention).join("; ")}. Turning in now leaves them out.`,
            ]
          : []),
      ].join(" "),
    )
    if (!ok) return
    const answer = toRead(
      (
        await sdk.client.jolli
          .turnIn({ courseId: props.courseId, assignmentId: props.assignmentId, handIn: turnInHandIn(found) })
          .catch(() => undefined)
      )?.data,
    )
    if (answer.status === "ok") {
      toast.show({ message: `Turned in ${found.title}.`, variant: "success" })
      return
    }
    toast.show({
      message: answer.status === "refused" && answer.message ? answer.message : "Couldn't reach Jolli. Try again.",
      variant: "warning",
      duration: 8000,
    })
  }

  return (
    <DialogSelect
      title={titleOf(assignment())}
      options={options()}
      showDisabled
      footer={firstHandIn() ? <text fg={theme.textMuted}>{firstHandIn()}</text> : undefined}
      emptyView={
        <box paddingLeft={4} paddingRight={4}>
          <text fg={theme.textMuted}>{read.loading ? "Loading the assignment…" : failure()}</text>
        </box>
      }
      onSelect={(option) => void choose(option.value)}
    />
  )
}
