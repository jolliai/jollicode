export * as JolliSubmitTask from "./jolli-submit-task.js"

import { ToolFailure } from "@opencode/ai/effect"
import {
  classmateHandIn,
  HAND_IN_CHAT_PERMISSION,
  handInChatLines,
  handInGroupLines,
  handInLines,
  isAgentPart,
  requiresExplicitSubmit,
  SUBMIT_TASK_PERMISSION,
  submitChatsLines,
  submitEveryChatLines,
  TURN_IN_PERMISSION,
} from "@opencode/jolli/assignment"
import type {
  GatewayRequest,
  HandInChatPreview,
  HandInPreview,
  StudentAssignmentAgentPart,
} from "@opencode/jolli/gateway-wire"
import { readProjectReport } from "@opencode/jolli/project-report"
import { parseOrgScopedId } from "@opencode/jolli/org-scoped-id"
import { define } from "@opencode/plugin/effect/plugin"
import type { Jolli } from "@opencode/schema/jolli"
import type { Session } from "@opencode/schema/session"
import { Hash } from "@opencode/util/hash"
import { DateTime, Effect, Schema, Scope } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { KeyedMutex } from "../../effect/keyed-mutex.js"
import { Permission } from "../../permission.js"
import { PermissionConstraints } from "../../permission/constraints.js"
import {
  fetchStudentAssignment,
  handIn,
  handInChat,
  previewHandIn,
  previewHandInChat,
  previewSubmitChats,
  submitChats,
} from "../../plugin/jolli/api.js"
import { JolliAuth } from "../../plugin/jolli/auth.js"
import { JolliCourseRequest } from "../../plugin/jolli/course-request.js"
import { JolliCourseTaskBinding } from "../../plugin/jolli/course-task-binding.js"
import { JolliCourseTaskEntry } from "../../plugin/jolli/course-task-entry.js"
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

const chatInput = Schema.Struct({})

const chatOutputSchema = Schema.Struct({
  handedInAt: Schema.String,
  chatsHandedIn: Schema.Number,
})

const turnInInput = Schema.Struct({})

const turnInOutputSchema = Schema.Struct({
  /** When the assignment was turned in; without it, only the student's word that the work is ready is recorded. */
  turnedInAt: Schema.optionalKey(Schema.String),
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

/** Whether a part takes several chats: handing in a chat and submitting the task are then two steps. */
function takesSeveral(part: Pick<StudentAssignmentAgentPart, "chatsHandedIn">) {
  return part.chatsHandedIn === "several" || takesEvery(part)
}

/** Whether submitting the part takes every chat started from it, handed in before or not. */
function takesEvery(part: Pick<StudentAssignmentAgentPart, "chatsHandedIn">) {
  return part.chatsHandedIn === "every"
}

/**
 * The receipt of a task that takes several chats: it is submitted once a submission holding its chats stands,
 * whichever session asks and whoever in the group submitted it.
 */
function chatsReceipt(part: StudentAssignmentAgentPart | undefined, owedCount: number) {
  const submission = part?.submission
  if (submission && submission.completionKind !== "participation" && submission.chats !== undefined)
    return { submittedAt: submission.submittedAt, owedCount, chats: submission.chats.length }
}

/**
 * Who made the submission a task that takes several chats holds: at group work it may be a classmate's. This session is
 * the student's own, so whoever started it is who they are. Undefined when the gateway doesn't say either.
 */
function submitterOf(
  read: { readonly details: { readonly group?: unknown }; readonly part: StudentAssignmentAgentPart },
  sessionID: Session.ID,
) {
  if (!read.details.group) return "student"
  const viewerID = read.part.attempts.find((attempt) => attempt.conversationId === sessionID)?.startedBy
  const submittedBy = read.part.submission?.submittedBy
  // Null is a member who is gone since, so not this student.
  if (viewerID == null || submittedBy === undefined) return undefined
  return submittedBy === viewerID ? "student" : "classmate"
}

/** This session's chat as the part holds it handed in, when it is: the copy a hand-in at `throughSeq` leaves. */
function handedInChatOf(part: StudentAssignmentAgentPart | undefined, sessionID: Session.ID, throughSeq?: number) {
  const attempt = part?.attempts.find((item) => item.conversationId === sessionID)
  if (!part || !attempt) return
  const chat = part.handedInChats?.find((item) => item.attemptId === attempt.id)
  if (!chat || (throughSeq !== undefined && chat.throughSeq !== throughSeq)) return
  return { handedInAt: chat.handedInAt, chatsHandedIn: part.handedInChats?.length ?? 0 }
}

/** `turnIn.transcript` is whether the task asks for its chats' transcripts: without it the teacher is not shown this chat. */
function showChatHandedIn(output: typeof chatOutputSchema.Type, part: StudentAssignmentAgentPart) {
  const reader = part.turnIn.transcript
    ? "the teacher can read it up to that point"
    : "the task doesn't ask for its transcript, so don't say the teacher can read it"
  return {
    output,
    content: `This chat is handed in up to here, at ${output.handedInAt}: ${reader}. The task is not submitted. Chats handed in at this task: ${output.chatsHandedIn}. ${takesEvery(part) ? "Submitting it hands in every chat started from it, not only these. " : ""}Submit the task with jolli_submit_task only when the student says they are done.`,
  }
}

function showChatsReceipt(output: NonNullable<ReturnType<typeof chatsReceipt>>, alreadySubmitted: boolean) {
  const status = alreadySubmitted
    ? "This task was already submitted; the course's receipt is confirmed."
    : "The task is submitted; the course sent a receipt."
  return {
    output: { submittedAt: output.submittedAt, owedCount: output.owedCount },
    content: `${status} Submitted at ${output.submittedAt} with ${output.chats} ${output.chats === 1 ? "chat" : "chats"}. It takes no more chats unless the teacher reopens it. Required tasks left: ${output.owedCount}.`,
  }
}

function chatConfirmationLines(preview: HandInChatPreview, every: boolean) {
  return [
    ...handInChatLines(preview, undefined, every),
    ...(preview.project?.commits.map((commit) => `${commit.shortSha}  ${commit.subject}`) ?? []),
  ]
}

function showTurnIn(
  answer: Extract<typeof Jolli.CourseTurnInStatus.Type, { status: "submitted" | "waiting" }>,
  already: boolean,
) {
  if (answer.status === "waiting")
    // The student reads this on the tool's card, and the model passes it on: it speaks to the student.
    return { output: {}, content: `Nothing is turned in yet. ${answer.message}` }
  return {
    output: { turnedInAt: answer.turnedInAt },
    content: `The assignment ${already ? "was already" : "is"} turned in${answer.groupName ? ` for ${answer.groupName}` : ""}, at ${answer.turnedInAt}. It takes no more work unless the teacher reopens it.`,
  }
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

/**
 * A group's task that takes several chats, submitted by a classmate while this student's own submit was refused or had
 * no answer: the receipt that stands is not theirs, and the reflection they gave went nowhere.
 */
function submittedByClassmateMessage(name: string | null | undefined) {
  return `The task was already submitted for the group by ${name || "another member of the group"}, so this student's submit didn't go in, nor any reflection given with it. Tell the student, and that their teacher can reopen the task if something should be added. Don't call this tool again.`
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
  | JolliCourseTaskEntry.Service
  | JolliAuth.Service
  | Permission.Service
  | HostGit.Service
  | HttpClient.HttpClient
  | Scope.Scope
>({
  id: "jolli.tool.submit-task",
  effect: Effect.fn(function* (ctx) {
    const tasks = yield* JolliCourseTaskBinding.Service
    const entry = yield* JolliCourseTaskEntry.Service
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

    type Call = Parameters<typeof Permission.invocation>[0] & { readonly codemode?: boolean }

    /**
     * What every hand-in checks before it reads anything of the task: the call comes from the task's own verified
     * session, the course account is the one the session was opened with, and the task and the session are still what
     * the gateway holds. `noun` words the refusals: a hand-in, a submit, or a turn-in.
     */
    const prepare = Effect.fn("JolliSubmitTask.prepare")(function* (
      call: Call,
      noun: "hand-in" | "submit" | "turn-in",
    ) {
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
      const account = yield* auth.request(task.account.request.scope).pipe(Effect.orElseSucceed(() => undefined))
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
            const owedCount = details.progress.partsTotal - details.progress.partsSubmitted
            const existing = receipt(part, call.sessionID, owedCount)
            // The viewer is not read here, so only the gateway's own mark names a classmate's hand-in.
            const classmate =
              existing || part.submission?.completionKind === "participation" || takesSeveral(part)
                ? undefined
                : classmateHandIn(details.group, part.submission, undefined)
            return { details, part, existing, classmate, owedCount }
          }),
          Effect.orElseSucceed(() => undefined),
        )
      const before = yield* read(account.request)
      if (!before || !(yield* valid))
        return yield* new ToolFailure({ message: "Couldn't verify this task and the session it belongs to." })
      /** The account to write with, read again after the student's approval; fails when anything changed meanwhile. */
      const commit = Effect.gen(function* () {
        const current = yield* auth.request(task.account.request.scope).pipe(Effect.orElseSucceed(() => undefined))
        if (!current || !(yield* valid))
          return yield* new ToolFailure({
            message: `Your course account or session changed. Preview the ${noun} again.`,
          })
        return current
      })
      /** Asks the student to approve `lines`, which only their own click answers. */
      const approve = (action: string, lines: string[], key: unknown, message: string, declined: string) =>
        permission.assert({ action, resources: lines, ...Permission.invocation(call) }).pipe(
          Effect.provideService(PermissionConstraints.Execution, {
            type: "course-submit",
            key: Hash.sha256(JSON.stringify([call.sessionID, task.proof, key])),
            message,
            valid,
          }),
          Effect.mapError(
            (error) =>
              new ToolFailure({
                message:
                  error instanceof Permission.CorrectedError || error instanceof Permission.BlockedError
                    ? error.message
                    : declined,
                error,
              }),
          ),
        )
      return { task, valid, account, read, before, commit, approve }
    })

    /** The project as this machine reads it now, or none when it cannot be read in time. */
    const projectOf = (task: NonNullable<Effect.Success<ReturnType<typeof tasks>>>) =>
      readProjectReport({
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

    /** Why a task takes no hand-in from here now, read off the assignment; undefined while it does. */
    const notNow = (before: {
      details: { status: string; progress: { turnedInAt: string | null } }
      part: StudentAssignmentAgentPart
    }) =>
      before.details.status !== "published" ||
      before.details.progress.turnedInAt ||
      before.part.workedIn !== "jolli_code" ||
      before.part.submission ||
      before.part.orderWait ||
      !requiresExplicitSubmit(before.part)

    /**
     * SUBMITTING A TASK THAT TAKES SEVERAL CHATS: every chat as it was last handed in, and the task's one reflection.
     * Its preview cuts no chat and writes no summary; the summaries are made after the submit.
     *
     * ⚠ AT ONE THAT TAKES EVERY CHAT, all of them go in as they stood when the preview listed them, handed in before or
     * not. What is said in one while the student reads the preview stays out; one begun meanwhile refuses the submit.
     */
    const submitSeveral = Effect.fn("JolliSubmitTask.submitSeveral")(function* (
      call: Call,
      ready: Effect.Success<ReturnType<typeof prepare>>,
      reflection: string | undefined,
    ) {
      const { task, valid, account, read, before, commit, approve } = ready
      const submitted = chatsReceipt(before.part, before.owedCount)
      if (submitted) return showChatsReceipt(submitted, true)
      if (notNow(before))
        return yield* new ToolFailure({
          message: "This task can't be submitted from this session right now. Check the assignment's status.",
        })
      const every = takesEvery(before.part)
      if (!every && (before.part.handedInChats ?? []).length === 0)
        return yield* new ToolFailure({
          message:
            "No chat is handed in at this task yet, so there is nothing to submit. Hand in a chat first with jolli_hand_in_chat when the student asks, then submit the task.",
        })
      const project = every ? yield* projectOf(task) : undefined
      const payload = {
        ...task.target,
        publicSessionId: call.sessionID,
        ...(reflection === undefined ? {} : { reflection }),
        ...(project === undefined ? {} : { project }),
      }
      if (!(yield* valid))
        return yield* new ToolFailure({
          message: "Your course account or session changed. Preview the submit again.",
        })
      const preview = yield* gateway(previewSubmitChats(account.request, payload)).pipe(
        Effect.mapError(
          (error) =>
            new ToolFailure({
              message: error.explanation ?? "The course service couldn't prepare the submit preview.",
            }),
        ),
      )
      if (preview.group?.id !== task.proof.groupID)
        return yield* new ToolFailure({ message: "Couldn't verify the preview's group. Open the assignment again." })
      yield* approve(
        SUBMIT_TASK_PERMISSION,
        every
          ? submitEveryChatLines(preview, before.part, call.sessionID)
          : submitChatsLines(preview, before.part, call.sessionID),
        [payload, preview],
        preview.group
          ? "Check the chats yourself. Once submitted, this task counts for your group and takes no more chats unless your teacher reopens it."
          : "Check the chats yourself. Once submitted, this task takes no more chats unless your teacher reopens it.",
        "The submit wasn't confirmed.",
      )
      const writer = yield* commit
      const result = yield* gateway(submitChats(writer.request, payload, preview)).pipe(Effect.result)
      if (!(yield* valid))
        return yield* new ToolFailure({
          message: "Your account or session changed. Check the task on the course page.",
        })
      const confirmed =
        result._tag === "Success" && result.success.part.id === task.target.partId
          ? chatsReceipt(result.success.part, result.success.owedCount)
          : undefined
      const after = confirmed ? undefined : yield* read(writer.request)
      const standing = after && chatsReceipt(after.part, after.owedCount)
      // A submit refused, or with no answer, may have lost to a classmate's: their receipt is not this student's.
      const submitter = after && standing && submitterOf(after, call.sessionID)
      if (submitter === "classmate" && (yield* valid))
        return yield* new ToolFailure({ message: submittedByClassmateMessage(after?.part.submission?.submittedByName) })
      const checked = confirmed ?? (submitter === "student" ? standing : undefined)
      if (checked && (yield* valid)) return showChatsReceipt(checked, false)
      return yield* new ToolFailure({
        message:
          result._tag === "Failure" && result.failure.code === "field_invalid"
            ? every
              ? "The task's chats changed since the preview. Preview again and confirm before submitting."
              : "The chats handed in changed since the preview. Preview again and confirm before submitting."
            : result._tag === "Failure" && result.failure.code === "moved_group"
              ? "Your group changed. Open the assignment again."
              : result._tag === "Failure" && result.failure.explanation
                ? result.failure.explanation
                : "Couldn't confirm the submit. Check for a receipt on the course page.",
      })
    })

    yield* ctx.tool.transform((editor) => {
      editor.add({
        name: SUBMIT_TASK_PERMISSION,
        description:
          "Preview and submit the current course task when the student asks. At a task that takes several chats this submits the task with every chat handed in and finishes it, and at one that takes every chat with all the chats started from it, whether handed in or not; hand in a chat with jolli_hand_in_chat instead while the student is still working. The student must confirm the gateway preview.",
        input,
        output: outputSchema,
        execute: (values, call) =>
          locks.withLock(call.sessionID)(
            Effect.gen(function* () {
              const ready = yield* prepare(call, "hand-in")
              const { task, valid, account, read, before, commit, approve } = ready
              if (takesSeveral(before.part)) return yield* submitSeveral(call, ready, values.reflection)
              if (before.existing) return showReceipt(before.existing, true)
              if (before.classmate) return yield* new ToolFailure({ message: classmateMessage(before.classmate.name) })
              if (notNow(before))
                return yield* new ToolFailure({
                  message: "This task can't be handed in from this session right now. Check the assignment's status.",
                })
              const project = yield* projectOf(task)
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

              yield* approve(
                SUBMIT_TASK_PERMISSION,
                confirmationLines(preview),
                [payload, preview],
                preview.group
                  ? "Check the preview yourself. Once submitted, this task counts for your group, and your teacher can see what the preview shows."
                  : "Check the preview yourself. Once submitted, your teacher can see what the preview shows.",
                "The hand-in wasn't confirmed.",
              )
              const writer = yield* commit
              const result = yield* gateway(handIn(writer.request, payload, preview)).pipe(Effect.result)
              if (!(yield* valid))
                return yield* new ToolFailure({
                  message: "Your account or session changed. Check the hand-in on the course page.",
                })
              const confirmed =
                result._tag === "Success" && result.success.part.id === task.target.partId
                  ? receipt(result.success.part, call.sessionID, result.success.owedCount)
                  : undefined
              const after = confirmed ? undefined : yield* read(writer.request)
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

      // Handing in one chat, at a task that takes several: it goes in up to here, for the teacher to read when the task
      // asks for transcripts, and the task is still the student's to submit. The gateway keeps the tool from the model
      // at every other task.
      editor.add({
        name: HAND_IN_CHAT_PERMISSION,
        description:
          "At a course task that takes several chats, preview and hand in this chat up to now when the student asks: it replaces this chat's earlier copy and does not submit the task. The result says whether their teacher can read it. The student must confirm the gateway preview.",
        input: chatInput,
        output: chatOutputSchema,
        execute: (_values, call) =>
          locks.withLock(call.sessionID)(
            Effect.gen(function* () {
              const { task, valid, account, read, before, commit, approve } = yield* prepare(call, "hand-in")
              if (!takesSeveral(before.part))
                return yield* new ToolFailure({
                  message:
                    "This task takes one chat, which is handed in by submitting the task. Use jolli_submit_task when the student asks to hand it in.",
                })
              const submitted = chatsReceipt(before.part, before.owedCount)
              if (submitted)
                return yield* new ToolFailure({
                  message: `This task was submitted at ${submitted.submittedAt}, so it takes no more chats unless the teacher reopens it. Tell the student.`,
                })
              if (notNow(before))
                return yield* new ToolFailure({
                  message: "This chat can't be handed in from this session right now. Check the assignment's status.",
                })
              const project = yield* projectOf(task)
              const payload = {
                ...task.target,
                publicSessionId: call.sessionID,
                ...(project === undefined ? {} : { project }),
              }
              if (!(yield* valid))
                return yield* new ToolFailure({
                  message: "Your course account or session changed. Preview the hand-in again.",
                })
              const preview = yield* gateway(previewHandInChat(account.request, payload)).pipe(
                Effect.mapError(
                  (error) =>
                    new ToolFailure({
                      message: error.explanation ?? "The course service couldn't prepare the hand-in preview.",
                    }),
                ),
              )
              if (preview.group?.id !== task.proof.groupID)
                return yield* new ToolFailure({
                  message: "Couldn't verify the preview's group. Open the assignment again.",
                })
              yield* approve(
                HAND_IN_CHAT_PERMISSION,
                chatConfirmationLines(preview, takesEvery(before.part)),
                [payload, preview],
                [
                  before.part.turnIn.transcript
                    ? "Check the preview yourself. Once handed in, your teacher can read this chat up to here."
                    : "Check the preview yourself. This hands in the chat up to here; the task doesn't ask for its transcript.",
                  preview.group
                    ? "The task is not submitted; anyone in your group can submit it with this chat."
                    : "The task is not submitted.",
                ].join(" "),
                "The hand-in wasn't confirmed.",
              )
              const writer = yield* commit
              const result = yield* gateway(handInChat(writer.request, payload, preview)).pipe(Effect.result)
              if (!(yield* valid))
                return yield* new ToolFailure({
                  message: "Your account or session changed. Check the task on the course page.",
                })
              const confirmed =
                result._tag === "Success" && result.success.part.id === task.target.partId
                  ? handedInChatOf(result.success.part, call.sessionID, preview.throughSeq)
                  : undefined
              const after = confirmed ? undefined : yield* read(writer.request)
              const checked = confirmed ?? handedInChatOf(after?.part, call.sessionID, preview.throughSeq)
              if (checked && (yield* valid)) return showChatHandedIn(checked, before.part)
              return yield* new ToolFailure({
                message:
                  result._tag === "Failure" && result.failure.code === "field_invalid"
                    ? "The chat changed since the preview. Preview again and confirm before handing in."
                    : result._tag === "Failure" && result.failure.code === "moved_group"
                      ? "Your group changed. Open the assignment again."
                      : result._tag === "Failure" && result.failure.explanation
                        ? result.failure.explanation
                        : "Couldn't confirm the hand-in. Check the task on the course page.",
              })
            }),
          ),
      })
      editor.add({
        name: TURN_IN_PERMISSION,
        description:
          "Turn in the assignment this session's task belongs to, for the student's teacher to review. Call it when the student asks to turn it in or says they are ready, without asking them again: they are shown what it does and confirm it themselves. It needs every required task submitted first, except that a task that takes several chats or every chat is submitted by the turn-in itself unless it asks for a reflection; optional tasks need not be. Where currentAssignment has groupReady, this says the student is ready, and turns the group's work in only when they are the last to say so: while others still have to, it submits no task and needs none submitted, and the result is worded to the student: tell them what it says. After a submit that leaves no required task, ask the student whether to turn the assignment in, and call this only if they say yes.",
        input: turnInInput,
        output: turnInOutputSchema,
        execute: (_values, call) =>
          locks.withLock(call.sessionID)(
            Effect.gen(function* () {
              const { task, valid, before, commit, approve } = yield* prepare(call, "turn-in")
              const assignment = { courseId: task.proof.courseId, assignmentId: task.proof.task.assignmentId }
              const read = yield* entry.toolTurnIn.status({ ...assignment, askedFrom: call.sessionID })
              if (!read || !(yield* valid))
                return yield* new ToolFailure({
                  message:
                    "Couldn't read where the assignment stands, so nothing was turned in. Try again in a minute.",
                })
              const status = read.standing
              if (status.status === "blocked")
                return yield* new ToolFailure({ message: `Nothing was turned in. ${status.message}` })
              if (status.status !== "ready") return showTurnIn(status, true)
              yield* approve(
                TURN_IN_PERMISSION,
                [...status.lines],
                status,
                before.details.group?.ready
                  ? read.turnsIn
                    ? "Check this yourself. It turns the assignment in for your group now. Your teacher can then review your group's work, and it takes no more unless they reopen it."
                    : "Check this yourself. It says you're ready. The assignment is turned in for your group once everyone is."
                  : before.details.group
                    ? "Check this yourself. Once turned in, your teacher can review your group's work, and it takes no more unless they reopen it."
                    : "Check this yourself. Once turned in, your teacher can review your work, and it takes no more unless they reopen it.",
                "The turn-in wasn't confirmed.",
              )
              yield* commit
              const answer = yield* entry.toolTurnIn.confirm({ ...assignment, confirmationID: status.confirmationID })
              if (answer.status === "submitted" || answer.status === "waiting") return showTurnIn(answer, false)
              return yield* new ToolFailure({
                message: answer.status === "blocked" ? answer.message : "The turn-in wasn't confirmed.",
              })
            }),
          ),
      })
    })
  }),
})
