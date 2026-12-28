/**
 * A STUDENT'S ASSIGNMENTS IN JOLLI CODE: WHICH ARE TO DO, WHAT A TASK'S SESSION IS, AND WHAT A
 * HAND-IN ASKS THE STUDENT TO APPROVE.
 *
 * ⚠ ONE MODULE FOR EVERY SURFACE. The sidecar answers the desktop's TODO Assignments and the TUI's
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
import { Jolli } from "@opencode/schema/jolli"
import { Effect, Option, Schema } from "effect"
import type {
  HandInChatPreview,
  HandInPreview,
  StudentAssignment,
  StudentAssignmentAgentPart,
  StudentAssignmentList,
  StudentAssignmentPart,
  StudentHandedInChat,
  SubmitChatsPreview,
} from "./gateway-wire.js"
import {
  chatsToSubmitOf,
  isOptional,
  isParticipation,
  needsFirstHandIn,
  needsReflectionFirst,
  sharedAs,
  submitsWithTurnIn,
  taskMention,
} from "./assignment-actions.js"
import { groupReadyOf, readyUnknown } from "./group-ready.js"
import { groupChatWebUrl, orgScopedId, parseOrgScopedId } from "./org-scoped-id.js"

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
        .map((item) => assignmentSummary(course, item)),
    )
    .toSorted(byDue)
}

export function assignmentSummary(
  course: StudentCourse,
  item: StudentAssignmentList["todo"][number],
): Jolli.AssignmentSummary {
  return {
    id: String(item.id),
    courseId: course.id,
    courseCode: course.code,
    title: item.title,
    dueAt: dueTime(item.dueAt) === undefined ? null : item.dueAt,
    stopAtDue: item.stopAtDue,
    // Progress counts every task kind. The list's tasks array only contains agent tasks.
    tasksHandedIn: item.progress.partsSubmitted,
    tasksTotal: item.progress.partsTotal,
    ...(item.progress.optionalTotal
      ? { optionalHandedIn: item.progress.optionalSubmitted ?? 0, optionalTotal: item.progress.optionalTotal }
      : {}),
  }
}

function pastStop(item: { dueAt: string | null; stopAtDue: boolean }, now: number) {
  const due = dueTime(item.dueAt)
  return item.stopAtDue && due !== undefined && due <= now
}

function dueTime(dueAt: string | null | undefined) {
  const time = Date.parse(dueAt ?? "")
  return Number.isFinite(time) ? time : undefined
}

/** Due soonest first, undated last. Titles and IDs break ties across course reads. */
function byDue(left: Jolli.AssignmentSummary, right: Jolli.AssignmentSummary) {
  const a = dueTime(left.dueAt) ?? Number.POSITIVE_INFINITY
  const b = dueTime(right.dueAt) ?? Number.POSITIVE_INFINITY
  if (a !== b) return a < b ? -1 : 1
  return (
    left.title.localeCompare(right.title) ||
    Number(left.id) - Number(right.id) ||
    left.courseId.localeCompare(right.courseId)
  )
}

// ── One assignment ───────────────────────────────────────────────────────────────────────────────

/** A session that is on this machine, as the projection needs it. */
/** `title` is absent while the session has none of its own. */
export type LocalSession = { readonly directory: string; readonly updated: number; readonly title?: string }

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
 * classmate handed in: `handedInByClassmate` says so, and `handedInByName` who. The viewer filter here is a second
 * guard, for a gateway that lists more. `viewerId` is the signed-in user's id; without it every listed session counts,
 * and a hand-in is a classmate's only when the gateway marks it as another member's session.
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
    // A task without a date of its own, sent absent or null, is due with the assignment. One with its own stops there too.
    const dueAt = part.dueAt ?? assignment.dueAt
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
        ...classmateFields(classmateHandIn(assignment.group, part.submission, viewerId)),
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
    const every = place === "jolli_code" && part.chatsHandedIn === "every"
    const several = every || (place === "jolli_code" && part.chatsHandedIn === "several")
    const chats = several
      ? (part.submission?.chats ?? part.handedInChats ?? []).map((chat) => handedInChatOf(chat, part, viewerId))
      : undefined
    const sharedCards = sharedCardsOf(part)
    const leftOut =
      several && !every && part.submission === null
        ? chatsLeftOutOf(part, part.handedInChats ?? [], viewerId).map((chat) => {
            const title = locals.get(chat.sessionID)?.title
            return title === undefined ? chat : { ...chat, title }
          })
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
      ...classmateFields(classmateHandIn(assignment.group, part.submission, viewerId)),
      ...(chats === undefined
        ? {}
        : {
            chatsHandedIn: "several" as const,
            handedInChats: chats,
            ...(leftOut.length > 0 && { chatsLeftOut: leftOut }),
            ...(every && { everyChat: true as const }),
            ...(every &&
              part.submission === null && {
                chatsToSubmit: (part.chatsToSubmit ?? []).map((chat) => handedInChatOf(chat, part, viewerId)),
              }),
            ...(part.turnIn.reflection && { submitNeedsReflection: true as const }),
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
  return {
    id: String(assignment.id),
    courseId: course.id,
    courseCode: course.code,
    title: assignment.title,
    description: assignment.description,
    dueAt: assignment.dueAt,
    stopAtDue: assignment.stopAtDue,
    authorName: assignment.authorName,
    tasksHandedIn: required.filter((task) => task.handedInAt !== null).length,
    tasksTotal: required.length,
    ...(optional.length > 0
      ? { optionalHandedIn: optional.filter((task) => task.handedInAt !== null).length, optionalTotal: optional.length }
      : {}),
    turnedIn,
    // ⚠ AS THE GATEWAY'S `turnInNeedsMet`: an assignment of optional tasks alone needs one of them in, so
    // turning in is never offered with nothing done. One with no task at all, a reading, needs nothing.
    // A task that takes several chats, with chats handed in, is submitted by the turn-in itself — unless it asks for a
    // reflection, which only its own session can bring.
    // Where a group waits for every member, one who isn't the last only says they're ready, whatever is left to submit;
    // whether they have already is the group's to say (`groupReadyOf`).
    readyToTurnIn:
      !turnedIn &&
      !stopped &&
      !readyUnknown(assignment.group, viewerId) &&
      ((ready !== undefined && ready.waitingOn.length > 0) ||
        (required.every(
          (task) => task.handedInAt !== null || (submitsWithTurnIn(task) && !needsReflectionFirst(task)),
        ) &&
          !needsFirstHandIn({ tasks }))),
    tasks,
  }
}

/** A card's session is its own conversation on the gateway, whose public id is the id this client gave it. */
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
 * The viewer's own chats at a task that takes several, with something of theirs in them, that a submit of `handedIn`
 * doesn't take whole: not handed in, and not shared live into the group's chat, which goes in with the group's work.
 */
function chatsLeftOutOf(
  part: Pick<StudentAssignmentAgentPart, "attempts" | "myCards">,
  handedIn: ReadonlyArray<Pick<StudentHandedInChat, "attemptId">>,
  viewerId: number | undefined,
): Jolli.AssignmentLeftOutChat[] {
  const cards = sharedCardsOf(part)
  return part.attempts
    .filter(
      (attempt) =>
        attempt.countedAt !== null &&
        isOwnAttempt(attempt, viewerId) &&
        !handedIn.some((chat) => chat.attemptId === attempt.id),
    )
    .flatMap((attempt) => {
      const sessionID = attempt.conversationId
      const shared = sharedAs(sessionID, cards)
      if (!shared) return [{ sessionID }]
      if (shared.live) return []
      return [
        { sessionID, frozen: true as const, ...(shared.frozenAt === undefined ? {} : { frozenAt: shared.frozenAt }) },
      ]
    })
}

/**
 * One chat handed in at a task that takes several, or still to be submitted, as every surface reads it: the viewer's
 * own named by its local session, a classmate's own at group work by whose it is alone.
 */
function handedInChatOf(
  chat: StudentHandedInChat,
  part: StudentAssignmentAgentPart,
  viewerId: number | undefined,
): Jolli.AssignmentHandedInChat {
  const others = chat.othersSession === true
  const own = others
    ? undefined
    : part.attempts.find((attempt) => attempt.id === chat.attemptId && isOwnAttempt(attempt, viewerId))
  return {
    sessionID: own?.conversationId ?? null,
    attemptId: chat.attemptId,
    throughSeq: chat.throughSeq,
    handedInAt: chat.handedInAt,
    title: chat.title,
    messageCount: chat.messageCount,
    newerMessages: chat.newerMessages,
    ...(others && chat.ownerName ? { byName: chat.ownerName } : {}),
    ...(chat.lastActivityAt === undefined ? {} : { lastActivityAt: chat.lastActivityAt }),
  }
}

/** Whether the student must hand a task in before turning the assignment in: owed, and not optional. */
export function isRequired(task: Pick<Jolli.AssignmentTask, "owed" | "optional">) {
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

/**
 * Whether an attempt is the viewer's: any at an individual's task, only those they started at a group's. A missing
 * viewer or a missing `startedBy` (an older gateway, an individual's task) cannot tell, so the session counts.
 */
function isOwnAttempt(attempt: { readonly startedBy?: number | null }, viewerId: number | undefined) {
  return (
    viewerId === undefined ||
    attempt.startedBy === undefined ||
    attempt.startedBy === null ||
    attempt.startedBy === viewerId
  )
}

type Submission = {
  readonly submittedBy?: number | null
  readonly submittedByName?: string | null
  readonly othersSession?: boolean
}

/**
 * WHETHER A CLASSMATE HANDED A PART IN, AND WHO: undefined for the viewer's own and for one whose owner can't be told.
 *
 * ⚠ BY ID, NEVER BY NAME. The gateway's `othersSession` says so outright for a member's own Jolli Code session;
 * otherwise the viewer's id decides, and an unknown viewer (their profile could not be read) is told of no classmate
 * rather than shown their own hand-in as one. The gateway names the member, who may have left the group since; the
 * group's list is the fallback for an older gateway. Its null — a nameless or deactivated account — is its word, not
 * a gap the list fills, and a classmate without a name is still a classmate.
 */
export function classmateHandIn(
  group: StudentAssignment["group"],
  submission: Submission | null | undefined,
  viewerId: number | undefined,
) {
  if (!submission) return undefined
  const submittedBy = group ? submission.submittedBy : undefined
  const byClassmate =
    submission.othersSession === true ||
    (viewerId !== undefined && submittedBy !== undefined && submittedBy !== null && submittedBy !== viewerId)
  if (!byClassmate) return undefined
  const name =
    submission.submittedByName !== undefined
      ? submission.submittedByName
      : group?.members.find((member) => member.id === submittedBy)?.name
  return { name: name || undefined }
}

function classmateFields(classmate: ReturnType<typeof classmateHandIn>) {
  if (!classmate) return {}
  return { handedInByClassmate: true as const, ...(classmate.name ? { handedInByName: classmate.name } : {}) }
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
    title: "Hand in chat — lets your teacher read this chat up to now.",
    always: "This applies to this chat only. You'll still be asked each time it is handed in.",
  },
  [TURN_IN_PERMISSION]: {
    title: "Turn in assignment — your teacher can review it once it's turned in.",
    always: "This applies to this assignment only. You'll still be asked to turn it in.",
  },
} as const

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

/** The longest a chat's title is quoted: the rest of its line says what goes in. */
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
    ...(preview.reflection !== null ? [`Reflection: “${preview.reflection}”`] : []),
  ].map((line, index, lines) => (index === lines.length - 1 && preview.reflection !== null ? line : clip(line)))
}

/** "github.com/cs310/lab4 · main · 3 commits (1 not pushed) · PR #3". */
export function projectLine(project: NonNullable<HandInPreview["project"]>) {
  const unpushed = project.commits.filter((commit) => !commit.pushed).length
  return [
    ...(project.remoteUrl ? [shownRemote(project.remoteUrl)] : []),
    ...(project.branch ? [project.branch] : []),
    ...(project.commits.length > 0
      ? [
          `${project.commits.length} ${project.commits.length === 1 ? "commit" : "commits"}` +
            (unpushed > 0 ? ` (${unpushed} not pushed)` : ""),
        ]
      : []),
    ...project.pullRequests.map((pull) => `PR #${pull.number}`),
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
 * theirs to submit. At a group's task any member can submit it, and this chat goes in with it.
 *
 * `every` is a task whose submit takes every chat: handing this one in doesn't choose it over the others.
 */
export function handInChatLines(preview: HandInChatPreview, locale?: string, every = false): string[] {
  const replaced = preview.replaces
  const already = preview.alreadyHandedIn.length
  return [
    headingLine(preview, locale),
    `This chat up to now: ${countOf(preview.messageCount, "message", "messages")}`,
    ...(replaced
      ? [
          replaced.messageCount === null
            ? `This chat was handed in ${shortDay(replaced.handedInAt, locale)}. Handing it in again replaces that copy.`
            : `This chat was handed in ${shortDay(replaced.handedInAt, locale)} with ${countOf(replaced.messageCount, "message", "messages")}. Handing it in again replaces that copy with all ${preview.messageCount}.`,
        ]
      : []),
    ...(already > 0 ? [`Already handed in: ${countOf(already, "chat", "chats")}`] : []),
    ...(preview.project ? [`Project: ${projectLine(preview.project)}`] : []),
    ...(preview.group ? assignmentGroupLines(preview.group) : []),
    preview.group
      ? "This doesn't submit the task: any of you can submit it, with this chat in it."
      : "This doesn't submit the task: submit it when you're done.",
    ...(every
      ? [
          `Submitting it hands in every chat ${preview.group ? "your group" : "you"} started from it, handed in before or not.`,
        ]
      : []),
  ].map(clip)
}

/**
 * One chat as a submit lists it: its title, what it held and when, and what was written since that stays out.
 *
 * ⚠ `shared` IS A CHAT THE STUDENT ALSO SHARED INTO THEIR GROUP'S TASK CHAT. The shared session goes in beside the
 * chats, live or as it was frozen, so what is written since the hand-in may still reach the teacher through it.
 */
function submittedChatLine(
  chat: Pick<
    StudentHandedInChat,
    "handedInAt" | "title" | "messageCount" | "newerMessages" | "othersSession" | "ownerName"
  >,
  shared: boolean,
  locale?: string,
) {
  const when = `handed in ${shortDay(chat.handedInAt, locale)}`
  if (chat.othersSession === true) return `${chat.ownerName || "A group member"}'s chat · ${when}`
  const newer = chat.newerMessages ?? 0
  return [
    chat.title ? quoted(chat.title) : "Untitled chat",
    ...(chat.messageCount === null ? [] : [countOf(chat.messageCount, "message", "messages")]),
    when,
    ...(newer > 0
      ? [
          shared
            ? `${countOf(newer, "newer message goes", "newer messages go")} in only as far as the session you shared with your group holds them`
            : `${countOf(newer, "newer message is", "newer messages are")} left out unless you hand it in again`,
        ]
      : []),
  ].join(" · ")
}

/**
 * One chat as a submit lists it at a task that takes every chat: what it holds now, and when it was last active. Another
 * member's says whose it is, and never its title.
 */
function chatAsItStandsLine(
  chat: Pick<StudentHandedInChat, "title" | "messageCount" | "lastActivityAt" | "othersSession" | "ownerName">,
  locale?: string,
) {
  return [
    chat.othersSession === true
      ? `${chat.ownerName || "A group member"}'s chat`
      : chat.title
        ? quoted(chat.title)
        : "Untitled chat",
    ...(chat.messageCount === null ? [] : [countOf(chat.messageCount, "message", "messages")]),
    ...(chat.lastActivityAt ? [`last active ${shortDay(chat.lastActivityAt, locale)}`] : []),
  ].join(" · ")
}

/** What goes in at a task that takes every chat, over the chats themselves. */
function everyChatLine(count: number, group: boolean) {
  return group
    ? `Every chat your group started from this task goes in as it stands now, shared with the group or not: ${countOf(count, "chat", "chats")}`
    : `Every chat you started from this task goes in as it stands now: ${countOf(count, "chat", "chats")}`
}

/** Said where a submit is asked from a chat that is not among those going in. */
export const CHAT_LEFT_OUT = "This chat isn't handed in, so it's left out. To include it, hand it in first."

/** The same of a chat shared live into the group's chat, whose sessions go in with the group's work. */
export const CHAT_SHARED =
  "This chat isn't handed in on its own, but it's shared with your group, so it goes in with what the group shared."

/** The same of `chat`, one shared there and frozen since: only what it held then goes in. */
function frozenLine(chat: string, frozenAt: string | undefined) {
  const at = frozenAt ? ` on ${shownInstant(frozenAt)}` : ""
  return `${chat} isn't handed in on its own, and your group's copy goes in only as it stood when it was frozen${at}. To include what was written since, share it again or hand it in first.`
}

/** What a submit says of the chat it is asked from, one that isn't handed in. */
function askingChatLine(sessionID: string, cards: Jolli.AssignmentTask["sharedCards"]) {
  const shared = sharedAs(sessionID, cards)
  if (!shared) return CHAT_LEFT_OUT
  return shared.live ? CHAT_SHARED : frozenLine("This chat", shared.frozenAt)
}

/**
 * THE LINES SUBMITTING A TASK THAT TAKES SEVERAL CHATS SHOWS, THE REFLECTION LAST: every chat that goes in, as it was
 * last handed in, whether the teacher gets their transcripts, that each gets an AI summary when the task asks for one,
 * and at group work what it freezes.
 *
 * ⚠ EVERY CHAT, AND WHAT EACH LEAVES OUT. A chat goes in at the cut it was handed in at: what the student wrote in it
 * since is not handed in, and the line says how much. The chat the student asks from, `sessionID`, may not be handed in
 * at all: the submit is final and would leave it out, so that is said too, and of how many others of theirs. `part` is
 * the task as read beside the preview, which names each chat's session.
 *
 * ⚠ BUT NOT OF WHAT THE GROUP SHARES. At group work the submit also takes the sessions shared into the group's chat: a
 * chat shared there goes in without being handed in, a frozen one up to its freeze, as the group's lines say.
 */
export function submitChatsLines(
  preview: SubmitChatsPreview,
  part: Pick<StudentAssignmentAgentPart, "attempts" | "myCards">,
  sessionID: string,
  locale?: string,
): string[] {
  const cards = sharedCardsOf(part)
  const shared = new Set(cards?.map((card) => card.sessionID))
  const chats = preview.chats.map((chat) => ({
    chat,
    sessionID: part.attempts.find((attempt) => attempt.id === chat.attemptId)?.conversationId,
  }))
  // The gateway lists only the student's own attempts.
  const others = chatsLeftOutOf(part, preview.chats, undefined).filter(
    (chat) => !chat.frozen && chat.sessionID !== sessionID,
  ).length
  const lines = [
    headingLine(preview, locale),
    `${countOf(chats.length, "chat goes", "chats go")} in, each as it was handed in:`,
    ...chats.map((item) =>
      submittedChatLine(item.chat, item.sessionID !== undefined && shared.has(item.sessionID), locale),
    ),
    ...(chats.some((item) => item.sessionID === sessionID) ? [] : [askingChatLine(sessionID, cards)]),
    ...(others > 0
      ? [
          `${countOf(others, "other chat of yours isn't handed in, so it's", "other chats of yours aren't handed in, so they're")} left out.`,
        ]
      : []),
    preview.includes.transcript
      ? "Your teacher can read each chat up to where it was handed in."
      : "This task doesn't ask for the chats' transcripts.",
    ...(preview.includes.summary ? ["An AI summary of each chat is made after you submit."] : []),
    ...handInGroupLines({
      group: preview.group,
      sharedSessions: preview.sharedSessions,
      // A member whose chat is listed above has more than their messages going in.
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
 * classmate's too, each named with what it holds. The project this chat reports goes in with it.
 */
export function submitEveryChatLines(
  preview: SubmitChatsPreview,
  part: Pick<StudentAssignmentAgentPart, "attempts">,
  sessionID: string,
  locale?: string,
): string[] {
  const attempt = part.attempts.find((item) => item.conversationId === sessionID)
  const project = preview.chats.find((chat) => chat.attemptId === attempt?.id)?.project
  const lines = [
    headingLine(preview, locale),
    everyChatLine(preview.chats.length, preview.group !== undefined),
    ...preview.chats.map((chat) => chatAsItStandsLine(chat, locale)),
    preview.includes.transcript
      ? "Your teacher can read each chat up to now."
      : "This task doesn't ask for the chats' transcripts.",
    ...(preview.includes.summary ? ["An AI summary of each chat is made after you submit."] : []),
    ...(project
      ? [
          `This chat's project: ${projectLine(project)}`,
          ...project.commits.map((commit) => `${commit.shortSha}  ${commit.subject}`),
        ]
      : []),
    ...handInGroupLines({ group: preview.group, sharedSessions: preview.sharedSessions }),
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
 */
export function turnInBlocker(assignment: Jolli.Assignment): string | undefined {
  if (assignment.turnedIn) return `${assignment.title} is already turned in.`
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
  if (optional.every(isParticipation))
    return `${assignment.title} can't be turned in yet. Every task here is optional: send a message in at least one task first; it counts as submitted automatically: ${optional.map(mentionWhere).join("; ")}.`
  return `${assignment.title} can't be turned in yet. Every task here is optional: hand at least one in first: ${optional.map(mentionWhere).join("; ")}.`
}

function mentionWhere(task: Jolli.AssignmentTask) {
  return taskMention(task) + (task.place === "web" ? ", which is done on the web" : "")
}

/**
 * Said of the chat a turn-in is asked from, handed in before that: the asking message isn't counted among those left
 * out, as it is most often no work, but it may hold some.
 */
export const ASKING_LEFT_OUT =
  "This chat goes in as it was handed in. A message sent since, like one asking for this turn-in, isn't included."

/** Said of each task a group's turn-in submits, whose chats do not go in alone. */
export const GROUP_GOES_WITH =
  "With them: what was written in the group chat, and any session shared into it, a frozen one only as it stood when it was frozen"

/** The same at a task that takes every chat, where the sessions shared are among those listed. */
export const GROUP_CHAT_GOES_WITH = "With them: what was written in the group chat"

/** What a turn-in leaves out of the student's own chats at a task it submits, each named where it has a title here. */
function leftOutLines(chats: readonly Jolli.AssignmentLeftOutChat[]) {
  const out = chats.filter((chat) => !chat.frozen)
  const titles = out.flatMap((chat) => (chat.title ? [quoted(chat.title)] : [])).slice(0, 3)
  const more = out.length - titles.length
  const named = titles.length > 0 ? `: ${listed([...titles, ...(more > 0 ? [`${more} more`] : [])])}` : ""
  return [
    ...(out.length > 0
      ? [
          `${countOf(out.length, "chat of yours isn't handed in, so it's", "chats of yours aren't handed in, so they're")} left out${named}`,
        ]
      : []),
    ...chats
      .filter((chat) => chat.frozen)
      .map((chat) => frozenLine(chat.title ? quoted(chat.title) : "A chat of yours", chat.frozenAt)),
  ]
}

/**
 * The lines turning an assignment in shows: what it is, who reads it, and when each task went in. Under a task the
 * turn-in submits itself, every chat that goes in with what each leaves out, as submitting the task alone lists them,
 * the student's chats that don't go in, and for a `group` that its sharing goes in too — at one that takes every chat,
 * all of them as they stand. Read off the assignment the turn-in names, as the gateway answered it.
 *
 * With `submits` false it submits none of them: a group member's word that they're ready, while others still have to say
 * so. `askedFrom` is the session the student asks for it in: that message is the newest they wrote there, and isn't
 * counted as left out but said to be, as {@link ASKING_LEFT_OUT}. Where that chat is shared with the group it may go in
 * after all, and is counted with the others that do.
 */
export function turnInLines(
  assignment: Jolli.Assignment,
  group: boolean,
  locale?: string,
  submits = true,
  askedFrom?: string,
): string[] {
  return [
    [
      assignment.title,
      ...(assignment.dueAt ? [`due ${shortDay(assignment.dueAt, locale)}`] : []),
      assignment.authorName ?? "your teacher",
    ].join(" · "),
    ...assignment.tasks
      .filter((task) => task.owed)
      .flatMap((task) => {
        const name = `${task.title} · ${task.name}`
        if (task.handedInAt) return [`${name} · submitted ${shortDay(task.handedInAt, locale)}`]
        if (!submits || !submitsWithTurnIn(task))
          return [`${name} · ${isOptional(task) ? "optional, not submitted" : "not submitted"}`]
        const chats = chatsToSubmitOf(task)
        if (task.everyChat)
          return [
            `${name} · submitted with this turn-in. ${everyChatLine(chats.length, group)}`,
            ...chats.map((chat) =>
              // Only a classmate's own chat comes without a session of the viewer's; its title is never sent.
              chatAsItStandsLine(
                { ...chat, othersSession: group && chat.sessionID === null, ownerName: chat.byName },
                locale,
              ),
            ),
            ...(group ? [GROUP_CHAT_GOES_WITH] : []),
          ]
        const shared = new Set(task.sharedCards?.map((card) => card.sessionID))
        return [
          `${name} · submitted with this turn-in, ${countOf(chats.length, "chat", "chats")} as handed in:`,
          ...chats.flatMap((chat) => {
            const isShared = chat.sessionID !== null && shared.has(chat.sessionID)
            const asking = !isShared && chat.sessionID === askedFrom && chat.newerMessages ? 1 : 0
            return [
              submittedChatLine(
                {
                  ...chat,
                  newerMessages: chat.newerMessages && chat.newerMessages - asking,
                  // Only a classmate's own chat keeps its counts to itself.
                  othersSession: chat.messageCount === null,
                  ownerName: chat.byName,
                },
                isShared,
                locale,
              ),
              ...(asking ? [ASKING_LEFT_OUT] : []),
            ]
          }),
          ...leftOutLines(task.chatsLeftOut ?? []),
          ...(group ? [GROUP_GOES_WITH] : []),
        ]
      }),
  ].map(clip)
}

/**
 * What a turn-in sends for the tasks it submits with it: each task that takes several chats, with every chat handed
 * in and where it was handed in — at one that takes every chat, each and where it ends. The gateway refuses the turn-in
 * when a task holds others by then.
 */
export function turnInHandIn(assignment: Jolli.Assignment) {
  return assignment.tasks.filter(submitsWithTurnIn).map((task) => ({
    partId: Number(task.partId),
    chats: chatsToSubmitOf(task).map((chat) => ({ attemptId: chat.attemptId, throughSeq: chat.throughSeq })),
  }))
}

export function assignmentGroupLines(group: NonNullable<StudentAssignment["group"]>): string[] {
  const names = group.members.flatMap((member) => (member.name ? [member.name] : []))
  return [`Group: ${group.name}`, `Members (${group.members.length}): ${names.join(", ") || "Names unavailable"}`]
}

/**
 * AT A GROUP'S TASK, WHAT A HAND-IN TAKES BEYOND THIS SESSION: whom it is handed in for, what was written in the group
 * chat and the sessions shared into it, each session that goes in as it stood rather than as it stands, and who shared
 * none. Nothing for an individual's task, or from a gateway that names no group; only whom it is for from one that names
 * the group but not what it shares (`sharedSessions` absent), which hands in nothing beside the session.
 *
 * ⚠ NEVER A REFUSAL. A member who shared nothing, or wrote on after their session was frozen, is told, not waited for:
 * the group decides who hands in and when.
 */
export function handInGroupLines(preview: Pick<HandInPreview, "group" | "sharedSessions" | "notShared">): string[] {
  const group = preview.group
  if (!group) return []
  const shared = preview.sharedSessions
  if (shared === undefined) return assignmentGroupLines(group)
  // One name per person, by id: two members of the same name, or two without one, are still two.
  const owners = [
    ...new Map(
      shared.map((session) => [
        session.ownerId,
        session.yours === true ? "you" : session.ownerName || "a group member",
      ]),
    ).values(),
  ]
  const nameOf = (id: number) => group.members.find((member) => member.id === id)?.name || "a group member"
  const sharing = [
    owners.length > 0
      ? `With it, as they stand when it is handed in: what was written in the group chat, and ${shared.length === 1 ? "the session" : "the sessions"} ${listed(owners)} shared`
      : "With it, as it stands when it is handed in: what was written in the group chat",
    // Every frozen one, with nothing written since too: its owner may write while this request is open, and that goes
    // no further than the freeze either.
    ...shared
      .filter((session) => session.state !== "live")
      .map((session) => {
        const count = session.newerMessages ?? 0
        const whose = session.yours === true ? "Your" : `${session.ownerName || "A group member"}'s`
        const title = session.title ? ` ${quoted(session.title)}` : ""
        const at = session.frozenAt ? ` on ${shownInstant(session.frozenAt)}` : ""
        const sharer = session.yours === true ? "you share" : `${session.ownerName || "its owner"} shares`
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
  return [...assignmentGroupLines(group), ...sharing.map(clip)]
}

/** "Ana", "Ana and Ben", "Ana, Ben and Chen". */
function listed(names: readonly string[]) {
  return names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`
}

/** "Dec 8, 2:00 PM", on this machine's clock; an instant that does not parse is shown as it came. */
function shownInstant(iso: string) {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
}
