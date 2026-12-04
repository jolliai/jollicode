export * as JolliSubmitTask from "./jolli-submit-task.js"

import { ToolFailure } from "@opencode/ai/effect"
import {
  assignmentGroupLines,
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
import { AppProcess } from "@opencode/util/process"
import { BrandEnv } from "@opencode/util/brand-env"
import { ChildProcess } from "effect/process"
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
import { gitExecutable } from "../../util/git-executable.js"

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
  const status = alreadySubmitted ? "该任务已提交，已核对课程回执。" : "作业任务已提交，已收到课程回执。"
  return {
    output,
    content: `${status} 提交时间 ${output.submittedAt}。剩余必交任务 ${output.owedCount} 项。`,
  }
}

function confirmationLines(preview: HandInPreview) {
  return [
    ...handInLines(preview),
    ...(preview.group ? assignmentGroupLines(preview.group) : []),
    ...(preview.includes.transcript ? ["The teacher will receive this chat through the previewed cutoff."] : []),
    ...(preview.summary?.kind === "ready" ? [`Summary: ${preview.summary.summary}`] : []),
    ...(preview.project?.commits.map((commit) => `${commit.shortSha}  ${commit.subject}`) ?? []),
  ]
}

export const Plugin = define<
  | JolliCourseTaskBinding.Service
  | JolliAuth.Service
  | Permission.Service
  | AppProcess.Service
  | HttpClient.HttpClient
  | Scope.Scope
>({
  id: "jolli.tool.submit-task",
  effect: Effect.fn(function* (ctx) {
    const tasks = yield* JolliCourseTaskBinding.Service
    const auth = yield* JolliAuth.Service
    const permission = yield* Permission.Service
    const process = yield* AppProcess.Service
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
                return yield* new ToolFailure({ message: "只能在已核验的课程作业会话中提交。" })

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
              if (!(yield* valid)) return yield* new ToolFailure({ message: "课程账号或会话已改变，请重新打开作业。" })
              const account = yield* auth
                .request(task.account.request.scope)
                .pipe(Effect.orElseSucceed(() => undefined))
              if (!account || !(yield* valid)) return yield* new ToolFailure({ message: "当前课程账号不可用。" })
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
                    return {
                      details,
                      part,
                      existing: receipt(
                        part,
                        call.sessionID,
                        details.progress.partsTotal - details.progress.partsSubmitted,
                      ),
                    }
                  }),
                  Effect.orElseSucceed(() => undefined),
                )
              const before = yield* read(account.request)
              if (!before || !(yield* valid)) return yield* new ToolFailure({ message: "无法核验当前任务及会话归属。" })
              if (before.existing) return showReceipt(before.existing, true)
              if (
                before.details.status !== "published" ||
                before.details.progress.turnedInAt ||
                before.part.workedIn !== "jolli_code" ||
                before.part.submission ||
                before.part.orderWait ||
                !requiresExplicitSubmit(before.part)
              )
                return yield* new ToolFailure({ message: "该任务当前无法在此会话提交。请查看课程作业状态。" })
              const project = yield* readProjectReport({
                git: {
                  run: (args, options) =>
                    process
                      .run(
                        ChildProcess.make(gitExecutable(), args, {
                          cwd: options.cwd,
                          env: BrandEnv.childEnv(),
                          stdin: "ignore",
                        }),
                        { maxOutputBytes: 128 * 1024 },
                      )
                      .pipe(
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
              if (!(yield* valid)) return yield* new ToolFailure({ message: "课程账号或会话已改变，请重新预览。" })
              const preview = yield* gateway(previewHandIn(account.request, payload)).pipe(
                Effect.mapError(
                  (error) => new ToolFailure({ message: error.explanation ?? "课程服务无法生成提交预览。" }),
                ),
              )
              if (!preview.previewToken)
                return yield* new ToolFailure({ message: "当前课程服务不支持锁定预览范围，请在网页提交。" })
              if (preview.group?.id !== task.proof.groupID)
                return yield* new ToolFailure({ message: "无法核验预览的小组归属，请重新打开作业。" })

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
                      ? "请本人核对预览。提交后，此任务计入该小组，教师可按预览范围查阅。"
                      : "请本人核对预览。提交后，教师可按预览范围查阅。",
                    valid,
                  }),
                  Effect.mapError(
                    (error) =>
                      new ToolFailure({
                        message:
                          error instanceof Permission.CorrectedError || error instanceof Permission.BlockedError
                            ? error.message
                            : "作业提交未获确认。",
                        error,
                      }),
                  ),
                )
              const commit = yield* auth.request(task.account.request.scope).pipe(Effect.orElseSucceed(() => undefined))
              if (!commit || !(yield* valid))
                return yield* new ToolFailure({ message: "课程账号或会话已改变，请重新预览。" })
              const result = yield* gateway(handIn(commit.request, payload, preview)).pipe(Effect.result)
              if (!(yield* valid))
                return yield* new ToolFailure({ message: "账号或会话已改变，请在课程页面核对提交状态。" })
              const confirmed =
                result._tag === "Success" && result.success.part.id === task.target.partId
                  ? receipt(result.success.part, call.sessionID, result.success.owedCount)
                  : undefined
              const checked = confirmed ?? (yield* read(commit.request))?.existing
              if (checked && (yield* valid)) return showReceipt(checked, false)
              return yield* new ToolFailure({
                message:
                  result._tag === "Failure" && result.failure.code === "field_invalid"
                    ? "预览已失效。请重新预览并确认后再提交。"
                    : result._tag === "Failure" && result.failure.code === "moved_group"
                      ? "你的小组已改变，请重新打开作业。"
                      : "当前无法确认提交结果。请在课程页面核对回执。",
              })
            }),
          ),
      })
    })
  }),
})
