import { Bus } from "@opencode/core/bus"
import { SessionEvent } from "@opencode/core/session/event"
import { Agent } from "@opencode/schema/agent"
import { Money } from "@opencode/schema/money"
import { Model } from "@opencode/schema/model"
import type { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Database } from "@opencode/core/database/database"
import { pendingSummary, PromptAttempt, recordPrompt } from "@opencode/core/plugin/jolli/course-egress-prompt"
import { Effect } from "effect"

const model = Model.Ref.parse("jolli-openai/grant")

/** For steps published directly on the bus without the runner's HTTP request. */
export const shown = Effect.fnUntraced(function* (
  sessionID: Session.ID,
  messageID: SessionMessage.ID,
  system: string[] = [],
) {
  const database = yield* Database.Service
  const attempt: PromptAttempt = {}
  yield* recordPrompt(database.db, sessionID, messageID, system, { definitions: [], incomplete: false }).pipe(
    Effect.provideService(PromptAttempt, attempt),
  )
  if (!attempt.confirm) return yield* Effect.die("Missing fixture prompt")
  yield* attempt.confirm
})

/** For compactions published directly on the bus: the summary's request showed `system`. */
export const publishSummary = Effect.fnUntraced(function* (
  sessionID: Session.ID,
  system: string[] = [],
  summary: { readonly text: string; readonly native?: { readonly messages: unknown } } = { text: "Summary" },
) {
  const database = yield* Database.Service
  const bus = yield* Bus.Service
  yield* Effect.gen(function* () {
    yield* recordPrompt(database.db, sessionID, pendingSummary, system, { definitions: [], incomplete: false })
    yield* bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "auto" })
    yield* bus.publish(SessionEvent.Compaction.Ended, { sessionID, reason: "auto", model, ...summary })
  }).pipe(Effect.provideService(PromptAttempt, {}))
})

export const publishAnswer = Effect.fnUntraced(function* (
  sessionID: Session.ID,
  text: string,
  assistantMessageID = SessionMessage.ID.create(),
  agent = Agent.ID.make("build"),
) {
  const bus = yield* Bus.Service
  const step = { sessionID, assistantMessageID }
  yield* bus.publishAll([
    [SessionEvent.Step.Started, { ...step, agent, model, started: 1 }],
    [SessionEvent.Text.Started, { ...step, ordinal: 0 }],
    [SessionEvent.Text.Ended, { ...step, ordinal: 0, text }],
    [
      SessionEvent.Step.Ended,
      {
        ...step,
        finish: "stop",
        cost: Money.USD.zero,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      },
    ],
  ])
  return assistantMessageID
})
