/**
 * ONE ASSIGNMENT, AS A STUDENT WORKS IT FROM JOLLI CODE: ITS TASKS, AND WHAT EACH ONE LETS THEM DO.
 *
 * ⚠ EVERY TASK IS LISTED, NOT ONLY THE ONES WORKED HERE. A task worked on the web says so and offers
 * nothing; leaving it out would make the assignment look smaller than it is, and the turn-in below
 * waits on it all the same.
 *
 * ⚠ A JOLLI CODE TASK IS CONTINUED BEFORE IT IS STARTED AGAIN. A task takes one session handed in, so
 * when one of its sessions is on this machine the dialog opens that one, in its own folder; Start is
 * offered only when none is here — on a new computer, or after the student deleted it.
 *
 * ⚠ TURNING IN IS CONFIRMED HERE, NOT THROUGH THE PERMISSION DOCK. That dock is how a student approves
 * what an agent asks to do; here the student pressed the button themselves, so the confirmation lists
 * what is turned in and the click is the approval.
 *
 * ⚠ READ FRESH WHEN IT OPENS. The student opens this to act, and the sidecar's minute-old copy may not
 * know a task was handed in on the web a moment ago.
 */

import { createMemo, createResource, For, Match, Show, Switch } from "solid-js"
import { createStore } from "solid-js/store"
import type { Jolli } from "@opencode-ai/schema/jolli"
import type { Session } from "@opencode-ai/sdk/v2/client"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { ButtonV2 } from "@opencode-ai/ui/v2/button-v2"
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from "@opencode-ai/ui/v2/dialog-v2"
import { useHomeData } from "@/context/home-data"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { useServerSDK } from "@/context/server-sdk"
import {
  isOptional,
  firstHandInAction,
  taskActionsOf,
  taskStandingOf,
} from "@opencode-ai/core/jolli/assignment-actions"
import { taskDraftOf } from "@opencode-ai/core/jolli/assignment"
import { AssignmentIntent } from "@/jolli/assignment-intent"
import { readAssignment, turnIn, useTaskTitle, type AssignmentRead } from "@/jolli/assignments"
import { courseIntentRouteKey } from "@/jolli/course-intent"
import { groupLine, standingKey } from "./dialog-assignment-lines"
import { openAssignmentGroupChat } from "./dialog-assignment-chat"
import { assignmentsGeneration } from "@/jolli/assignment-refresh"
import { useGroupChatAccount } from "@/jolli/group-chat"
import { ServerConnection, useServer } from "@/context/server"
import { showToast } from "@/utils/toast"
import { useNavigate } from "@solidjs/router"
import type { HomeLocalSessionRecord } from "@/pages/home/home-sessions-controller"

export function DialogAssignment(props: {
  courseId: string
  assignmentId: string
  title: string
  lifetime: AbortSignal
}) {
  const language = useLanguage()
  const dialog = useDialog()
  const layout = useLayout()
  const serverSDK = useServerSDK()
  const server = useServer()
  const navigate = useNavigate()
  const account = useGroupChatAccount()
  const { sessions } = useHomeData()
  const [state, setState] = createStore<{
    attempt: number
    answer?: AssignmentRead
    confirming: boolean
    turning: boolean
    turnInRefusal?: string
    openingChat?: string
  }>({ attempt: 0, confirming: false, turning: false })
  /** Reads begun so far, and how many had begun when the standing turn-in was sent. */
  let reads = 0
  let answeredAfter = 0
  const [read] = createResource(
    () => ({ attempt: state.attempt, generation: assignmentsGeneration() }),
    // Annotated because `info.value` would otherwise make the resource's type refer to itself.
    async (_, info): Promise<Awaited<ReturnType<typeof readAssignment>>> => {
      const begun = ++reads
      const result = await readAssignment(serverSDK().client, props.courseId, props.assignmentId, true)
      // A failed refresh keeps what is on screen; only a read begun after the turn-in supersedes its answer.
      if (result.status !== "ok") return info.value?.status === "ok" ? info.value : result
      if (begun > answeredAfter) setState("answer", undefined)
      return result
    },
  )
  /** The latest word on the assignment: a turn-in's answer once there is one, else the read's. */
  const current = () => state.answer ?? read.latest ?? { status: "loading" as const }
  const loaded = () => {
    const now = current()
    return now.status === "ok" ? now.assignment : undefined
  }
  const failure = () => {
    const now = current()
    if (now.status === "refused" && now.message) return now.message
    return now.status === "refused" || now.status === "unreachable"
      ? language.t("dialog.assignment.unreachable")
      : undefined
  }
  const when = (instant: string) =>
    new Date(instant).toLocaleString(language.intl(), {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    })

  const taskTitle = useTaskTitle()

  /** The optional tasks a turn-in now leaves out, each with its place among the tasks, for its title. */
  const optionalLeft = createMemo(() => {
    const found = loaded()
    if (!found) return []
    return found.tasks.flatMap((task, index) => (isOptional(task) && !task.handedInAt ? [{ task, index }] : []))
  })

  /** Where a task stands, in the student's language: "Optional · Not started". */
  const statusOf = (task: Jolli.AssignmentTask) => {
    const standing = taskStandingOf(task)
    const status = language.t(standingKey(standing.kind, task), {
      date: task.handedInAt ? when(task.handedInAt) : "",
      task: task.orderWait?.taskName ?? "",
      name: task.handedInByName ?? "",
    })
    return standing.optional ? language.t("dialog.assignment.task.optionalStatus", { status }) : status
  }

  /** The line under a task: where it stands, and when it is due for this student. */
  const lineOf = (task: Jolli.AssignmentTask) =>
    [statusOf(task), task.dueAt ? language.t("sidebar.assignment.due", { date: when(task.dueAt) }) : undefined]
      .filter(Boolean)
      .join(" · ")

  /** Begin a new session for the task: a draft bound to it, in the project the student works in. */
  const start = (assignment: Jolli.Assignment, task: Jolli.AssignmentTask, index: number) => {
    const draft = taskDraftOf(assignment, task, taskTitle(index))
    if (!draft) return
    AssignmentIntent.request(draft, courseIntentRouteKey(layout.route()))
    dialog.close()
    sessions.session.create()
  }

  /**
   * Open the task's session that is on this machine, where it lives.
   *
   * ⚠ THE RECENT LIST'S RECORD WHEN IT HOLDS ONE, A STAND-IN OTHERWISE. That list is capped; a session
   * opened weeks ago is past it, and opening needs only its id and folder.
   */
  const resume = (local: Jolli.AssignmentTaskSession) => {
    const record = sessions.data
      .searchRecords()
      .find((item): item is HomeLocalSessionRecord => item.kind !== "groupChat" && item.session.id === local.sessionID)
    dialog.close()
    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- `open` reads only the id, the folder and the project id.
    sessions.session.open(record?.session ?? ({ id: local.sessionID, directory: local.directory } as Session))
  }

  /**
   * Go to the group's task chat at a Jolli Code task. The first member to open it makes it, so until then the task
   * names no chat and the gateway is asked for one; asked again, it answers the chat that is there.
   */
  const openGroupChat = async (task: Jolli.AssignmentTask) => {
    if (state.openingChat !== undefined || props.lifetime.aborted) return
    const active = dialog.active
    const sdk = serverSDK()
    const selectedServer = server.key
    const key = ServerConnection.key(sdk.server)
    setState("openingChat", task.partId)
    await openAssignmentGroupChat({
      server: key,
      chatID: task.groupChatID,
      current: () => !props.lifetime.aborted && dialog.active === active && server.key === selectedServer,
      read: () =>
        sdk.client.jolli
          .groupTaskChatOpen({
            courseId: props.courseId,
            assignmentId: props.assignmentId,
            partId: task.partId,
          })
          .then((response) => response.data),
      signOut: account.signOut,
      notify(failure) {
        showToast({
          variant: "error",
          title: failure.message ?? language.t(failure.key, { title: language.t("dialog.assignment.task.groupChat") }),
        })
      },
      close: () => dialog.close(),
      navigate,
    }).finally(() => setState("openingChat", undefined))
  }

  const confirmTurnIn = async () => {
    setState("turning", true)
    setState("turnInRefusal", undefined)
    const issued = reads
    const result = await turnIn(serverSDK().client, props.courseId, props.assignmentId).finally(() =>
      setState("turning", false),
    )
    if (result.status === "ok") {
      answeredAfter = issued
      setState("answer", result)
      setState("confirming", false)
      return
    }
    setState(
      "turnInRefusal",
      result.status === "refused" && result.message ? result.message : language.t("dialog.assignment.unreachable"),
    )
  }

  return (
    <Dialog fit>
      <DialogHeader>
        <DialogTitle>{props.title}</DialogTitle>
      </DialogHeader>
      <DialogBody class="flex max-h-[min(560px,calc(100vh-160px))] w-[min(560px,calc(100vw-48px))] flex-col gap-4 overflow-y-auto px-4 pt-2 pb-2">
        <Switch>
          <Match when={current().status === "loading"}>
            <p data-component="dialog-assignment-loading" class="text-[13px] text-v2-text-text-muted">
              {language.t("dialog.assignment.loading")}
            </p>
          </Match>
          <Match when={failure()}>
            <div class="flex items-center gap-3">
              <p data-component="dialog-assignment-failed" class="min-w-0 flex-1 text-[13px] text-v2-text-text-muted">
                {failure()}
              </p>
              <ButtonV2 variant="neutral" size="normal" onClick={() => setState("attempt", (count) => count + 1)}>
                {language.t("dialog.assignment.retry")}
              </ButtonV2>
            </div>
          </Match>
          <Match when={loaded()}>
            {(assignment) => (
              <>
                <div class="flex flex-col gap-1 text-[13px] leading-5">
                  <span class="text-v2-text-text-muted">
                    {[
                      assignment().courseCode,
                      assignment().dueAt
                        ? language.t("sidebar.assignment.due", { date: when(assignment().dueAt!) })
                        : language.t("dialog.assignment.noDue"),
                      ...(assignment().stopAtDue && assignment().dueAt
                        ? [language.t("dialog.assignment.stopsAtDue")]
                        : []),
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                  <Show when={assignment().group}>
                    {(group) => (
                      <span data-component="dialog-assignment-group" class="text-v2-text-text-base">
                        {groupLine(group(), language.t)}
                      </span>
                    )}
                  </Show>
                  <Show when={assignment().description.trim()}>
                    <p class="whitespace-pre-line text-v2-text-text-base">{assignment().description}</p>
                  </Show>
                </div>
                <ul data-component="dialog-assignment-tasks" class="flex flex-col gap-2">
                  <For each={assignment().tasks}>
                    {(task, index) => {
                      const actions = createMemo(() => taskActionsOf(assignment(), task))
                      return (
                        <li
                          data-component="dialog-assignment-task"
                          data-part={task.partId}
                          data-waiting={taskStandingOf(task).kind === "waiting" ? "true" : undefined}
                          class="flex items-center gap-3 rounded-lg bg-v2-background-bg-base px-3 py-2.5 shadow-[var(--v2-elevation-raised)]"
                        >
                          <div class="flex min-w-0 flex-1 flex-col">
                            <span class="truncate text-[13px] text-v2-text-text-base">
                              {taskTitle(index())} · {task.name}
                            </span>
                            <span
                              class="text-[12px] break-words"
                              classList={{
                                "text-v2-text-text-base": taskStandingOf(task).kind === "waiting",
                                "text-v2-text-text-muted": taskStandingOf(task).kind !== "waiting",
                              }}
                            >
                              {lineOf(task)}
                            </span>
                          </div>
                          <Show when={taskStandingOf(task).kind === "waiting"}>
                            <svg
                              data-component="dialog-assignment-task-lock"
                              class="size-4 shrink-0 text-v2-text-text-muted"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              stroke-width="2"
                              stroke-linecap="round"
                              stroke-linejoin="round"
                              aria-hidden="true"
                            >
                              <rect width="18" height="11" x="3" y="11" rx="2" ry="2" />
                              <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                            </svg>
                          </Show>
                          <Show when={task.place === "jolli_code"}>
                            <Switch>
                              <Match when={task.local}>
                                {(local) => (
                                  <ButtonV2
                                    variant={actions().canContinue ? "contrast" : "neutral"}
                                    size="normal"
                                    data-action="dialog-assignment-continue"
                                    onClick={() => resume(local())}
                                  >
                                    {actions().canContinue
                                      ? language.t("dialog.assignment.task.continue")
                                      : language.t("dialog.assignment.task.open")}
                                  </ButtonV2>
                                )}
                              </Match>
                              <Match when={actions().canStart}>
                                <ButtonV2
                                  variant="contrast"
                                  size="normal"
                                  data-action="dialog-assignment-start"
                                  disabled={!sessions.session.canCreate()}
                                  title={
                                    sessions.session.canCreate()
                                      ? undefined
                                      : language.t("dialog.assignment.task.noProject")
                                  }
                                  onClick={() => start(assignment(), task, index())}
                                >
                                  {language.t("dialog.assignment.task.start")}
                                </ButtonV2>
                              </Match>
                            </Switch>
                            <Show when={task.groupChatID !== undefined}>
                              <ButtonV2
                                variant="neutral"
                                size="normal"
                                data-action="dialog-assignment-group-chat"
                                disabled={state.openingChat !== undefined}
                                onClick={() => void openGroupChat(task)}
                              >
                                {language.t("dialog.assignment.task.groupChat")}
                              </ButtonV2>
                            </Show>
                            <Show when={actions().canRestart}>
                              <ButtonV2
                                variant="neutral"
                                size="normal"
                                data-action="dialog-assignment-restart"
                                disabled={!sessions.session.canCreate()}
                                title={
                                  sessions.session.canCreate()
                                    ? undefined
                                    : language.t("dialog.assignment.task.noProject")
                                }
                                onClick={() => start(assignment(), task, index())}
                              >
                                {language.t("dialog.assignment.task.restart")}
                              </ButtonV2>
                            </Show>
                          </Show>
                        </li>
                      )
                    }}
                  </For>
                </ul>
                <Show when={firstHandInAction(assignment())}>
                  {(action) => (
                    <p data-component="dialog-assignment-first-hand-in" class="text-[13px] text-v2-text-text-muted">
                      {action() === "participate"
                        ? language.t("dialog.assignment.turnIn.firstParticipation")
                        : language.t("dialog.assignment.turnIn.firstHandIn")}
                    </p>
                  )}
                </Show>
                <Show when={state.confirming}>
                  <div
                    data-component="dialog-assignment-turn-in-confirm"
                    class="flex flex-col gap-1 rounded-lg bg-v2-background-bg-base px-3 py-2.5 text-[13px] leading-5 shadow-[var(--v2-elevation-raised)]"
                  >
                    <span class="text-v2-text-text-base">
                      {assignment().authorName
                        ? language.t("dialog.assignment.turnIn.confirm.named", { name: assignment().authorName! })
                        : language.t("dialog.assignment.turnIn.confirm")}
                    </span>
                    <Show when={optionalLeft().length > 0}>
                      <div
                        data-component="dialog-assignment-turn-in-optional"
                        class="flex flex-col text-v2-text-text-muted"
                      >
                        <span>{language.t("dialog.assignment.turnIn.optionalLeft")}</span>
                        <For each={optionalLeft()}>
                          {(left) => (
                            <span>
                              {taskTitle(left.index)} · {left.task.name}
                            </span>
                          )}
                        </For>
                      </div>
                    </Show>
                    <Show when={state.turnInRefusal}>
                      {(message) => (
                        <span role="alert" class="text-v2-text-text-muted">
                          {message()}
                        </span>
                      )}
                    </Show>
                  </div>
                </Show>
              </>
            )}
          </Match>
        </Switch>
      </DialogBody>
      <DialogFooter>
        <Show
          when={loaded()}
          fallback={
            <ButtonV2 variant="neutral" size="normal" onClick={() => dialog.close()}>
              {language.t("common.close")}
            </ButtonV2>
          }
        >
          {(assignment) => (
            <Switch
              fallback={
                <ButtonV2 variant="neutral" size="normal" onClick={() => dialog.close()}>
                  {language.t("common.close")}
                </ButtonV2>
              }
            >
              <Match when={assignment().turnedIn}>
                <span class="text-[13px] text-v2-text-text-muted">{language.t("dialog.assignment.turnedIn")}</span>
                <ButtonV2 variant="neutral" size="normal" onClick={() => dialog.close()}>
                  {language.t("common.close")}
                </ButtonV2>
              </Match>
              <Match when={state.confirming}>
                <ButtonV2
                  variant="neutral"
                  size="normal"
                  disabled={state.turning}
                  onClick={() => setState("confirming", false)}
                >
                  {language.t("common.cancel")}
                </ButtonV2>
                <ButtonV2
                  variant="contrast"
                  size="normal"
                  data-action="dialog-assignment-turn-in-confirm"
                  disabled={state.turning}
                  onClick={() => void confirmTurnIn()}
                >
                  {language.t("dialog.assignment.turnIn")}
                </ButtonV2>
              </Match>
              <Match when={assignment().readyToTurnIn}>
                <ButtonV2 variant="neutral" size="normal" onClick={() => dialog.close()}>
                  {language.t("common.close")}
                </ButtonV2>
                <ButtonV2
                  variant="contrast"
                  size="normal"
                  data-action="dialog-assignment-turn-in"
                  onClick={() => setState("confirming", true)}
                >
                  {language.t("dialog.assignment.turnIn")}
                </ButtonV2>
              </Match>
            </Switch>
          )}
        </Show>
      </DialogFooter>
    </Dialog>
  )
}
