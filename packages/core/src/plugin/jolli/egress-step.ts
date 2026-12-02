import { Context, Effect, Layer } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import type { EgressStepBinding } from "@opencode/jolli/egress-step"

const CAPACITY = 512

interface Interface {
  readonly bind: (sessionID: string, assistantMessageID: string, binding: EgressStepBinding) => void
  readonly of: (sessionID: string, assistantMessageID: string) => EgressStepBinding | undefined
}

export class Service extends Context.Service<Service, Interface>()("@opencode/JolliEgressSteps") {}

export const node = makeGlobalNode({
  service: Service,
  layer: Layer.effect(
    Service,
    Effect.gen(function* () {
      // Keys stay in the owning host's memory, ordered by their last use.
      const steps = new Map<string, EgressStepBinding>()
      yield* Effect.addFinalizer(() => Effect.sync(() => steps.clear()))
      return Service.of({
        bind(sessionID, assistantMessageID, binding) {
          const id = JSON.stringify([sessionID, assistantMessageID])
          steps.delete(id)
          steps.set(id, binding)
          if (steps.size <= CAPACITY) return
          const oldest = steps.keys().next()
          if (!oldest.done) steps.delete(oldest.value)
        },
        of(sessionID, assistantMessageID) {
          const id = JSON.stringify([sessionID, assistantMessageID])
          const binding = steps.get(id)
          if (!binding) return undefined
          steps.delete(id)
          steps.set(id, binding)
          return binding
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
