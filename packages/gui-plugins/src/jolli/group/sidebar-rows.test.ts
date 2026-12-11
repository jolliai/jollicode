import { expect, test } from "bun:test"
import { adjacentConversation, sidebarConversations } from "./sidebar-rows"

test("course chats and sessions share the sidebar order and limit without losing either kind", () => {
  const chat = {
    id: "site:org:chat",
    title: "Group",
    courseId: "6",
    courseCode: "C6",
    updatedAt: "2026-12-10T00:00:00.000Z",
    participantCount: 2,
    unreadCount: 0,
    processing: false,
    ownership: "owned",
  }

  const sessions = [
    { id: chat.id, time: { created: 0, updated: Date.parse(chat.updatedAt) + 1 } },
    { id: "ses_earlier", time: { created: 0, updated: Date.parse(chat.updatedAt) - 1 } },
  ]

  expect(sidebarConversations(sessions, [chat], 2).map((row) => row.kind)).toEqual(["session", "group"])

  const rows = sidebarConversations(sessions, [chat], 3)

  expect(adjacentConversation(rows, { kind: "session", id: chat.id }, 1)).toBe(rows[1])
  expect(adjacentConversation(rows, { kind: "group", id: chat.id }, 1)).toBe(rows[2])
  expect(adjacentConversation(rows, { kind: "session", id: "ses_earlier" }, 1)).toBe(rows[0])
  expect(adjacentConversation(rows, { kind: "session", id: chat.id }, -1)).toBe(rows[2])
  expect(adjacentConversation(rows, undefined, 1)).toBe(rows[0])
  expect(adjacentConversation(rows, { kind: "session", id: "outside" }, -1)).toBe(rows[2])
  expect(adjacentConversation(rows.slice(0, 1), { kind: "session", id: chat.id }, 1)).toBe(rows[0])
  expect(adjacentConversation([], undefined, -1)).toBeUndefined()
})
