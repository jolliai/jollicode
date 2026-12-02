export * as JolliGroupChatEvent from "./jolli-group-chat-event.js"
import { Schema } from "effect"
import { ephemeral, inventory } from "./event.js"
import { optional } from "./schema.js"

// Payloads stay canonical here; EventFeed registration belongs to the API migration.
const Changed = ephemeral({ type: "jolli.groupChat.changed", schema: { chatID: Schema.String.pipe(optional) } })
const Revoked = ephemeral({ type: "jolli.groupChat.revoked", schema: { chatID: Schema.String } })
const Answer = ephemeral({
  type: "jolli.groupChat.answer",
  schema: {
    chatID: Schema.String,
    type: Schema.String,
    content: Schema.String.pipe(optional),
    seq: Schema.Int.pipe(optional),
    frameSeq: Schema.Int.pipe(optional),
    reset: Schema.Boolean.pipe(optional),
    truncated: Schema.Boolean.pipe(optional),
  },
})
const Mention = ephemeral({ type: "jolli.groupChat.mention", schema: { chatID: Schema.String } })
const ListChanged = ephemeral({ type: "jolli.groupChat.listChanged", schema: { chatID: Schema.String.pipe(optional) } })
/**
 * The credential went away (a sign-out, one that could not be renewed, one another process removed), another
 * account signed in, or the sidecar cannot tell whose group chats are on screen: drop them all. With
 * `sameAccount` the same person signed in again over a credential the sidecar was following: everything stays,
 * and only the streams restart, so lists and open chats read and watch again.
 */
const Reset = ephemeral({ type: "jolli.groupChat.reset", schema: { sameAccount: Schema.Boolean.pipe(optional) } })
export const Event = {
  Changed,
  Revoked,
  Answer,
  Mention,
  ListChanged,
  Reset,
  Definitions: inventory(Changed, Revoked, Answer, Mention, ListChanged, Reset),
}
