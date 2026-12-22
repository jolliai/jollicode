export * as PtyStore from "./store"

import { Context, Effect, Layer } from "effect"
import type { Pty } from "@opencode-ai/schema/pty"
import type { Types } from "effect"
import type { Disp, Proc } from "#pty"
import { makeLocationNode } from "../effect/app-node"
import type { PtyID } from "./schema"

export type Subscriber = {
  readonly onData: (chunk: string) => void
  readonly onEnd: (event: { exitCode?: number }) => void
  active: boolean
  detached: boolean
  pending: string[]
  end?: { exitCode?: number }
}

export type Active = {
  info: Types.DeepMutable<typeof Pty.Info.Type>
  process: Proc
  buffer: string
  bufferCursor: number
  cursor: number
  subscribers: Map<object, Subscriber>
  listeners: Disp[]
}

/** The terminals of a location, apart from the location itself, which may be opened again while they run. */
export interface Interface {
  readonly sessions: Map<PtyID, Active>
  readonly exitOrder: PtyID[]
}

export class Service extends Context.Service<Service, Interface>()("@opencode/PtyStore") {}

export function make(): Interface {
  return { sessions: new Map(), exitOrder: [] }
}

export function notifyEnd(session: Active, event: { exitCode?: number }) {
  for (const subscriber of session.subscribers.values()) {
    if (!subscriber.active) {
      subscriber.end = event
      continue
    }
    try {
      subscriber.onEnd(event)
    } catch {}
  }
  session.subscribers.clear()
}

export function teardown(session: Active) {
  for (const listener of session.listeners) listener.dispose()
  session.listeners.length = 0
  if (session.info.status === "running") {
    try {
      session.process.kill()
    } catch {}
  }
  notifyEnd(session, {})
}

export function close(store: Interface) {
  for (const session of store.sessions.values()) teardown(session)
  store.sessions.clear()
  store.exitOrder.length = 0
}

const layer = Layer.effect(
  Service,
  Effect.acquireRelease(Effect.sync(make), (store) => Effect.sync(() => close(store))),
)

export const node = makeLocationNode({ service: Service, layer, deps: [] })
