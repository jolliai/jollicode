export * as LocationTrustReload from "./location-trust"

import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { Location } from "@opencode-ai/core/location"
import { buildLocationServiceMap, LocationServiceMap } from "@opencode-ai/core/location-services"
import { ProjectTrust } from "@opencode-ai/core/project/trust"
import { LocationTrust } from "@opencode-ai/core/project/trust-location"
import { Effect, Layer, RcMap } from "effect"
import { registerDisposer } from "@/effect/instance-registry"

/**
 * The locations behind `/api`. They stay open when an instance is loaded again, since terminals and sessions live in
 * them. Only one that was opened without trust, for a project that has it now, is opened again, and its terminals go on.
 */
const reload = Effect.gen(function* () {
  const locations = yield* LocationServiceMap.Service
  const trust = yield* ProjectTrust.Service
  const services = yield* Effect.context<ProjectTrust.Service>()
  const run = Effect.runPromiseWith(services)

  const reopen = Effect.fnUntraced(function* (ref: Location.Ref) {
    const { state, worktree } = yield* Effect.gen(function* () {
      return {
        state: (yield* LocationTrust.Service).state(),
        worktree: (yield* Location.Service).project.directory,
      }
    }).pipe(Effect.provide(locations.get(ref)))
    if (state !== "restricted") return
    if ((yield* trust.inspect({ directory: ref.directory, worktree })).state === "restricted") return
    yield* locations.reopen(ref)
  })

  const unregister = registerDisposer((directory) =>
    run(
      RcMap.keys(locations.rcMap).pipe(
        Effect.flatMap((refs) =>
          Effect.forEach(
            [...refs].filter((ref) => ref.directory === directory),
            reopen,
            { discard: true },
          ),
        ),
      ),
    ),
  )
  yield* Effect.addFinalizer(() => Effect.sync(unregister))
})

export const locations = Layer.effectDiscard(reload).pipe(
  Layer.provideMerge(buildLocationServiceMap()),
  Layer.provide(AppNodeBuilder.build(ProjectTrust.node)),
)
