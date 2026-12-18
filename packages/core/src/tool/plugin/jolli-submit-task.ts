export * as JolliSubmitTask from "./jolli-submit-task.js"

import { ToolFailure } from "@opencode/ai/effect"
import {
  classmateHandIn,
  handInGroupLines,
  handInLines,
  isAgentPart,
  requiresExplicitSubmit,
  SUBMIT_TASK_PERMISSION,
} from "@opencode/jolli/assignment"
import type { GatewayRequest, HandInPreview, StudentAssignmentAgentPart } from "@opencode/jolli/gateway-wire"
import { readProjectReport } from "@opencode/jolli/project-report"
import { parseOrgScopedId } from "@opencode/jolli/org-scoped-id"
import { define } from "@opencode/plugin/effect/plugin"
import type { Session } from "@opencode/schema/session"
import { Hash } from "@opencode/util/hash"
import { DateTime, Effect, Schema, Scope } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { KeyedMutex } from "../../effect/keyed-mutex.js"
import { Permission } from "../../permission.js"
import { PermissionConstraints } from "../../permission/constraints.js"
import { fetchStudentAssignment, handIn, previewHandIn } from "../../plugin/jolli/api.js"
import { JolliAuth } from "../../plugin/jolli/auth.js"
import { JolliCourseRequest } from "../../plugin/jolli/course-request.js"
import { JolliCourseTaskBinding } from "../../plugin/jolli/course-task-binding.js"
import { SessionRequestContext } from "../../session/request-context.js"
import { HostGit } from "../../host-git.js"

const input = Schema.Struct({
  reflection: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4000))).annotate({
    description: "Reflection the student has chosen to include when required. The student will see it in the preview.",
  }),
})

const outputSchema = Schema.Struct({
  submittedAt: Schema.String,
  owedCount: Schema.Number,
})

function receipt(part: StudentAssignmentAgentPart | undefined, sessionID: Session.ID, owedCount: number) {
  const submission = part?.submission
  if (
    submission &&
    submission.completionKind !== "participation" &&
    part.attempts.some((attempt) => attempt.id === submission.attemptId && attempt.conversationId === sessionID)
  )
    return { submittedAt: submission.submittedAt, owedCount }
}

function showReceipt(output: typeof outputSchema.Type, alreadySubmitted: boolean) {
  const status = alreadySubmitted
    ? "This task was already handed in; the course's receipt is confirmed."
    : "The task is handed in; the course sent a receipt."
  return {
    output,
    content: `${status} Handed in at ${output.submittedAt}. Required tasks left: ${output.owedCount}.`,
  }
}

/**
 * A group's task already handed in from a classmate's own session. Not a failure to reach Jolli, and trying again would
 * be refused as handed in. Silent on what of this session went with it: shared into the group's task chat, it went in
 * at that hand-in's cut.
 */
function classmateMessage(name: string | undefined) {
  return `The task was already handed in for the group by ${name ?? "another member of the group"}, from their own session, so this session was not handed in as the group's work. Tell the student, and that their teacher can reopen the task if this session should be handed in instead. Don't call this tool again.`
}

function confirmationLines(preview: HandInPreview) {
  return [
    ...handInLines(preview),
    ...handInGroupLines(preview),
    ...(preview.includes.transcript ? ["The teacher will receive this chat through the previewed cutoff."] : []),
    ...(preview.summary?.kind === "ready" ? [`Summary: ${preview.summary.summary}`] : []),
    ...(preview.project?.commits.map((commit) => `${commit.shortSha}  ${commit.subject}`) ?? []),
  ]
}

export const Plugin = define<
  | JolliCourseTaskBinding.Service
  | JolliAuth.Service
  | Permission.Service
  | HostGit.Service
  | HttpClient.HttpClient
  | Scope.Scope
>({
  id: "jolli.tool.submit-task",
  effect: Effect.fn(function* (ctx) {
    const tasks = yield* JolliCourseTaskBinding.Service
    const auth = yield* JolliAuth.Service
    const permission = yield* Permission.Service
    const git = yield* HostGit.Service
    const http = yield* HttpClient.HttpClient
    const locks = yield* KeyedMutex.make<Session.ID>()
    const gateway = <A, E>(request: Effect.Effect<A, E, HttpClient.HttpClient>) =>
      request.pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      )

    yield* ctx.tool.transform((editor) => {
      editor.add({
        name: SUBMIT_TASK_PERMISSION,
        description:
          "Preview and submit the current course task when the student asks. The student must confirm the gateway preview.",
        input,
        output: outputSchema,
        execute: (values, call) =>
          locks.withLock(call.sessionID)(
            Effect.gen(function* () {
              const step = yield* SessionRequestContext.ToolOrigin
              const accepted = step && JolliCourseRequest.accepted(step)
              const task = yield* tasks(call.sessionID)
              if (
                !step ||
                step.kind !== "primary" ||
                step.session.id !== call.sessionID ||
                step.assistantMessageID !== call.messageID ||
                call.codemode ||
                !accepted ||
                !task
              )
                return yield* new ToolFailure({
                  message: "A task can only be handed in from its verified course task session.",
                })

              const valid = Effect.gen(function* () {
                yield* auth.assertCurrent(accepted)
                const latest = yield* tasks(call.sessionID)
                return (
                  latest !== undefined &&
                  latest.proof.owner === task.proof.owner &&
                  latest.proof.createdAt === task.proof.createdAt &&
                  latest.proof.courseId === task.proof.courseId &&
                  latest.proof.assistantId === task.proof.assistantId &&
                  latest.proof.task.assignmentId === task.proof.task.assignmentId &&
                  latest.proof.task.partId === task.proof.task.partId &&
                  latest.proof.groupID === task.proof.groupID
                )
              }).pipe(Effect.orElseSucceed(() => false))
              if (!(yield* valid))
                return yield* new ToolFailure({
                  message: "Your course account or session changed. Open the assignment again.",
                })
              const account = yield* auth
                .request(task.account.request.scope)
                .pipe(Effect.orElseSucceed(() => undefined))
              if (!account || !(yield* valid))
                return yield* new ToolFailure({ message: "Your course account isn't available right now." })
              const read = (request: GatewayRequest) =>
                gateway(fetchStudentAssignment(request, task.target.courseId, task.target.assignmentId)).pipe(
                  Effect.map((details) => {
                    if (
                      details.courseId !== task.target.courseId ||
                      details.id !== task.target.assignmentId ||
                      details.group?.id !== task.proof.groupID
                    )
                      return
                    const part = details.parts.find((part) => part.id === task.target.partId)
                    if (
                      !part ||
                      !isAgentPart(part) ||
                      part.assistantId !== parseOrgScopedId(task.proof.assistantId)?.id ||
                      !part.attempts.some((attempt) => attempt.conversationId === call.sessionID)
                    )
                      return
                    const existing = receipt(
                      part,
                      call.sessionID,
                      details.progress.partsTotal - details.progress.partsSubmitted,
                    )
                    // The viewer is not read here, so only the gateway's own mark names a classmate's hand-in.
                    const classmate =
                      existing || part.submission?.completionKind === "participation"
                        ? undefined
                        : classmateHandIn(details.group, part.submission, undefined)
                    return { details, part, existing, classmate }
                  }),
                  Effect.orElseSucceed(() => undefined),
                )
              const before = yield* read(account.request)
              if (!before || !(yield* valid))
                return yield* new ToolFailure({ message: "Couldn't verify this task and the session it belongs to." })
              if (before.existing) return showReceipt(before.existing, true)
              if (before.classmate) return yield* new ToolFailure({ message: classmateMessage(before.classmate.name) })
              if (
                before.details.status !== "published" ||
                before.details.progress.turnedInAt ||
                before.part.workedIn !== "jolli_code" ||
                before.part.submission ||
                before.part.orderWait ||
                !requiresExplicitSubmit(before.part)
              )
                return yield* new ToolFailure({
                  message: "This task can't be handed in from this session right now. Check the assignment's status.",
                })
              const project = yield* readProjectReport({
                git: {
                  run: (args, options) =>
                    git.run(args, { cwd: options.cwd }, { maxOutputBytes: 128 * 1024 }).pipe(
                      Effect.map((result) => ({
                        exitCode: result.stdoutTruncated ? 1 : result.exitCode,
                        text: () => result.stdout.toString("utf8"),
                      })),
                      Effect.orElseSucceed(() => ({ exitCode: 1, text: () => "" })),
                    ),
                },
                cwd: task.session.location.directory,
                startHead: task.proof.startHead,
                startedAt: DateTime.toEpochMillis(task.session.time.created),
              }).pipe(Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.succeed(undefined) }))
              const payload = {
                ...task.target,
                publicSessionId: call.sessionID,
                ...(values.reflection === undefined ? {} : { reflection: values.reflection }),
                ...(project === undefined ? {} : { project }),
              }
              if (!(yield* valid))
                return yield* new ToolFailure({
                  message: "Your course account or session changed. Preview the hand-in again.",
                })
              const preview = yield* gateway(previewHandIn(account.request, payload)).pipe(
                Effect.mapError(
                  (error) =>
                    new ToolFailure({
                      message: error.explanation ?? "The course service couldn't prepare the hand-in preview.",
                    }),
                ),
              )
              if (!preview.previewToken)
                return yield* new ToolFailure({
                  message: "This course can't lock what the preview covers here. Hand the task in on the web.",
                })
              if (preview.group?.id !== task.proof.groupID)
                return yield* new ToolFailure({
                  message: "Couldn't verify the preview's group. Open the assignment again.",
                })

              yield* permission
                .assert({
                  action: SUBMIT_TASK_PERMISSION,
                  resources: confirmationLines(preview),
                  ...Permission.invocation(call),
                })
                .pipe(
                  Effect.provideService(PermissionConstraints.Execution, {
                    type: "course-submit",
                    key: Hash.sha256(JSON.stringify([call.sessionID, task.proof, payload, preview])),
                    message: preview.group
                      ? "Check the preview yourself. Once submitted, this task counts for your group, and your teacher can see what the preview shows."
                      : "Check the preview yourself. Once submitted, your teacher can see what the preview shows.",
                    valid,
                  }),
                  Effect.mapError(
                    (error) =>
                      new ToolFailure({
                        message:
                          error instanceof Permission.CorrectedError || error instanceof Permission.BlockedError
                            ? error.message
                            : "The hand-in wasn't confirmed.",
                        error,
                      }),
                  ),
                )
              const commit = yield* auth.request(task.account.request.scope).pipe(Effect.orElseSucceed(() => undefined))
              if (!commit || !(yield* valid))
                return yield* new ToolFailure({
                  message: "Your course account or session changed. Preview the hand-in again.",
                })
              const result = yield* gateway(handIn(commit.request, payload, preview)).pipe(Effect.result)
              if (!(yield* valid))
                return yield* new ToolFailure({
                  message: "Your account or session changed. Check the hand-in on the course page.",
                })
              const confirmed =
                result._tag === "Success" && result.success.part.id === task.target.partId
                  ? receipt(result.success.part, call.sessionID, result.success.owedCount)
                  : undefined
              const after = confirmed ? undefined : yield* read(commit.request)
              const checked = confirmed ?? after?.existing
              if (checked && (yield* valid)) return showReceipt(checked, false)
              // A hand-in with no answer, or refused as already handed in, may have lost to a classmate's.
              if (after?.classmate && (yield* valid))
                return yield* new ToolFailure({ message: classmateMessage(after.classmate.name) })
              return yield* new ToolFailure({
                message:
                  result._tag === "Failure" && result.failure.code === "field_invalid"
                    ? "The preview expired. Preview again and confirm before handing in."
                    : result._tag === "Failure" && result.failure.code === "moved_group"
                      ? "Your group changed. Open the assignment again."
                      : "Couldn't confirm the hand-in. Check for a receipt on the course page.",
              })
            }),
          ),
      })
    })
  }),
})
