import type { OpenCodeEvent } from "@opencode/client"
import type { EventSubscribeInput } from "@opencode/client/effect/api"
import type { SelectedEvent, SubscribeOptions } from "@opencode/client/promise/api"

// Feed extensions deliver directly to subscribed streams; plugin subscriptions only select Bus and RPC events.
export type EventType = NonNullable<EventSubscribeInput["types"]>[number]

export interface EventDomain {
  readonly subscribe: <Type extends EventType = EventType>(
    options?: SubscribeOptions<Type>,
  ) => AsyncIterable<SelectedEvent<OpenCodeEvent, Type>>
}
