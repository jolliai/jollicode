import { LocationTrust } from "@opencode-ai/core/project/trust-location"
import type { ProjectTrust } from "@opencode-ai/core/project/trust"
import { Effect, Layer } from "effect"

/** For tests about something other than trust, whose project is not on disk or was not trusted by a user. */
export function trustLayer(state: ProjectTrust.State) {
  return Layer.succeed(
    LocationTrust.Service,
    LocationTrust.Service.of({
      report: () => ({ state, declined: false, items: [] }),
      state: () => state,
      check: Effect.succeed(state),
      recorded: Effect.succeed(state),
      tightened: () => false,
      lost: Effect.never,
      recovered: Effect.never,
      load: (read) => read(state),
    }),
  )
}
