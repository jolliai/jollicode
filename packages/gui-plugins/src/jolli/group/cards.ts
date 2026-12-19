// A member's shared Jolli Code session in the group's task chat: the card a message carries, whether its writer may
// withdraw it, and how a read of its session is shown. Ported from v1 #101 and #105 (`sessionCardOf`,
// `cardWithdrawable`, `sharedSessionView` and `frozenAsTheGroupReadsIt` in `jolli/group-chat.ts`).
import { Jolli } from "@opencode/schema/jolli"
import { Option, Schema } from "effect"
import { shortTime } from "../task-copy"
import { refusalPasses } from "./follow-machine"
import type { GroupChat, GroupMessage, GroupResult } from "./types"

/**
 * The card a message carries, as the gateway reads it. A withdrawn card comes with no session id and no title; a
 * state this plugin does not know reads as withdrawn, which opens nothing.
 */
const Payload = Schema.decodeUnknownOption(
  Schema.Struct({
    sharedSession: Schema.Struct({
      // A withdrawn card is sent with an empty id today; one left out or null reads as withdrawn too.
      publicSessionId: Schema.optionalKey(Schema.NullOr(Schema.String)),
      ownerId: Schema.optionalKey(Schema.NullOr(Schema.Int)),
      // The gateway leaves these out rather than sending null today; a null reads as left out, so a column passed
      // through as it is stored can't hide the card.
      title: Schema.optionalKey(Schema.NullOr(Schema.String)),
      state: Schema.optionalKey(Schema.NullOr(Schema.String)),
      frozenAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
      messageCount: Schema.optionalKey(Schema.NullOr(Schema.Int)),
    }),
  }),
)

const sharedSessionID = Schema.decodeUnknownOption(Jolli.SharedSessionID)

export type SessionCard = {
  /** Absent once withdrawn: there is nothing to open. */
  readonly sessionID?: Jolli.SharedSessionID
  readonly ownerId?: number
  readonly title: string
  readonly state: "live" | "frozen" | "withdrawn"
  readonly frozenAt?: string
  readonly messageCount?: number
}

/** The card a message carries, or undefined; a card whose session id is not one reads as withdrawn. */
export function sessionCardOf(message: Pick<GroupMessage, "payload">): SessionCard | undefined {
  const card = Option.getOrUndefined(Payload(message.payload))?.sharedSession

  if (!card) return undefined

  const sessionID = Option.getOrUndefined(sharedSessionID(card.publicSessionId))
  // A server that predates the read-time state sends none: such a card is one that stands.
  const state = card.state ?? "live"
  const ownerId = card.ownerId ?? undefined

  if ((state !== "live" && state !== "frozen") || !sessionID) return { ownerId, title: "", state: "withdrawn" }

  return {
    sessionID,
    ownerId,
    title: card.title ?? "",
    state,
    frozenAt: state === "frozen" ? (card.frozenAt ?? undefined) : undefined,
    messageCount: card.messageCount ?? undefined,
  }
}

/**
 * Whether the writer's own card offers Withdraw: a card that stands, in a chat they take part in that its group's
 * hand-in has not locked, while the chat is read live. Whether the chat takes messages does not matter: the gateway
 * takes a withdrawal after the due date too. The gateway decides; this only keeps the button off where it can't work.
 */
export function cardWithdrawable(input: {
  readonly own: boolean
  readonly card: SessionCard
  readonly chat: Pick<GroupChat, "access" | "locked">
  readonly online: boolean
}) {
  return (
    input.own &&
    input.card.state !== "withdrawn" &&
    input.chat.access !== "reader" &&
    !input.chat.locked &&
    input.online
  )
}

/** An instant as a card shows it, or as the gateway wrote it when it is not one. */
export function cardTime(instant: string) {
  return Number.isNaN(Date.parse(instant)) ? instant : shortTime(instant)
}

export type SharedSession = NonNullable<GroupResult["sharedSession"]>

/**
 * What the viewer shows for a read: the session; that it can no longer be read here (a card withdrawn or frozen out
 * since, or a reader who left the group); or a failure worth trying again, which a refusal that passes is too. The
 * read is never cached, and a refusal of it never closes the chat (Core answers revoked as refused for it).
 */
export function sharedSessionView(
  answer: GroupResult | undefined,
): { readonly kind: "read"; readonly session: SharedSession } | { readonly kind: "unavailable" | "failed" } {
  if (answer?.status === "ok" && answer.sharedSession) return { kind: "read", session: answer.sharedSession }

  if (answer?.status !== "refused" && answer?.status !== "revoked") return { kind: "failed" }

  return refusalPasses(answer) ? { kind: "failed" } : { kind: "unavailable" }
}

/**
 * A frozen card's session as the group reads it. A classmate's read is cut at the freeze by the gateway; the card's
 * owner reads their own session whole, so it is cut here, at the card's time, to show them what the group sees. The
 * agent's opener (id 0) comes before anything and always stays.
 */
export function frozenAsTheGroupReadsIt(session: SharedSession, frozenAt: string | undefined): SharedSession {
  if (session.frozenAt !== undefined || frozenAt === undefined) return session
  const cut = Date.parse(frozenAt)

  if (Number.isNaN(cut)) return session

  return {
    ...session,
    frozenAt,
    // A message whose time doesn't parse can't be placed after the freeze, so it stays: hiding it would show the owner
    // less than the group reads.
    messages: session.messages.filter((message) => {
      const at = Date.parse(message.timestamp)

      return message.id === 0 || Number.isNaN(at) || at <= cut
    }),
  }
}
