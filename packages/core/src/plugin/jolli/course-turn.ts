import type { CourseBinding } from "@opencode/jolli/binding"
import type { SessionRequestEnvelope, SessionRequestMessage } from "@opencode/plugin/effect/session"
import type { Model } from "@opencode/schema/model"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import { Effect } from "effect"
import { isDeepStrictEqual } from "node:util"
import type { Database } from "../../database/database.js"
import { SessionAdmission } from "../../session/admission.js"
import { SessionHistory } from "../../session/history.js"
import type { SessionRequestContext } from "../../session/request-context.js"
import type { AccountIdentity } from "./gateway-auth.js"

interface AcceptedTurn {
  readonly session: SessionRequestEnvelope["session"]
  readonly identity: AccountIdentity
  readonly course: CourseBinding
  readonly model: Model.Ref
  readonly messageID: SessionMessage.ID
  readonly sequence: number
  readonly text: string
  readonly command?: string
  readonly clientAttemptID: string
  readonly stepIndex: number
}

const accepted = new WeakMap<SessionRequestContext.Execution, AcceptedTurn>()
const overflowReplays = new WeakMap<SessionRequestContext.Execution, number>()

export const remember = (execution: SessionRequestContext.Execution, turn: AcceptedTurn) =>
  accepted.set(execution, turn)

export const markOverflowReplay = (execution: SessionRequestContext.Execution, checkpointSeq: number) =>
  overflowReplays.set(execution, checkpointSeq)

export const overflowReplay = (execution: SessionRequestContext.Execution) => overflowReplays.get(execution)

/** A confirmed gateway switch can continue the same student turn with another encoding. */
export function changeModel(execution: SessionRequestContext.Execution, from: Model.Ref, to: Model.Ref) {
  const prior = accepted.get(execution)
  if (prior && isDeepStrictEqual(prior.model, from)) remember(execution, { ...prior, model: to })
}

/** Keep the active student prompt through a compaction performed before this step was accepted. */
export const pendingStudent = Effect.fnUntraced(function* (input: {
  readonly db: Database.Interface["db"]
  readonly sessionID: Session.ID
  readonly execution: SessionRequestContext.Execution
  readonly checkpoint: SessionRequestContext.Checkpoint
  readonly before: ReadonlyArray<SessionMessage.Info>
  readonly visible: ReadonlyArray<SessionRequestMessage>
}) {
  if (input.before[0]?.id === input.checkpoint.id) return
  const latest = yield* SessionAdmission.latestInteractive(input.db, input.sessionID)
  if (!latest || input.visible.some((message) => message.role === "user" && message.id === latest.messageID)) return
  const prior = accepted.get(input.execution)
  if (
    prior?.session.id === input.sessionID &&
    prior.messageID === latest.messageID &&
    prior.sequence === latest.sequence
  )
    return
  const original = input.before.find((message) => message.id === latest.messageID)
  if (original?.type !== "user") return
  const boundary = yield* SessionHistory.completedCheckpointSeq(input.db, input.sessionID, input.checkpoint.id)
  if (boundary && latest.projectedAt < boundary.seq) return original
})

/** A checkpoint can hide the turn's prompt. Only an earlier acceptance in this execution can identify it. */
export const hiddenTurn = Effect.fnUntraced(function* (input: {
  readonly db: Database.Interface["db"]
  readonly envelope: SessionRequestEnvelope
  readonly provenance: SessionRequestContext.Provenance | undefined
  readonly course: CourseBinding
  readonly model: Model.Ref
  readonly visibleID?: string
}) {
  const checkpoint = input.provenance?.checkpoint
  const execution = input.provenance?.execution
  const session = input.envelope.session
  if (!checkpoint || input.envelope.kind !== "primary" || session.parentID) return
  const latest = yield* SessionAdmission.latestInteractive(input.db, session.id)
  if (!latest || latest.messageID === input.visibleID) return
  const prior = execution && accepted.get(execution)
  if (
    !prior ||
    prior.messageID !== latest.messageID ||
    prior.sequence !== latest.sequence ||
    prior.session.id !== session.id ||
    !isDeepStrictEqual(prior.session.location, session.location) ||
    !isDeepStrictEqual(prior.course, input.course) ||
    !isDeepStrictEqual(prior.model, input.model)
  )
    return { proof: undefined }
  const boundary = yield* SessionHistory.completedCheckpointSeq(input.db, session.id, checkpoint.id)
  return { proof: boundary && latest.projectedAt < boundary.seq ? prior : undefined }
})
