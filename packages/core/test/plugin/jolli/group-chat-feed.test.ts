import { expect } from "bun:test"
import { Effect, Exit, Fiber, Scope, Stream } from "effect"
import { Jolli } from "@opencode/schema/jolli"
import { testEffect } from "../../lib/effect.js"
import { id, layer, make, org, other, record, until } from "../../fixture/jolli-group-feed.js"
import { notificationChat } from "../../../src/plugin/jolli/group-chat-notifications.js"

const it = testEffect(layer)
const wait = (condition: () => boolean) => Effect.promise(() => until(condition))

it.live("scoped EventFeed-shaped connections release their upstream leases", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    const received: typeof fixture.events = []
    const extension = {
      open: (streamID: string, send: (event: (typeof fixture.events)[number]) => Effect.Effect<void>) =>
        Effect.gen(function* () {
          yield* fixture.feed.connect(streamID)
          yield* Stream.runForEach(fixture.feed.events, send).pipe(Effect.forkScoped({ startImmediately: true }))
        }),
    }
    const owner = yield* Scope.Scope
    const scope = yield* Scope.fork(owner)
    yield* extension
      .open("stream-1", (event) =>
        Effect.sync(() => {
          received.push(event)
        }),
      )
      .pipe(Scope.provide(scope))
    yield* fixture.feed.watch("stream-1", id, true)
    yield* wait(() => fixture.state.baselines === 1 && fixture.state.active >= 2)
    fixture.push("convo", { type: "content_chunk", content: "extension answer" })
    yield* wait(() =>
      received.some((event) => event.type === "jolli.groupChat.answer" && event.data.content === "extension answer"),
    )
    yield* Scope.close(scope, Exit.void)
    yield* wait(() => fixture.state.active === 0)
  }),
)

it.live("two clients share a chat stream and the last lease closes it", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    const first = yield* fixture.openClient("one")
    const second = yield* fixture.openClient("two")
    yield* fixture.feed.watch("one", id, true)
    yield* fixture.feed.watch("two", id, true)
    yield* wait(() => fixture.state.baselines === 1)
    yield* Scope.close(first, Exit.void)
    fixture.push("convo", { type: "content_chunk", content: "still followed" })
    yield* wait(() => fixture.contents().includes("still followed"))
    yield* Scope.close(second, Exit.void)
    yield* wait(() => fixture.state.active === 0)
  }),
)

it.live("replacing a connection lease cannot let its old finalizer release the new one", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    const old = yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(() => fixture.state.baselines === 1)
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* Scope.close(old, Exit.void)
    yield* wait(() => fixture.state.baselines === 2)
    fixture.push("convo", { type: "content_chunk", content: "new lease" })
    yield* wait(() => fixture.contents().includes("new lease"))
    expect(yield* fixture.feed.watch("missing", id, true)).toBe(false)
  }),
)

it.live("reconciles a running baseline with held live frames without duplicate answer text", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    const reply = Promise.withResolvers<Response>()
    fixture.state.baseline = () => reply.promise
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(() => fixture.state.baselines === 1)
    fixture.push("convo", { type: "turn_start", turnId: "turn", frameSeq: 1 })
    fixture.push("convo", { type: "content_chunk", content: "first", frameSeq: 2 })
    fixture.push("convo", { type: "content_chunk", content: "second", frameSeq: 3 })
    reply.resolve(
      Response.json({
        running: true,
        throughFrameSeq: 2,
        frames: [
          { type: "turn_start", turnId: "turn", frameSeq: 1 },
          { type: "content_chunk", content: "first", frameSeq: 2 },
        ],
      }),
    )
    yield* wait(() => fixture.contents().includes("second"))
    expect(fixture.contents()).toEqual(["first", "second"])
  }),
)

it.live("readers follow changed records without baseline requests or answer text", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    yield* fixture.openClient()
    yield* fixture.feed.access(id, "reader")
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(() => fixture.events.some((event) => event.type === "jolli.groupChat.changed"))
    fixture.push("convo", { type: "content_chunk", content: "not for a reader" })
    fixture.push("convo", { type: "group_message_added" })
    yield* wait(() => fixture.events.filter((event) => event.type === "jolli.groupChat.changed").length >= 2)
    expect(fixture.state.baselines).toBe(0)
    expect(fixture.contents()).toEqual([])
  }),
)

it.live("Mercure subscriptions use all-org notifications and conversation access proof", () =>
  Effect.gen(function* () {
    const fixture = yield* make({ mercure: true })
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(() => fixture.state.checks === 1 && fixture.state.baselines === 1 && fixture.state.active >= 2)
    fixture.push("notifications", {
      type: "notification:created",
      org,
      notification: { type: "group-chat-mention", payload: { recordId: "chat-1" } },
    })
    fixture.push("convo", {
      type: "conversation_frames",
      frames: [
        { type: "turn_start", turnId: "turn" },
        { type: "content_chunk", content: "hub answer" },
      ],
    })
    yield* wait(
      () =>
        fixture.contents().includes("hub answer") &&
        fixture.events.some((event) => event.type === "jolli.groupChat.mention"),
    )
    expect(fixture.state.tokens).toContainEqual({ type: "notifications", allOrgs: true })
    expect(
      fixture.state.requests.some(
        (request) => request.path === "/hub" && request.authorization === "Bearer fixture-subscriber",
      ),
    ).toBe(true)
  }),
)

it.live("conversation topic resets reconnect and join the running turn again", () =>
  Effect.gen(function* () {
    const fixture = yield* make({ mercure: true })
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(() => fixture.state.baselines === 1)
    fixture.push("convo", { type: "conversation_stream_reset" })
    yield* wait(() => fixture.state.baselines === 2)
    fixture.push("convo", { type: "conversation_access_changed" })
    yield* wait(() => fixture.state.baselines === 3)
  }),
)

it.live("session_revoked purges the offline copy before publishing the revocation", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    const credential = yield* fixture.auth.current()
    if (!credential) return yield* Effect.die("Missing fixture credential")
    const chat: Jolli.GroupChat = {
      id,
      viewerId: 1,
      title: "Offline",
      courseId: "7",
      access: "participant",
      processing: false,
      group: { participants: [], formerPeople: [], aliases: [] },
      messages: [],
    }
    yield* Effect.promise(() =>
      fixture.cache.put(credential.cacheIdentity, chat, fixture.cache.version(credential.cacheIdentity, id)),
    )
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(() => fixture.state.baselines === 1)
    fixture.push("convo", { type: "session_revoked" })
    yield* wait(() => fixture.events.some((event) => event.type === "jolli.groupChat.revoked"))
    expect(yield* Effect.promise(() => fixture.cache.get(credential.cacheIdentity, id))).toBeUndefined()
    expect(fixture.events.some((event) => event.type === "jolli.groupChat.revoked" && event.data.chatID === id)).toBe(
      true,
    )
  }),
)

it.live("agent asks resolve on admission, serialize per chat, and forward their own response once", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    const reply = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>()
    fixture.state.post = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            reply.resolve(controller)
            controller.enqueue(record({ type: "message_received" }))
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      )
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(() => fixture.state.baselines === 1)
    yield* fixture.feed.sendMessage(id, { message: "help", clientRequestId: "request-1", mentionedAssistantId: 21 })
    const error = yield* fixture.feed
      .sendMessage(id, { message: "again", clientRequestId: "request-2", mentionedAssistantId: 21 })
      .pipe(Effect.flip)
    expect(error).toMatchObject({ status: 409, code: "agent_busy" })
    const controller = yield* Effect.promise(() => reply.promise)
    controller.enqueue(record({ type: "turn_start", turnId: "own" }))
    controller.enqueue(record({ type: "content_chunk", content: "own answer" }))
    yield* wait(() => fixture.contents().includes("own answer"))
    const changes = fixture.events.filter((event) => event.type === "jolli.groupChat.changed").length
    fixture.push("convo", { type: "content_chunk", content: "subscription duplicate" })
    fixture.push("convo", { type: "membership_changed" })
    yield* wait(() => fixture.events.filter((event) => event.type === "jolli.groupChat.changed").length > changes)
    controller.enqueue(record({ type: "processing_complete" }))
    controller.close()
    expect(fixture.contents()).not.toContain("subscription duplicate")
  }),
)

it.live("an ask refused before admission remains a refusal rather than an uncertain send", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    fixture.state.post = () =>
      new Response(record({ type: "error" }), { headers: { "content-type": "text/event-stream" } })
    const error = yield* fixture.feed
      .sendMessage(id, { message: "help", clientRequestId: "refused", mentionedAssistantId: 21 })
      .pipe(Effect.flip)
    expect(error).toMatchObject({ code: "message_refused" })
  }),
)

it.live("same-account reauthorization resets streams, ordinary refresh does not, and logout drops them", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(() => fixture.state.baselines === 1)
    yield* fixture.refresh()
    expect(fixture.events.filter((event) => event.type === "jolli.groupChat.reset")).toEqual([])
    yield* fixture.login("student", "replacement")
    yield* wait(() => fixture.state.active === 0)
    expect(fixture.events.filter((event) => event.type === "jolli.groupChat.reset").map((event) => event.data)).toEqual(
      [{ sameAccount: true }],
    )
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(() => fixture.state.baselines === 2)
    yield* fixture.logout()
    yield* wait(() => fixture.state.active === 0)
    expect(fixture.events.filter((event) => event.type === "jolli.groupChat.reset").map((event) => event.data)).toEqual(
      [{ sameAccount: true }, {}],
    )
  }),
)

it.live("an account switch drops old streams and cannot relay their queued content as the new account", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(() => fixture.state.baselines === 1)
    fixture.push("convo", { type: "content_chunk", content: "queued old answer" })
    yield* fixture.login("other-student", "other-token")
    yield* wait(() => fixture.state.active === 0)
    const reset = fixture.events.findLastIndex((event) => event.type === "jolli.groupChat.reset")
    expect(fixture.events.slice(reset + 1).some((event) => event.type === "jolli.groupChat.answer")).toBe(false)
    expect(fixture.events.filter((event) => event.type === "jolli.groupChat.reset").map((event) => event.data)).toEqual(
      [{}],
    )
  }),
)

it.live("resource and reference operations use the pinned account and course organization", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    const result = yield* fixture.feed.authorized((request, _chat, _resources, reference) =>
      reference.readJolliReference(request, {
        target: { kind: "course", courseId: "school:other:32" },
        reference: { kind: "material", materialId: 7 },
        operation: "read",
      }),
    )
    expect(result).toEqual({ title: "Fixture material" })
    expect(fixture.state.requests.at(-1)).toMatchObject({ org: "other", authorization: "Bearer fixture-token" })
  }),
)

it.live("composer catalog reads cannot send an old account's credential after replacement", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    const context = yield* Effect.context<never>()
    const run = Effect.runPromiseWith(context)
    const result = yield* fixture.feed
      .authorized(async (request, _chat, resources) => {
        await run(fixture.login("other-student", "replacement-token"))
        return resources.chatFeatures(request, id)
      })
      .pipe(Effect.result)
    if (result._tag !== "Failure") return yield* Effect.die("The old composer read succeeded after switching accounts")
    expect(result.failure).toMatchObject({ code: "account_changed", status: 409 })
    expect(
      fixture.state.requests.filter(
        (request) => request.path === "/api/agent/models" || request.path.endsWith("/assistant-choices"),
      ),
    ).toEqual([])
  }),
)

it.live("attachment uploads pin gateway registration while signed storage receives no gateway credential", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    const uploaded = yield* fixture.feed.uploadAttachment(
      id,
      new Request("http://localhost/upload", {
        method: "POST",
        headers: { "x-filename": "notes.txt", "x-file-size": "7" },
        body: "fixture",
      }),
    )
    expect(uploaded).toEqual({ id: 10, index: { status: "ready" } })
    expect(fixture.state.uploaded).toBe("fixture")
    expect(fixture.state.registered).toBe(1)
    expect(fixture.state.requests.find((request) => request.path === "/signed-upload")?.authorization).toBeNull()
    expect(fixture.state.requests.find((request) => request.path === "/api/attachments/10/register")).toMatchObject({
      org: "course",
      authorization: "Bearer fixture-token",
    })
  }),
)

it.live("notification mapping rejects missing, unknown, malformed, and cross-organization identifiers", () =>
  Effect.sync(() => {
    const allowed = new Set([`${org.tenantSlug}:${org.orgSlug}`, `${other.tenantSlug}:${other.orgSlug}`])
    const frame = {
      type: "notification:created",
      org,
      notification: { type: "group-chat-mention", payload: { recordId: "chat-1" } },
    }
    expect(notificationChat(frame, allowed)).toEqual({ type: "mention", id })
    expect(notificationChat({ ...frame, org: undefined }, allowed)).toBeUndefined()
    expect(notificationChat({ ...frame, org: { ...org, orgSlug: "unknown" } }, allowed)).toBeUndefined()
    expect(
      notificationChat(
        { ...frame, notification: { type: "group-chat-mention", payload: { recordId: "bad:id" } } },
        allowed,
      ),
    ).toBeUndefined()
  }),
)

it.live("an ambiguous stream refusal asks for a reread without revoking the chat", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    fixture.state.streamRefusal = () => Response.json({ error: "Tenant context required" }, { status: 404 })
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(() => fixture.events.some((event) => event.type === "jolli.groupChat.changed"))
    expect(fixture.events.some((event) => event.type === "jolli.groupChat.revoked")).toBe(false)
  }),
)

it.live("a stream's SSO requirement asks for a reread without treating access as revoked", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    fixture.state.streamRefusal = () => Response.json({ error: "sso_required", code: "sso_required" }, { status: 403 })
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(() => fixture.events.some((event) => event.type === "jolli.groupChat.changed"))
    expect(fixture.events.some((event) => event.type === "jolli.groupChat.revoked")).toBe(false)
  }),
)

it.live("baseline not_allowed identifies a reader and suppresses live answer text", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    fixture.state.baseline = () => Response.json({ code: "not_allowed" }, { status: 403 })
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(() => fixture.events.some((event) => event.type === "jolli.groupChat.changed"))
    fixture.push("convo", { type: "content_chunk", content: "hidden" })
    fixture.push("convo", { type: "group_message_added" })
    const count = fixture.events.filter((event) => event.type === "jolli.groupChat.changed").length
    yield* wait(() => fixture.events.filter((event) => event.type === "jolli.groupChat.changed").length > count)
    expect(fixture.contents()).toEqual([])
  }),
)

it.live("failed and truncated baselines are marked as partial rather than complete answers", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    fixture.state.baseline = () =>
      Response.json({
        running: true,
        truncated: true,
        frames: [{ type: "content_chunk", content: "incomplete prefix" }],
      })
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(() => fixture.events.some((event) => event.type === "jolli.groupChat.answer"))
    expect(
      fixture.events.some(
        (event) => event.type === "jolli.groupChat.answer" && event.data.reset && event.data.truncated,
      ),
    ).toBe(true)
    expect(fixture.contents()).toEqual([])
  }),
)

it.live("frame sequences restart for the next turn and orphaned turns refresh the record", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(() => fixture.state.baselines === 1)
    fixture.push("convo", { type: "turn_start", turnId: "first", frameSeq: 1 })
    fixture.push("convo", { type: "content_chunk", content: "first", frameSeq: 2 })
    fixture.push("convo", { type: "turn_start", turnId: "next", frameSeq: 1 })
    fixture.push("convo", { type: "content_chunk", content: "next", frameSeq: 2 })
    fixture.push("convo", { type: "agent_turn_orphaned" })
    yield* wait(
      () =>
        fixture.contents().includes("next") && fixture.events.some((event) => event.type === "jolli.groupChat.changed"),
    )
    expect(fixture.contents()).toEqual(["first", "next"])
  }),
)

it.live("an interrupted ask rejoins the subscription before releasing its answer suppression", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    fixture.state.post = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(record({ type: "message_received" }))
            controller.enqueue(record({ type: "turn_start", turnId: "own" }))
            controller.enqueue(record({ type: "content_chunk", content: "prefix" }))
            controller.close()
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      )
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(() => fixture.state.baselines === 1)
    fixture.state.baseline = () =>
      Response.json({
        running: true,
        throughFrameSeq: 2,
        frames: [
          { type: "turn_start", turnId: "own", frameSeq: 1 },
          { type: "content_chunk", content: "joined", frameSeq: 2 },
        ],
      })
    yield* fixture.feed.sendMessage(id, { message: "help", clientRequestId: "interrupted", mentionedAssistantId: 21 })
    yield* wait(() => fixture.state.baselines === 2 && fixture.contents().includes("joined"))
    fixture.push("convo", { type: "content_chunk", content: "continuation", frameSeq: 3 })
    yield* wait(() => fixture.contents().includes("continuation"))
  }),
)

it.live("a pending admission is aborted when credentials are replaced", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    const arrived = Promise.withResolvers<void>()
    fixture.state.post = (request) =>
      new Promise<Response>((resolve) => {
        arrived.resolve()
        request.signal.addEventListener("abort", () => resolve(new Response(null, { status: 409 })), { once: true })
      })
    const pending = yield* fixture.feed
      .sendMessage(id, { message: "help", clientRequestId: "pending", mentionedAssistantId: 21 })
      .pipe(Effect.result, Effect.forkChild({ startImmediately: true }))
    yield* Effect.promise(() => arrived.promise)
    yield* fixture.login("other-student", "other-token")
    const result = yield* Fiber.join(pending)
    if (result._tag !== "Failure") return yield* Effect.die("The old admission succeeded after switching accounts")
    expect(result.failure).toMatchObject({ code: "account_changed", status: 409 })
  }),
)

it.live("cross-process signout is detected before another old upstream event can be delivered", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    yield* fixture.openClient()
    yield* fixture.feed.watch("window-1", id, true)
    yield* wait(() => fixture.state.baselines === 1)
    yield* fixture.externalLogout()
    fixture.push("convo", { type: "content_chunk", content: "after external logout" })
    fixture.push("notifications", {
      type: "notification:created",
      org,
      notification: { type: "group-chat-mention", payload: { recordId: "chat-1" } },
    })
    yield* wait(
      () => fixture.events.some((event) => event.type === "jolli.groupChat.reset") && fixture.state.active === 0,
    )
    expect(fixture.contents()).not.toContain("after external logout")
    expect(fixture.events.some((event) => event.type === "jolli.groupChat.mention")).toBe(false)
  }),
)

it.live("an authorized reference already in flight fails account_changed on replacement", () =>
  Effect.gen(function* () {
    const fixture = yield* make()
    const arrived = Promise.withResolvers<void>()
    const reply = Promise.withResolvers<Response>()
    fixture.state.resource = () => {
      arrived.resolve()
      return reply.promise
    }
    const pending = yield* fixture.feed
      .authorized((request, _chat, _resources, reference) =>
        reference.readJolliReference(request, {
          target: { kind: "course", courseId: "school:other:32" },
          reference: { kind: "material", materialId: 7 },
          operation: "read",
        }),
      )
      .pipe(Effect.result, Effect.forkChild({ startImmediately: true }))
    yield* Effect.promise(() => arrived.promise)
    yield* fixture.login("other-student", "other-token")
    reply.resolve(Response.json({ title: "old account material" }))
    const result = yield* Fiber.join(pending)
    if (result._tag !== "Failure") return yield* Effect.die("The old reference succeeded after switching accounts")
    expect(result.failure).toMatchObject({ code: "account_changed", status: 409 })
  }),
)
