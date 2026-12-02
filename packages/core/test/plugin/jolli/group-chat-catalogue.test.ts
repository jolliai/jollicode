import { expect, test } from "bun:test"
import { Effect } from "effect"
import { Jolli } from "@opencode/schema/jolli"
import { Global } from "@opencode/util/global"
import { groupChatID } from "@opencode/jolli/org-scoped-id"
import { Database } from "../../../src/database/database.js"
import { JolliGroupChat } from "../../../src/plugin/jolli/group-chat.js"
import { makeGroupChatCache } from "../../../src/plugin/jolli/group-chat-cache.js"

test("a chat list without a readable course catalogue cannot purge offline copies", async () => {
  const org = { tenantSlug: "school", orgSlug: "course" }
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname
      if (path === "/api/me/courses") return Response.json({ home: org, courses: [{ id: 7, org }] })
      if (path === "/api/auth/session-config") return Response.json({ groupChatsEnabled: true })
      return Response.json({ convos: [], unavailable: [] })
    },
  })
  const request = { origin: server.url.origin, token: "fixture-token", identity: "student-a" }
  const group = JolliGroupChat.make({ send: fetch, readCatalog: async () => undefined })
  const chat: Jolli.GroupChat = {
    id: groupChatID(org, "kept"),
    viewerId: 1,
    title: "Lab",
    courseId: "7",
    access: "participant",
    processing: false,
    group: { participants: [], formerPeople: [], aliases: [] },
    messages: [],
  }

  await Effect.runPromise(
    Effect.gen(function* () {
      const database = yield* Database.Service
      const cache = makeGroupChatCache(database)
      yield* Effect.promise(() => cache.put(request.identity, chat, 0))
      const result = yield* group.listChats(request, undefined, "7")
      expect(result.complete).toBe(false)
      yield* Effect.promise(() => cache.reconcile(request.identity, [], result.complete, "7"))
      expect((yield* Effect.promise(() => cache.get(request.identity, chat.id)))?.chat.title).toBe("Lab")
    }).pipe(
      Effect.provide(Database.layer({ path: ":memory:" })),
      Effect.provideService(Global.Service, Global.make()),
      Effect.scoped,
    ),
  )
})
