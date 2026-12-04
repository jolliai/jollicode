import { isAgentPart, projectAssignment, taskDraftOf, taskSessionIDs } from "@opencode/jolli/assignment"
import { runnableModels } from "@opencode/jolli/catalog"
import { providerIdFor } from "@opencode/jolli/gateway-config"
import { isModelAllowed, windowPhase } from "@opencode/jolli/lookup"
import { orgScopedId, type OrgScope } from "@opencode/jolli/org-scoped-id"
import type { CatalogModel, StudentAssignment } from "@opencode/jolli/gateway-wire"
import type { Jolli } from "@opencode/schema/jolli"
import { Session } from "@opencode/schema/session"
import { DateTime, Effect, Schema } from "effect"
import type { VerifiedTask } from "./course-task-binding.js"

export const assignmentFromGateway = Effect.fnUntraced(function* (
  assignment: StudentAssignment,
  course: Jolli.Course,
  now: number,
  verified: (id: Session.ID) => Effect.Effect<VerifiedTask | undefined>,
) {
  const reads = yield* Effect.forEach(
    taskSessionIDs(assignment).filter(Schema.is(Session.ID)),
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
            },
          ] as const
        }),
      ),
    { concurrency: 4 },
  )
  return projectAssignment(course, assignment, new Map(reads.filter((row) => row !== undefined)), now)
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
    const draft = taskDraftOf(assignment, part)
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
      },
    ]
  })
}
