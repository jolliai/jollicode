import type { OpenCodeClient } from "@opencode/client"
import { PtyTicket } from "@opencode/schema/pty-ticket"
import {
  PTY_CONNECT_TICKET_QUERY,
  PTY_CONNECT_TOKEN_HEADER,
  PTY_CONNECT_TOKEN_HEADER_VALUE,
} from "../../protocol/src/groups/pty"
import { Schema } from "effect"
import assert from "node:assert/strict"

const search = "jolliedu_search_remote_course_materials"
const members = "jolliedu_get_course_members"
const list = "jolliedu_list_all_materials_in_remote_course"
const read = "jolliedu_get_remote_material_content"

const rpc = Schema.Struct({
  id: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])),
  method: Schema.String,
  params: Schema.optionalKey(
    Schema.Struct({
      name: Schema.optionalKey(Schema.String),
      arguments: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
      _meta: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  ),
})
const input = (properties: Readonly<Record<string, unknown>> = {}) => ({
  type: "object",
  properties: {
    courseId: { type: "integer" },
    assistantId: { type: "integer" },
    sessionId: { type: "string" },
    ...properties,
  },
  required: ["courseId", "assistantId"],
  additionalProperties: false,
})

/** The compiled product reaches this fixture through its normal discovery, model and MCP transports. */
export function makeMcpFixture() {
  const calls: Array<{ name: string; sessionID: string; arguments: Readonly<Record<string, unknown>> }> = []
  const turns = new Map<string, { step: number; seen: number; hold: boolean; release?: () => void }>()
  const descriptions = new Map<string, number>()
  const state = { lists: 0, connections: 0, subject: "fixture-student" }
  const tools = [
    { name: "search_remote_course_materials", inputSchema: input({ question: { type: "string" } }) },
    { name: "get_course_members", inputSchema: input({ describeOnly: { type: "boolean" } }) },
    { name: "list_all_materials_in_remote_course", inputSchema: input({ cursor: { type: "string" } }) },
    { name: "get_remote_material_content", inputSchema: input({ id: { type: "integer" } }) },
    { name: "list_user_attachments", inputSchema: { type: "object", properties: {} } },
    { name: "unknown_future_tool", inputSchema: { type: "object", properties: {} } },
  ].map((tool) => ({ ...tool, description: `Compiled fixture ${tool.name}` }))
  const answer = (id: string | number, value: unknown) => Response.json({ jsonrpc: "2.0", id, result: value })
  const text = (value: unknown) => ({ content: [{ type: "text", text: JSON.stringify(value) }] })

  return {
    calls,
    descriptions,
    state,
    register(sessionID: string, hold = false) {
      turns.set(sessionID, { step: 0, seen: 0, hold })
    },
    pending(sessionID: string) {
      return turns.get(sessionID)?.release !== undefined
    },
    finished(sessionID: string) {
      return (turns.get(sessionID)?.step ?? 0) > 6
    },
    release(sessionID: string) {
      turns.get(sessionID)?.release?.()
    },
    async route(request: Request, authenticated: boolean) {
      const url = new URL(request.url)
      if (url.pathname !== "/api/jollicode/mcp-config" && url.pathname !== "/api/fixture-mcp") return
      assert(authenticated, "MCP discovery and transport require the current fixture credential")
      if (url.pathname === "/api/jollicode/mcp-config")
        return Response.json({
          mcp: {
            jolliedu: {
              type: "remote",
              url: `${url.origin}/api/fixture-mcp`,
              headers: { authorization: "obsolete-discovery-token", "x-tenant-slug": "school" },
            },
          },
        })
      if (request.method === "GET") return new Response(null, { status: 405 })
      if (request.method === "DELETE") return new Response(null, { status: 204 })
      const message = Schema.decodeUnknownSync(rpc)(await request.json())
      if (message.method.startsWith("notifications/")) return new Response(null, { status: 202 })
      assert(message.id !== undefined)
      if (message.method === "initialize") {
        state.connections++
        assert.equal(request.headers.get("x-org-slug"), null)
        return answer(message.id, {
          protocolVersion: "2025-11-25",
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: "compiled-jolliedu-fixture", version: "1" },
        })
      }
      if (message.method === "ping") return answer(message.id, {})
      if (message.method === "tools/list") {
        state.lists++
        assert.equal(request.headers.get("x-org-slug"), null)
        return answer(message.id, { tools })
      }
      assert.equal(message.method, "tools/call")
      assert.equal(request.headers.get("x-tenant-slug"), "school")
      assert.equal(request.headers.get("x-org-slug"), "math")
      const sessionID = message.params?._meta?.["ai.opencode/sessionID"]
      assert.equal(typeof sessionID, "string")
      const args = message.params?.arguments ?? {}
      assert.equal(args.courseId, 1)
      assert.equal(args.assistantId, 1)
      assert.equal(args.sessionId, sessionID)
      const name = message.params?.name ?? ""
      if (name === "get_course_members" && args.describeOnly === true) {
        descriptions.set(String(sessionID), (descriptions.get(String(sessionID)) ?? 0) + 1)
        return answer(
          message.id,
          text({
            description: "Student summary: course instructors and class size, without roster parameters.",
            parameters: { type: "object", properties: {}, additionalProperties: false },
          }),
        )
      }
      assert.equal(args.describeOnly, undefined)
      calls.push({ name, sessionID: String(sessionID), arguments: args })
      if (name === "search_remote_course_materials")
        return answer(
          message.id,
          text({
            results: [{ id: 7, title: "Fixture lesson", evidenceKind: "retrieved_chunk", snippet: "Fixture proof" }],
          }),
        )
      if (name === "get_course_members") return answer(message.id, text({ instructors: ["Fixture teacher"], count: 3 }))
      if (name === "list_all_materials_in_remote_course") {
        assert(args.cursor === undefined || args.cursor === "returned-page", "forged cursor reached the MCP transport")
        return answer(
          message.id,
          text({
            materials: [{ id: 7 }],
            hasMore: args.cursor === undefined,
            nextCursor: args.cursor ? null : "returned-page",
          }),
        )
      }
      assert.equal(name, "get_remote_material_content")
      return answer(
        message.id,
        text({ id: 7, title: "Fixture lesson", lines: [{ text: "Fixture proof ".repeat(5_000) }] }),
      )
    },
    async model(request: Request) {
      const sessionID = request.headers.get("x-jolli-conversation-id") ?? ""
      const turn = turns.get(sessionID)
      if (!turn) return
      const kind = request.headers.get("x-jolli-request-kind") ?? "primary"
      if (kind === "course_sources") {
        for (const name of ["x-jolli-mcp-servers", "x-jolli-mcp-tool-overrides", "x-jolli-tool-errors"])
          assert.equal(request.headers.get(name), null)
        return new Response(
          `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: '{"usedSourceRefs":["s1"]}' }] }, finishReason: "STOP" }] })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        )
      }
      if (kind !== "primary") return
      const body = Schema.decodeUnknownSync(
        Schema.Struct({
          tools: Schema.Array(
            Schema.Struct({
              functionDeclarations: Schema.optionalKey(
                Schema.Array(Schema.Struct({ name: Schema.String, parametersJsonSchema: Schema.Unknown })),
              ),
            }),
          ),
          contents: Schema.Array(
            Schema.Struct({
              parts: Schema.Array(
                Schema.Struct({
                  functionResponse: Schema.optionalKey(
                    Schema.Struct({ name: Schema.String, response: Schema.Unknown }),
                  ),
                }),
              ),
            }),
          ),
        }),
      )(await request.json())
      const offered = body.tools.flatMap((group) => group.functionDeclarations ?? [])
      const names = offered.map((tool) => tool.name)
      for (const name of [search, members, list, read])
        assert(names.includes(name), `Course tool was not offered: ${name}`)
      assert(!names.includes("jolliedu_list_user_attachments"))
      assert(!names.includes("jolliedu_unknown_future_tool"))
      const member = offered.find((tool) => tool.name === members)
      assert(member)
      const memberInput = JSON.stringify(member.parametersJsonSchema)
      for (const name of ["courseId", "assistantId", "sessionId", "describeOnly"]) assert(!memberInput.includes(name))
      assert.equal(request.headers.get("x-jolli-mcp-servers"), "jolliedu")
      assert(request.headers.has("x-jolli-tool-errors"))
      turn.seen++
      const actions = [
        { name: search, args: { question: "Fixture proof", courseId: 999, assistantId: 999 } },
        { name: members, args: {} },
        { name: list, args: {} },
        { name: list, args: { cursor: "returned-page" } },
        { name: list, args: { cursor: "forged-page" } },
        { name: read, args: { id: 7 } },
      ]
      const call = actions[turn.step++]
      if (turn.step === 6) assert.notEqual(request.headers.get("x-jolli-tool-errors"), "none")
      const frame = {
        candidates: [
          {
            content: {
              role: "model",
              parts: call
                ? [{ functionCall: { id: `fixture-mcp-${turn.step}`, ...call } }]
                : [{ text: "Fixture proof answer." }],
            },
            finishReason: "STOP",
          },
        ],
      }
      if (turn.hold) {
        turn.hold = false
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "Holding the original model stream." }] } }] })}\n\n`,
                ),
              )
              turn.release = () => {
                controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`))
                controller.close()
                turn.release = undefined
              }
            },
            cancel() {
              turn.release = undefined
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        )
      }
      return new Response(`data: ${JSON.stringify(frame)}\n\n`, { headers: { "content-type": "text/event-stream" } })
    },
  }
}

export async function verifyMcp(input: {
  readonly ordinary: OpenCodeClient
  readonly signed: OpenCodeClient
  readonly create: (title?: string) => ReturnType<OpenCodeClient["session"]["create"]>
  readonly fixture: ReturnType<typeof makeMcpFixture>
  readonly directory: string
  readonly relogin: () => Promise<void>
  readonly endpoint: { readonly baseUrl: string; readonly headers: Readonly<Record<string, string>> }
  readonly until: <A>(read: () => A | Promise<A>, label: string) => Promise<NonNullable<A>>
  readonly record: (message: string) => void
}) {
  await input.until(() => input.fixture.state.lists > 0, "compiled course MCP attachment")
  const session = await input.create("Compiled MCP workflow")
  input.fixture.register(session.id)
  await input.signed.session.prompt({
    sessionID: session.id,
    id: "msg_compiled_mcp_workflow",
    text: "Use the fixture course tools to explain the lesson.",
  })
  await input.until(() => input.fixture.finished(session.id), "compiled MCP model workflow completion")
  await input.ordinary.experimental.session.wait({ sessionID: session.id }, { signal: AbortSignal.timeout(60_000) })
  // The normal product projects events without retaining the full event log.
  const messages = (await input.ordinary.message.list({ sessionID: session.id, order: "asc", limit: 100 })).data
  const tools = messages.flatMap((message) =>
    message.type === "assistant" ? message.content.filter((part) => part.type === "tool") : [],
  )
  const failures = tools.filter((part) => part.state.status === "error")
  assert.equal(failures.length, 1, "Only the forged cursor call should fail")
  assert(failures[0].state.status === "error")
  assert.match(failures[0].state.error.message, /cursor|游标|Pagination/i)
  const large = tools.find((part) => part.state.status === "completed" && part.state.metadata?.truncated === true)
  assert(large?.state.status === "completed", "The large material output was not bounded")
  const evidence = Schema.decodeUnknownSync(Schema.Struct({ evidence: Schema.Array(Schema.Unknown) }))(
    large.state.metadata?.jolliEvidence,
  )
  assert(evidence.evidence.length > 0, "Truncation lost the material evidence")
  assert.deepEqual(
    input.fixture.calls.filter((call) => call.sessionID === session.id).map((call) => call.name),
    [
      "search_remote_course_materials",
      "get_course_members",
      "list_all_materials_in_remote_course",
      "list_all_materials_in_remote_course",
      "get_remote_material_content",
    ],
  )
  assert.equal(input.fixture.descriptions.get(session.id), 1, "Member definition should be read once per student turn")
  const answer = messages.findLast(
    (message) => message.type === "assistant" && message.content.some((part) => part.type === "text"),
  )
  assert(answer?.type === "assistant")
  const part = answer.content.findLastIndex((part) => part.type === "text")
  const sources = await input.until(async () => {
    const result = await input.ordinary.rpc.call({
      rpcID: "jolli.course-sources",
      method: "get",
      location: { directory: input.directory },
      input: { sessionID: session.id, messageID: answer.id, part },
    })
    const sources = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ materialId: Schema.String })))(result.output)
    return sources.length > 0 ? sources : undefined
  }, "compiled answer source selection after truncated material")
  assert.equal(sources[0].materialId, "7")
  input.record("compiled MCP workflow, truncated material evidence and answer sources")
  const url = new URL("/api/experimental/client-mcp", input.endpoint.baseUrl)
  url.searchParams.set("name", "jolliedu")
  url.searchParams.set("location[directory]", input.directory)
  const tokenURL = new URL(url)
  tokenURL.pathname += "/token"
  const response = await fetch(tokenURL, {
    method: "POST",
    headers: { ...input.endpoint.headers, [PTY_CONNECT_TOKEN_HEADER]: PTY_CONNECT_TOKEN_HEADER_VALUE },
  })
  assert(response.ok)
  const token = Schema.decodeUnknownSync(Schema.Struct({ data: PtyTicket.ConnectToken }))(await response.json())
  url.searchParams.set(PTY_CONNECT_TICKET_QUERY, token.data.ticket)
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
  const socket = new WebSocket(url)
  const closed = Promise.withResolvers<number>()
  const traffic = { messages: 0 }
  const timeout = AbortSignal.timeout(10_000)
  timeout.addEventListener("abort", () => closed.reject(new Error("Reserved client MCP connection did not close")), {
    once: true,
  })
  socket.addEventListener("message", () => traffic.messages++)
  socket.addEventListener("close", (event) => closed.resolve(event.code), { once: true })
  socket.addEventListener("error", () => closed.reject(new Error("Client MCP WebSocket upgrade failed")), {
    once: true,
  })
  try {
    assert.equal(await closed.promise, 1011)
    assert.equal(traffic.messages, 0, "Reserved client MCP transport began initialization")
  } finally {
    socket.close()
  }
  input.record("reserved client MCP attachment rejected before initialization")
  const connections = input.fixture.state.connections
  await input.relogin()
  await input.until(() => input.fixture.state.connections > connections, "same-account MCP reconnection")
  input.record("same-account OAuth reauthorization reconnects MCP")
  const old = await input.create("Held model response before account switch")
  input.fixture.register(old.id, true)
  await input.signed.session.prompt({
    sessionID: old.id,
    id: "msg_compiled_mcp_old_account",
    text: "Hold the model response until after account switching.",
  })
  await input.until(() => input.fixture.pending(old.id), "old account model response headers")
  await input.until(async () => {
    const messages = (await input.ordinary.message.list({ sessionID: old.id, type: "assistant" })).data
    return messages.some(
      (message) => message.type === "assistant" && message.content.some((part) => part.type === "text"),
    )
  }, "accepted old-account model stream")
  const beforeSwitch = input.fixture.state.connections
  input.fixture.state.subject = "fixture-student-b"
  try {
    await input.relogin()
    await input.until(() => input.fixture.state.connections > beforeSwitch, "new-account MCP reconnection")
  } finally {
    input.fixture.release(old.id)
  }
  await input.until(async () => {
    const messages = (await input.ordinary.message.list({ sessionID: old.id, type: "assistant" })).data
    return messages.some(
      (message) =>
        message.type === "assistant" &&
        message.content.some((part) => part.type === "tool" && part.state.status === "error"),
    )
  }, "old-account tool failure after switching")
  assert.equal(
    input.fixture.calls.filter((call) => call.sessionID === old.id).length,
    0,
    "Old model used the new account's MCP connection",
  )
  // Stop the old Session after observing the required denial; later model retry policy is outside this fixture.
  await input.ordinary.session.interrupt({ sessionID: old.id })
  input.record(
    "compiled course MCP owner attachment, organization scope, binding injection, member schema, pagination, telemetry and bounded evidence",
  )
}
