import { Context, Effect } from "effect"

export interface Interface {
  readonly run: Effect.Effect<void>
  /**
   * Waits until the instance has to be loaded again, because it was built from settings that are not trusted any more,
   * and runs `reopen` for that.
   */
  readonly outdated: (reopen: Effect.Effect<void>) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/InstanceBootstrap") {}

export * as InstanceBootstrap from "./bootstrap-service"
