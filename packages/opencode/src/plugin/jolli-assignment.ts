/**
 * HANDING A TASK IN, AND TURNING ITS ASSIGNMENT IN, FROM THE SESSION THE TASK STARTED.
 *
 * ⚠ THE STUDENT'S CLICK IS WHAT HANDS WORK IN, NEVER THE MODEL'S CALL. Each tool asks the gateway what
 * it would keep, shows exactly that in the permission request, and hands in only once the student
 * approves. The model chooses when to ask; it cannot choose what is handed in, nor answer for them —
 * `session/tools.ts` puts an "ask" rule after every other, and both renderers refuse to auto-approve
 * these permissions.
 *
 * ⚠ AT A TASK THAT TAKES SEVERAL CHATS, HANDING IN A CHAT AND SUBMITTING THE TASK ARE TWO STEPS. Handing in a chat lets
 * the teacher read it up to there and leaves the task open; submitting the task hands in every chat as it was last
 * handed in, or every chat started from it as it stands where the task takes them all, and finishes it. Each asks the
 * student on its own.
 *
 * ⚠ ONLY IN A TASK'S OWN SESSION. `session/tools.ts` offers the tools nowhere else, a child session
 * included; the binding read here is the second check, and the gateway, which knows which session the
 * task was started under, is the last.
 *
 * ⚠ A REFUSAL IS AN ANSWER THE MODEL PASSES ON, NOT AN ERROR. The gateway words every refusal with its
 * next step; the tool returns that sentence as its output so the agent can say it, and keep talking.
 * The same goes for the student declining: nothing was handed in, and the chat goes on.
 */
import type { Hooks, PluginInput, ToolContext } from "@opencode-ai/plugin"
import { tool } from "@opencode-ai/plugin"
import {
  failureOf,
  fetchStudentAssignment,
  handIn,
  handInChat,
  JolliApiError,
  previewHandIn,
  previewHandInChat,
  previewSubmitChats,
  scopedRequest,
  submitChats,
  turnInAssignment,
  type HandInChatPreview,
  type GatewayRequest,
  type StudentAssignment,
  type StudentAssignmentAgentPart,
  type StudentAssignmentPart,
} from "@opencode-ai/core/jolli/api"
import {
  assignmentApprovalKey,
  HAND_IN_CHAT_PERMISSION,
  HAND_IN_ELSEWHERE,
  handInChatLines,
  handInLines,
  isAgentPart,
  projectAssignment,
  requiresExplicitSubmit,
  SUBMIT_TASK_PERMISSION,
  submitChatsLines,
  submitEveryChatLines,
  takesSeveralChats,
  taskApprovalKey,
  taskBindingOf,
  TURN_IN_PERMISSION,
  turnInBlocker,
  turnInGroup,
  turnInHandIn,
  turnInLines,
} from "@opencode-ai/core/jolli/assignment"
import {
  holdsChats,
  needsReflectionFirst,
  openOptionalTasks,
  submitsWithTurnIn,
  taskMention,
} from "@opencode-ai/core/jolli/assignment-actions"
import { JolliAssignmentCache } from "@opencode-ai/core/jolli/assignment-cache"
import { courseBindingOf } from "@opencode-ai/core/jolli/binding"
import { assignmentViewer, knownViewer } from "@opencode-ai/core/jolli/group-chat"
import {
  READY_UNKNOWN,
  readyMessage,
  readyOnlyMessage,
  readyTooLate,
  readyTooLateMessage,
  readyUnknown,
  WORK_LEFT,
} from "@opencode-ai/core/jolli/group-ready"
import { parseCourseBinding, type OrgScope } from "@opencode-ai/core/jolli/org-scoped-id"
import { JolliSession } from "@opencode-ai/core/jolli/session"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { type Duration, Effect } from "effect"
import { FetchHttpClient } from "effect/unstable/http"
import type { EffectBridge } from "@/effect/bridge"
import { Git } from "@/git"
import { readProjectReport } from "@/jolli/project-report"
import { SessionID } from "@/session/schema"
import { Session } from "@/session/session"

const NOT_A_TASK =
  "This chat wasn't started from an assignment task, so nothing can be handed in from it. Open the task from Assignments (or /assignment in the terminal) and hand it in from that chat."

/** What each tool does, as its sentences to the student name it. */
const HAND_IN = { noun: "hand-in", done: "handed in" } as const
const SUBMIT = { noun: "submit", done: "submitted" } as const
const TURN_IN = { noun: "turn-in", done: "turned in" } as const
type Act = typeof HAND_IN | typeof SUBMIT | typeof TURN_IN

const unreachable = (act: Act) => `Jolli couldn't be reached, so nothing was ${act.done}. Try again in a minute.`
const declined = (act: Act) =>
  `The student declined. Nothing was ${act.done}. Tell them that's fine, and to say when they're ready.`
const stopped = (act: Act) => `The student stopped this turn. Nothing was ${act.done}.`
const unconfirmed = (act: Act) =>
  `Jolli didn't confirm the ${act.noun}, and couldn't be asked whether it went through. Don't call this tool again yet: ask the student to check the assignment in Assignments (or /assignment in the terminal) first.`

/**
 * A group's task handed in from a classmate's own session while this session's hand-in had no answer. Silent on what
 * of this session went with it: shared into the group's task chat, it went in at that hand-in's cut.
 */
const handedInByClassmate = (name: string | null | undefined) =>
  `The task was already handed in for the group by ${name || "another member of the group"}, from their own session, so this session was not handed in as the group's work. Tell the student, and that their teacher can reopen the task if this session should be handed in instead. Don't call this tool again.`

/** A group's task that takes several chats, submitted by a classmate while this student's own submit had no answer. */
const submittedByClassmate = (name: string | null | undefined) =>
  `The task was already submitted for the group by ${name || "another member of the group"}, so this student's submit didn't go in, nor any reflection given with it. Tell the student, and that their teacher can reopen the task if something should be added. Don't call this tool again.`

/** A task submitted while this chat's hand-in had no answer, without what the hand-in would have added. */
const submittedMeanwhile = (name: string | null | undefined) =>
  `Nothing was handed in. The task was submitted${name ? ` by ${name}` : ""} before this chat's hand-in went through, so it takes no more chats, and this chat as it stands now isn't in it. Tell the student, and that their teacher can reopen the task if it should be added. Don't call this tool again.`

/** A participation task: its first message submits it, so there is nothing to hand in and nothing to submit. */
const COUNTS_ON_ITS_OWN =
  "Nothing to turn in. This task counts as submitted when you send your first message. You can keep working until the assignment is turned in or its work window closes."

/** Whether a part takes several chats: handing in a chat and submitting the task are then two steps. */
function takesSeveral(part: StudentAssignmentPart | undefined): part is StudentAssignmentAgentPart {
  return part !== undefined && isAgentPart(part) && takesSeveralChats(part)
}

/** Whether submitting the part takes every chat started from it, handed in before or not. */
function takesEvery(part: StudentAssignmentAgentPart) {
  return part.chatsHandedIn === "every"
}

/** The chats a task that takes several was submitted with, once it is; a participation receipt is no submit. */
function submittedChats(part: StudentAssignmentAgentPart) {
  return part.submission && part.submission.completionKind !== "participation" ? part.submission.chats : undefined
}

/**
 * How a part stands once this session's chat was handed in up to where `preview` ended it: whether the chat is in up to
 * there, how many are, and whether the task is submitted with them by now. A later copy of the chat holds all this one
 * would, and the gateway keeps it over an earlier hand-in that arrives after it.
 *
 * ⚠ `replacedStands`: NOT WHEN THAT COPY IS THE ONE THIS HAND-IN WAS TO REPLACE. The student undid the end of the chat,
 * so it now ends before its own earlier copy, which holds what they undid. Still there, it says nothing landed.
 */
function handedInStanding(part: StudentAssignmentAgentPart, sessionID: string, preview: HandInChatPreview) {
  const attempt = part.attempts.find((item) => item.conversationId === sessionID)
  const submitted = submittedChats(part)
  const chats = submitted ?? part.handedInChats ?? []
  const copy = chats.find((chat) => chat.attemptId === attempt?.id)
  return {
    landed: copy !== undefined && copy.throughSeq >= preview.throughSeq,
    replacedStands:
      copy !== undefined && copy.throughSeq > preview.throughSeq && copy.throughSeq === preview.replaces?.throughSeq,
    count: chats.length,
    submitted: submitted !== undefined,
  }
}

/** What a tool needs of the session it runs in: its course, its task, and when it started. */
type TaskSession = {
  /** The course as the session is bound to it, an org-scoped id: what approvals and kept copies are filed under. */
  courseId: string
  /** The course's org, which every call about the task is made in, and its numeric id there. */
  course: { readonly org?: OrgScope; readonly id: number }
  assignmentId: string
  partId: string
  startHead: string | undefined
  startedAt: number
}

export async function JolliAssignmentPlugin(
  _input: PluginInput,
  options: {
    bridge: EffectBridge.Shape
    /** How long the gateway is given to finish a write it didn't answer, before it is asked a second time. */
    settle?: Duration.Input
  },
): Promise<Hooks> {
  const run = <A>(effect: Effect.Effect<A, never, Session.Service | JolliSession.Service | Git.Service>) =>
    options.bridge.promise(effect)

  /** The session's task, or undefined for any session a task did not start. */
  function taskSessionOf(sessionID: string) {
    return run(
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const info = yield* sessions.get(SessionID.make(sessionID))
        const binding = courseBindingOf(info)
        const task = taskBindingOf(info)
        // A binding that does not parse names no course the task could be handed in to.
        const ids = parseCourseBinding(binding)
        if (!binding || !ids || !task) return undefined
        return {
          courseId: binding.courseId,
          course: { org: ids.org, id: ids.courseId },
          assignmentId: task.assignmentId,
          partId: task.partId,
          startHead: task.startHead,
          startedAt: info.time.created,
        } satisfies TaskSession
      }).pipe(Effect.catchCause(() => Effect.succeed(undefined))),
    )
  }

  /**
   * A gateway request with a fresh token, made in the org of the task's course, or undefined when
   * there is none to make.
   */
  function gateway(task: TaskSession) {
    return run(
      Effect.gen(function* () {
        const jolli = yield* JolliSession.Service
        const request = yield* jolli.request()
        return request && scopedRequest(request, task.course.org)
      }).pipe(Effect.catchCause(() => Effect.succeed(undefined))),
    )
  }

  /**
   * The signed-in student's id, which tells their own submit from a classmate's; undefined when it can't be read. What
   * only words an answer takes `knownViewer`: asking the gateway would hold the answer up, and one failure is remembered
   * for a minute, which would refuse the turn-in that comes next.
   */
  function viewer(request: GatewayRequest, read: typeof assignmentViewer | typeof knownViewer = assignmentViewer) {
    return run(
      Effect.gen(function* () {
        const jolli = yield* JolliSession.Service
        const current = yield* jolli.current()
        return yield* Effect.promise(async () => read(request, current?.subject))
      }).pipe(Effect.catchCause(() => Effect.succeed(undefined))),
    )
  }

  function project(task: TaskSession, cwd: string) {
    return run(
      Effect.gen(function* () {
        const git = yield* Git.Service
        return yield* readProjectReport({ git, cwd, startHead: task.startHead, startedAt: task.startedAt })
      }).pipe(Effect.catchCause(() => Effect.succeed(undefined))),
    )
  }

  /**
   * A gateway call, settled: its answer, or the sentence to tell the student instead.
   *
   * ⚠ ONLY A REFUSAL PROVES A WRITE DID NOT LAND. A timeout, a dropped connection, a 5xx from a proxy
   * in front of the gateway, or an answer that did not read may all come after the gateway kept it.
   * Such a failure is `unsure`, and the tool reads the assignment again rather than tell the student
   * to retry: a second hand-in is refused as already handed in, in words that read as work lost.
   */
  async function call<A>(request: GatewayRequest, effect: Effect.Effect<A, JolliApiError>, act: Act, write = false) {
    return run(
      effect.pipe(
        Effect.map((value) => ({ ok: true as const, value })),
        Effect.catch((error) =>
          Effect.gen(function* () {
            if (error.status === 401) {
              const jolli = yield* JolliSession.Service
              yield* jolli.refused(request.token).pipe(Effect.catch(() => Effect.void))
            }
            yield* Effect.logWarning("Jolli: assignment hand-in call failed", {
              path: error.path,
              status: error.status,
              code: error.code,
            })
            const failure = failureOf(error)
            const told =
              failure === "refused"
                ? (error.explanation ?? `Jolli refused the ${act.noun}. Nothing was ${act.done}.`)
                : unreachable(act)
            return { ok: false as const, told, unsure: write && failure === "failed" }
          }),
        ),
      ),
    )
  }

  /** The assignment as the gateway now has it, or undefined when it cannot be read either. */
  function reread(request: GatewayRequest, task: TaskSession, signal?: AbortSignal) {
    if (signal?.aborted) return Promise.resolve(undefined)
    const stopped = Promise.withResolvers<undefined>()
    const abort = () => stopped.resolve(undefined)
    signal?.addEventListener("abort", abort, { once: true })
    const work = run(
      fetchStudentAssignment(request, task.course.id, Number(task.assignmentId)).pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.catch(() => Effect.succeed(undefined)),
      ),
    )
    if (!signal) return work
    // Only a confirmed write uses this signal: stopping must still report its successful hand-in.
    return Promise.race([work, stopped.promise]).finally(() => signal.removeEventListener("abort", abort))
  }

  /**
   * The assignment after a write whose answer never came. The gateway may still be at it when the call gives up, so a
   * read that doesn't show the write is made once more after a pause, and the later one counts.
   */
  async function rereadFor(
    request: GatewayRequest,
    task: TaskSession,
    shows: (now: StudentAssignment, part: StudentAssignmentPart | undefined) => boolean,
  ) {
    const now = await reread(request, task)
    if (
      !now ||
      shows(
        now,
        now.parts.find((item) => String(item.id) === task.partId),
      )
    )
      return now
    await run(Effect.sleep(options.settle ?? "4 seconds"))
    return reread(request, task)
  }

  /**
   * A HAND-IN WHOSE ANSWER NEVER CAME, SETTLED BY READING THE ASSIGNMENT AGAIN: the hand-in's result
   * when the task's submission is now this session, `classmate` when another member's own session was
   * handed in for the group, undefined when neither, "unknown" when the read fails too — and then the
   * sidecar's copy is dropped, so the student's own look is fresh.
   */
  async function settleHandIn(request: GatewayRequest, task: TaskSession, sessionID: string) {
    const now = await rereadFor(request, task, (_, part) => part?.submission !== null)
    if (!now) {
      JolliAssignmentCache.forget(request.identity, task.courseId, task.assignmentId)
      return "unknown" as const
    }
    const part = now.parts.find((item) => String(item.id) === task.partId)
    // A participation receipt is no hand-in. A hand-in that landed stays one if the teacher has since
    // switched the task to participation, so the task's current mode is not consulted.
    if (!part || !isAgentPart(part) || part.submission?.completionKind === "participation") return undefined
    const handedIn = part.attempts.find((attempt) => attempt.id === part.submission?.attemptId)
    // At group work a hand-in that timed out may have lost to a classmate's, which the gateway lists as another
    // member's session: that is no failure to reach Jolli, and trying again would be refused as handed in.
    if (handedIn?.conversationId !== sessionID && part.submission?.othersSession === true) {
      JolliAssignmentCache.keep(request.identity, task.courseId, now, Date.now())
      return { kind: "classmate" as const, name: part.submission.submittedByName ?? null }
    }
    if (handedIn?.conversationId !== sessionID) return undefined
    return { part, owedCount: now.progress.partsTotal - now.progress.partsSubmitted, now }
  }

  /**
   * A write whose answer never came, settled by reading the assignment again: the task's part as it now stands. When
   * that read fails too, undefined, and the sidecar's copy is dropped so the student's own look is fresh.
   */
  async function partNow(
    request: GatewayRequest,
    task: TaskSession,
    shows: (part: StudentAssignmentPart | undefined) => boolean,
  ) {
    const now = await rereadFor(request, task, (_, part) => shows(part))
    if (!now) {
      JolliAssignmentCache.forget(request.identity, task.courseId, task.assignmentId)
      return undefined
    }
    return {
      part: now.parts.find((item) => String(item.id) === task.partId),
      owedCount: now.progress.partsTotal - now.progress.partsSubmitted,
      now,
    }
  }

  /**
   * WHAT A CONFIRMED HAND-IN TELLS THE MODEL: what went in, and what is left of the assignment.
   *
   * The hand-in answers only the required count. Once none is left the model offers the turn-in, so it is told which
   * optional tasks that leaves out, read after the hand-in: the read before may be minutes old by now. A required task
   * that takes several chats counts until it is submitted, yet with chats handed in the turn-in submits it: it is told
   * apart too, or the model would send the student back to it. Read only when the earlier read shows such a task
   * besides this one, or could not tell, or where the group waits for every member to say they're ready, which others
   * may have said or taken back since; a read that fails leaves the note out rather than guessing. This task is
   * never named, in case the read lags the hand-in. A task added during approval may be missed here; the fresh turn-in
   * preview remains the fallback, so ordinary hand-ins need not make another request.
   */
  async function handedInOutput(input: {
    request: GatewayRequest
    task: TaskSession
    /** The assignment as it was read before the student was asked, when it could be. */
    current: StudentAssignment | undefined
    result: { part: StudentAssignmentAgentPart; owedCount: number; now: StudentAssignment | undefined }
    assignmentTitle: string
    /** "Handed in Lab 4 · Task 2": the title, and what the output opens with. */
    said: string
    abort: AbortSignal
  }) {
    const { request, task, result } = input
    // Publish the confirmed hand-in before an advisory read can delay or interrupt the tool.
    JolliAssignmentCache.handedIn(request.identity, task.courseId, task.assignmentId, result.part, Date.now())
    const others = (value: StudentAssignment) =>
      projectAssignment({ id: task.courseId, code: "" }, value, new Map(), Date.now()).tasks.filter(
        (item) => item.partId !== task.partId,
      )
    const mayMatter = (value: StudentAssignment) =>
      result.owedCount === 0
        ? value.group?.ready !== undefined || openOptionalTasks({ tasks: others(value) }).length > 0
        : others(value).some(
            (item) => item.owed && !item.optional && item.chatsHandedIn === "several" && !item.handedInAt,
          )
    const after =
      !input.current || mayMatter(input.current)
        ? (result.now ?? (await reread(request, task, input.abort)))
        : undefined
    // The hand-in's own part is laid over the read, which may lag it, and the list is dropped either way.
    if (after) {
      JolliAssignmentCache.keep(request.identity, task.courseId, after, Date.now())
      JolliAssignmentCache.handedIn(request.identity, task.courseId, task.assignmentId, result.part, Date.now())
    }
    const left = after ? others(after) : []
    // Where a group waits for every member, the student's word alone may submit nothing and leave nothing out yet: taken
    // to be so unless what was read just now tells that nobody else is left.
    const standing =
      after?.group?.ready &&
      projectAssignment(
        { id: task.courseId, code: "" },
        after,
        new Map(),
        Date.now(),
        await viewer(request, knownViewer),
      )
    const ready = standing?.group?.ready
    const waits = (after ?? input.current)?.group?.ready !== undefined && ready?.waitingOn.length !== 0
    const optional = openOptionalTasks({ tasks: left })
    const skipped =
      optional.length > 0
        ? ` Optional, not ${optional.some(holdsChats) ? "submitted" : "handed in"}: ${optional.map(taskMention).join("; ")}. They are not needed to turn in. ${waits ? "Any still open when it is turned in is left out." : "Turning in now leaves them out."}`
        : ""
    const reflecting = left.filter(needsReflectionFirst)
    const goesIn = left.filter((item) => submitsWithTurnIn(item) && !needsReflectionFirst(item))
    const submits = [
      { tasks: goesIn.filter((item) => !item.everyChat), chats: "the chats handed in there" },
      { tasks: goesIn.filter((item) => item.everyChat), chats: "every chat started there, handed in or not" },
    ]
      .filter((group) => group.tasks.length > 0)
      .map(
        (group) =>
          ` ${waits ? "Once everyone in their group is ready, turning it in" : "Turning the assignment in"} also submits, with ${group.chats}: ${group.tasks.map(taskMention).join("; ")}.`,
      )
      .join("")
    const reflect =
      reflecting.length > 0
        ? ` To submit from its own chat, since it asks for a reflection: ${reflecting.map(taskMention).join("; ")}.`
        : ""
    const owedCount = Math.max(0, result.owedCount - goesIn.length)
    // It closed meanwhile, on a student who had said they're ready: there is nothing left to ask, or to wait for.
    if (owedCount === 0 && standing && readyTooLate(standing))
      return {
        title: input.said,
        output: `${input.said}. Tell the student: ${readyTooLateMessage(input.assignmentTitle)}`,
        metadata: { owedCount },
      }
    const ask = waits
      ? "whether they're ready to turn the whole assignment in: it is turned in once everyone in their group says so"
      : ready && ready.ready.length > 0
        ? "whether to turn the whole assignment in now: everyone else in their group is ready, so it is turned in at once"
        : "whether to turn the whole assignment in now"
    const next =
      ready?.said && ready.waitingOn.length > 0
        ? `the student has already said they're ready, so don't ask them again. Tell them: ${readyMessage(input.assignmentTitle, ready.waitingOn)} They can take that back on the web until then.`
        : `ask the student ${ask}.`
    return {
      title: input.said,
      output:
        owedCount === 0
          ? `${input.said}. No required tasks are left to hand in for ${input.assignmentTitle}: ${next}${submits}${skipped}`
          : `${input.said}. ${owedCount} required ${owedCount === 1 ? "task is" : "tasks are"} still to hand in for ${input.assignmentTitle}.${reflect}${submits}`,
      metadata: { owedCount },
    }
  }

  /**
   * SUBMITTING A TASK THAT TAKES SEVERAL CHATS: every chat as it was last handed in, and the task's one reflection.
   * Its preview cuts no chat and writes no summary; the summaries are made after the submit.
   *
   * ⚠ AT ONE THAT TAKES EVERY CHAT, all of them go in as they stood when the preview listed them, handed in before or
   * not. What is said in one while the student reads the preview stays out; one begun meanwhile refuses the submit.
   */
  async function submitSeveral(input: {
    request: GatewayRequest
    task: TaskSession
    current: StudentAssignment
    part: StudentAssignmentAgentPart
    reflection: string | undefined
    context: ToolContext
  }) {
    const { request, task, context } = input
    if (submittedChats(input.part))
      return "Nothing was submitted. This task is already submitted, so it takes no more chats unless the teacher reopens it. Tell the student."
    const every = takesEvery(input.part)
    if (!every && (input.part.handedInChats ?? []).length === 0)
      return "Nothing was submitted. No chat is handed in at this task yet, so there is nothing to submit. Hand in a chat first with jolli_hand_in_chat when the student asks, then submit the task."
    if (context.abort.aborted) return stopped(SUBMIT)
    const report = every ? await project(task, context.directory) : undefined
    const ids = {
      courseId: task.course.id,
      assignmentId: Number(task.assignmentId),
      partId: Number(task.partId),
      publicSessionId: context.sessionID,
      ...(input.reflection === undefined ? {} : { reflection: input.reflection }),
      ...(report === undefined ? {} : { project: report }),
    }
    const preview = await call(
      request,
      previewSubmitChats(request, ids).pipe(Effect.provide(FetchHttpClient.layer)),
      SUBMIT,
    )
    if (!preview.ok) return preview.told
    if (context.abort.aborted) return stopped(SUBMIT)

    const refused = await asked(SUBMIT, () =>
      context.ask({
        permission: SUBMIT_TASK_PERMISSION,
        patterns: every
          ? submitEveryChatLines(preview.value, input.part)
          : submitChatsLines(preview.value, input.part, context.sessionID),
        always: [taskApprovalKey(task.courseId, task.assignmentId, task.partId)],
        metadata: {
          courseId: task.courseId,
          assignmentId: task.assignmentId,
          partId: task.partId,
          // What tells a prompt this submits a task's chats, not one chat.
          chats: preview.value,
          ...(every && { everyChat: true }),
        },
      }),
    )
    if (refused !== undefined) return refused
    if (context.abort.aborted) return stopped(SUBMIT)

    const sent = await call(
      request,
      submitChats(request, ids, preview.value).pipe(Effect.provide(FetchHttpClient.layer)),
      SUBMIT,
      true,
    )
    if (!sent.ok && !sent.unsure) return sent.told
    const answered = sent.ok
      ? { ...sent.value, now: undefined }
      : await partNow(request, task, (part) => part?.submission !== null)
    if (!answered) return unconfirmed(SUBMIT)
    const part = answered.part
    const chats = takesSeveral(part) ? submittedChats(part) : undefined
    if (!takesSeveral(part) || !chats) return unreachable(SUBMIT)
    // At group work, a submit with no answer may have lost to a classmate's, which the task then reads as submitted by.
    if (answered.now?.group) {
      const viewerId = await viewer(request)
      JolliAssignmentCache.keep(request.identity, task.courseId, answered.now, Date.now())
      if (viewerId === undefined) return unconfirmed(SUBMIT)
      if (part.submission?.submittedBy !== viewerId) return submittedByClassmate(part.submission?.submittedByName)
    }
    const name = `${preview.value.assignmentTitle} · ${preview.value.taskTitle}`
    return handedInOutput({
      request,
      task,
      current: input.current,
      result: { part, owedCount: answered.owedCount, now: answered.now },
      assignmentTitle: preview.value.assignmentTitle,
      said: `Submitted ${name} with ${chats.length} ${chats.length === 1 ? "chat" : "chats"}`,
      abort: context.abort,
    })
  }

  return {
    tool: {
      [SUBMIT_TASK_PERMISSION]: tool({
        description: [
          "Hand in this assignment task: this chat up to now, with what the task asks for, for the student's teacher to review.",
          "At a task that takes several chats, it submits the task instead: every chat handed in goes in as it was last handed in, and the task takes no more. Hand in a chat with jolli_hand_in_chat while the student is still working, and submit only when they say they are done.",
          "At a task that takes every chat, submitting it hands in all the chats started from it, in a group every member's, whether handed in or not.",
          "Call it only when the student asks to hand the task in. Handing in is final unless their teacher reopens it.",
          "If the task asks for a reflection, ask the student the reflection question in the chat first, in your own message (never with the question tool), and wait for their answer. Pass their answer exactly as they typed it, or one passage of it, in `reflection` — never your own words.",
          "Call this tool on its own, not alongside other tools that ask for permission. The student sees exactly what will be handed in and approves it.",
          "If the result says nothing was handed in, tell the student why in your own words, with the next step it gives.",
          "If the result says no required tasks are left to hand in, ask the student about turning the whole assignment in, as the result words it; call jolli_turn_in_assignment only if they say yes. If it says they're already ready, don't ask: tell them whom it waits for. If it names optional tasks not handed in, tell the student they are optional and what the result says becomes of them.",
        ].join("\n"),
        args: {
          reflection: tool.schema
            .string()
            .optional()
            .describe(
              "The student's answer to the task's reflection question, word for word, when the task asks for one.",
            ),
        },
        async execute(args, context) {
          const task = await taskSessionOf(context.sessionID)
          if (!task) return NOT_A_TASK
          const request = await gateway(task)
          if (!request) return unreachable(HAND_IN)
          // A cached tool list may predate a teacher's change. Check the server before collecting
          // a project report or asking the student to approve disclosing any content.
          const current = await reread(request, task)
          const part = current?.parts.find((part) => String(part.id) === task.partId)
          if (current) JolliAssignmentCache.keep(request.identity, task.courseId, current, Date.now())
          if (part && isAgentPart(part) && !requiresExplicitSubmit(part)) {
            return COUNTS_ON_ITS_OWN
          }
          if (current && takesSeveral(part))
            return submitSeveral({ request, task, current, part, reflection: args.reflection, context })
          if (context.abort.aborted) return stopped(HAND_IN)
          const report = await project(task, context.directory)
          const ids = {
            courseId: task.course.id,
            assignmentId: Number(task.assignmentId),
            partId: Number(task.partId),
            publicSessionId: context.sessionID,
            ...(args.reflection === undefined ? {} : { reflection: args.reflection }),
            ...(report === undefined ? {} : { project: report }),
          }
          const preview = await call(
            request,
            previewHandIn(request, ids).pipe(Effect.provide(FetchHttpClient.layer)),
            HAND_IN,
          )
          if (!preview.ok) return preview.told
          // The preview can take a minute and a half; a turn stopped meanwhile must not ask, nor hand in.
          if (context.abort.aborted) return stopped(HAND_IN)

          const refused = await asked(HAND_IN, () =>
            context.ask({
              permission: SUBMIT_TASK_PERMISSION,
              patterns: handInLines(preview.value),
              always: [taskApprovalKey(task.courseId, task.assignmentId, task.partId)],
              metadata: {
                courseId: task.courseId,
                assignmentId: task.assignmentId,
                partId: task.partId,
                preview: preview.value,
              },
            }),
          )
          if (refused !== undefined) return refused
          if (context.abort.aborted) return stopped(HAND_IN)

          const handed = await call(
            request,
            handIn(request, { ...ids, throughSeq: preview.value.throughSeq }).pipe(
              Effect.provide(FetchHttpClient.layer),
            ),
            HAND_IN,
            true,
          )
          if (!handed.ok && !handed.unsure) return handed.told
          const result = handed.ok
            ? { ...handed.value, now: undefined }
            : await settleHandIn(request, task, context.sessionID)
          if (result === "unknown") return unconfirmed(HAND_IN)
          if (result === undefined) return unreachable(HAND_IN)
          if ("kind" in result) return handedInByClassmate(result.name)
          return handedInOutput({
            request,
            task,
            current,
            result,
            assignmentTitle: preview.value.assignmentTitle,
            said: `Handed in ${preview.value.assignmentTitle} · ${preview.value.taskTitle}`,
            abort: context.abort,
          })
        },
      }),
      [HAND_IN_CHAT_PERMISSION]: tool({
        description: [
          "At an assignment task that takes several chats, hand in this chat up to now, for the student's teacher. It does not submit the task, and handing the same chat in again replaces its earlier copy.",
          "Call it only when the student asks to hand this chat in. Call this tool on its own, not alongside other tools that ask for permission. The student sees exactly what will be handed in and approves it.",
          "If the result says nothing was handed in, tell the student why in your own words, with the next step it gives.",
          "Never tell the student a chat is handed in unless this tool's result or the task's own notes say so.",
        ].join("\n"),
        args: {},
        async execute(_args, context) {
          const task = await taskSessionOf(context.sessionID)
          if (!task) return NOT_A_TASK
          const request = await gateway(task)
          if (!request) return unreachable(HAND_IN)
          // A cached tool list may predate a teacher's change: the task as it stands now decides.
          const current = await reread(request, task)
          const part = current?.parts.find((part) => String(part.id) === task.partId)
          if (current) JolliAssignmentCache.keep(request.identity, task.courseId, current, Date.now())
          if (part && isAgentPart(part) && !requiresExplicitSubmit(part)) return COUNTS_ON_ITS_OWN
          // A task no longer there is left to the gateway, which says so.
          if (part && !takesSeveral(part))
            return "Nothing was handed in. This task takes one chat, which is handed in by submitting the task. Use jolli_submit_task when the student asks to hand it in."
          if (takesSeveral(part) && submittedChats(part))
            return "Nothing was handed in. This task is already submitted, so it takes no more chats unless the teacher reopens it. Tell the student."
          if (context.abort.aborted) return stopped(HAND_IN)
          const report = await project(task, context.directory)
          const ids = {
            courseId: task.course.id,
            assignmentId: Number(task.assignmentId),
            partId: Number(task.partId),
            publicSessionId: context.sessionID,
            ...(report === undefined ? {} : { project: report }),
          }
          const preview = await call(
            request,
            previewHandInChat(request, ids).pipe(Effect.provide(FetchHttpClient.layer)),
            HAND_IN,
          )
          if (!preview.ok) return preview.told
          if (context.abort.aborted) return stopped(HAND_IN)

          const refused = await asked(HAND_IN, () =>
            context.ask({
              permission: HAND_IN_CHAT_PERMISSION,
              // A task that couldn't be read is taken to show the teacher the chat: never less than it may.
              patterns: handInChatLines(
                preview.value,
                takesSeveral(part) ? part.turnIn : { transcript: true, summary: false },
              ),
              always: [taskApprovalKey(task.courseId, task.assignmentId, task.partId)],
              metadata: {
                courseId: task.courseId,
                assignmentId: task.assignmentId,
                partId: task.partId,
                preview: preview.value,
              },
            }),
          )
          if (refused !== undefined) return refused
          if (context.abort.aborted) return stopped(HAND_IN)

          const handed = await call(
            request,
            handInChat(request, ids, preview.value).pipe(Effect.provide(FetchHttpClient.layer)),
            HAND_IN,
            true,
          )
          if (!handed.ok && !handed.unsure) return handed.told
          const landedIn = (part: StudentAssignmentAgentPart) => {
            const standing = handedInStanding(part, context.sessionID, preview.value)
            return standing.landed && (handed.ok || !standing.replacedStands)
          }
          const answered = handed.ok
            ? { ...handed.value, now: undefined }
            : await partNow(request, task, (part) => !takesSeveral(part) || !!submittedChats(part) || landedIn(part))
          if (!answered) return unconfirmed(HAND_IN)
          if (answered.now) JolliAssignmentCache.keep(request.identity, task.courseId, answered.now, Date.now())
          if (!takesSeveral(answered.part)) return unreachable(HAND_IN)
          const standing = handedInStanding(answered.part, context.sessionID, preview.value)
          const by = answered.part.submission?.submittedByName
          const landed = landedIn(answered.part)
          if (!landed && standing.submitted) return submittedMeanwhile(by)
          if (!landed) return handed.ok ? unconfirmed(HAND_IN) : unreachable(HAND_IN)
          JolliAssignmentCache.handedIn(request.identity, task.courseId, task.assignmentId, answered.part, Date.now())
          const name = `${preview.value.assignmentTitle} · ${preview.value.taskTitle}`
          const read = answered.part.turnIn.transcript ? ": the teacher can read it up to this point" : ""
          return {
            title: `Handed in this chat for ${name}`,
            output: standing.submitted
              ? `This chat is handed in for ${name}, up to here${read}. The task has been submitted since${by ? ` by ${by}` : ""}, with this chat in it. Chats it was submitted with: ${standing.count}. It takes no more unless the teacher reopens it: tell the student.`
              : `This chat is handed in for ${name}, up to here${read}. The task is not submitted. Chats handed in at this task: ${standing.count}. ${takesEvery(answered.part) ? "Submitting it hands in every chat started from it, not only these. " : ""}Submit the task with jolli_submit_task only when the student says they are done.`,
            metadata: { chatsHandedIn: standing.count },
          }
        },
      }),
      [TURN_IN_PERMISSION]: tool({
        description: [
          "Turn in the assignment this chat's task belongs to, for the student's teacher to review. It needs every required task handed in first; optional tasks need not be.",
          "A required task that takes several chats, with chats handed in, is submitted by the turn-in itself, and so is one that takes every chat, with all of them — unless it asks for a reflection: that one is submitted from its own chat first.",
          "Where currentAssignment has groupReady, the group's work is turned in once every member says it's ready: this says the student is, and turns the work in only when they are the last. While others still have to say so, it needs no task handed in and submits none.",
          "Call it only after the student said yes to turning the assignment in, or said they are ready. The student sees what will be turned in and approves it.",
          "If the result says nothing was turned in, tell the student why in your own words, with the next step it gives.",
        ].join("\n"),
        args: {},
        async execute(_args, context) {
          const task = await taskSessionOf(context.sessionID)
          if (!task) return NOT_A_TASK
          const request = await gateway(task)
          if (!request) return unreachable(TURN_IN)
          const read = await call(
            request,
            fetchStudentAssignment(request, task.course.id, Number(task.assignmentId)).pipe(
              Effect.provide(FetchHttpClient.layer),
            ),
            TURN_IN,
          )
          if (!read.ok) return read.told
          // Whose word this is, where every member of the group has to say they're ready.
          const viewerId = read.value.group?.ready ? await viewer(request) : undefined
          if (context.abort.aborted) return stopped(TURN_IN)
          if (readyUnknown(read.value.group, viewerId)) return `Nothing was turned in. ${READY_UNKNOWN}`
          const projected = (value: StudentAssignment, who = viewerId) =>
            projectAssignment({ id: task.courseId, code: "" }, value, new Map(), Date.now(), who)
          const assignment = projected(read.value)
          /** What to tell a student who has said they're ready while others haven't; undefined otherwise. */
          const waiting = (value: typeof assignment) => {
            const ready = value.group?.ready
            if (!value.readyToTurnIn || !ready?.said || ready.waitingOn.length === 0) return undefined
            return [
              `Nothing is turned in yet. Tell the student: ${readyMessage(value.title, ready.waitingOn)} They can take that back on the web until then.`,
              ...(ready.workLeft ? [WORK_LEFT] : []),
            ].join(" ")
          }
          /** The same while the assignment isn't taking submissions, when nobody left can say they're ready. */
          const tooLate = (value: typeof assignment) => {
            if (!readyTooLate(value)) return undefined
            return {
              title: `${value.title} isn't turned in`,
              output: `Nothing is turned in. Tell the student: ${readyTooLateMessage(value.title)}`,
            }
          }
          const already = tooLate(assignment) ?? waiting(assignment)
          if (already) return already
          const blocked = turnInBlocker(assignment)
          if (blocked) return `Nothing was turned in. ${blocked}`

          const refused = await asked(TURN_IN, () =>
            context.ask({
              permission: TURN_IN_PERMISSION,
              // This chat's own task may go in without this chat: the lines say so.
              patterns: turnInLines(assignment, undefined, { partId: task.partId, sessionID: context.sessionID }),
              always: [assignmentApprovalKey(task.courseId, task.assignmentId)],
              metadata: {
                courseId: task.courseId,
                assignmentId: task.assignmentId,
                assignment,
                // The last member's word turns the work in, so theirs is asked as any turn-in is.
                ...(assignment.group?.ready?.confirm.turnsIn === false && { groupReady: true }),
              },
            }),
          )
          if (refused !== undefined) return refused
          if (context.abort.aborted) return stopped(TURN_IN)

          const turned = await call(
            request,
            turnInAssignment(request, {
              courseId: task.course.id,
              assignmentId: Number(task.assignmentId),
              // The tasks the student saw listed as submitted with this turn-in, at the chats shown.
              handIn: turnInHandIn(assignment),
              expectedGroup: turnInGroup(assignment),
            }).pipe(Effect.provide(FetchHttpClient.layer)),
            TURN_IN,
            true,
          )
          if (!turned.ok && !turned.unsure) return turned.told
          // A turn-in whose answer never came is settled the same way: read the assignment again.
          const now = turned.ok
            ? turned.value
            : await rereadFor(request, task, (value) => {
                const standing = projected(value)
                return standing.turnedIn || readyTooLate(standing) || waiting(standing) !== undefined
              })
          if (!now) {
            JolliAssignmentCache.forget(request.identity, task.courseId, task.assignmentId)
            return unconfirmed(TURN_IN)
          }
          // ⚠ AN ANSWER IS NOT A TURN-IN: at a group's work it may be that only the student's word was kept. The group
          // may also wait for every member only since the first read, which then never asked who the student is.
          if (now.progress.turnedInAt === null) {
            JolliAssignmentCache.keep(request.identity, task.courseId, now, Date.now())
            const who = viewerId ?? (now.group?.ready ? await viewer(request) : undefined)
            const standing = projected(now, who)
            const late = tooLate(standing)
            if (late) return late
            const said = waiting(standing)
            // With no answer, and no telling whose word is there, the student's may have been kept.
            if (!said && !turned.ok) return readyUnknown(now.group, who) ? unconfirmed(TURN_IN) : unreachable(TURN_IN)
            return {
              title: `Ready to turn in ${assignment.title}`,
              output: said ?? `Nothing is turned in yet. Tell the student: ${readyOnlyMessage(assignment.title)}`,
            }
          }
          JolliAssignmentCache.turnedIn(request.identity, task.courseId, now, Date.now())
          return { title: `Turned in ${assignment.title}`, output: `Turned in ${assignment.title}.` }
        },
      }),
    },
  }
}

/**
 * Ask the student, and answer what to tell the model when they said no — undefined when they approved.
 *
 * ⚠ THREE KINDS OF NO, ONE ANSWER. The student pressing Deny, Deny with a note, and a rule in their
 * config that denies these permissions all mean nothing was handed in. A note is passed on: it is the
 * student talking to the agent.
 *
 * ⚠ ANYTHING ELSE IS NOT A NO. The session being stopped, or a failure of the request itself, is
 * thrown on, so the turn ends as it would for any tool rather than the agent being told the student
 * declined.
 */
async function asked(act: Act, ask: () => Promise<void>) {
  try {
    await ask()
    return undefined
  } catch (error) {
    // A surface that cannot ask the student — a run, an editor over ACP — says where to hand in instead.
    if (error instanceof PermissionV1.CorrectedError && error.feedback === HAND_IN_ELSEWHERE) {
      return `Nothing was ${act.done}. ${HAND_IN_ELSEWHERE}`
    }
    if (error instanceof PermissionV1.CorrectedError && error.feedback.trim() !== "") {
      return `${declined(act)}\nThe student said: ${error.feedback}`
    }
    if (
      error instanceof PermissionV1.RejectedError ||
      error instanceof PermissionV1.CorrectedError ||
      error instanceof PermissionV1.DeniedError
    )
      return declined(act)
    throw error
  }
}
