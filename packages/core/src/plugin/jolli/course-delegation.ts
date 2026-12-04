import type { SessionRequestEnvelope } from "@opencode/plugin/effect/session"
import { Effect } from "effect"
import type { Database } from "../../database/database.js"
import { SessionAdmission } from "../../session/admission.js"

/** Only native, promoted prompts from the current parent can anchor a delegated model request. */
export const delegatedInputs = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  envelope: SessionRequestEnvelope,
) {
  if (!envelope.session.parentID) return []
  const delegated = new Map(
    (yield* SessionAdmission.delegations(db, envelope.session.id))
      .filter((item) => item.proof.parentSessionID === envelope.session.parentID)
      .map((item) => [String(item.messageID), item.sequence]),
  )
  return envelope.sources.filter(
    (source) =>
      source.role === "user" &&
      source.origin === "agent" &&
      source.messageID !== undefined &&
      source.sequence !== undefined &&
      source.texts.some((text) => text.trim() !== "") &&
      delegated.get(source.messageID) === source.sequence,
  )
})
