import { Context, Effect, Layer } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import type { JolliToolActivityEvent } from "@opencode/jolli/tool-activity-event"
import type { EgressStepBinding } from "@opencode/jolli/egress-step"
import type { CourseBinding } from "@opencode/jolli/binding"
import type { SessionRequestEnvelope } from "@opencode/plugin/effect/session"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { priorEvidence } from "./course-egress-history.js"
import type { Evidence } from "./course-egress-evidence.js"
import type { ReportInput } from "./course-egress-return.js"
import type { CurrentRules, DeviceSetOutcome } from "./egress-rule-store.js"
import type { VisibleAncestor } from "./egress-state.js"
import type { ChildReceipt } from "./egress-child-receipt.js"

const CAPACITY = 512

export type Step = Pick<SessionRequestEnvelope, "session" | "assistantMessageID" | "requestID">

interface Verdict {
  sent?: true
  guard: JolliToolActivityEvent.Guard
  guardRefusal: JolliToolActivityEvent.GuardRefusal | null
}
// The activity can settle asynchronously after the request finishes. Store no payload or key here.
const verdicts = new WeakMap<Step, Map<string, Verdict>>()
export function record(
  step: Step | undefined,
  call: string,
  guard: Verdict["guard"],
  guardRefusal: Verdict["guardRefusal"] = null,
) {
  if (!step) return
  const calls = verdicts.get(step) ?? new Map<string, Verdict>()
  const previous = calls.get(call)
  if (previous?.guard === "refused" || (previous?.guard === "shadow" && guard !== "refused")) return
  calls.set(call, { guard, guardRefusal, ...(previous?.sent && { sent: true }) })
  verdicts.set(step, calls)
}

/** A response has arrived. Later guard and permission decisions cannot undo the first request. */
export function markSent(step: Step | undefined, call: string) {
  if (!step) return
  const calls = verdicts.get(step) ?? new Map<string, Verdict>()
  calls.set(call, { ...verdict(step, call), sent: true })
  verdicts.set(step, calls)
}

export function verdict(step: Step | undefined, call: string): Verdict {
  return (step && verdicts.get(step)?.get(call)) ?? { guard: "not_applicable", guardRefusal: null }
}

export interface Receipt {
  readonly binding: EgressStepBinding
  readonly through: number
  readonly ancestors: ReadonlyArray<VisibleAncestor>
  readonly current: Effect.Effect<boolean>
  readonly history?: Effect.Effect<Effect.Success<ReturnType<typeof priorEvidence>>>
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
  readonly reportRefusal?: (body: { readonly kind: string; readonly [field: string]: unknown }) => Effect.Effect<void>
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
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          steps.clear()
          answers.clear()
        }),
      )
      return Service.of({
        bind(step, receipt) {
          const id = key(step)
          steps.delete(id)
          if (step.assistantMessageID) {
            const answer = answerKey(step.session.id, step.assistantMessageID)
            if (answers.get(answer)?.request === id) answers.delete(answer)
          }
          steps.set(id, receipt)
          if (steps.size <= CAPACITY) return
          const oldest = steps.keys().next()
          if (oldest.done) return
          steps.delete(oldest.value)
        },
        of(step) {
          const id = key(step)
          const receipt = steps.get(id)
          if (!receipt) return undefined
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
          // Retain only the compact report references in answers, never the request body or key.
          steps.delete(key(step))
        },
        forAnswer(sessionID, assistantID) {
          const completed = answers.get(answerKey(sessionID, assistantID))
          if (!completed) return undefined
          const receipt = steps.get(completed.request)
          if (receipt && receipt.reports !== completed.reports) return undefined
          return {
            reports: completed.reports,
            current:
              receipt?.current ?? Effect.sync(() => answers.get(answerKey(sessionID, assistantID)) === completed),
          }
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
