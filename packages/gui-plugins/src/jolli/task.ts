// The task a course session belongs to, and where it stands, as the TUI reads it
// (`tui/src/feature-plugins/jolli/task-header.tsx`, ported from v1 `useTaskHeader`).
import type { BuiltinInteractive } from "@opencode/plugin/gui/builtin"
import { Jolli } from "@opencode/schema/jolli"
import { Option, Schema } from "effect"
import { groupShareTarget, type GroupShareTarget } from "./share-to-group"

/** How often an idle task session asks again, so a teacher's change shows without a new message. */
export const TASK_POLL_MS = 30_000

/** A course-task method's input, as the RPC carries it. */
export type CourseTaskInput = Parameters<BuiltinInteractive["rpc"]["call"]>[0]["input"]

/** A course-task method's output, unread until its schema decodes it. */
export type CourseTaskOutput = Awaited<ReturnType<BuiltinInteractive["rpc"]["call"]>>["output"]

/** One course-task RPC call; resolves to the method's output. */
export type CourseTaskCall = (method: Jolli.CourseTaskMethod, input: CourseTaskInput) => Promise<CourseTaskOutput>

export type TaskHeading = {
  readonly title: string
  readonly standing?: typeof Jolli.CourseTaskStanding.Type
  /** The student's due date on the task. */
  readonly dueAt?: string | null
  readonly assignment?: typeof Jolli.CourseAssignmentChoice.Type
  readonly reason?: (typeof Jolli.CourseTaskListing.Type)["reason"]
  /**
   * `unavailable` is a task Core lists but does not offer for now (a closed assistant, an order wait), `read-only`
   * one that can no longer be worked on.
   */
  readonly access: "workable" | "unavailable" | "read-only"
  /**
   * The group's task chat the session may be shared into, while it may be (`groupShareTarget`). Only a workable task
   * offers one: a task closed or not offered for now can't be worked on, and a share there would end in the gateway's
   * refusal after the confirmation.
   */
  readonly share?: GroupShareTarget
}

const binding = Schema.decodeUnknownOption(
  Schema.NullOr(Schema.Struct({ assignmentId: Schema.String, partId: Schema.String })),
)

const tasks = Schema.decodeUnknownOption(
  Schema.Struct({
    assignment: Schema.optionalKey(Jolli.CourseAssignmentChoice),
    tasks: Schema.Array(Jolli.CourseTaskChoice),
    unavailable: Schema.optionalKey(Schema.Array(Jolli.CourseTaskListing)),
    group: Schema.optionalKey(Jolli.CourseAssignmentGroup),
  }),
)

/**
 * Reads the task a session belongs to and where it stands: null for a session that is not a task, undefined for a
 * task Core no longer lists. A reply it cannot read, such as Core's `{ error }` for a gateway that failed, rejects.
 */
export async function readTaskHeading(input: {
  readonly call: CourseTaskCall
  readonly sessionID: string
  readonly courseId: string
}): Promise<TaskHeading | null | undefined> {
  const task = Option.getOrThrowWith(
    binding(await input.call("get", { sessionID: input.sessionID })),
    () => new Error("Unreadable course task binding"),
  )

  if (!task) return null

  const found = Option.getOrThrowWith(
    tasks(await input.call("tasks", { courseId: input.courseId, assignmentId: task.assignmentId })),
    () => new Error("Unreadable course task list"),
  )

  const choice = found.tasks.find((item) => item.partId === task.partId)

  if (choice) {
    const share = groupShareTarget({
      assignmentId: task.assignmentId,
      task: choice,
      assignment: found.assignment,
      group: found.group,
      sessionID: input.sessionID,
    })

    return {
      title: choice.title,
      standing: choice.standing,
      dueAt: choice.dueAt,
      access: "workable",
      ...(share && { share }),
    }
  }

  const listing = found.unavailable?.find((item) => item.partId === task.partId)

  return (
    listing && {
      title: listing.title,
      standing: listing.standing,
      dueAt: listing.dueAt,
      access: listing.readOnly ? "read-only" : "unavailable",
      ...(found.assignment && { assignment: found.assignment }),
      ...(listing.reason && { reason: listing.reason }),
    }
  )
}
