export * as InstanceTrust from "./instance-trust"

import { makeGlobalNode } from "@opencode-ai/core/effect/app-node"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Npm } from "@opencode-ai/core/npm"
import { ProjectTrust } from "@opencode-ai/core/project/trust"
import { Context, Effect, Layer, type Scope } from "effect"
import { InstanceState } from "@/effect/instance-state"
import type { InstanceContext } from "./instance-context"
import { TrustEvents } from "./trust-events"
import { TrustNotice } from "./trust-notice"
import { TrustSetup } from "./trust-setup"

export interface Interface {
  /** The trust of the current instance. The first call finishes Jolli Code's own writes, so nothing may load before it. */
  readonly get: () => Effect.Effect<ProjectTrust.Guard>
  /** The same for code that loads project settings without an instance. */
  readonly open: (target: ProjectTrust.Target) => Effect.Effect<ProjectTrust.Guard, never, Scope.Scope>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/InstanceTrust") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const trust = yield* ProjectTrust.Service
    const npm = yield* Npm.Service
    const open = Effect.fn("InstanceTrust.open")(function* (target: ProjectTrust.Target) {
      if (!Flag.JOLLICODE_MANAGED_CLI) {
        yield* TrustSetup.run(target).pipe(
          Effect.provideService(ProjectTrust.Service, trust),
          Effect.provideService(Npm.Service, npm),
        )
      }
      const guard = yield* trust.open(target).pipe(TrustEvents.slow(target.directory, "checking"))
      if (guard.state() === "restricted") TrustNotice.restricted(target.directory)
      return guard
    })
    const state = yield* InstanceState.make((ctx) =>
      open({ directory: ctx.directory, worktree: ctx.worktree }).pipe(
        Effect.tap((guard) => guard.lost.pipe(Effect.andThen(TrustEvents.updated(ctx.directory)), Effect.forkScoped)),
      ),
    )
    return Service.of({ get: () => InstanceState.get(state), open })
  }),
)

/**
 * What a service builds from the project's settings, for as long as the project is trusted. Once it is not, the same is
 * built again from the settings of a restricted project, and nothing of the first is used any more.
 */
export const follow = <A, E, R>(init: (ctx: InstanceContext) => Effect.Effect<A, E, R | Scope.Scope>) =>
  Effect.gen(function* () {
    const trust = yield* Service
    const opened = yield* InstanceState.make(init)
    const restricted = yield* InstanceState.make(init)
    return Effect.gen(function* () {
      return yield* InstanceState.get((yield* trust.get()).state() === "restricted" ? restricted : opened)
    })
  })

export const node = makeGlobalNode({ service: Service, layer, deps: [ProjectTrust.node, Npm.node] })
