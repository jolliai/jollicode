/**
 * A STUDENT'S ASSIGNMENTS IN JOLLI CODE: WHICH ARE TO DO, WHAT A TASK'S SESSION IS, AND WHAT A
 * HAND-IN ASKS THE STUDENT TO APPROVE.
 *
 * ⚠ ONE MODULE FOR EVERY SURFACE. The sidecar answers the desktop's Assignments and the TUI's
 * `/assignment` from {@link todoAssignments} and {@link projectAssignment}, the hand-in tools build
 * their permission request with {@link handInLines}, and both renderers ask
 * {@link isNeverAutoApproved} before they answer a request for the student. Three copies of any of
 * these would drift on exactly the cases that matter: what counts as due, and what may be approved
 * without the student.
 *
 * ⚠ THE GATEWAY DECIDES, THIS ONLY LISTS. Whether a task may start, take a turn or be handed in is
 * checked on the gateway every time; a list here that is a minute old offers something the gateway
 * then refuses, in words it chooses.
 */
import { Jolli } from "@opencode-ai/schema/jolli"
import { Effect, Option, Schema } from "effect"
import type {
  HandInChatPreview,
  HandInPreview,
  StudentAssignment,
  StudentAssignmentAgentPart,
  StudentAssignmentList,
  StudentAssignmentPart,
  SubmitChatsPreview,
} from "./api"
import {
  chatsToSubmitOf,
  everyChatTasks,
  isOptional,
  isParticipation,
  needsFirstHandIn,
  holdsChats,
  needsReflectionFirst,
  sharedAs,
  submitsWithTurnIn,
  taskMention,
} from "./assignment-actions"
import { groupReadyOf, groupTurnInLines, readyUnknown, WORK_LEFT } from "./group-ready"
import { groupChatWebUrl, orgScopedId, parseOrgScopedId } from "./org-scoped-id"

// ── A task's session ─────────────────────────────────────────────────────────────────────────────

/**
 * WHICH TASK A SESSION WAS STARTED FOR, AS THE START ROUTE RECORDED IT.
 *
 * ⚠ ITS OWN KEY, BESIDE `jolli`, AND SERVER-OWNED LIKE `jolliOpener`. Only the start route writes it,
 * from a start the gateway accepted; no metadata write may set, change or drop it. A client that could
 * would offer the hand-in tools in a session the gateway never bound to the task.
 *
 * ⚠ ONLY UNDER THE SESSION IT WAS WRITTEN FOR. A fork copies the metadata it rides in, and a fork is a
 * plain session: the gateway bound the task to the original's id, not the copy's. Carrying the id is
 * what tells them apart without the fork having to know about tasks.
 */
export const TASK_KEY = "jolliTask"

export type TaskBinding = {
  readonly assignmentId: string
  readonly partId: string
  /** The commit the project's HEAD was at when the session started; absent outside a repository. */
  readonly startHead?: string
}

type SessionLike = { id: string; parentID?: string | undefined; metadata?: Record<string, unknown> | undefined }

/** The task this session was started for, or undefined for any other session — a fork included. */
export function taskBindingOf(session: SessionLike | undefined): TaskBinding | undefined {
  const raw = session?.metadata?.[TASK_KEY]
  if (!session || !raw || typeof raw !== "object") return undefined
  const value = raw as { sessionID?: unknown; assignmentId?: unknown; partId?: unknown; startHead?: unknown }
  if (value.sessionID !== session.id) return undefined
  if (typeof value.assignmentId !== "string" || typeof value.partId !== "string") return undefined
  return {
    assignmentId: value.assignmentId,
    partId: value.partId,
    ...(typeof value.startHead === "string" ? { startHead: value.startHead } : {}),
  }
}

/**
 * Whether this session works on an assignment task: the session the task started, or a subagent somewhere
 * below one. Only the root's own task binding counts; copied or caller-supplied metadata on a child cannot
 * grant access. Missing parents and cycles fail closed. The gateway still decides which task a call is for.
 *
 * ⚠ ONLY A ROOT'S OWN BINDING, EVEN ON A SESSION THAT CARRIES ONE NAMING ITSELF. The start route creates
 * a task's own session without a parent, so a session with one is never a task's own, and the server
 * reads a call the same way: jolliedu's `taskSessionFor` walks to the root before it asks for an attempt.
 * Taking a child's binding here would offer tools the server then scopes to the root's task, or to none.
 *
 * ⚠ `read` CANNOT FAIL, SO A MISSING PARENT IS UNDEFINED RATHER THAN AN ERROR. A store that fails on a
 * missing row must catch that itself; passed through, it would take down the step that asked instead of
 * reading as "not a task session".
 */
export function inTaskSession<R>(
  session: SessionLike | undefined,
  read: (id: string) => Effect.Effect<SessionLike | undefined, never, R>,
): Effect.Effect<boolean, never, R> {
  const seen = new Set<string>()
  const rootIsTask = (current: SessionLike | undefined): Effect.Effect<boolean, never, R> => {
    if (current?.parentID === undefined) return Effect.succeed(taskBindingOf(current) !== undefined)
    if (seen.has(current.id)) return Effect.succeed(false)
    seen.add(current.id)
    return read(current.parentID).pipe(Effect.flatMap(rootIsTask))
  }
  return rootIsTask(session)
}

/**
 * A NEW SESSION TO BE STARTED FOR A TASK, AS BOTH RENDERERS STAGE IT: who it is with, which task, and
 * how the composer names it ("Lab 4: Linked lists · Task 2").
 */
export type TaskDraft = {
  readonly courseId: string
  readonly assistantId: string
  readonly assignmentId: string
  readonly partId: string
  readonly label: string
}

/**
 * The draft a task of this assignment starts from; undefined for a task with no agent, never started here.
 *
 * ⚠ `title` IS THE TASK'S AS THE RENDERER WORDS IT. The desktop translates "Task 2", and its composer
 * must name the task as the dialog and the session header beside it do.
 */
export function taskDraftOf(
  assignment: Jolli.Assignment,
  task: Jolli.AssignmentTask,
  title = task.title,
): TaskDraft | undefined {
  if (task.assistantId === null || task.workBlocked === true || task.orderWait !== undefined) return undefined
  return {
    courseId: assignment.courseId,
    assistantId: task.assistantId,
    assignmentId: assignment.id,
    partId: task.partId,
    label: taskLabel(assignment.title, title),
  }
}

/**
 * HOW A TASK IS NAMED BESIDE ITS COMPOSER: "Lab 4: Linked lists · Task 2". The draft's label and a
 * started session's header are both this, so the line does not change when the session starts.
 */
export function taskLabel(assignmentTitle: string, taskTitle: string) {
  return `${assignmentTitle} · ${taskTitle}`
}

/** The record the start route writes under {@link TASK_KEY}. */
export function taskRecord(sessionID: string, task: TaskBinding) {
  return { sessionID, ...task }
}

// ── The TODO list ────────────────────────────────────────────────────────────────────────────────

/** A course the student takes, as the list reads it. */
export type StudentCourse = { readonly id: string; readonly code: string }

/**
 * THE ASSIGNMENTS TO DO, ACROSS THE STUDENT'S COURSES, DUE SOONEST FIRST.
 *
 * ⚠ "TO DO" IS THE GATEWAY'S `todo` GROUP LESS WHAT CANNOT TAKE WORK: a closed one, and one past a due
 * date it stops at. Both would be refused at the first turn, so listing them would offer a Start the
 * student cannot use.
 *
 * ⚠ AND ONLY ONE WITH A JOLLI CODE TASK. An assignment worked wholly on the web has nothing to start
 * here; the web lists it.
 */
export function todoAssignments(
  lists: ReadonlyArray<{ course: StudentCourse; list: StudentAssignmentList }>,
  now: number,
): Jolli.AssignmentSummary[] {
  return lists
    .flatMap(({ course, list }) =>
      list.todo
        .filter((item) => item.status === "published")
        .filter((item) => !pastStop(item, now))
        .filter((item) => (item.tasks ?? []).some((task) => task.workedIn === "jolli_code"))
        .map((item) => ({
          id: String(item.id),
          courseId: course.id,
          courseCode: course.code,
          title: item.title,
          dueAt: item.dueAt,
          stopAtDue: item.stopAtDue,
          // Every kind's tasks, as the assignment's dialog counts them: `tasks` holds the agent ones alone.
          tasksHandedIn: item.progress.partsSubmitted,
          tasksTotal: item.progress.partsTotal,
          ...(item.progress.optionalTotal
            ? { optionalHandedIn: item.progress.optionalSubmitted ?? 0, optionalTotal: item.progress.optionalTotal }
            : {}),
        })),
    )
    .toSorted(byDue)
}

function pastStop(item: { dueAt: string | null; stopAtDue: boolean }, now: number) {
  if (!item.stopAtDue || item.dueAt === null) return false
  const due = Date.parse(item.dueAt)
  return Number.isFinite(due) && due <= now
}

/** Due soonest first; no due date last; then by title, so the order does not shuffle between reads. */
function byDue(left: Jolli.AssignmentSummary, right: Jolli.AssignmentSummary) {
  const a = left.dueAt === null ? Number.POSITIVE_INFINITY : Date.parse(left.dueAt)
  const b = right.dueAt === null ? Number.POSITIVE_INFINITY : Date.parse(right.dueAt)
  if (a !== b) return a < b ? -1 : 1
  return left.title.localeCompare(right.title)
}

// ── One assignment ───────────────────────────────────────────────────────────────────────────────

/** A session that is on this machine, as the projection needs it. */
export type LocalSession = { readonly directory: string; readonly updated: number }

/**
 * ONE ASSIGNMENT, AS THE ASSIGNMENT DIALOG READS IT.
 *
 * ⚠ `local` IS THE NEWEST OF THE TASK'S SESSIONS THAT IS HERE. The gateway lists every session a task
 * was started under, from every machine the student used; only one on this machine can be continued,
 * and continuing beats starting again because a task takes one session handed in.
 *
 * ⚠ THE HANDED-IN SESSION IS NAMED BY ID, so a session's header can say "Handed in" by comparing its
 * own id rather than asking anything else.
 *
 * ⚠ AT GROUP WORK, ONLY THE VIEWER'S OWN SESSIONS ARE THEIRS TO CONTINUE. The gateway lists only the viewer's own
 * sessions at a group's task, and the handed-in one only when it is theirs, so `handedInSessionID` is null when a
 * classmate handed in: `handedInByClassmate` says so, and `handedInByName` who. The viewer filter here is a second guard,
 * for a gateway that lists more. `viewerId` is the signed-in user's id; without it, every listed session counts, and a
 * hand-in is a classmate's only when the gateway marks it as another member's session.
 */
export function projectAssignment(
  course: StudentCourse,
  assignment: StudentAssignment,
  locals: ReadonlyMap<string, LocalSession>,
  now: number,
  viewerId?: number,
  webOrigin?: string,
): Jolli.Assignment {
  // A task's assistant lives in its course's org, so its id names that org as the course's does.
  const org = parseOrgScopedId(course.id)?.org
  const stopped =
    assignment.status !== "published" ||
    pastStop(assignment, now) ||
    (assignment.opensAt !== null && Date.parse(assignment.opensAt) > now)
  // A blank name would read "Submit first."; the waited-on task's place in the list still names it.
  const orderWaitOf = (wait: Jolli.TaskOrderWait | null | undefined) => {
    if (!wait) return {}
    const index = assignment.parts.findIndex((part) => part.id === wait.taskId)
    const taskName = wait.taskName.trim() || (index >= 0 ? `Task ${index + 1}` : wait.taskName)
    return { orderWait: { taskId: wait.taskId, taskName } }
  }
  const tasks = assignment.parts.map((part, index): Jolli.AssignmentTask => {
    // A task without a date of its own is due with the assignment. One with its own stops there too.
    const dueAt = part.dueAt === undefined ? assignment.dueAt : part.dueAt
    const closed = stopped || pastStop({ dueAt, stopAtDue: assignment.stopAtDue }, now)
    if (!isAgentPart(part)) {
      return {
        partId: String(part.id),
        title: `Task ${index + 1}`,
        name: part.name,
        assistantId: null,
        assistantBlurb: null,
        place: "web",
        ...(closed && { workBlocked: true }),
        dueAt,
        handedInAt: part.submission?.submittedAt ?? null,
        handedInSessionID: null,
        owed: part.owed,
        ...(part.missed && { missed: true as const }),
        ...(part.optional && { optional: true }),
        ...orderWaitOf(part.orderWait),
        local: null,
        elsewhere: false,
      }
    }
    const place = part.workedIn === "jolli_code" ? ("jolli_code" as const) : ("web" as const)
    const explicit = requiresExplicitSubmit(part)
    const completionKind = part.submission?.completionKind ?? "hand_in"
    const handedIn =
      completionKind === "hand_in" && part.submission
        ? part.attempts.find((attempt) => attempt.id === part.submission?.attemptId && isOwnAttempt(attempt, viewerId))
        : undefined
    const sessions =
      place === "jolli_code"
        ? part.attempts.filter((attempt) => isOwnAttempt(attempt, viewerId)).map((attempt) => attempt.conversationId)
        : []
    // Whether a classmate handed it in, at group work, and who: the viewer's own reads "Handed in". The gateway's
    // `othersSession` says so outright for a member's own Jolli Code session; otherwise the viewer's id decides, and an
    // unknown viewer (their profile could not be read) is told of no classmate rather than shown their own as one. The
    // gateway names the member, who may have left the group since; the group's list is the fallback for an older one. A
    // classmate it can't name (deactivated, or purged) still reads as a classmate's hand-in, never as the viewer's.
    const submittedBy = assignment.group ? part.submission?.submittedBy : undefined
    const byClassmate =
      part.submission?.othersSession === true ||
      (viewerId !== undefined && submittedBy !== undefined && submittedBy !== null && submittedBy !== viewerId)
    const handedInByName = !byClassmate
      ? undefined
      : part.submission?.submittedByName !== undefined
        ? (part.submission.submittedByName ?? undefined)
        : (assignment.group?.members.find((member) => member.id === submittedBy)?.name ?? undefined)
    const here = sessions
      .flatMap((sessionID) => {
        const found = locals.get(sessionID)
        return found ? [{ sessionID, ...found }] : []
      })
      .toSorted((a, b) => b.updated - a.updated)[0]
    const chatID =
      part.groupChatId != null && org
        ? Option.getOrNull(Schema.decodeUnknownOption(Jolli.GroupChatID)(orgScopedId(org, part.groupChatId)))
        : null
    // A task that takes several chats: those handed in, and once it is submitted those it was submitted with. Each of
    // the viewer's own is named by its session, so a session's header can say it is handed in.
    const several = place === "jolli_code" && takesSeveralChats(part)
    const every = several && part.chatsHandedIn === "every"
    const chats = several
      ? (part.submission?.chats ?? part.handedInChats ?? []).map((chat) => handedInChatOf(chat, part, viewerId))
      : undefined
    const sharedCards = sharedCardsOf(part)
    const notHandedIn =
      several && !every && part.submission === null
        ? part.attempts
            .filter(
              (attempt) =>
                attempt.countedAt !== null &&
                isOwnAttempt(attempt, viewerId) &&
                !part.handedInChats?.some((chat) => chat.attemptId === attempt.id) &&
                // Shared into the group's chat, it goes in with that.
                !sharedCards?.some((card) => card.sessionID === attempt.conversationId),
            )
            .map((attempt) => attempt.conversationId)
        : []
    return {
      partId: String(part.id),
      title: `Task ${index + 1}`,
      name: part.assistantName,
      assistantId: orgScopedId(org, part.assistantId),
      assistantBlurb: part.assistantBlurb,
      place,
      ...(!explicit || completionKind === "participation" || closed || part.assistantStatus !== "live"
        ? {
            requiresExplicitSubmit: explicit,
            completionKind,
            workBlocked:
              closed ||
              part.assistantStatus !== "live" ||
              (part.submission !== null && (explicit || assignment.progress.turnedInAt !== null)),
          }
        : {}),
      dueAt,
      handedInAt: part.submission?.submittedAt ?? null,
      handedInSessionID: place === "jolli_code" ? (handedIn?.conversationId ?? null) : null,
      ...(byClassmate ? { handedInByClassmate: true as const } : {}),
      ...(handedInByName === undefined ? {} : { handedInByName }),
      ...(chats === undefined
        ? {}
        : {
            chatsHandedIn: "several" as const,
            handedInChats: chats,
            ...(part.turnIn.reflection && { submitNeedsReflection: true as const }),
            ...(part.turnIn.summary && { submitMakesSummary: true as const }),
            ...(notHandedIn.length > 0 && { chatsNotHandedIn: notHandedIn }),
            ...(every && { everyChat: true as const }),
            ...(every &&
              part.submission === null && {
                chatsToSubmit: (part.chatsToSubmit ?? []).map((chat) => handedInChatOf(chat, part, viewerId)),
              }),
          }),
      // The group's task chat, named in the course's org as every chat is. One whose org can't be named reads as not
      // opened yet: opening it asks the gateway, which answers the chat that is there.
      ...(part.groupChatId === undefined ? {} : { groupChatID: chatID }),
      ...(chatID && webOrigin ? { groupChatUrl: groupChatWebUrl(webOrigin, chatID) } : {}),
      ...(sharedCards === undefined ? {} : { sharedCards }),
      owed: part.owed,
      ...(part.missed && { missed: true as const }),
      ...(part.optional && { optional: true }),
      ...orderWaitOf(part.orderWait),
      local: here ? { sessionID: here.sessionID, directory: here.directory } : null,
      elsewhere: sessions.some((sessionID) => !locals.has(sessionID)),
    }
  })
  const required = tasks.filter(isRequired)
  const optional = tasks.filter(isOptional)
  const turnedIn = assignment.progress.turnedInAt !== null
  const ready = groupReadyOf(assignment.group, viewerId)
  // ⚠ AS THE GATEWAY'S `turnInNeedsMet`: an assignment of optional tasks alone needs one of them in, so
  // turning in is never offered with nothing done. One with no task at all, a reading, needs nothing.
  // A task that takes several chats, with chats handed in, is submitted by the turn-in itself — unless it asks for a
  // reflection, which only its own session can bring.
  const needsMet =
    required.every((task) => task.handedInAt !== null || (submitsWithTurnIn(task) && !needsReflectionFirst(task))) &&
    !needsFirstHandIn({ tasks })
  const open = !turnedIn && !stopped
  return {
    id: String(assignment.id),
    courseId: course.id,
    courseCode: course.code,
    title: assignment.title,
    description: assignment.description,
    dueAt: assignment.dueAt,
    stopAtDue: assignment.stopAtDue,
    authorName: assignment.authorName,
    ...(assignment.group
      ? {
          group: {
            name: assignment.group.name,
            members: assignment.group.members.flatMap((member) => (member.name ? [member.name] : [])),
            ...(ready && {
              ready: {
                ...ready,
                ...(open && !needsMet && { workLeft: true as const }),
                confirm: {
                  id: assignment.group.id,
                  memberIds: assignment.group.members.map((member) => member.id),
                  turnsIn: ready.waitingOn.length === 0,
                },
              },
            }),
            ...(open && readyUnknown(assignment.group, viewerId) && { readyUnknown: true as const }),
          },
        }
      : {}),
    tasksHandedIn: required.filter((task) => task.handedInAt !== null).length,
    tasksTotal: required.length,
    ...(optional.length > 0
      ? { optionalHandedIn: optional.filter((task) => task.handedInAt !== null).length, optionalTotal: optional.length }
      : {}),
    turnedIn,
    // Where a group waits for every member, one who isn't the last only says they're ready, whatever is left to submit;
    // whether they have already is `group.ready`'s to say.
    readyToTurnIn:
      open &&
      !readyUnknown(assignment.group, viewerId) &&
      ((ready !== undefined && ready.waitingOn.length > 0) || needsMet),
    tasks,
  }
}

/**
 * The student's own sessions shared into the task's group chat. A card's session is its own conversation on the gateway,
 * whose public id is the id this client gave it.
 */
function sharedCardsOf(part: Pick<StudentAssignmentAgentPart, "myCards">) {
  return part.myCards?.map((card) =>
    card.state === "live"
      ? { sessionID: card.publicSessionId, state: "live" as const }
      : {
          sessionID: card.publicSessionId,
          state: "frozen" as const,
          ...(card.frozenAt === undefined ? {} : { frozenAt: card.frozenAt }),
        },
  )
}

/**
 * One chat handed in at a task that takes several, or still to be submitted, as every surface reads it: the viewer's
 * own named by its local session, a classmate's own at group work by whose it is alone.
 */
function handedInChatOf(
  chat: SubmitChatsPreview["chats"][number],
  part: StudentAssignmentAgentPart,
  viewerId: number | undefined,
): Jolli.AssignmentHandedInChat {
  const others = chat.othersSession === true
  const own = others
    ? undefined
    : part.attempts.find((attempt) => attempt.id === chat.attemptId && isOwnAttempt(attempt, viewerId))
  const project = !others && chat.project ? projectLine(chat.project) : ""
  return {
    sessionID: own?.conversationId ?? null,
    attemptId: chat.attemptId,
    throughSeq: chat.throughSeq,
    handedInAt: chat.handedInAt,
    title: chat.title,
    messageCount: chat.messageCount,
    newerMessages: chat.newerMessages,
    ...(others && { othersSession: true as const }),
    ...(others && chat.ownerName ? { byName: chat.ownerName } : {}),
    ...(chat.lastActivityAt ? { lastActivityAt: chat.lastActivityAt } : {}),
    ...(project && { project }),
  }
}

/** Whether the student must hand a task in before turning the assignment in: owed, and not optional. */
function isRequired(task: Pick<Jolli.AssignmentTask, "owed" | "optional">) {
  return task.owed && task.optional !== true
}

/**
 * Every session id the assignment's Jolli Code tasks were started under, for the local lookup: at group work only the
 * viewer's own, since another member's session is on their machine.
 */
export function taskSessionIDs(assignment: StudentAssignment, viewerId?: number) {
  return assignment.parts
    .filter(isAgentPart)
    .filter((part) => part.workedIn === "jolli_code")
    .flatMap((part) =>
      part.attempts.filter((attempt) => isOwnAttempt(attempt, viewerId)).map((attempt) => attempt.conversationId),
    )
}

/** Whether an attempt is the viewer's: any at an individual's task, only those they started at a group's. */
function isOwnAttempt(attempt: { readonly startedBy?: number | null }, viewerId: number | undefined) {
  return (
    viewerId === undefined ||
    attempt.startedBy === undefined ||
    attempt.startedBy === null ||
    attempt.startedBy === viewerId
  )
}

/**
 * Whether a part takes several chats, handing in a chat and submitting the task being two steps: also when submitting
 * it takes every chat started from it, handed in before or not.
 */
export function takesSeveralChats(part: Pick<StudentAssignmentAgentPart, "chatsHandedIn">) {
  return part.chatsHandedIn === "several" || part.chatsHandedIn === "every"
}

/** The current task mode comes from its delivery settings, independently of a prior receipt. */
export function requiresExplicitSubmit(part: Pick<StudentAssignmentAgentPart, "turnIn">) {
  return part.turnIn.transcript || part.turnIn.summary || part.turnIn.reflection
}

/**
 * WHETHER A PART IS AN AGENT'S, AND SO MAY BE WORKED HERE.
 *
 * ⚠ BY ITS AGENT, NOT ITS `kind`, which a server that predates task kinds leaves out of an agent part.
 */
export function isAgentPart(part: StudentAssignmentPart): part is StudentAssignmentAgentPart {
  return "assistantId" in part
}

/**
 * Whether this session is the one handed in for its task, as the assignment read last says. A child
 * session asks with its root's id.
 */
export function handedInBy(assignment: Jolli.Assignment | undefined, task: TaskBinding, sessionID: string) {
  const found = assignment?.tasks.find((item) => item.partId === task.partId)
  if (!found || found.completionKind === "participation") return false
  // A task that takes several chats is handed in once it is submitted, with every chat it then holds.
  if (found.chatsHandedIn === "several")
    return !!found.handedInAt && (found.handedInChats ?? []).some((chat) => chat.sessionID === sessionID)
  return found.handedInSessionID === sessionID
}

/** One assignment as the sidecar answered it, or why it could not. */
export type AssignmentRead =
  | { status: "ok"; assignment: Jolli.Assignment }
  | { status: "refused"; message: string }
  | { status: "unreachable" }

/** A sidecar answer as a renderer reads it: no answer, or an `ok` without an assignment, is unreachable. */
export function toRead(data: Jolli.AssignmentAnswer | undefined): AssignmentRead {
  if (!data || data.status === "unreachable") return { status: "unreachable" }
  if (data.status === "refused") return { status: "refused", message: data.message ?? "" }
  return data.assignment ? { status: "ok", assignment: data.assignment } : { status: "unreachable" }
}

// ── The hand-in permissions ──────────────────────────────────────────────────────────────────────

/**
 * The permission the hand-in tool asks for: handing one task's session in — or, at a task that takes several chats,
 * submitting the task with the chats handed in.
 */
export const SUBMIT_TASK_PERMISSION = "jolli_submit_task"
/** The permission handing in one chat asks for, at a task that takes several: the task is not submitted by it. */
export const HAND_IN_CHAT_PERMISSION = "jolli_hand_in_chat"
/** The permission the turn-in tool asks for: turning the whole assignment in. */
export const TURN_IN_PERMISSION = "jolli_turn_in_assignment"

/** All of them: the tools that ask for them are named after them, and offered only in a task's own session. */
export const HAND_IN_PERMISSIONS: ReadonlySet<string> = new Set([
  SUBMIT_TASK_PERMISSION,
  HAND_IN_CHAT_PERMISSION,
  TURN_IN_PERMISSION,
])

/**
 * WHETHER A PERMISSION MAY ONLY EVER BE ANSWERED BY THE STUDENT'S OWN CLICK.
 *
 * ⚠ EVERY AUTO-APPROVAL ASKS THIS FIRST — a session's auto-accept, a batch approval of what is
 * pending, `--auto`, `--yolo`, a non-interactive run. Handing work in is final unless the teacher
 * reopens it, so what makes it count is that the student approved it; an approval nobody clicked is
 * not one.
 */
export function isNeverAutoApproved(permission: string) {
  return HAND_IN_PERMISSIONS.has(permission)
}

/**
 * WHAT A TERMINAL SAYS OVER A HAND-IN'S PERMISSION REQUEST: its title, and what its "always" covers.
 * The TUI's prompt and `run`'s share these; the desktop words them through its own translations.
 */
export const HAND_IN_PROMPT = {
  [SUBMIT_TASK_PERMISSION]: {
    title: "Submit task — final unless your teacher reopens it.",
    always: "This applies to this task only. You'll still be asked each time it is handed in.",
  },
  [HAND_IN_CHAT_PERMISSION]: {
    // What the teacher can read of it depends on the task: the request's own lines say.
    title: "Hand in chat — doesn't submit the task.",
    always: "This applies to this task only. You'll still be asked each time a chat is handed in.",
  },
  [TURN_IN_PERMISSION]: {
    title: "Turn in assignment — your teacher can review it once it's turned in.",
    always: "This applies to this assignment only. You'll still be asked to turn it in.",
  },
} as const

/**
 * A hand-in request's words in a terminal, or undefined for any other request. At a task that takes several chats a
 * submit sends the chats already handed in, which its request carries as `chats`, and the title says so — or, at one that
 * takes every chat, with `everyChat`, each one started from it. A turn-in with `groupReady` is one member's word at a
 * group's work that waits for all of them.
 */
export function handInPromptOf(request: { permission: string; metadata?: Record<string, unknown> }) {
  if (request.permission === SUBMIT_TASK_PERMISSION)
    return request.metadata?.chats
      ? {
          ...HAND_IN_PROMPT[SUBMIT_TASK_PERMISSION],
          title: request.metadata.everyChat
            ? "Submit task — submits every chat started from it. Final unless your teacher reopens it."
            : "Submit task — submits the chats handed in. Final unless your teacher reopens it.",
        }
      : HAND_IN_PROMPT[SUBMIT_TASK_PERMISSION]
  if (request.permission === HAND_IN_CHAT_PERMISSION) return HAND_IN_PROMPT[HAND_IN_CHAT_PERMISSION]
  if (request.permission === TURN_IN_PERMISSION)
    return request.metadata?.groupReady
      ? {
          ...HAND_IN_PROMPT[TURN_IN_PERMISSION],
          title: "Turn in assignment — turns it in for your group once everyone is ready.",
        }
      : HAND_IN_PROMPT[TURN_IN_PERMISSION]
  return undefined
}

/**
 * WHAT A SURFACE THAT CANNOT ASK THE STUDENT ANSWERS A HAND-IN WITH — a non-interactive run, or an
 * editor over ACP. Passed to the agent as the student's word, so it says where to go instead.
 */
export const HAND_IN_ELSEWHERE =
  "Handing work in needs the student's own approval, which can't be given here. Hand it in from the Jolli Code desktop app or the jollicode terminal."

/**
 * WHAT "ALLOW ALWAYS" REMEMBERS FOR A HAND-IN: THIS ONE TASK, AND NOTHING THAT MATCHES ANOTHER.
 *
 * ⚠ NO WILDCARD, AND NEVER ONE OF THE REQUEST'S OWN LINES. The permission service approves later
 * requests whose every line matches what was remembered; a key no line can equal means a later
 * hand-in, with its own lines, is asked again.
 */
export function taskApprovalKey(courseId: string, assignmentId: string, partId: string) {
  return `course ${courseId} assignment ${assignmentId} task ${partId}`
}

/** The same, for turning one assignment in. */
export function assignmentApprovalKey(courseId: string, assignmentId: string) {
  return `course ${courseId} assignment ${assignmentId}`
}

/** The longest line a hand-in request carries, the reflection excepted. */
const MAX_LINE = 300

/** The longest a chat's title is quoted in one. */
const MAX_TITLE = 80

/**
 * THE LINES A HAND-IN'S PERMISSION REQUEST SHOWS THE STUDENT, IN ORDER, THE REFLECTION LAST.
 *
 * ⚠ FROM THE GATEWAY'S PREVIEW, NEVER FROM THE MODEL. What the student approves must be what is
 * handed in, so every line is read off what the gateway said it would keep.
 *
 * ⚠ THE REFLECTION WHOLE. The student is the last to read it before their teacher does.
 */
export function handInLines(preview: HandInPreview, locale?: string): string[] {
  const chat = preview.includes.summary
    ? preview.summary?.kind === "ready"
      ? "with an AI summary"
      : "without an AI summary (it could not be written)"
    : undefined
  return [
    [
      preview.assignmentTitle,
      preview.taskTitle,
      ...(preview.dueAt ? [`due ${shortDay(preview.dueAt, locale)}`] : []),
      preview.staffLabel,
    ].join(" · "),
    ...(preview.includes.transcript || preview.includes.summary
      ? [
          [`This chat up to now: ${preview.messageCount} ${preview.messageCount === 1 ? "message" : "messages"}`, chat]
            .filter(Boolean)
            .join(", "),
        ]
      : []),
    ...(preview.project ? [`Project: ${projectLine(preview.project)}`] : []),
    ...groupLines(preview),
    ...(preview.reflection !== null ? [`Reflection: “${preview.reflection}”`] : []),
  ].map((line, index, lines) => (index === lines.length - 1 && preview.reflection !== null ? line : clip(line)))
}

/**
 * AT A GROUP'S TASK, WHAT THE HAND-IN TAKES BEYOND THIS SESSION: whom it is handed in for, what was written in the group
 * chat and the sessions shared into it, each session that goes in as it stood rather than as it stands, and who shared
 * none.
 * Nothing for an individual's task, or from a gateway that names no group; only whom it is for from one that names the
 * group but not what it shares, which hands in nothing beside the session.
 *
 * ⚠ NEVER A REFUSAL. A member who shared nothing, or wrote on after their session was frozen, is told, not waited for:
 * the group decides who hands in and when.
 */
function groupLines(preview: Pick<HandInPreview, "group" | "sharedSessions" | "notShared">): string[] {
  const group = preview.group
  if (!group) return []
  const members = group.members.map((member) => member.name || "a group member").join(", ")
  const forGroup = `For your group: ${group.name}${members ? ` (${members})` : ""}`
  const shared = preview.sharedSessions
  if (shared === undefined) return [forGroup]
  // One name per person: two members of the same name, or two without one, are still two.
  const owners = [
    ...new Map(
      shared.map((session) => [session.ownerId, session.yours ? "you" : session.ownerName || "a group member"]),
    ).values(),
  ]
  const nameOf = (id: number) => group.members.find((member) => member.id === id)?.name || "a group member"
  return [
    forGroup,
    owners.length > 0
      ? `With it, as they stand when it is handed in: what was written in the group chat, and ${shared.length === 1 ? "the session" : "the sessions"} ${listed(owners)} shared`
      : "With it, as it stands when it is handed in: what was written in the group chat",
    // Every frozen one, with nothing written since too: its owner may write while this request is open, and that goes
    // no further than the freeze either.
    ...shared
      .filter((session) => session.state !== "live")
      .map((session) => {
        const count = session.newerMessages ?? 0
        const whose = session.yours ? "Your" : `${session.ownerName || "A group member"}'s`
        const title = session.title ? ` ${quoted(session.title)}` : ""
        const at = session.frozenAt ? ` on ${shownInstant(session.frozenAt)}` : ""
        const sharer = session.yours ? "you share" : `${session.ownerName || "its owner"} shares`
        const left =
          count > 0
            ? `${count} newer ${count === 1 ? "message is" : "messages are"} left out`
            : "anything written in it after that is left out"
        return `${whose} session${title} goes in as it stood${at}: ${left} unless ${sharer} it again`
      }),
    ...(preview.notShared && preview.notShared.length > 0
      ? [`Not shared: ${listed(preview.notShared.map(nameOf))} (only their messages in the group chat go with it)`]
      : []),
  ]
}

/** "Ana", "Ana and Ben", "Ana, Ben and Chen". */
function listed(names: readonly string[]) {
  return names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`
}

/** "Dec 8, 2:00 PM", on this machine's clock. */
function shownInstant(iso: string) {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
}

/** "github.com/cs310/lab4 · main · 3 commits (1 not pushed) · PR #3". */
export function projectLine(project: NonNullable<HandInPreview["project"]>) {
  const unpushed = project.commits.filter((commit) => !commit.pushed).length
  // With no remote reported, the link alone says which repository a pull request is in. Each repository is named once:
  // the line is cut when it runs long, and what the student approves must not be cut off with it.
  const repositoryOf = (pull: { url: string }) =>
    project.remoteUrl ? "" : shownRemote(pull.url).replace(/(\/-)?\/[^/]+\/\d+$/, "")
  return [
    ...(project.remoteUrl ? [shownRemote(project.remoteUrl)] : []),
    ...(project.branch ? [project.branch] : []),
    ...(project.commits.length > 0
      ? [
          `${project.commits.length} ${project.commits.length === 1 ? "commit" : "commits"}` +
            (unpushed > 0 ? ` (${unpushed} not pushed)` : ""),
        ]
      : []),
    ...[...new Set(project.pullRequests.map(repositoryOf))].map((repository) => {
      const numbers = project.pullRequests.flatMap((pull) =>
        repositoryOf(pull) === repository ? [`#${pull.number}`] : [],
      )
      return `PR ${numbers.join(", ")}${repository && ` (${repository})`}`
    }),
  ].join(" · ")
}

/** "Lab 4 · Task 2 · due Oct 24 · Prof. Okafor": what every hand-in's request opens with. */
function headingLine(
  preview: Pick<HandInChatPreview, "assignmentTitle" | "taskTitle" | "dueAt" | "staffLabel">,
  locale?: string,
) {
  return [
    preview.assignmentTitle,
    preview.taskTitle,
    ...(preview.dueAt ? [`due ${shortDay(preview.dueAt, locale)}`] : []),
    preview.staffLabel,
  ].join(" · ")
}

function countOf(count: number, one: string, many: string) {
  return `${count} ${count === 1 ? one : many}`
}

/**
 * THE LINES HANDING IN ONE CHAT SHOWS, AT A TASK THAT TAKES SEVERAL: what it is, this chat up to now, the copy it
 * replaces, and what is already handed in. From the gateway's preview, never from the model.
 *
 * ⚠ IT SAYS THE TASK IS NOT SUBMITTED BY IT. The student approves one chat going to their teacher; the task is still
 * theirs to submit — or, at group work, any member's, with this chat in it.
 *
 * ⚠ AND WHETHER THE TEACHER CAN READ IT, by what the task asks for: one that doesn't ask for the chat shows staff that
 * it is handed in, never what was said.
 */
export function handInChatLines(
  preview: HandInChatPreview,
  asks: Pick<StudentAssignmentAgentPart["turnIn"], "transcript" | "summary">,
  locale?: string,
): string[] {
  const replaced = preview.replaces
  const already = preview.alreadyHandedIn.length
  const others = preview.alreadyHandedIn.filter((chat) => chat.othersSession === true).length
  return [
    headingLine(preview, locale),
    `This chat up to now: ${countOf(preview.messageCount, "message", "messages")}`,
    asks.transcript
      ? "Your teacher can read it up to here."
      : `This task doesn't ask for the chat itself, so handing it in doesn't show it to your teacher${asks.summary ? ". An AI summary of it is made for them once the task is submitted" : ""}.`,
    ...(replaced
      ? [
          replaced.messageCount === null
            ? `This chat was handed in ${shortDay(replaced.handedInAt, locale)}. Handing it in again replaces that copy.`
            : `This chat was handed in ${shortDay(replaced.handedInAt, locale)} with ${countOf(replaced.messageCount, "message", "messages")}. Handing it in again replaces that copy with all ${preview.messageCount}.`,
        ]
      : []),
    ...(already > 0
      ? [
          `Already handed in: ${countOf(already, "chat", "chats")}${others > 0 ? `, ${others} of them by others in your group` : ""}`,
        ]
      : []),
    ...(preview.project ? [`Project: ${projectLine(preview.project)}`] : []),
    // Whom it is for, and no more: a chat's hand-in takes nothing of the group's sharing with it.
    ...groupLines({ group: preview.group }),
    preview.group
      ? "This doesn't submit the task: any of you can submit it, with this chat in it."
      : "This doesn't submit the task: submit it when you're done.",
  ].map(clip)
}

/**
 * One chat as a submit or a turn-in lists it: its title, what it held and when, and what became of what the student
 * wrote since. An older gateway counts the assistant's answers among the newer messages, the one to the hand-in itself
 * included, so the line doesn't send the student to hand it in again for them.
 */
function chatLine(chat: Jolli.AssignmentHandedInChat, cards: Jolli.AssignmentTask["sharedCards"], locale?: string) {
  const when = `handed in ${shortDay(chat.handedInAt, locale)}`
  if (chat.othersSession) return `${chat.byName || "A group member"}'s chat · ${when}`
  const newer = chat.newerMessages ?? 0
  return [
    chat.title ? quoted(chat.title) : "Untitled chat",
    ...(chat.messageCount === null ? [] : [countOf(chat.messageCount, "message", "messages")]),
    when,
    ...(newer > 0 ? [newerLine(chat, newer, sharedAs(chat.sessionID, cards))] : []),
  ].join(" · ")
}

/**
 * One chat as a submit or a turn-in lists it at a task that takes every chat: what it holds now, and when it was last
 * active. Another member's says whose it is, and never its title.
 */
function chatAsItStandsLine(chat: Jolli.AssignmentHandedInChat, locale?: string) {
  return [
    chat.othersSession
      ? `${chat.byName || "A group member"}'s chat`
      : chat.title
        ? quoted(chat.title)
        : "Untitled chat",
    ...(chat.messageCount === null ? [] : [countOf(chat.messageCount, "message", "messages")]),
    ...(chat.lastActivityAt ? [`last active ${shortDay(chat.lastActivityAt, locale)}`] : []),
  ].join(" · ")
}

/** Whose chats go in at a task that takes every chat, over the chats themselves. */
function everyChatLine(count: number, group: boolean) {
  return group
    ? `Every chat your group started from this task goes in as it stands now, shared with the group or not: ${countOf(count, "chat", "chats")}`
    : `Every chat you started from this task goes in as it stands now: ${countOf(count, "chat", "chats")}`
}

/** What becomes of the messages written since a chat was handed in: left out, but for what the group's copy holds. */
function newerLine(chat: Jolli.AssignmentHandedInChat, newer: number, shared: ReturnType<typeof sharedAs>) {
  if (shared?.live) return "what was written since goes in too, as it's shared with your group"
  const frozenAt = frozenSince(chat, shared)
  if (frozenAt)
    return `what was written since goes in only up to ${shownInstant(frozenAt)}, when your group's copy was frozen`
  return `${countOf(newer, "newer message isn't", "newer messages aren't")} included`
}

/** When the group's copy of a chat was frozen, if that was after the chat was handed in: it goes in up to there. */
function frozenSince(chat: Jolli.AssignmentHandedInChat, shared: ReturnType<typeof sharedAs>) {
  if (!shared?.frozenAt || Date.parse(shared.frozenAt) <= Date.parse(chat.handedInAt)) return undefined
  return shared.frozenAt
}

/** Said where a submit or a turn-in is asked from a chat that is not among those going in. */
export const CHAT_LEFT_OUT = "This chat isn't handed in, so it's left out. To include it, hand it in first."

/** The same of a chat shared into the group's chat, whose sessions go in with the group's work. */
export const CHAT_SHARED =
  "This chat isn't handed in on its own, but it's shared with your group, so it goes in with what the group shared."

/**
 * Said of a turn-in asked from a chat that goes in as it was handed in before. ⚠ NEVER OUTRIGHT THAT THE MESSAGE THAT
 * ASKED IS LEFT OUT: it may have handed the chat in too, with an older gateway counting the answer to it as newer.
 */
export const ASKING_LEFT_OUT =
  "This chat goes in as it was handed in. A message sent since, like one asking for this turn-in, isn't included."

/**
 * What a turn-in says of a chat it is asked from that was handed in before, with something written since. Nothing where
 * that goes in too, as the chat is shared with the group.
 */
function askingSinceLines(chat: Jolli.AssignmentHandedInChat, cards: Jolli.AssignmentTask["sharedCards"]) {
  const shared = sharedAs(chat.sessionID, cards)
  if (shared?.live) return []
  const frozenAt = frozenSince(chat, shared)
  if (!frozenAt) return [ASKING_LEFT_OUT]
  return [
    `This chat goes in only up to ${shownInstant(frozenAt)}, when your group's copy was frozen. A message sent since, like one asking for this turn-in, isn't included.`,
  ]
}

/** What a submit or a turn-in says of the chat it is asked from: nothing when that chat is handed in. */
function askingChatLines(
  handedIn: boolean,
  cards: Jolli.AssignmentTask["sharedCards"],
  sessionID: string,
): readonly string[] {
  if (handedIn) return []
  const shared = sharedAs(sessionID, cards)
  if (!shared) return [CHAT_LEFT_OUT]
  if (shared.live) return [CHAT_SHARED]
  const at = shared.frozenAt ? ` on ${shownInstant(shared.frozenAt)}` : ""
  return [
    `This chat isn't handed in on its own, and your group's copy goes in only as it stood when it was frozen${at}. To include what was written since, hand it in first.`,
  ]
}

/**
 * THE LINES SUBMITTING A TASK THAT TAKES SEVERAL CHATS SHOWS, THE REFLECTION LAST: every chat that goes in, as it was
 * last handed in, that each gets an AI summary when the task asks for one, and at group work what it freezes.
 *
 * ⚠ EVERY CHAT, AND WHAT EACH LEAVES OUT. A chat goes in at the cut it was handed in at: what the student wrote in it
 * since is not handed in, and the line says how much. A chat of theirs may not be handed in at all: the submit is final
 * and would leave it out, so that is said too, of the one they ask from, `sessionID`, and of the others.
 *
 * ⚠ BUT NOT OF WHAT THE GROUP SHARES. At group work the submit also takes the sessions shared into the group's chat, so
 * a chat shared there goes in without being handed in, and past where it was.
 */
export function submitChatsLines(
  preview: SubmitChatsPreview,
  part: StudentAssignmentAgentPart,
  sessionID: string,
  locale?: string,
): string[] {
  const cards = sharedCardsOf(part)
  // The gateway lists only the student's own attempts.
  const out = part.attempts.filter((attempt) => !preview.chats.some((chat) => chat.attemptId === attempt.id))
  const asking = part.attempts.find((attempt) => attempt.conversationId === sessionID)
  const others = out.filter(
    (attempt) =>
      attempt !== asking &&
      attempt.countedAt !== null &&
      !cards?.some((card) => card.sessionID === attempt.conversationId),
  ).length
  const lines = [
    headingLine(preview, locale),
    `${countOf(preview.chats.length, "chat goes", "chats go")} in, each as it was handed in:`,
    ...preview.chats.map((chat) => chatLine(handedInChatOf(chat, part, undefined), cards, locale)),
    ...askingChatLines(asking !== undefined && !out.includes(asking), cards, sessionID),
    ...(others > 0
      ? [
          `${countOf(others, "other chat of yours isn't handed in, so it's", "other chats of yours aren't handed in, so they're")} left out.`,
        ]
      : []),
    ...(preview.includes.transcript
      ? []
      : ["This task doesn't ask for the chats themselves, so submitting it doesn't show them to your teacher."]),
    ...(preview.includes.summary ? ["An AI summary of each chat is made after you submit."] : []),
    // A member whose chat is listed above has more than their messages going in.
    ...groupLines({
      ...preview,
      notShared: preview.notShared?.filter((id) => !preview.chats.some((chat) => chat.ownerId === id)),
    }),
  ].map(clip)
  return preview.reflection === null ? lines : [...lines, `Reflection: “${preview.reflection}”`]
}

/**
 * THE SAME, AT A TASK THAT TAKES EVERY CHAT: each chat started from it goes in as it stands, at group work every
 * member's, so none is left out and there is nothing more to say of the sessions shared with the group.
 *
 * ⚠ IT SAYS SO OF THE CHATS NEVER HANDED IN OR SHARED. The student approves all of them going to their teacher, a
 * classmate's too, each named with what it holds. So does the project of each chat of the student's own, listed under
 * it: the one this chat reports, and what the gateway has of the others, a pull request opened in one never handed in
 * among it. It says nothing of a classmate's.
 */
export function submitEveryChatLines(
  preview: SubmitChatsPreview,
  part: StudentAssignmentAgentPart,
  locale?: string,
): string[] {
  const lines = [
    headingLine(preview, locale),
    everyChatLine(preview.chats.length, preview.group !== undefined),
    ...preview.chats.flatMap((item) => {
      const chat = handedInChatOf(item, part, undefined)
      return [chatAsItStandsLine(chat, locale), ...(chat.project ? [`- Its project: ${chat.project}`] : [])]
    }),
    preview.includes.transcript
      ? "Your teacher can read each chat up to now."
      : "This task doesn't ask for the chats themselves, so submitting it doesn't show them to your teacher.",
    ...(preview.includes.summary ? ["An AI summary of each chat is made after you submit."] : []),
    ...groupLines({ group: preview.group, sharedSessions: preview.sharedSessions }),
  ].map(clip)
  return preview.reflection === null ? lines : [...lines, `Reflection: “${preview.reflection}”`]
}

/** A remote as a person reads it: no scheme, no `git@`, no `.git`. */
function shownRemote(remote: string) {
  return remote
    .replace(/^[a-z+]+:\/\//i, "")
    .replace(/^git@([^:]+):/, "$1/")
    .replace(/\.git$/, "")
}

/** "Oct 24", on this machine's clock. */
function shortDay(at: string, locale?: string) {
  return new Date(at).toLocaleDateString(locale, { month: "short", day: "numeric" })
}

/** A chat's title as a line quotes it, short enough to leave room for what the line says of the chat. */
function quoted(title: string) {
  return `“${title.length > MAX_TITLE ? `${title.slice(0, MAX_TITLE - 1)}…` : title}”`
}

function clip(line: string) {
  return line.length > MAX_LINE ? `${line.slice(0, MAX_LINE - 1)}…` : line
}

/**
 * WHY AN ASSIGNMENT CANNOT BE TURNED IN YET, NAMING WHAT IS LEFT — or undefined when nothing here says
 * it cannot.
 *
 * ⚠ ASKED BEFORE THE STUDENT IS. A permission prompt for a turn-in the gateway will refuse asks the
 * student to approve something that cannot happen; the tasks still owed are what they need to hear.
 *
 * ⚠ A CLOSED OR PAST-DUE ASSIGNMENT WITH EVERY TASK IN IS LEFT TO THE GATEWAY, which words that refusal
 * with the assignment's own dates.
 *
 * ⚠ NOTHING IS LEFT TO A GROUP MEMBER WHILE OTHERS STILL HAVE TO SAY THEY'RE READY: they only say they are.
 */
export function turnInBlocker(assignment: Jolli.Assignment): string | undefined {
  if (assignment.turnedIn) return `${assignment.title} is already turned in.`
  if (onlySaysReady(assignment)) return undefined
  // A task that takes several chats, with chats handed in, is submitted by the turn-in itself.
  const left = assignment.tasks.filter(
    (task) => isRequired(task) && task.handedInAt === null && !submitsWithTurnIn(task),
  )
  if (left.length > 0)
    return `${assignment.title} can't be turned in yet. Still to hand in: ${left.map(mentionWhere).join("; ")}.`
  // The reflection is the student's own words, checked in the task's session: a turn-in brings none.
  const reflecting = assignment.tasks.filter(needsReflectionFirst)
  if (reflecting.length > 0)
    return `${assignment.title} can't be turned in yet. Submit these from their own sessions first, since each asks for your reflection: ${reflecting.map(taskMention).join("; ")}.`
  // The gateway refuses this as `no_task_submitted`: see `readyToTurnIn`.
  if (!needsFirstHandIn(assignment)) return undefined
  const optional = assignment.tasks.filter(isOptional)
  if (optional.some(holdsChats))
    return `${assignment.title} can't be turned in yet. Every task here is optional: submit at least one first: ${optional.map(mentionWhere).join("; ")}.`
  if (optional.every(isParticipation))
    return `${assignment.title} can't be turned in yet. Every task here is optional: send a message in at least one task first; it counts as submitted automatically: ${optional.map(mentionWhere).join("; ")}.`
  return `${assignment.title} can't be turned in yet. Every task here is optional: hand at least one in first: ${optional.map(mentionWhere).join("; ")}.`
}

/** The turn-in turns nothing in yet, and submits nothing: others in the group still have to say they're ready. */
function onlySaysReady(assignment: Pick<Jolli.Assignment, "group">) {
  return assignment.group?.ready?.confirm.turnsIn === false
}

function mentionWhere(task: Jolli.AssignmentTask) {
  if (holdsChats(task))
    return `${taskMention(task)}, which ${task.everyChat ? "" : "has chats handed in and "}only needs submitting`
  return taskMention(task) + (task.place === "web" ? ", which is done on the web" : "")
}

/**
 * The lines turning an assignment in shows: what it is, who reads it, and when each task went in.
 * Read off the assignment the turn-in names, as the gateway answered it.
 *
 * ⚠ A TASK THE TURN-IN SUBMITS TAKES WITH IT WHAT ITS OWN SUBMIT WOULD: each chat listed under it — at one that takes
 * every chat all of them, a classmate's too — at group work the group chat and the sessions shared into it, and
 * afterwards the chats' summaries. No preview names what is shared here, so the lines say only that it goes in.
 *
 * `asking` is the task and the session it is asked from: when the turn-in submits that task without that chat, a line
 * below the tasks says so ({@link CHAT_LEFT_OUT}, {@link CHAT_SHARED}). The message that asked is the newest the student
 * wrote there: it isn't counted among those left out, and a line of its own says what becomes of it.
 *
 * ⚠ WHERE A GROUP WAITS FOR EVERY MEMBER, who is ready is listed, and one who isn't the last is told that this only says
 * they are: nothing is submitted with it.
 */
export function turnInLines(
  assignment: Jolli.Assignment,
  locale?: string,
  asking?: { readonly partId: string; readonly sessionID: string },
): string[] {
  const submits = onlySaysReady(assignment) ? [] : assignment.tasks.filter(submitsWithTurnIn)
  const asked = submits.find((task) => task.partId === asking?.partId)
  const askedChat = asked?.handedInChats?.find((chat) => chat.sessionID === asking?.sessionID)
  return [
    [
      assignment.title,
      ...(assignment.dueAt ? [`due ${shortDay(assignment.dueAt, locale)}`] : []),
      assignment.authorName ?? "your teacher",
    ].join(" · "),
    ...assignment.tasks
      .filter((task) => task.owed)
      .flatMap((task) => {
        if (task.handedInAt) return [`${task.title} · ${task.name} · submitted ${shortDay(task.handedInAt, locale)}`]
        // Submitted by the turn-in itself, with the chats as they were handed in: what was written since stays out.
        if (submits.includes(task)) {
          const chats = chatsToSubmitOf(task)
          if (task.everyChat)
            return [
              `${task.title} · ${task.name} · submitted with this turn-in. ${everyChatLine(chats.length, assignment.group !== undefined)}`,
              ...chats.flatMap((chat) => [
                `- ${chatAsItStandsLine(chat, locale)}`,
                ...(chat.project ? [`  Its project: ${chat.project}`] : []),
              ]),
            ]
          // The one asked from has a line of its own, below the tasks.
          const others = (task.chatsNotHandedIn ?? []).filter((id) => task !== asked || id !== asking?.sessionID).length
          return [
            [
              task.title,
              task.name,
              `${countOf(chats.length, "chat", "chats")} handed in, submitted with this turn-in`,
              ...(others > 0
                ? [
                    `${others} ${task === asked ? "other " : ""}${others === 1 ? "chat of yours isn't handed in and is" : "chats of yours aren't handed in and are"} left out`,
                  ]
                : []),
            ].join(" · "),
            ...chats.map((chat) => {
              const newerMessages =
                chat.newerMessages && chat.sessionID === asking?.sessionID ? chat.newerMessages - 1 : chat.newerMessages
              return `- ${chatLine({ ...chat, newerMessages }, task.sharedCards, locale)}`
            }),
          ]
        }
        return [`${task.title} · ${task.name} · ${isOptional(task) ? "optional, not submitted" : "not submitted"}`]
      }),
    ...(submits.some((task) => task.submitMakesSummary)
      ? ["An AI summary of each chat is made after you turn in."]
      : []),
    ...(assignment.group && submits.length > 0
      ? [
          `For your group: ${assignment.group.name}${assignment.group.members.length > 0 ? ` (${assignment.group.members.join(", ")})` : ""}`,
          // At a task that takes every chat, the sessions shared are among those listed, each as it stands.
          submits.every((task) => task.everyChat)
            ? "With each task submitted with this turn-in: what was written in its group chat"
            : "With each task submitted with this turn-in: what was written in its group chat, and the sessions shared there, a frozen one only as it stood when it was frozen",
        ]
      : []),
    ...(asked && asking && !asked.everyChat
      ? askingChatLines(askedChat !== undefined, asked.sharedCards, asking.sessionID)
      : []),
    // None newer: that message handed the chat in too, and went in with it.
    ...(asked && !asked.everyChat && askedChat?.newerMessages ? askingSinceLines(askedChat, asked.sharedCards) : []),
    ...(assignment.group?.ready
      ? groupTurnInLines(
          assignment.group,
          assignment.group.ready,
          everyChatTasks(assignment).map((task) => task.title),
        )
      : []),
    ...(assignment.group?.ready?.workLeft ? [WORK_LEFT] : []),
  ].map(clip)
}

/**
 * What a turn-in sends for the tasks it submits with it: each task that takes several chats, with every chat handed
 * in and where it was handed in — at one that takes every chat, each and where it ends. The gateway refuses the turn-in
 * when a task holds others by then. Nothing, while others in the student's group still have to say they're ready.
 */
export function turnInHandIn(assignment: Pick<Jolli.Assignment, "tasks" | "group">) {
  if (onlySaysReady(assignment)) return []
  return assignment.tasks.filter(submitsWithTurnIn).map((task) => ({
    partId: Number(task.partId),
    chats: chatsToSubmitOf(task).map((chat) => ({ attemptId: chat.attemptId, throughSeq: chat.throughSeq })),
  }))
}

/**
 * What a turn-in sends of a group whose work waits for every member to say it's ready: who is in it, and whether this
 * turns the work in, as the student was shown it. Undefined for any other assignment.
 */
export function turnInGroup(assignment: Pick<Jolli.Assignment, "group">) {
  const confirm = assignment.group?.ready?.confirm
  return confirm && { ...confirm, memberIds: [...confirm.memberIds] }
}
