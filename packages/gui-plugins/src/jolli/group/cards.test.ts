import { expect, test } from "bun:test"
import { Jolli } from "@opencode/schema/jolli"
import { frozenAsTheGroupReadsIt, sessionCardOf, sharedSessionView } from "./cards"

test("reads a message's card, and one with no session to open as withdrawn", () => {
  const card = (sharedSession: { readonly [key: string]: string | number | null }) =>
    sessionCardOf({ payload: { sharedSession } })

  expect(
    card({ publicSessionId: "ses_1", ownerId: 2, title: "Proof", state: "frozen", frozenAt: "t", messageCount: 0 }),
  ).toEqual({
    sessionID: Jolli.SharedSessionID.make("ses_1"),
    ownerId: 2,
    title: "Proof",
    state: "frozen",
    frozenAt: "t",
    messageCount: 0,
  })
  // A gateway that predates the read-time state sends none: such a card stands.
  expect(card({ publicSessionId: "ses_1" })).toMatchObject({ sessionID: "ses_1", state: "live", title: "" })
  // Nulls read as left out: a live card with no freeze, and a withdrawn one with no title, still show.
  expect(
    card({ publicSessionId: "ses_1", ownerId: 2, title: "Proof", state: "live", frozenAt: null, messageCount: null }),
  ).toEqual({ sessionID: Jolli.SharedSessionID.make("ses_1"), ownerId: 2, title: "Proof", state: "live" })
  expect(card({ publicSessionId: "", ownerId: 2, title: null, state: "withdrawn" })).toEqual({
    ownerId: 2,
    title: "",
    state: "withdrawn",
  })
  expect([
    card({ publicSessionId: "", title: "Proof" }),
    card({ publicSessionId: null }),
    card({ publicSessionId: "ses_1", state: "gone" }),
  ]).toEqual(
    [
      { title: "", state: "withdrawn" },
      { title: "", state: "withdrawn" },
      { title: "", state: "withdrawn" },
    ].map((value) => expect.objectContaining(value)),
  )
  expect(sessionCardOf({ payload: { attachments: [] } })).toBeUndefined()
  expect(sessionCardOf({ payload: null })).toBeUndefined()
})

test("a refused read of a card's session says it can't be read here, unless the refusal passes", () => {
  const session = { title: "Proof", messages: [] }

  expect(sharedSessionView({ status: "ok", sharedSession: session })).toEqual({ kind: "read", session })
  expect(sharedSessionView({ status: "refused", httpStatus: 404, code: "not_found" })).toEqual({ kind: "unavailable" })
  expect(sharedSessionView({ status: "refused", httpStatus: 429 })).toEqual({ kind: "failed" })
  expect(sharedSessionView({ status: "unreachable" })).toEqual({ kind: "failed" })
  expect(sharedSessionView(undefined)).toEqual({ kind: "failed" })
})

test("the owner reads their frozen card's session cut where the group reads it, with the agent's opener kept", () => {
  const message = (id: number, timestamp: string) => ({ id, role: "user" as const, content: `${id}`, timestamp })

  const session = {
    title: "Proof",
    messages: [
      message(0, "2026-12-19T12:00:00.000Z"),
      message(1, "2026-12-19T09:00:00.000Z"),
      message(2, "2026-12-19T11:00:00.000Z"),
      // No time to place it after the freeze: it stays, so the owner sees no less than the group.
      message(3, ""),
    ],
  }

  expect(frozenAsTheGroupReadsIt(session, "2026-12-19T10:00:00.000Z").messages.map((item) => item.id)).toEqual([
    0, 1, 3,
  ])
  // A classmate's read is already cut by the gateway, which says when.
  const cut = { ...session, frozenAt: "2026-12-19T10:00:00.000Z" }

  expect(frozenAsTheGroupReadsIt(cut, "2026-12-19T08:00:00.000Z")).toBe(cut)
})
