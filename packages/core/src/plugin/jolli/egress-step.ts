import { Context, Effect, Layer } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import type { EgressStepBinding } from "@opencode/jolli/egress-step"
import type { CourseBinding } from "@opencode/jolli/binding"
import type { SessionRequestEnvelope } from "@opencode/plugin/effect/session"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { Evidence } from "./course-egress-evidence.js"
import type { ReportInput } from "./course-egress-return.js"
import type { CurrentRules, DeviceSetOutcome } from "./egress-rule-store.js"
import type { VisibleAncestor } from "./egress-state.js"
import type { ChildReceipt } from "./egress-child-receipt.js"

const CAPACITY = 512

export type Step = Pick<SessionRequestEnvelope, "session" | "assistantMessageID" | "requestID">

export interface Receipt {
  readonly binding: EgressStepBinding
  readonly through: number
  readonly ancestors: ReadonlyArray<VisibleAncestor>
  readonly current: Effect.Effect<boolean>
  readonly evidence?: Evidence
  readonly checkpointID?: SessionMessage.ID
  readonly course?: CourseBinding
  readonly reports?: ReadonlyArray<ReportInput>
  readonly studentSnapshotComplete?: Effect.Effect<boolean>
  readonly ensureRules?: Effect.Effect<CurrentRules | "unavailable">
  /** What the student typed in this step's request, which a data rule that does not count typed text excuses. */
  readonly students?: ReadonlyArray<string>
  /** Download the step's data rule device set with its grant; see `binding.org`. */
  readonly deviceSet?: (revision: string, grant: string) => Effect.Effect<DeviceSetOutcome>
  readonly reportChild?: (receipt: ChildReceipt) => Effect.Effect<boolean>
}

interface Interface {
  readonly bind: (step: Step, receipt: Receipt) => void
  readonly of: (step: Step) => Receipt | undefined
  readonly complete: (step: Step) => void
  /** The step ended: its receipt no longer authorizes anything, though its completed reports stay readable. */
  readonly close: (step: Step) => void
  readonly forAnswer: (sessionID: Session.ID, assistantID: SessionMessage.ID) => CompletedReports | undefined
}

interface CompletedReports {
  readonly reports: ReadonlyArray<ReportInput>
  readonly current: Effect.Effect<boolean>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/JolliEgressSteps") {}

const key = (step: Step) => JSON.stringify([step.session.id, step.assistantMessageID, step.requestID])
const answerKey = (sessionID: Session.ID, assistantID: SessionMessage.ID) => JSON.stringify([sessionID, assistantID])

export const node = makeGlobalNode({
  service: Service,
  layer: Layer.effect(
    Service,
    Effect.gen(function* () {
      // Keys stay in the owning host's memory, ordered by their last use.
      const steps = new Map<string, Receipt>()
      const answers = new Map<string, { readonly request: string; readonly reports: ReadonlyArray<ReportInput> }>()
      const closed = new Set<string>()
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          steps.clear()
          answers.clear()
          closed.clear()
        }),
      )
      return Service.of({
        bind(step, receipt) {
          const id = key(step)
          steps.delete(id)
          closed.delete(id)
          steps.set(id, receipt)
          if (steps.size <= CAPACITY) return
          const oldest = steps.keys().next()
          if (oldest.done) return
          steps.delete(oldest.value)
          closed.delete(oldest.value)
        },
        of(step) {
          const id = key(step)
          const receipt = steps.get(id)
          if (!receipt || closed.has(id)) return undefined
          steps.delete(id)
          steps.set(id, receipt)
          return receipt
        },
        complete(step) {
          if (!step.assistantMessageID) return
          const id = answerKey(step.session.id, step.assistantMessageID)
          answers.delete(id)
          const request = key(step)
          const receipt = steps.get(request)
          if (!receipt?.reports?.length) return
          // Keep the completed attempt's observations, even if another response later reuses its assistant ID.
          answers.set(id, { request, reports: receipt.reports })
          if (answers.size <= CAPACITY) return
          const oldest = answers.keys().next()
          if (!oldest.done) answers.delete(oldest.value)
        },
        close(step) {
          const id = key(step)
          if (steps.has(id)) closed.add(id)
        },
        forAnswer(sessionID, assistantID) {
          const completed = answers.get(answerKey(sessionID, assistantID))
          if (!completed) return undefined
          const receipt = steps.get(completed.request)
          if (!receipt || receipt.reports !== completed.reports) return undefined
          return { reports: completed.reports, current: receipt.current }
        },
      })
    }),
  ),
  deps: [],
})

export * as JolliEgressSteps from "./egress-step.js"

export function egressMode(binding: EgressStepBinding | undefined) {
  return binding?.readMode ?? Effect.succeed(binding?.mode ?? "unknown")
}
