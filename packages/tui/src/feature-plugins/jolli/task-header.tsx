// Where a course task session's task stands, above its composer: "Handed in · Task 1 · Proof" and, when the
// task can no longer be worked on, why the session is read-only. Ported from v1 `useTaskHeader`.
import type { LocationRef } from "@opencode/client"
import { Jolli } from "@opencode/schema/jolli"
import { Schema } from "effect"
import { createEffect, createResource, createSignal, on, onCleanup, Show, type ResourceFetcherInfo } from "solid-js"
import type { InteractiveCourseTask } from "../../context/client"
import { useTheme } from "../../context/theme"
import { standingLabel } from "./task-copy"

/** How often an idle task session asks again, so a teacher's change shows without a new message. */
export const TASK_POLL_MS = 30_000

const binding = Schema.decodeUnknownOption(
  Schema.NullOr(Schema.Struct({ assignmentId: Schema.String, partId: Schema.String })),
)
const tasks = Schema.decodeUnknownOption(
  Schema.Struct({
    tasks: Schema.Array(Jolli.CourseTaskChoice),
    unavailable: Schema.optionalKey(Schema.Array(Jolli.CourseTaskListing)),
  }),
)

export type TaskHeading = {
  readonly title: string
  readonly standing?: typeof Jolli.CourseTaskStanding.Type
  /**
   * `unavailable` is a task Core lists but does not offer for now (a closed assistant, an order wait), `read-only`
   * one that can no longer be worked on.
   */
  readonly access: "workable" | "unavailable" | "read-only"
}

/**
 * Reads the task a session belongs to and where it stands: null for a session that is not a task, undefined for a
 * task Core no longer lists. A reply it cannot read, such as Core's `{ error }` for a gateway that failed, rejects.
 */
export async function readTaskHeading(input: {
  readonly request: InteractiveCourseTask
  readonly sessionID: string
  readonly courseId: string
  readonly location: LocationRef
}): Promise<TaskHeading | null | undefined> {
  const call = (method: Jolli.CourseTaskMethod, value: Record<string, string>) =>
    input.request({ method, input: value, location: input.location }).then((response) => response?.output)
  const task = binding(await call("get", { sessionID: input.sessionID }))
  if (task._tag === "None") throw new Error("Unreadable course task binding")
  if (!task.value) return null
  const found = tasks(await call("tasks", { courseId: input.courseId, assignmentId: task.value.assignmentId }))
  if (found._tag === "None") throw new Error("Unreadable course task list")
  const choice = found.value.tasks.find((item) => item.partId === task.value?.partId)
  if (choice) return { title: choice.title, standing: choice.standing, access: "workable" }
  const listing = found.value.unavailable?.find((item) => item.partId === task.value?.partId)
  return (
    listing && {
      title: listing.title,
      standing: listing.standing,
      access: listing.readOnly ? "read-only" : "unavailable",
    }
  )
}

export function headingLabel(heading: TaskHeading) {
  return heading.standing ? `${standingLabel(heading.standing)} · ${heading.title}` : heading.title
}

export function TaskHeader(props: {
  readonly sessionID: string
  readonly courseId: string
  readonly request: InteractiveCourseTask
  readonly location: LocationRef
  /**
   * Whether the session is working, as the data layer tracks it from execution events (and again after a reconnect).
   * The task is read again when it goes idle, since a hand-in made during the run may have moved it, and the poll
   * waits while it works.
   */
  readonly busy: () => boolean
  readonly schedule?: (callback: () => void, delay: number) => () => void
}) {
  const theme = useTheme()
  const [generation, setGeneration] = createSignal(0)
  // A session that is not a task never becomes one, so it stops asking once it said so.
  let task = true
  const refresh = () => task && setGeneration((value) => value + 1)
  const [heading] = createResource(
    () => ({ sessionID: props.sessionID, courseId: props.courseId, generation: generation() }),
    (key, info: ResourceFetcherInfo<TaskHeading | undefined>) =>
      readTaskHeading({
        request: props.request,
        sessionID: key.sessionID,
        courseId: key.courseId,
        location: props.location,
      }).then(
        (value) => {
          task = value !== null
          return value ?? undefined
        },
        // A failed read keeps the heading it had, rather than blinking it out until the next one.
        () => info.value,
      ),
  )
  createEffect(on(props.busy, (busy, was) => was === true && !busy && refresh(), { defer: true }))
  const schedule =
    props.schedule ??
    ((callback: () => void, delay: number) => {
      const timer = setInterval(callback, delay)
      return () => clearInterval(timer)
    })
  onCleanup(schedule(() => !props.busy() && refresh(), TASK_POLL_MS))

  return (
    <Show when={heading.latest}>
      {(current) => (
        <box flexDirection="column" flexShrink={0} paddingLeft={1}>
          <text fg={theme.text.muted}>{headingLabel(current())}</text>
          <Show when={current().access !== "workable"}>
            <text fg={theme.text.muted} wrapMode="word">
              {current().access === "read-only"
                ? "This task is read-only — open /assignments to see where it stands."
                : "This task isn't open right now — open /assignments to see where it stands."}
            </text>
          </Show>
        </box>
      )}
    </Show>
  )
}
