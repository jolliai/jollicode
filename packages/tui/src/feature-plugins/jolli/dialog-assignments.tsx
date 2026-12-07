import type { LocationRef } from "@opencode/client"
import { Jolli } from "@opencode/schema/jolli"
import { Session } from "@opencode/schema/session"
import { retry } from "@opencode/util/retry"
import { Schema } from "effect"
import { useTerminalDimensions } from "@opentui/solid"
import { createResource, createSignal, For, Match, onCleanup, Show, Switch } from "solid-js"
import type { InteractiveCourseTask } from "../../context/client"
import { useTheme } from "../../context/theme"
import { useDialog } from "../../ui/dialog"
import { DialogSelect } from "../../ui/dialog-select"
import { DialogConfirm } from "../../ui/dialog-confirm"
import { useToast } from "../../ui/toast"
import { assignmentDescription, standingLabel } from "./task-copy"

const error = Schema.Struct({ error: Schema.String })
const list = Schema.decodeUnknownSync(
  Schema.Union([Schema.Struct({ assignments: Schema.Array(Jolli.CourseAssignmentChoice) }), error]),
)
const choices = Schema.decodeUnknownSync(
  Schema.Union([
    Schema.Struct({
      tasks: Schema.Array(Jolli.CourseTaskChoice),
      unavailable: Schema.optionalKey(Schema.Array(Jolli.CourseTaskListing)),
      turnIn: Jolli.CourseTurnInStatus,
      group: Schema.optionalKey(Jolli.CourseAssignmentGroup),
    }),
    error,
  ]),
)
const started = Schema.decodeUnknownSync(Schema.Union([Schema.Struct({ sessionID: Session.ID }), error]))
const turnInAnswer = Schema.decodeUnknownSync(Jolli.CourseTurnInAnswer)
type Assignment = typeof Jolli.CourseAssignmentChoice.Type
type Confirmation = Extract<typeof Jolli.CourseTurnInStatus.Type, { status: "ready" }>

function receiptLabel(turnedInAt: string) {
  return `Turned in ${new Date(turnedInAt).toLocaleString()}`
}

export function DialogCourseAssignments(props: {
  readonly request: InteractiveCourseTask
  readonly location: LocationRef
  readonly open: (sessionID: string) => void
}) {
  const dialog = useDialog()
  const theme = useTheme().surface("dialog")
  const dimensions = useTerminalDimensions()
  const toast = useToast()
  const [assignment, selectAssignment] = createSignal<Assignment>()
  const [starting, setStarting] = createSignal(false)
  const [startError, setStartError] = createSignal<string>()
  const [confirming, setConfirming] = createSignal<{ assignment: Assignment; preview: Confirmation }>()
  const [sending, setSending] = createSignal(false)
  const [turnInFeedback, setTurnInFeedback] = createSignal<string>()
  const [turnInReceipt, setTurnInReceipt] = createSignal<typeof Jolli.CourseTurnInReceipt.Type>()
  const retryIDs = new Map<string, Session.ID>()
  let active = true
  onCleanup(() => {
    active = false
  })
  const request: InteractiveCourseTask = (call) => props.request({ ...call, location: props.location })
  const [assignments, { refetch: refreshAssignments }] = createResource(() =>
    retry(() => request({ method: "list", input: {} }), {
      retryIf: (cause) => active && cause instanceof Error && cause.message === "RPC is unavailable: jolli.course-task",
    })
      .then((response) => list(response?.output))
      .catch(() => ({ error: "Course assignments are unavailable. Reopen this menu to retry." })),
  )
  const [tasks, { refetch: refreshTasks }] = createResource(assignment, (selection) =>
    request({
      method: "tasks",
      input: { courseId: selection.courseId, assignmentId: selection.id },
    })
      .then((response) => choices(response?.output))
      .catch(() => ({ error: "Course tasks are unavailable. Go back and try again." })),
  )
  const status = () => {
    const result = tasks.loading ? undefined : tasks()
    return turnInReceipt() ?? (result && "turnIn" in result ? result.turnIn : undefined)
  }
  const open = (sessionID: string) => {
    if (!active) return
    props.open(sessionID)
    dialog.clear()
  }

  async function start(
    selection: Assignment,
    task: typeof Jolli.CourseTaskChoice.Type,
    groupID?: number,
    restart = false,
  ) {
    if (starting() || sending()) return
    if (task.sessionID && !restart) return open(task.sessionID)
    const retryKey = JSON.stringify([selection.id, task.partId, groupID, restart])
    const sessionID = retryIDs.get(retryKey) ?? Session.ID.create()
    retryIDs.set(retryKey, sessionID)
    setStarting(true)
    setStartError(undefined)
    const result = await request({
      method: "start",
      input: {
        sessionID,
        courseId: selection.courseId,
        assistantId: task.assistantId,
        assignmentId: selection.id,
        partId: task.partId,
        model: task.model,
        ...(groupID === undefined ? {} : { groupID }),
      },
    })
      .then((response) => started(response?.output))
      .catch(() => ({ error: "Could not open the task. Choose it again to retry." }))
    if (!active) return
    setStarting(false)
    if ("error" in result) {
      setStartError(result.error)
      toast.show({ variant: "error", message: result.error })
      return
    }
    open(result.sessionID)
  }

  async function answer(selection: Assignment, preview: Confirmation, decision: "confirm" | "reject") {
    if (!active || sending()) return
    setSending(true)
    setTurnInFeedback(undefined)
    const result = await request({
      method: "turnIn",
      input: {
        courseId: selection.courseId,
        assignmentId: selection.id,
        confirmationID: preview.confirmationID,
        decision,
      },
    })
      .then((response) => turnInAnswer(response?.output))
      .catch(() => ({
        status: "blocked" as const,
        message: "Could not verify the turn-in. Check the receipt before trying again.",
      }))
    if (!active) return
    setSending(false)
    if (result.status === "submitted") {
      setTurnInReceipt(result)
      void refreshAssignments()
      return
    }
    if (result.status === "blocked") setTurnInFeedback(result.message)
    void refreshTasks()
  }

  return (
    <Switch>
      <Match when={confirming()} keyed>
        {(selection) => (
          <DialogConfirm
            title="Turn in assignment"
            message={selection.preview.lines.join("\n")}
            initial="cancel"
            scroll
            label={{ cancel: "Cancel", confirm: "Turn in" }}
            onConfirm={() => {
              void answer(selection.assignment, selection.preview, "confirm")
            }}
            onCancel={() => {
              void answer(selection.assignment, selection.preview, "reject")
            }}
            onClose={() => setConfirming(undefined)}
          />
        )}
      </Match>
      <Match when={assignment()} keyed>
        {(selection) => {
          const result = () => (tasks.loading ? undefined : tasks())
          const group = () => {
            const value = result()
            return value && "tasks" in value ? value.group : undefined
          }
          const taskStatus = () => {
            if (tasks.loading) return "Loading tasks…"
            const value = result()
            return value && "error" in value ? value.error : "No available tasks"
          }
          // Tasks that cannot be started here are listed under the choices, with the reason.
          const listings = () => {
            const value = result()
            if (!value || !("tasks" in value) || status()?.status === "submitted") return []
            return (value.unavailable ?? []).map((listing) => `${listing.title} · ${standingLabel(listing.standing)}`)
          }
          const shownListings = () => {
            const rows = Math.max(2, Math.floor(dimensions().height / 4) - 2)
            return listings().length > rows ? listings().slice(0, rows - 1) : listings()
          }
          const footer = () => {
            if (starting()) return { text: "Opening task…", fg: theme.text.muted }
            if (sending()) return { text: "Checking turn-in…", fg: theme.text.muted }
            const feedback = turnInFeedback()
            if (feedback) return { text: feedback, fg: theme.text.feedback.warning.base }
            const error = startError()
            if (error) return { text: error, fg: theme.text.feedback.error.base }
            const current = status()
            if (current?.status === "blocked") return { text: current.message, fg: theme.text.feedback.warning.base }
          }
          return (
            <DialogSelect
              title={selection.title}
              onCancel={() => {
                if (starting() || sending()) return
                selectAssignment(undefined)
                setTurnInFeedback(undefined)
                setTurnInReceipt(undefined)
                setStartError(undefined)
              }}
              locked={starting() || sending()}
              renderFilter={status()?.status !== "submitted"}
              options={(() => {
                const turnIn = status()
                if (turnIn?.status === "submitted") return []
                const value = result()
                if (!value || !("tasks" in value)) return []
                return [
                  ...value.tasks.flatMap((task) => [
                    {
                      value: task.partId,
                      title: task.title,
                      description: [
                        task.standing ? standingLabel(task.standing) : undefined,
                        task.sessionID ? (task.restartable ? "Continue practicing" : "Continue") : "Start",
                      ]
                        .filter(Boolean)
                        .join(" · "),
                      onSelect: () => {
                        void start(selection, task, value.group?.id)
                      },
                    },
                    ...(task.restartable
                      ? [
                          {
                            value: `${task.partId}:restart`,
                            title: `Restart ${task.title}`,
                            description: "Start a new practice session",
                            onSelect: () => {
                              void start(selection, task, value.group?.id, true)
                            },
                          },
                        ]
                      : []),
                  ]),

                  ...(turnIn?.status === "ready"
                    ? [
                        {
                          value: "turn-in",
                          title: "Turn in assignment",
                          onSelect: () => setConfirming({ assignment: selection, preview: turnIn }),
                        },
                      ]
                    : []),
                ]
              })()}
              emptyView={(() => {
                const current = status()
                if (current?.status !== "submitted") {
                  const value = result()
                  const failed = value !== undefined && "error" in value
                  return <text fg={failed ? theme.text.feedback.error.base : theme.text.muted}>{taskStatus()}</text>
                }
                return (
                  <box flexDirection="column">
                    <text fg={theme.text.base}>Turn-in receipt</text>
                    <Show when={current.groupName}>{(name) => <text fg={theme.text.muted}>Group: {name()}</text>}</Show>
                    <text fg={theme.text.muted}>{receiptLabel(current.turnedInAt)}</text>
                  </box>
                )
              })()}
              footer={
                <box flexDirection="column">
                  {/* One line a task, at most a quarter of the terminal (the list above takes at most half, and the
                      dialog starts a quarter down), so a long list never pushes the choices off screen. What does
                      not fit is counted rather than scrolled: the choices keep the keyboard. */}
                  <For each={shownListings()}>
                    {(line) => (
                      <text fg={theme.text.muted} wrapMode="none" truncate>
                        {line}
                      </text>
                    )}
                  </For>
                  <Show when={listings().length - shownListings().length}>
                    {(more) => (
                      <text fg={theme.text.muted} wrapMode="none" truncate>
                        … {more()} more — open the assignment on the web to see every task
                      </text>
                    )}
                  </Show>
                  <Show when={status()?.status !== "submitted" && group()}>
                    {(details) => (
                      <text fg={theme.text.muted} wrapMode="word">
                        {[...details().lines, ...details().submitted].join("\n")}
                      </text>
                    )}
                  </Show>
                  <Show when={footer()}>
                    {(message) => (
                      <text fg={message().fg} wrapMode="word">
                        {message().text}
                      </text>
                    )}
                  </Show>
                </box>
              }
            />
          )
        }}
      </Match>
      <Match when={!assignment()}>
        <DialogSelect
          title="Course assignments"
          options={(() => {
            const value = assignments()
            return value && "assignments" in value
              ? value.assignments.map((entry) => ({
                  value: `${entry.courseId}/${entry.id}`,
                  title: entry.title,
                  ...(entry.turnedInAt ? { category: "Turned in" } : {}),
                  description: assignmentDescription(entry),
                  onSelect: () => selectAssignment(entry),
                }))
              : []
          })()}
          emptyView={(() => {
            const value = assignments.loading ? undefined : assignments()
            const failed = value !== undefined && "error" in value
            return (
              <text fg={failed ? theme.text.feedback.error.base : theme.text.muted}>
                {assignments.loading ? "Loading assignments…" : failed ? value.error : "No open assignments"}
              </text>
            )
          })()}
        />
      </Match>
    </Switch>
  )
}
