export * as JolliSessionOpen from "./session-open.js"

import { openedOnGateway, openerTextOf } from "@opencode/jolli/opener"
import type { Session } from "@opencode/schema/session"
import { Effect, Option, Schema } from "effect"
import type { KV } from "../../kv.js"

const Record = Schema.Struct({ text: Schema.optionalKey(Schema.String) })
const decode = Schema.decodeUnknownOption(Record)

export const key = (id: Session.ID) => `jolli:session-open:${id}`

/** A record exists even when the gateway supplied no opener. Legacy metadata is read without rewriting it. */
export const read = Effect.fn("JolliSessionOpen.read")(function* (kv: KV.Interface, session: Session.Info) {
  const record = Option.getOrUndefined(decode(yield* kv.get(key(session.id))))
  if (record) return normalized(record.text)
  return openedOnGateway(session) ? normalized(openerTextOf(session)) : undefined
})

export const write = Effect.fn("JolliSessionOpen.write")(function* (kv: KV.Interface, id: Session.ID, text?: string) {
  const record = normalized(text)
  yield* kv.set(key(id), record)
  return record
})

function normalized(text: string | undefined): typeof Record.Type {
  const trimmed = text?.trim()
  return trimmed ? { text: trimmed } : {}
}
