import { OpenCode, type OpenCodeClient, type OpenCodeEvent } from "@opencode/client"
import { Session } from "@opencode/schema/session"
import { Schema } from "effect"
import assert from "node:assert/strict"

const org = { tenantSlug: "school", orgSlug: "math" }
const chatID = "school:math:api-chat"
const opener = "欢迎来到 API 课程。"
const encodeFrame = (frame: object) => new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`)

/** Real HTTP fixtures for the compiled CLI; no Core service is replaced or imported. */
export function makeApiFixture() {
  const state = {
    subject: "fixture-student",
    groupCalls: 0,
    catalog: "normal" as "normal" | "legacy" | "offline" | "multiple",
    lostReply: "",
    promoted: new Set<string>(),
    opened: new Map<string, number>(),
    shares: [] as Array<{ subjectIsClass: false; subjectUserId: number; name: string; access: string }>,
    scoped: [] as string[],
    uploaded: new Uint8Array(),
    voiceAttempts: 0,
    voiceBodies: [] as string[],
    content: "Fixture group message",
    closeAssistant: false,
    baselines: 0,
  }
  const channels = new Map<string, Set<ReadableStreamDefaultController<Uint8Array>>>()
  const active = () => Array.from(channels.values()).reduce((total, listeners) => total + listeners.size, 0)
  const push = (channel: string, frame: object) => {
    channels.get(channel)?.forEach((controller) => controller.enqueue(encodeFrame(frame)))
  }
  const stream = (channel: string, initial: object[] = []) => {
    const listeners = channels.get(channel) ?? new Set<ReadableStreamDefaultController<Uint8Array>>()
    channels.set(channel, listeners)
    const owner = { current: undefined as ReadableStreamDefaultController<Uint8Array> | undefined }
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          owner.current = controller
          listeners.add(controller)
          controller.enqueue(encodeFrame({ type: "connected" }))
          initial.forEach((frame) => controller.enqueue(encodeFrame(frame)))
        },
        cancel() {
          if (owner.current) listeners.delete(owner.current)
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    )
  }
  const visibility = () => ({ courseId: 1, courseCode: "SLOW1", mayControl: true, shares: state.shares })
  const detail = () => ({
    title: "API group chat",
    spaceId: 1,
    kind: "group",
    group: {
      ownerId: 1,
      participants: [{ userId: 1, name: "Fixture student", role: "student" }],
      formerPeople: [],
      aliases: [],
      mentionable: [{ id: 1, name: "Granted tutor" }],
    },
    timeline: [
      {
        kind: "message",
        id: 1,
        seq: 1,
        turnId: 1,
        role: "assistant",
        content: state.content,
        timestamp: "2026-12-04T00:00:00Z",
      },
    ],
    runtime: { isProcessing: false },
  })
  return {
    state,
    token(sequence: number) {
      return `${Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")}.${Buffer.from(
        JSON.stringify({ sub: state.subject, name: "课程学生", email: "fixture@example.invalid" }),
      ).toString("base64url")}.fixture-${sequence}`
    },
    active,
    push,
    finishPost() {
      channels.get("post")?.forEach((controller) => {
        controller.enqueue(encodeFrame({ type: "processing_complete" }))
        controller.close()
      })
      channels.delete("post")
    },
    async route(request: Request, authenticated: boolean) {
      const url = new URL(request.url)
      const route = url.pathname
      if (route === "/api/jollicode/mcp-config") {
        assert(authenticated)
        return Response.json({ mcp: {} })
      }
      if (route === "/api-fixture/hub") {
        assert.equal(request.headers.get("authorization"), "Bearer fixture-mercure")
        return stream(url.searchParams.get("topic") ?? "unknown")
      }
      if (route === "/api-fixture/upload") {
        assert.equal(request.headers.get("authorization"), null, "Signed uploads must not forward the gateway token")
        state.uploaded = new Uint8Array(await request.arrayBuffer())
        return new Response(null, { status: 204 })
      }
      if (route === "/api-fixture/download") {
        assert.equal(request.headers.get("authorization"), null)
        return new Response(state.uploaded)
      }
      if (state.catalog !== "normal" && (route === "/api/me/courses" || route === "/api/courses")) {
        assert(authenticated)
        if (state.catalog === "offline") return new Response(null, { status: 503 })
        const course = {
          id: 1,
          name: "Same course",
          description: null,
          code: "SAME",
          status: "published",
          requiresCoding: true,
          endsOn: null,
          viewerRole: "course-student",
          isStaff: false,
        }
        if (route === "/api/courses") return Response.json([course])
        return Response.json({
          courses: [org, { ...org, orgSlug: "biology" }].map((org) => ({ ...course, org })),
          ...(state.catalog === "multiple" ? { home: { ...org, orgSlug: "home" } } : {}),
        })
      }
      const owned =
        route === "/api/agent/convos" ||
        route.startsWith("/api/agent/convos/") ||
        route === "/api/me/agent-convos" ||
        route === "/api/profile" ||
        route === "/api/spaces/1/members" ||
        route === "/api/auth/session-config" ||
        route.startsWith("/api/mercure/") ||
        route.startsWith("/api/attachments/") ||
        route.startsWith("/api/voice/") ||
        route === "/api/courses/1/group-chats" ||
        route === "/api/courses/1/group-chats/people" ||
        route === "/api/courses/1/readings" ||
        route === "/api/courses/1/materials/7/view"
      if (!owned) return
      assert(authenticated, `Missing fixture credential for ${route}`)
      assert.equal(request.headers.get("x-tenant-slug"), "school")
      state.groupCalls++
      if (route === "/api/agent/convos" && request.method === "POST") {
        assert.equal(request.headers.get("x-org-slug"), "math")
        const body = Schema.decodeUnknownSync(
          Schema.Struct({ spaceId: Schema.Int, courseAssistantId: Schema.Int, publicSessionId: Schema.String }),
        )(await request.json())
        assert.equal(body.spaceId, 1)
        assert.equal(body.courseAssistantId, 1)
        if (state.closeAssistant)
          return Response.json({ code: "assistant_closed", error: "Closed for the fixture" }, { status: 400 })
        state.opened.set(body.publicSessionId, (state.opened.get(body.publicSessionId) ?? 0) + 1)
        state.promoted.add(body.publicSessionId)
        if (state.lostReply === body.publicSessionId) return new Response(null, { status: 503 })
        return Response.json({ config: { opener: { text: opener } } })
      }
      if (route === "/api/profile") return Response.json({ userId: 1 })
      if (route === "/api/spaces/1/members")
        return Response.json([
          { userId: 1, role: "course-student", userName: "Fixture student", userEmail: "fixture@example.invalid" },
          { userId: 2, role: "course-student", userName: "Fixture peer", userEmail: "peer@example.invalid" },
        ])
      if (route === "/api/auth/session-config")
        return Response.json({ groupChatsEnabled: true, voice: { input: true, readAloud: true } })
      if (route === "/api/me/agent-convos")
        return Response.json({
          convos: [
            {
              id: "api-chat",
              title: "API group chat",
              kind: "group",
              updatedAt: "2026-12-04T00:00:00Z",
              courseSpaceId: 1,
              courseCode: "SLOW1",
              participantCount: 1,
              unreadCount: 1,
              org,
              ownership: "owner",
            },
          ],
          unavailable: [],
        })
      if (route === "/api/mercure/config")
        return Response.json({ enabled: true, hubUrl: `${url.origin}/api-fixture/hub` })
      if (route === "/api/mercure/token") {
        const body = Schema.decodeUnknownSync(Schema.Struct({ type: Schema.String }))(await request.json())
        return Response.json({
          token: "fixture-mercure",
          topics: [body.type],
          ...(body.type === "convo" ? { accessProof: "fixture-proof" } : {}),
        })
      }
      if (route === "/api/mercure/conversation-access") return Response.json({ current: true })
      if (route.endsWith("/turn-baseline")) {
        state.baselines++
        return Response.json({ running: false })
      }
      if (route === "/api/agent/convos/api-chat/open") return Response.json({ access: "owner", detail: detail() })
      if (route.endsWith("/messages")) {
        const body = Schema.decodeUnknownSync(
          Schema.Struct({ mentionedAssistantId: Schema.Int.pipe(Schema.optional) }),
        )(await request.json())
        return body.mentionedAssistantId === undefined
          ? Response.json({})
          : stream("post", [{ type: "message_received" }, { type: "turn_start", turnId: "api-answer" }])
      }
      if (route.endsWith("/attachment-urls"))
        return Response.json({ urls: { "10": `${url.origin}/api-fixture/download` } })
      if (route === "/api/attachments/upload-ticket")
        return Response.json({
          kind: "upload",
          ticket: {
            url: `${url.origin}/api-fixture/upload`,
            objectKey: "api-fixture-file",
            attachmentId: 10,
            requiredHeaders: {},
          },
        })
      if (route === "/api/attachments/10/register" || route === "/api/attachments/10")
        return Response.json({ id: 10, index: { status: "ready" } })
      if (route === "/api/voice/transcriptions") {
        assert.equal(request.headers.get("x-org-slug"), "math")
        assert.equal(request.headers.get("x-conversation-id"), "api-chat")
        state.voiceAttempts++
        state.voiceBodies.push(await request.text())
        return state.voiceAttempts === 1
          ? Response.json({ error: "Renew the credential" }, { status: 401 })
          : Response.json({ requestId: "api-transcript", text: "Fixture transcription" })
      }
      if (route === "/api/voice/transcriptions/api-transcript")
        return Response.json({ text: "Fixture transcription" }, { headers: { "retry-after": "2" } })
      if (route === "/api/voice/read-aloud")
        return new Response(new Uint8Array([1, 2, 3]), {
          headers: {
            "content-type": "audio/wav",
            "x-voice-narration-version": "fixture-v1",
            "x-voice-segment-count": "1",
          },
        })
      if (route === "/api/voice/session") return new Response(null, { status: 204 })
      if (route === "/api/courses/1/readings")
        return Response.json({ materials: [{ id: 7, title: "Fixture material" }] })
      if (route === "/api/courses/1/materials/7/view")
        return Response.json({ title: "Fixture material", content: "Proof" })
      if (route === "/api/courses/1/group-chats/people") return Response.json([])
      if (route === "/api/courses/1/group-chats") return Response.json({ publicSessionId: "api-chat", org })
      if (/\/shares(?:\/(?:groups\/)?[^/]+)?$/.test(route)) {
        state.scoped.push(request.headers.get("x-org-slug") ?? "")
        assert.equal(request.headers.get("x-org-slug"), "math")
        if (request.method === "POST") {
          const body = Schema.decodeUnknownSync(
            Schema.Struct({
              subjectUserId: Schema.Int.pipe(Schema.optional),
              subjectGroupId: Schema.Int.pipe(Schema.optional),
              access: Schema.String,
            }),
          )(await request.json())
          assert.equal(body.access, "view")
          state.shares.push({
            subjectIsClass: false,
            subjectUserId: body.subjectUserId ?? body.subjectGroupId ?? 0,
            name: "Fixture peer",
            access: "view",
          })
        }
        if (request.method === "DELETE") state.shares = []
        return Response.json(visibility())
      }
      if (route.startsWith("/api/agent/convos/")) return Response.json({ visibility: visibility() })
      return Response.json({})
    },
  }
}

type Endpoint = { readonly baseUrl: string; readonly headers: { readonly authorization: string } }
type Service = { readonly ordinary: OpenCodeClient; readonly endpoint: Endpoint; readonly password: string }

export async function verifyApi(input: {
  readonly fixture: ReturnType<typeof makeApiFixture>
  readonly directory: string
  readonly disconnect: () => Promise<() => void>
  readonly restart: (options?: { groupChat?: boolean; startup?: "ready" | "signedOut" | "offline" }) => Promise<Service>
  readonly relogin: (service: Service) => Promise<void>
  readonly until: <T>(read: () => T | Promise<T>, description: string) => Promise<NonNullable<T>>
  readonly record: (message: string) => void
}) {
  const service = { current: await input.restart() }
  const fixture = input.fixture
  const current = () => service.current.ordinary.experimental.jolli
  const raw = (suffix: string, init: RequestInit = {}) =>
    fetch(`${service.current.endpoint.baseUrl}/api/experimental/jolli${suffix}`, {
      ...init,
      headers: { ...service.current.endpoint.headers, ...Object.fromEntries(new Headers(init.headers)) },
    })

  const catalog = await current().course.list({ fresh: true })
  assert.equal(catalog.status, "ok")
  assert(catalog.courses.length > 0)
  assert(catalog.viewer)
  assert(Object.keys(catalog.modelTiers).length > 0)
  input.record("compiled generated course catalog with viewer and model tiers")

  fixture.state.catalog = "legacy"
  const refresh = async () => (await current().course.list({ fresh: true })).courses.map((item) => item.id).sort()
  assert.deepEqual(await refresh(), ["1"])
  fixture.state.catalog = "offline"
  assert.deepEqual(await refresh(), ["1"])
  fixture.state.catalog = "multiple"
  assert.deepEqual(await refresh(), ["school:biology:1", "school:math:1"])
  fixture.state.catalog = "normal"
  assert.deepEqual(await refresh(), ["school:math:1"])
  input.record(
    "compiled legacy home list survives a failed refresh, then separates identical courses across organizations",
  )

  const reconnect = await input.disconnect()
  try {
    service.current = await input.restart({ startup: "offline" })
    const cold = await current().course.list({ fresh: true })
    assert.deepEqual(
      cold.courses.map((course) => course.id),
      ["school:math:1"],
    )
    assert.equal(cold.account, catalog.account)
  } finally {
    reconnect()
  }
  assert.deepEqual(await refresh(), ["school:math:1"])
  input.record("the owner retains their course through a cold start with the gateway socket closed, then refreshes")
  const id = Session.ID.create()
  const payload = {
    id,
    location: { directory: input.directory },
    courseId: "school:math:1",
    assistantId: "school:math:1",
    model: { providerID: "jolli-google", id: "fixture-google" },
  }
  const interrupted = { ...payload, id: Session.ID.create() }
  fixture.state.lostReply = interrupted.id
  assert.equal((await current().session.start(interrupted)).status, "unreachable")
  assert(fixture.state.promoted.has(interrupted.id))
  fixture.state.lostReply = ""
  const resumed = await current().session.start(interrupted)
  assert.equal(resumed.status, "started")
  assert.deepEqual(await current().session.get({ sessionID: interrupted.id }), { opened: true, opener })
  const attempts = fixture.state.opened.get(interrupted.id)
  assert(attempts && attempts >= 2)
  assert.equal((await current().session.start(interrupted)).status, "started")
  assert.equal(fixture.state.opened.get(interrupted.id), attempts)
  input.record("compiled start retries an unavailable reply with the same ID and retains one opener")

  const [first, retry] = await Promise.all([current().session.start(payload), current().session.start(payload)])
  assert.equal(first.status, "started")
  assert.equal(retry.status, "started")
  if (first.status !== "started") throw new Error("Expected a started course session")
  assert.equal(first.session.id, id)
  assert.equal(first.opener, true)
  assert.equal(fixture.state.opened.get(id), 1)
  assert.deepEqual(await current().session.get({ sessionID: id }), { opened: true, opener })
  const denied = await raw("/session", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...payload, assignmentId: "1", partId: "1" }),
  })
  assert.equal(denied.status, 400)
  await denied.body?.cancel()
  service.current = await input.restart()
  assert.equal((await current().session.start(payload)).status, "started")
  assert.equal(fixture.state.opened.get(id), 1)
  assert.deepEqual(await current().session.get({ sessionID: id }), { opened: true, opener })
  input.record("compiled start concurrent retries, durable opener across restart and task-field rejection")

  const sharing = await current().share.get({ sessionID: id })
  assert.equal(sharing.status, "ok")
  assert.equal(sharing.members.length, 1, "Full sharing read excludes the signed-in viewer from the roster")
  const readers = await current().share.readers({ sessionID: id })
  assert.equal(readers.status, "ok")
  assert.equal(readers.members.length, 0, "The cheap readers endpoint does not fetch the roster")
  assert.equal((await current().share.add({ sessionID: id, subject: 2 })).readers.length, 1)
  assert.equal((await current().share.remove({ sessionID: id, subject: "2" })).readers.length, 0)
  assert(fixture.state.scoped.every((scope) => scope === "math"))
  input.record("compiled session sharing preserves organization scope and excludes the viewer")

  assert.equal((await current().groupChat.list()).status, "ok")
  const opened = await current().groupChat.get({ chatID })
  assert.equal(opened.status, "ok")
  assert(opened.owner)
  assert.equal(opened.chat?.messages[0]?.content, fixture.state.content)
  for (const [name, call] of [
    ["create", () => current().groupChat.create({ courseId: "school:math:1", participantIds: [1], title: "Created" })],
    ["people", () => current().groupChat.people({ courseId: "school:math:1" })],
    ["materials", () => current().groupChat.materials({ courseId: "school:math:1" })],
    ["features", () => current().groupChat.features({ chatID })],
    ["cancel", () => current().groupChat.cancel({ chatID })],
    ["rename", () => current().groupChat.rename({ chatID, title: "Renamed" })],
    ["addPeople", () => current().groupChat.addPeople({ chatID, userIds: [2] })],
    ["removePerson", () => current().groupChat.removePerson({ chatID, userId: "2" })],
    ["read", () => current().groupChat.read({ chatID, seq: 1 })],
    ["target", () => current().groupChat.target({ chatID })],
    ["share.get", () => current().groupChat.share.get({ chatID })],
    ["share.add", () => current().groupChat.share.add({ chatID, subject: { groupId: 2 } })],
    ["share.remove", () => current().groupChat.share.remove({ chatID, subject: "2" })],
    ["share.removeGroup", () => current().groupChat.share.removeGroup({ chatID, groupId: "2" })],
    ["attachment.status", () => current().groupChat.attachment.status({ chatID, attachmentId: "10" })],
    [
      "reference.read",
      () =>
        current().reference.read({
          target: { kind: "course", courseId: "school:math:1" },
          reference: { kind: "material", materialId: 7 },
          operation: "read",
        }),
    ],
  ] as const) {
    assert.equal((await call()).status, "ok", `Compiled JSON route ${name}`)
  }
  input.record("compiled generated group chat JSON actions, resources, sharing and reference routes")
  const events = (client: OpenCodeClient) => {
    const controller = new AbortController()
    const received: OpenCodeEvent[] = []
    const done = (async () => {
      for await (const event of client.event.subscribe({ signal: controller.signal })) received.push(event)
    })()
    return { controller, received, done }
  }
  const one = events(service.current.ordinary)
  const two = events(OpenCode.make(service.current.endpoint))
  try {
    const connected = (received: OpenCodeEvent[]) => {
      const event = received.find((event) => event.type === "server.connected")
      return event?.type === "server.connected" ? event.data.stream : undefined
    }
    const stream = await input.until(() => connected(one.received), "compiled API event stream identity")
    const otherStream = await input.until(() => connected(two.received), "unsubscribed API event stream identity")
    assert.equal(fixture.active(), 0, "Merely opening /api/event must not open group upstream streams")
    assert.equal((await current().groupChat.subscribe({ stream })).status, "ok")
    assert.equal((await current().groupChat.watch({ chatID, stream, active: true })).status, "ok")
    await input.until(
      () => fixture.active() >= 2 && fixture.state.baselines > 0,
      "real Mercure subscription and baseline",
    )
    fixture.push("convo", { type: "content_chunk", content: "Mercure API answer" })
    await input.until(
      () =>
        one.received.some(
          (event) => event.type === "jolli.groupChat.answer" && event.data.content === "Mercure API answer",
        ),
      "generated API client receiving a Mercure answer",
    )
    assert(!two.received.some((event) => event.type.startsWith("jolli.groupChat.")))
    assert.equal((await current().groupChat.subscribe({ stream: otherStream })).status, "ok")
    fixture.push("convo", { type: "content_chunk", content: "Only watched streams receive this" })
    await input.until(
      () =>
        one.received.some(
          (event) =>
            event.type === "jolli.groupChat.answer" && event.data.content === "Only watched streams receive this",
        ),
      "answer delivery to the watched subscriber",
    )
    assert(!two.received.some((event) => event.type === "jolli.groupChat.answer"))
    fixture.push("notifications", { type: "chats:changed", convoId: "api-chat", org })
    await input.until(
      () => one.received.some((event) => event.type === "jolli.groupChat.listChanged"),
      "subscribed account notification",
    )
    await input.until(
      () => one.received.some((event) => event.type === "jolli.groupChat.changed"),
      "initial chat baseline invalidation",
    )
    input.record("compiled EventFeed subscribe/watch uses real Mercure and isolates unsubscribed streams")

    const changed = one.received.filter((event) => event.type === "jolli.groupChat.changed").length
    fixture.state.content = "Authoritative transcript after relay pressure"
    fixture.push("convo", {
      type: "conversation_frames",
      frames: Array.from({ length: 1_024 }, (_, index) => ({ type: "content_chunk", content: `pressure ${index}` })),
    })
    await input.until(
      () => one.received.filter((event) => event.type === "jolli.groupChat.changed").length > changed,
      "bounded upstream relay asking the client to reread",
    )
    assert.equal((await current().groupChat.get({ chatID })).chat?.messages[0]?.content, fixture.state.content)
    input.record("compiled relay pressure invalidates partial text and preserves authoritative rereads")

    assert.equal(
      (
        await current().groupChat.post({
          chatID,
          message: "@Granted tutor",
          clientRequestId: "api-one",
          mentionedAssistantId: 1,
        })
      ).status,
      "ok",
    )
    const busy = await current().groupChat.post({
      chatID,
      message: "again",
      clientRequestId: "api-two",
      mentionedAssistantId: 1,
    })
    assert.equal(busy.code, "agent_busy")
    assert.equal(busy.httpStatus, 409)
    fixture.finishPost()
    input.record("compiled @agent admission returns while a concurrent question reports agent_busy")

    const bytes = new Uint8Array(10 * 1024 * 1024).fill(73)
    await current().groupChat.attachment.upload({
      chatID,
      "x-filename": "fixture.bin",
      "x-file-size": String(bytes.length),
      payload: bytes,
    })
    const downloaded = await current().groupChat.attachment.download({
      chatID,
      attachmentId: "10",
      filename: "fixture.bin",
    })
    assert.deepEqual(downloaded, bytes)
    const mismatch = await raw(`/group-chat/${chatID}/attachment`, {
      method: "POST",
      headers: { "x-filename": "bad.bin", "x-file-size": "2", "content-type": "application/octet-stream" },
      body: new Uint8Array([1, 2, 3]),
    })
    assert.equal(mismatch.status, 400)
    assert.equal((await mismatch.json()).kind, "size_mismatch")
    const transcript = await raw(`/group-chat/${chatID}/voice/transcription`, {
      method: "POST",
      body: "voice-fixture",
      headers: { "content-type": "audio/wav" },
    })
    assert.equal(transcript.status, 200)
    await transcript.body?.cancel()
    assert.equal(fixture.state.voiceAttempts, 2)
    assert.deepEqual(fixture.state.voiceBodies, ["voice-fixture", "voice-fixture"])
    const poll = await raw(`/group-chat/${chatID}/voice/transcription/api-transcript`)
    assert.equal(poll.headers.get("retry-after"), "2")
    await poll.body?.cancel()
    const speech = await raw(`/group-chat/${chatID}/voice/read-aloud`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messageId: 1, segment: 0 }),
    })
    assert.equal(speech.headers.get("x-voice-narration-version"), "fixture-v1")
    assert.equal(speech.headers.get("x-voice-segment-count"), "1")
    assert.deepEqual(new Uint8Array(await speech.arrayBuffer()), new Uint8Array([1, 2, 3]))
    const released = await raw(`/group-chat/${chatID}/voice/session`, {
      method: "DELETE",
      headers: { "x-voice-session": "api-voice-session" },
    })
    assert.equal(released.status, 204)
    input.record("compiled 10MB attachment round trip, size mismatch and replayable voice with response headers")

    const resets = one.received.filter((event) => event.type === "jolli.groupChat.reset").length
    await input.relogin(service.current)
    await input.until(
      () => one.received.filter((event) => event.type === "jolli.groupChat.reset").length > resets,
      "same-account reauthorization reset",
    )
    assert(one.received.some((event) => event.type === "jolli.groupChat.reset" && event.data.sameAccount === true))
    assert.equal((await current().session.start(payload)).status, "started")
    const ownsSession = async () =>
      (await current().session.list({ courseId: payload.courseId })).data.some((item) => item.id === id)
    assert.equal(await ownsSession(), true)
    fixture.state.catalog = "offline"
    fixture.state.subject = "another-fixture-student"
    await input.relogin(service.current)
    assert.equal((await current().session.start(payload)).status, "refused")
    assert.equal(fixture.state.opened.get(id), 1)
    assert.equal(
      await ownsSession(),
      false,
      "A different student still sees the previous course session in the course list",
    )
    assert.deepEqual(await current().session.get({ sessionID: id }), { opened: false })
    input.record("compiled course list and opener follow the active student across reauthorization")
    input.record("compiled course start refuses an opener owned by another signed-in account")
    assert.deepEqual(await refresh(), [])
    await service.current.ordinary.experimental.credential.logout({ integrationID: "jolli" })
    await input.until(() => fixture.active() === 0, "logout closing every upstream group lease")
    assert.equal((await current().course.list()).status, "unreachable")
    assert.equal(await ownsSession(), false)
    assert.deepEqual(await current().session.get({ sessionID: id }), { opened: false })
    input.record("compiled reauthorization reset and logout close account-owned upstream streams")
  } finally {
    one.controller.abort()
    two.controller.abort()
    await Promise.allSettled([one.done, two.done])
  }
  await input.until(() => fixture.active() === 0, "event stream close releasing Mercure leases")
  service.current = await input.restart({ startup: "signedOut" })
  assert.equal((await current().course.list()).status, "unreachable")
  assert.deepEqual(await current().session.get({ sessionID: id }), { opened: false })
  await input.relogin(service.current)
  service.current = await input.restart({ startup: "offline" })
  assert.deepEqual(await refresh(), [])
  assert.deepEqual((await current().session.list({ courseId: payload.courseId })).data, [])
  assert.deepEqual(await current().session.get({ sessionID: id }), { opened: false })
  fixture.state.catalog = "normal"
  fixture.state.subject = "fixture-student"
  await input.relogin(service.current)
  assert.deepEqual(await refresh(), [payload.courseId])
  assert.deepEqual(await current().session.get({ sessionID: id }), { opened: true, opener })
  assert((await current().session.list({ courseId: payload.courseId })).data.some((item) => item.id === id))
  input.record(
    "compiled offline catalog and course history stay separate through logout, restart and return to the owner",
  )
  fixture.state.closeAssistant = true
  const closed = await current().session.start({ ...payload, id: Session.ID.create() })
  assert.equal(closed.status, "refused")
  assert.equal((await current().course.list()).assistants[0]?.endsAt, new Date(0).toISOString())
  fixture.state.closeAssistant = false
  input.record("compiled assistant_closed refusal updates the course catalog")

  service.current = await input.restart({ groupChat: false })
  const before = fixture.state.groupCalls
  const disabled = await raw("/group-chat")
  assert.equal(disabled.status, 403)
  assert.equal((await disabled.json())._tag, "ForbiddenError")
  assert.equal(fixture.state.groupCalls, before)
  assert.equal(fixture.active(), 0)
  input.record("compiled group-chat flag disabled returns a declared ForbiddenError without upstream traffic")
}
