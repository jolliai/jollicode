export * as ConfigHost from "./host.js"

import { makeGlobalNode } from "@opencode/util/effect/app-node"
import type { Document } from "@opencode/schema/config"
import type { ConfigFlag } from "@opencode/schema/config/flag"
import { Context, Layer } from "effect"

export interface Record {
  readonly document: Document
  readonly flag?: ConfigFlag.Key
}

/** Installation-owned configuration, independent of accounts and Location plugin activation. */
export class Service extends Context.Service<
  Service,
  {
    readonly documents: () => readonly Record[]
    readonly defaults: () => readonly Record[]
    readonly install: (source: string, record: Record, defaults?: boolean) => void
  }
>()("@opencode/ConfigHost") {}

export const node = makeGlobalNode({
  service: Service,
  layer: Layer.sync(Service, () => {
    const documents = new Map<string, { record: Record; defaults: boolean }>()
    return {
      documents: () => [...documents.values()].filter((entry) => !entry.defaults).map((entry) => entry.record),
      defaults: () => [...documents.values()].filter((entry) => entry.defaults).map((entry) => entry.record),
      install: (source, record, defaults = false) => {
        documents.set(source, { record, defaults })
      },
    }
  }),
  deps: [],
})
