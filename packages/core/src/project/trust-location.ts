export * as LocationTrust from "./trust-location"

import { Context, Effect, Layer } from "effect"
import { makeLocationNode } from "../effect/app-node"
import { Location } from "../location"
import { ProjectTrust } from "./trust"

/** Whether this location may use what its project brings along. */
export class Service extends Context.Service<Service, ProjectTrust.Guard>()("@opencode/LocationTrust") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const location = yield* Location.Service
    const trust = yield* ProjectTrust.Service
    return Service.of(yield* trust.open({ directory: location.directory, worktree: location.project.directory }))
  }),
)

export const node = makeLocationNode({ service: Service, layer, deps: [Location.node, ProjectTrust.node] })
