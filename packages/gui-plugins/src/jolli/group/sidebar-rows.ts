import type { SessionInfo } from "@opencode/client/promise"
import type { GroupResult } from "./types"

export type GroupSummary = NonNullable<GroupResult["chats"]>[number]

type Session = Pick<SessionInfo, "id" | "time">

/** Both kinds share one recency limit. A group id is allowed to equal a session id. */
export function sidebarConversations<S extends Session>(
  sessions: readonly S[],
  groups: readonly GroupSummary[],
  limit: number,
) {
  const rows = [
    ...sessions.map((session) => ({ kind: "session" as const, session, updated: session.time.updated })),
    ...groups.map((chat) => ({ kind: "group" as const, chat, updated: Date.parse(chat.updatedAt) || 0 })),
  ]

  return rows.sort((left, right) => right.updated - left.updated).slice(0, limit)
}

export type SidebarConversation = ReturnType<typeof sidebarConversations<SessionInfo>>[number]

/** The next visible conversation, wrapping at either end; a route outside the list starts at that end. */
export function adjacentConversation<S extends Session>(
  rows: Readonly<ReturnType<typeof sidebarConversations<S>>>,
  selected: { kind: "session" | "group"; id: string } | undefined,
  offset: -1 | 1,
) {
  const index = rows.findIndex(
    (row) => row.kind === selected?.kind && (row.kind === "session" ? row.session.id : row.chat.id) === selected?.id,
  )

  return rows[index === -1 ? (offset > 0 ? 0 : rows.length - 1) : (index + offset + rows.length) % rows.length]
}
