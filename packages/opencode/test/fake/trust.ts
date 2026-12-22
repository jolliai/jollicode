import { Global } from "@opencode-ai/core/global"
import type { ProjectTrust } from "@opencode-ai/core/project/trust"
import { ProjectTrustContent } from "@opencode-ai/core/project/trust-content"
import { Effect, Layer } from "effect"
import { InstanceState } from "../../src/effect/instance-state"
import { InstanceTrust } from "../../src/project/instance-trust"

const guard = (state: ProjectTrust.State) => (target: ProjectTrust.Target) =>
  Effect.promise(() => ProjectTrustContent.read(target, Global.Path)).pipe(
    Effect.map(
      (content): ProjectTrust.Guard => ({
        report: () => ({ state, declined: false, items: [], content }),
        state: () => state,
        check: Effect.succeed(state),
        recorded: Effect.succeed(state),
        tightened: () => false,
        lost: Effect.never,
        recovered: Effect.never,
        load: (read) => read(state),
      }),
    ),
  )

const layer = (state: ProjectTrust.State) =>
  Layer.succeed(
    InstanceTrust.Service,
    InstanceTrust.Service.of({
      get: () => InstanceState.context.pipe(Effect.flatMap(guard(state))),
      open: guard(state),
    }),
  )

/** For tests about something else, whose project has config that a user would have to trust first. */
export const trusted = layer("trusted")
export const restricted = layer("restricted")
export const plain = layer("plain")

export * as TrustTest from "./trust"
