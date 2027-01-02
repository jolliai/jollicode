export * as App from "./app.js"

import { Brand } from "@opencode/util/brand"
import { Context, Effect, Layer, Option } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"

export interface Info {
  readonly name: string
  readonly version: string
  readonly channel: string
}

export class Service extends Context.Service<Service, Info>()("@opencode/App") {}

export function make(input: Partial<Info> = {}): Info {
  return {
    name: input.name ?? Brand.bin,
    version: input.version ?? "unknown",
    channel: input.channel ?? "unknown",
  }
}

export function useragent(app: Info) {
  return Brand.userAgent(app.channel, app.version, app.name)
}

// Standalone clients can call the gateway without an application layer.
export const currentUserAgent = Effect.map(Effect.serviceOption(Service), (app) =>
  Option.isSome(app) ? useragent(app.value) : Brand.userAgent(),
)

export const layer = (input?: Partial<Info>) => Layer.succeed(Service, make(input))

export const configured = (input?: Partial<Info>) => makeGlobalNode({ service: Service, layer: layer(input), deps: [] })

export const node = configured()
