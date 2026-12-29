import { ProjectTrust } from "@opencode/core/project/trust"
import { Context, Effect, Layer } from "effect"

// Approve only this fixture's current bytes, then boot a fresh Location with the persisted decision.
export const approvedProject = ProjectTrust.node.replace(
  ProjectTrust.node.mapLayer((layer) =>
    Layer.unwrap(
      Effect.gen(function* () {
        const trust = Context.get(yield* Layer.build(layer), ProjectTrust.Service)
        const report = yield* trust.inspect
        if (!report.items.length) return Layer.fresh(layer)
        if (!report.fingerprint) return yield* Effect.die(new Error("Cannot inspect project fixture"))
        yield* trust.decide(report.fingerprint, "trusted").pipe(Effect.orDie)
        return Layer.fresh(layer)
      }),
    ),
  ),
)
