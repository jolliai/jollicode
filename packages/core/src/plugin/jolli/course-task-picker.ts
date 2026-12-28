import { isAgentPart, projectAssignment, taskDraftOf, taskSessionIDs } from "@opencode/jolli/assignment"
import { taskActionsOf, taskStandingOf } from "@opencode/jolli/assignment-actions"
import { runnableModels } from "@opencode/jolli/catalog"
import { providerIdFor } from "@opencode/jolli/gateway-config"
import { isModelAllowed, windowPhase } from "@opencode/jolli/lookup"
import { orgScopedId, type OrgScope } from "@opencode/jolli/org-scoped-id"
import type { CatalogModel, StudentAssignment } from "@opencode/jolli/gateway-wire"
import type { Jolli } from "@opencode/schema/jolli"
import { Session } from "@opencode/schema/session"
import { SessionTitleFallback } from "@opencode/util/session-title-fallback"
import { DateTime, Effect, Schema } from "effect"
import type { VerifiedTask } from "./course-task-binding.js"

export const assignmentFromGateway = Effect.fnUntraced(function* (
  assignment: StudentAssignment,
  course: Jolli.Course,
  now: number,
  verified: (id: Session.ID) => Effect.Effect<VerifiedTask | undefined>,
  viewerId?: number,
  webOrigin?: string,
) {
  const reads = yield* Effect.forEach(
    taskSessionIDs(assignment, viewerId).filter(Schema.is(Session.ID)),
    (sessionID) =>
      verified(sessionID).pipe(
        Effect.map((value) => {
          if (
            !value ||
            value.proof.courseId !== course.id ||
            value.target.assignmentId !== assignment.id ||
            value.proof.groupID !== assignment.group?.id
          )
            return
          const part = assignment.parts.find((part) => part.id === value.target.partId)
          if (!part || !isAgentPart(part) || !part.attempts.some((attempt) => attempt.conversationId === sessionID))
            return
          return [
            sessionID,
            {
              directory: value.session.location.directory,
              updated: DateTime.toEpochMillis(value.session.time.updated),
              ...(SessionTitleFallback.isFallbackTitle(value.session.title) ? {} : { title: value.session.title }),
            },
          ] as const
        }),
      ),
    { concurrency: 4 },
  )
  return projectAssignment(
    course,
    assignment,
    new Map(reads.filter((row) => row !== undefined)),
    now,
    viewerId,
    webOrigin,
  )
})

export function courseTaskChoices(
  assignment: Jolli.Assignment,
  catalog: Jolli.Catalog,
  rawModels: readonly CatalogModel[],
  org: OrgScope | undefined,
  now: number,
): (typeof Jolli.CourseTaskChoice.Type)[] {
  if (assignment.turnedIn) return []
  const models = [...runnableModels(rawModels).values()].map((model) => {
    const ref = { id: model.id, providerID: providerIdFor(model.protocol) }
    return { ref, key: `${ref.providerID}/${ref.id}` }
  })
  return assignment.tasks.flatMap((part) => {
    if (part.place !== "jolli_code") return []
    // A task the student already began can be continued even after an order wait was added in front of it.
    const draft =
      taskDraftOf(assignment, part) ??
      (part.assistantId !== null && taskActionsOf(assignment, part).canContinue
        ? { courseId: assignment.courseId, assistantId: part.assistantId, partId: part.partId }
        : undefined)
    if (!draft || (part.handedInAt && part.requiresExplicitSubmit !== false)) return []
    const assistant = catalog.assistants.find(
      (entry) => entry.courseId === draft.courseId && entry.id === draft.assistantId,
    )
    if (!assistant || windowPhase(assistant, new Date(now)) === "after") return []
    const granted = models.filter((model) =>
      isModelAllowed(assistant.allowedModelIds, model.ref.providerID, model.ref.id),
    )
    const model = granted.find((item) => item.key === assistant.modelId) ?? granted[0]
    if (!model) return []
    return [
      {
        title: `${part.title} · ${part.name}`,
        assistantId: draft.assistantId,
        partId: orgScopedId(org, draft.partId),
        model: model.ref,
        ...(part.local ? { sessionID: part.local.sessionID } : {}),
        standing: courseTaskStanding(part),
        ...(part.dueAt === undefined ? {} : { dueAt: part.dueAt }),
        ...(taskActionsOf(assignment, part).canRestart ? { restartable: true } : {}),
        ...participation(part),
        ...taskChat(part),
      },
    ]
  })
}

/**
 * The tasks a student can see but not start from this picker, listed with where they stand instead of hidden. A
 * task left out for a passing reason (a closed assistant, no granted model, an order wait) keeps its standing and is
 * not read-only; one that can no longer be worked on (handed in, not owed, on the web, a turned-in assignment, a course
 * that ended) is.
 */
export function courseTaskListings(
  assignment: Jolli.Assignment,
  choices: readonly (typeof Jolli.CourseTaskChoice.Type)[],
  input: {
    readonly org?: OrgScope
    readonly open: boolean
    readonly assignmentClosed?: boolean
    readonly catalog: Jolli.Catalog
    readonly now: number
  },
): (typeof Jolli.CourseTaskListing.Type)[] {
  const listed = new Set(choices.map((choice) => choice.partId))
  return assignment.tasks.flatMap((part) => {
    const partId = orgScopedId(input.org, part.partId)
    if (listed.has(partId)) return []
    const readOnly = !input.open || assignment.turnedIn || taskActionsOf(assignment, part).readOnly
    const assistant = readOnly
      ? undefined
      : input.catalog.assistants.find(
          (entry) => entry.courseId === assignment.courseId && entry.id === part.assistantId,
        )
    const reason = input.assignmentClosed
      ? "assignment-closed"
      : assistant && windowPhase(assistant, new Date(input.now)) === "after"
        ? "assistant-closed"
        : undefined
    return [
      {
        title: `${part.title} · ${part.name}`,
        partId,
        standing: courseTaskStanding(part, readOnly),
        ...(part.dueAt === undefined ? {} : { dueAt: part.dueAt }),
        readOnly,
        ...(reason && { reason }),
        ...participation(part),
        ...taskChat(part),
      },
    ]
  })
}

/** A task whose receipt is a participation: nothing of it is shared into the group's task chat, as in v1. */
function participation(part: Jolli.AssignmentTask) {
  return part.completionKind === "participation" ? { participation: true as const } : {}
}

/** The task's group chat and the viewer's cards in it, as the projection carries them; a read-only task keeps them. */
function taskChat(part: Jolli.AssignmentTask) {
  return {
    ...(part.groupChatID === undefined ? {} : { groupChatID: part.groupChatID }),
    ...(part.groupChatUrl === undefined ? {} : { groupChatUrl: part.groupChatUrl }),
    ...(part.sharedCards === undefined ? {} : { sharedCards: part.sharedCards }),
  }
}

function courseTaskStanding(part: Jolli.AssignmentTask, readOnly = false) {
  const standing = taskStandingOf(part)
  return {
    kind: standing.kind,
    optional: standing.optional,
    ...(standing.kind === "not-owed" && part.missed ? { missed: true as const } : {}),
    ...(part.handedInAt ? { handedInAt: part.handedInAt } : {}),
    ...(part.handedInAt && part.handedInByClassmate
      ? { handedInByClassmate: true as const, ...(part.handedInByName ? { handedInByName: part.handedInByName } : {}) }
      : {}),
    ...(part.chatsHandedIn === "several" ? { chatsHandedIn: part.handedInChats?.length ?? 0 } : {}),
    // Said only while the task can still be submitted: not once the course ended or the assignment was turned in.
    // Every Jolli Code task of a group's carries its group chat, opened or not.
    ...(part.everyChat && !readOnly && part.owed && !part.handedInAt && !part.workBlocked
      ? { everyChat: part.groupChatID === undefined ? ("own" as const) : ("group" as const) }
      : {}),
    ...(part.orderWait ? { orderWait: part.orderWait } : {}),
  }
}
