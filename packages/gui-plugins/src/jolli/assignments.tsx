// The course assignments: choose an assignment, start or continue one of its tasks, and turn it in. Moved from the app's
// `workspaces/course-assignments.tsx`; the rows are worded as the TUI's (`dialog-assignments.tsx`).
import { usePlugin, type DialogHandle } from "@opencode/plugin/gui"
import { Jolli } from "@opencode/schema/jolli"
import { Session } from "@opencode/schema/session"
import { Button } from "@opencode/ui/button"
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { Icon } from "@opencode/ui/icon"
import { Loader } from "@opencode/ui/loader"
import { retry } from "@opencode/util/retry"
import { Option, Schema } from "effect"
import { createSignal, For, Match, onCleanup, onMount, Show, Switch } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import type definition from "./index"
import { assignmentDescription, sessionWords, taskAccessLabel, taskLine } from "./task-copy"
import { transitionAssignments, type AssignmentsState } from "./assignments-machine"
import type { CourseTaskInput, CourseTaskOutput } from "./task"
import type { AssignmentStarts } from "./assignment-starts"
import type { GroupChats } from "./group/chats"
import {
  TASK_CHAT_IDLE,
  taskChatFailure,
  transitionTaskChat,
  type TaskChatEvent,
  type TaskChatNotice,
} from "./group/task-chat"

type Assignment = typeof Jolli.CourseAssignmentChoice.Type

export type AssignmentTarget = Pick<Assignment, "courseId" | "id"> | Assignment

type Task = typeof Jolli.CourseTaskChoice.Type

const error = Schema.Struct({ error: Schema.String })

const list = Schema.decodeUnknownSync(
  Schema.Union([Schema.Struct({ assignments: Schema.Array(Jolli.CourseAssignmentChoice) }), error]),
)

const details = Schema.decodeUnknownSync(
  Schema.Union([
    Schema.Struct({
      assignment: Schema.optionalKey(Jolli.CourseAssignmentChoice),
      tasks: Schema.Array(Jolli.CourseTaskChoice),
      unavailable: Schema.optionalKey(Schema.Array(Jolli.CourseTaskListing)),
      group: Schema.optionalKey(Jolli.CourseAssignmentGroup),
      turnIn: Jolli.CourseTurnInStatus,
    }),
    error,
  ]),
)

const answer = Schema.decodeUnknownSync(Jolli.CourseTurnInAnswer)

const opened = Schema.decodeUnknownSync(Schema.Union([Schema.Struct({ sessionID: Session.ID }), error]))

const groupChatID = Schema.decodeUnknownOption(Jolli.GroupChatID)

/**
 * How long a turn-in may take. Core reads the assignment before and after it, and waits up to 30 seconds for the
 * turn-in itself: giving up sooner would report a failure for one that went in, and lose the receipt Core reads back.
 */
const TURN_IN_TIMEOUT_MS = 2 * 60_000

/** A task row that names a group's task chat: a chat id, or null until a member opens it. */
type ChatTask = { readonly partId: string; readonly groupChatID?: string | null }

export default function AssignmentsDialog(props: {
  readonly dialog: DialogHandle
  /** Calls the course-task RPC over the local interactive channel; resolves to the method's output. */
  readonly call: (
    method: Jolli.CourseTaskMethod,
    input: CourseTaskInput,
    signal: AbortSignal,
  ) => Promise<CourseTaskOutput>
  /** Opens a task's session. */
  readonly open: (sessionID: string) => void
  /** The assignment named by the sidebar or task header. Closed assignments may be absent from the list. */
  readonly initial?: AssignmentTarget
  /** An assignment was turned in or a task started, so lists of what is left may read differently. */
  readonly changed: () => void
  /** The plugin's starts, shared by every dialog at this account, server and location. */
  readonly starts: AssignmentStarts
  readonly startScope: string
  /** The group chats while group chat is on. A group's task rows then open the group's task chat. */
  readonly groups?: () => GroupChats | undefined
  /** Shows a group chat on its page. */
  readonly openGroup?: (id: string) => void
}) {
  const ctx = usePlugin<typeof definition>()
  const abort = new AbortController()
  const [state, setState] = createStore<{ value: AssignmentsState }>({ value: { type: "loading" } })
  const [taskChat, setTaskChat] = createSignal(TASK_CHAT_IDLE)
  onCleanup(() => abort.abort())

  function dispatchChat(event: TaskChatEvent) {
    if (abort.signal.aborted) return
    setTaskChat((state) => transitionTaskChat(state, event))
  }

  function dispatch(event: Parameters<typeof transitionAssignments>[1]) {
    if (abort.signal.aborted) return
    setState("value", reconcile(transitionAssignments(state.value, event)))
  }

  const call = (method: Jolli.CourseTaskMethod, input: CourseTaskInput) =>
    props.call(method, input, AbortSignal.any([abort.signal, AbortSignal.timeout(30_000)]))

  // Starting a task and turning one in run to their end even when the dialog closes first: Core makes the session or
  // records the turn-in either way. Closed dialogs refresh the lists, but never change the person's current page.
  const commit = (method: Jolli.CourseTaskMethod, input: CourseTaskInput) =>
    props.call(method, input, AbortSignal.timeout(method === "turnIn" ? TURN_IN_TIMEOUT_MS : 30_000))

  function failure(cause: unknown, committed = false) {
    if (ctx.signal.aborted) return
    const message = cause instanceof Error ? cause.message : ctx.t("assignments.failed")

    if (committed && abort.signal.aborted) return void ctx.toast.show({ variant: "error", title: message })
    dispatch({ type: "failed", message })
  }

  function loadList() {
    // Core's Jolli plugin may still be loading on a cold location.
    void retry(() => call("list", {}), {
      retryIf: (cause) =>
        !abort.signal.aborted && cause instanceof Error && cause.message === "RPC is unavailable: jolli.course-task",
    })
      .then((output) => {
        const items = list(output)

        if ("error" in items) throw new Error(items.error)
        dispatch({ type: "loaded", items: items.assignments })

        const target = props.initial

        if (!target) return

        const initial =
          items.assignments.find((item) => item.courseId === target.courseId && item.id === target.id) ??
          ("title" in target ? target : undefined)

        if (initial) select(initial)
      })
      .catch(failure)
  }

  onMount(loadList)

  function retryFailed() {
    const current = state.value

    if (current.type !== "error") return
    dispatch({ type: "retry" })

    if (current.item) return void load(current.item)
    loadList()
  }

  function select(item: Assignment) {
    if (state.value.type !== "list") return
    dispatch({ type: "selected", item })
    void load(item)
  }

  function load(item: Assignment) {
    return call("tasks", { courseId: item.courseId, assignmentId: item.id })
      .then((output) => {
        const view = details(output)

        if ("error" in view) throw new Error(view.error)
        view.tasks.forEach((task) => {
          if (!task.sessionID) return
          props.starts.observed(task.sessionID)
        })
        dispatch({ type: "details", view })
      })
      .catch(failure)
  }

  function open(sessionID: string) {
    props.dialog.close()
    props.open(sessionID)
  }

  function start(task: Task, restart = false) {
    const current = state.value

    if (current.type !== "details") return

    if (task.sessionID && !restart) return open(task.sessionID)

    const groupID = current.view.group?.id

    const request = props.starts.start(taskKey(current.item, task, groupID, restart), restart, (sessionID, signal) => {
      const input = {
        sessionID,
        courseId: current.item.courseId,
        assignmentId: current.item.id,
        assistantId: task.assistantId,
        partId: task.partId,
        model: task.model,
      }

      return props.call("start", groupID === undefined ? input : { ...input, groupID }, signal).then((output) => {
        const result = opened(output)

        if ("error" in result) throw new Error(result.error)

        return result.sessionID
      })
    })

    if (!request) return
    dispatch({ type: "starting" })

    return request
      .then((sessionID) => {
        if (ctx.signal.aborted) return
        // A task that started may change what is left to do; continuing one that has a session changes nothing.
        props.changed()

        if (abort.signal.aborted) return
        open(sessionID)
      })
      .catch((cause: unknown) => failure(cause, true))
  }

  /**
   * Goes to the group's task chat at a task. The first member to open it makes it, so until then the task names no
   * chat and the gateway is asked for one; asked again, it answers the chat that is there. A failure stays on the row.
   */
  function openChat(item: Assignment, task: ChatTask) {
    const chats = props.groups?.()

    if (!chats || taskChat().type === "opening") return
    const existing = Option.getOrUndefined(groupChatID(task.groupChatID))

    if (existing) return showChat(chats, existing)
    dispatchChat({ type: "open", partId: task.partId })

    return chats
      .openTask({ courseId: item.courseId, assignmentId: item.id, partId: task.partId }, abort.signal)
      .catch(() => undefined)
      .then((answer) => {
        if (abort.signal.aborted) return

        // A chat made for another account or server is not this student's to open.
        if (answer?.status === "ok" && answer.createdId && props.groups?.() === chats) {
          dispatchChat({ type: "opened", partId: task.partId })

          return showChat(chats, answer.createdId)
        }

        dispatchChat({ type: "failed", partId: task.partId, notice: taskChatFailure(answer) })
      })
  }

  function showChat(chats: GroupChats, id: string) {
    chats.update()
    props.dialog.close()
    props.openGroup?.(id)
  }

  const chatNotice = (task: ChatTask) => {
    const state = taskChat()

    return state.type === "failed" && state.partId === task.partId ? state.notice : undefined
  }

  const noticeText = (notice: TaskChatNotice) => ("key" in notice ? ctx.t(notice.key) : notice.message)

  function taskKey(item: Assignment, task: Task, groupID: number | undefined, restart = false) {
    return JSON.stringify([
      props.startScope,
      item.courseId,
      item.id,
      task.partId,
      task.assistantId,
      task.model,
      groupID,
      task.sessionID,
      restart && !!task.sessionID,
    ])
  }

  function decide(decision: "confirm" | "reject") {
    const current = state.value

    if (current.type !== "preview") return
    dispatch({ type: "answering" })

    return commit("turnIn", {
      courseId: current.item.courseId,
      assignmentId: current.item.id,
      confirmationID: current.preview.confirmationID,
      decision,
    })
      .then((output) => {
        const receipt = answer(output)

        if (receipt.status === "submitted") {
          dispatch({ type: "receipt", receipt })
          props.changed()

          return
        }

        dispatch(receipt.status === "blocked" ? { type: "refresh", message: receipt.message } : { type: "refresh" })

        return load(current.item)
      })
      .catch((cause: unknown) => failure(cause, true))
  }

  const choosing = () => {
    const value = state.value

    return value.type === "list" ? value : undefined
  }

  const selected = () => {
    const value = state.value

    return value.type === "details" ? value : undefined
  }

  const preview = () => {
    const value = state.value

    return value.type === "preview" ? value : undefined
  }

  const failed = () => {
    const value = state.value

    return value.type === "error" ? value : undefined
  }

  const action = (item: Assignment, task: Task, groupID: number | undefined) => {
    const started = props.starts.state(taskKey(item, task, groupID))

    if (started.type === "starting") return ctx.t("dialog.loading")

    if (!task.sessionID && started.type !== "started") return ctx.t("task.start")

    return sessionWords(ctx.t, task).resume
  }

  // A row the student picks: the whole width, its text set apart from the dialog's edges as the app's own lists are.
  const ROW =
    "flex min-h-11 w-full min-w-0 items-center gap-3 rounded-md px-3 py-2 text-start hover:bg-v2-overlay-simple-overlay-hover focus-visible:bg-v2-overlay-simple-overlay-hover focus-visible:outline-none"

  return (
    <Dialog size="tall" fit preventBackdropDismiss={!!preview()}>
      <DialogHeader closeLabel={ctx.t("dialog.close")}>
        <DialogTitleGroup title={preview() ? ctx.t("assignments.turnIn") : ctx.t("assignments.title")} />
      </DialogHeader>
      <DialogBody class="min-h-0 overflow-y-auto flex flex-col gap-4 px-4 pb-4 text-13 text-v2-text-text-base">
        <Switch
          fallback={
            <div class="flex justify-center py-6">
              <Loader role="status" aria-label={ctx.t("dialog.loading")} />
            </div>
          }
        >
          <Match when={choosing()} keyed>
            {(value) => (
              <div class="-mx-3 flex flex-col">
                <For
                  each={value.items}
                  fallback={<p class="px-3 py-2 text-v2-text-text-tertiary">{ctx.t("assignments.empty")}</p>}
                >
                  {(item) => (
                    <button type="button" class={ROW} onClick={() => select(item)}>
                      <span class="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span class="truncate font-medium">{item.title}</span>
                        <span class="truncate text-12 text-v2-text-text-tertiary">
                          {assignmentDescription(ctx.t, item)}
                        </span>
                      </span>
                      <Show when={item.turnedInAt}>
                        <span class="shrink-0 text-12 text-v2-text-text-tertiary">{ctx.t("assignments.receipt")}</span>
                      </Show>
                      <Icon name="chevron-right" size="small" class="shrink-0 text-v2-icon-icon-muted" />
                    </button>
                  )}
                </For>
              </div>
            )}
          </Match>
          <Match when={selected()} keyed>
            {(value) => (
              <>
                <div class="flex flex-col gap-1">
                  <h3 class="text-14 font-medium">{(value.view.assignment ?? value.item).title}</h3>
                  <p class="text-12 text-v2-text-text-tertiary">
                    {assignmentDescription(ctx.t, value.view.assignment ?? value.item)}
                  </p>
                  <For each={[...(value.view.group?.lines ?? []), ...(value.view.group?.submitted ?? [])]}>
                    {(line) => <p class="text-12 text-v2-text-text-secondary">{line}</p>}
                  </For>
                </div>
                <Show
                  when={value.view.turnIn.status !== "submitted" || value.view.unavailable?.some((task) => task.reason)}
                >
                  <div class="flex flex-col divide-y divide-v2-border-border-base rounded-lg border border-v2-border-border-base">
                    <For each={value.view.tasks}>
                      {(task) => (
                        <div class="flex min-h-12 items-center gap-3 px-3 py-2">
                          <span class="flex min-w-0 flex-1 flex-col gap-0.5">
                            <span class="truncate">{task.title}</span>
                            <Show when={taskLine(ctx.t, { standing: task.standing, dueAt: task.dueAt })}>
                              {(line) => <span class="break-words text-12 text-v2-text-text-tertiary">{line()}</span>}
                            </Show>
                            <Show when={chatNotice(task)}>
                              {(notice) => (
                                <span role="alert" class="break-words text-12 text-v2-text-text-secondary">
                                  {noticeText(notice())}
                                </span>
                              )}
                            </Show>
                          </span>
                          <Show when={props.groups?.() && task.groupChatID !== undefined}>
                            <Button
                              size="small"
                              variant="ghost"
                              disabled={taskChat().type === "opening"}
                              onClick={() => void openChat(value.item, task)}
                            >
                              {ctx.t("assignments.groupChat")}
                            </Button>
                          </Show>
                          <Show when={task.restartable}>
                            <Button
                              size="small"
                              variant="ghost"
                              disabled={
                                props.starts.state(taskKey(value.item, task, value.view.group?.id, true)).type ===
                                "starting"
                              }
                              onClick={() => void start(task, true)}
                            >
                              {sessionWords(ctx.t, task).again}
                            </Button>
                          </Show>
                          <Button
                            size="small"
                            variant={task.sessionID ? "neutral" : "contrast"}
                            disabled={
                              props.starts.state(taskKey(value.item, task, value.view.group?.id)).type === "starting"
                            }
                            onClick={() => void start(task)}
                          >
                            {action(value.item, task, value.view.group?.id)}
                          </Button>
                        </div>
                      )}
                    </For>
                    {/* Tasks that cannot be started here, with the reason. */}
                    <For
                      each={value.view.unavailable?.filter(
                        (task) => value.view.turnIn.status !== "submitted" || task.reason,
                      )}
                    >
                      {(listing) => (
                        <div class="flex min-h-12 items-center gap-3 px-3 py-2 text-v2-text-text-tertiary">
                          <span class="flex min-w-0 flex-1 flex-col justify-center gap-0.5">
                            <span class="truncate">{listing.title}</span>
                            <Show
                              when={
                                listing.reason ||
                                listing.standing.kind === "in-progress" ||
                                listing.standing.kind === "not-started" ||
                                listing.standing.kind === "elsewhere"
                              }
                            >
                              <span class="text-12">{taskAccessLabel(ctx.t, listing.readOnly, listing.reason)}</span>
                            </Show>
                            <span class="break-words text-12">
                              {taskLine(ctx.t, { standing: listing.standing, dueAt: listing.dueAt })}
                            </span>
                            <Show when={chatNotice(listing)}>
                              {(notice) => (
                                <span role="alert" class="break-words text-12 text-v2-text-text-secondary">
                                  {noticeText(notice())}
                                </span>
                              )}
                            </Show>
                          </span>
                          {/* A task done or read only is still the group's to talk over. */}
                          <Show when={props.groups?.() && listing.groupChatID !== undefined}>
                            <Button
                              size="small"
                              variant="ghost"
                              disabled={taskChat().type === "opening"}
                              onClick={() => void openChat(value.item, listing)}
                            >
                              {ctx.t("assignments.groupChat")}
                            </Button>
                          </Show>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>
                <Show when={value.message}>
                  {(message) => (
                    <p role="status" class="text-12 text-v2-text-text-secondary">
                      {message()}
                    </p>
                  )}
                </Show>
                <Switch>
                  <Match
                    when={
                      (value.view.turnIn.status === "blocked" || value.view.turnIn.status === "waiting") &&
                      value.view.turnIn.message
                    }
                  >
                    {(message) => (
                      <p class="rounded-md bg-v2-background-bg-layer-01 px-3 py-2 text-12 text-v2-text-text-secondary">
                        {message()}
                      </p>
                    )}
                  </Match>
                  <Match when={value.view.turnIn.status === "submitted" && value.view.turnIn}>
                    {(receipt) => (
                      <p role="status" class="flex items-center gap-2 text-v2-text-text-secondary">
                        <Icon name="circle-check" size="small" class="shrink-0" />
                        {ctx.t("assignments.receipt")} · {new Date(receipt().turnedInAt).toLocaleString()}
                        {receipt().groupName ? ` · ${receipt().groupName}` : ""}
                      </p>
                    )}
                  </Match>
                </Switch>
              </>
            )}
          </Match>
          <Match when={preview()} keyed>
            {(value) => (
              <div class="flex flex-col divide-y divide-v2-border-border-base rounded-lg border border-v2-border-border-base">
                <For each={value.preview.lines}>{(line) => <p class="break-words px-3 py-2">{line}</p>}</For>
              </div>
            )}
          </Match>
          <Match when={failed()}>
            {(value) => (
              <p role="alert" class="text-v2-text-text-secondary">
                {value().message}
              </p>
            )}
          </Match>
        </Switch>
      </DialogBody>
      <Show when={preview()}>
        <DialogFooter>
          {/* Turning in speaks for the student: only a real click answers, never a scripted one. */}
          <Button
            variant="neutral"
            autofocus
            onClick={(event: MouseEvent) => {
              if (event.isTrusted) void decide("reject")
            }}
          >
            {ctx.t("dialog.cancel")}
          </Button>
          <Button
            variant="submit"
            onClick={(event: MouseEvent) => {
              if (event.isTrusted) void decide("confirm")
            }}
          >
            {ctx.t("assignments.turnIn")}
          </Button>
        </DialogFooter>
      </Show>
      <Show when={failed()}>
        {(value) => (
          <DialogFooter>
            <Show when={value().items}>
              <Button variant="ghost" icon="arrow-left" class="me-auto" onClick={() => dispatch({ type: "back" })}>
                {ctx.t("assignments.title")}
              </Button>
            </Show>
            <Button variant="neutral" autofocus onClick={retryFailed}>
              {ctx.t("dialog.retry")}
            </Button>
          </DialogFooter>
        )}
      </Show>
      <Show when={selected()}>
        {(value) => (
          <DialogFooter>
            <Button variant="ghost" icon="arrow-left" class="me-auto" onClick={() => dispatch({ type: "back" })}>
              {ctx.t("assignments.title")}
            </Button>
            <Show when={value().view.turnIn.status === "ready"}>
              <Button variant="submit" onClick={() => dispatch({ type: "preview" })}>
                {ctx.t("assignments.turnIn")}
              </Button>
            </Show>
          </DialogFooter>
        )}
      </Show>
    </Dialog>
  )
}
