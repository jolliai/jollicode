import type { OpenCodeClient } from "@opencode/client"
import { PtyTicket } from "@opencode/schema/pty-ticket"
import {
  PTY_CONNECT_TICKET_QUERY,
  PTY_CONNECT_TOKEN_HEADER,
  PTY_CONNECT_TOKEN_HEADER_VALUE,
} from "../../protocol/src/groups/pty"
import { Option, Schema } from "effect"
import assert from "node:assert/strict"

const search = "jolliedu_search_remote_course_materials"
const members = "jolliedu_get_course_members"
const list = "jolliedu_list_all_materials_in_remote_course"
const read = "jolliedu_get_remote_material_content"
const connector = "jolliedu_google_calendar_list_events"
const work = "jolliedu_read_student_work"
const worksheet = "https://school.jolli.ai/learn/1/assignments/5"
const attachments = "jolliedu_list_user_attachments"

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
export function makeMcpFixture(onSearch?: (sessionID: string) => Promise<void>) {
  const calls: Array<{ name: string; sessionID: string | null; arguments: Readonly<Record<string, unknown>> }> = []
  const turns = new Map<
    string,
    {
      step: number
      seen: number
      hold: boolean
      mode: "course" | "direct" | "codemode"
      finished: boolean
      release?: () => void
    }
  >()
  const descriptions = new Map<string, number>()
  const organizations = new Map<string, string>()
  const material = new Map<string, number>()
  const sourceRequests = new Set<string>()
  const renamed = new Map<string, string>()
  const state = { legacyLinks: 0, lists: 0, connections: 0, subject: "fixture-student" }
  const tools = [
    { name: "search_remote_course_materials", inputSchema: input({ question: { type: "string" } }) },
    {
      name: "get_course_members",
      inputSchema: input({ describeOnly: { type: "boolean" }, includeRoster: { type: "boolean" } }),
    },
    { name: "list_all_materials_in_remote_course", inputSchema: input({ cursor: { type: "string" } }) },
    { name: "get_remote_material_content", inputSchema: input({ id: { type: "integer" } }) },
    { name: "read_student_work", inputSchema: input({ taskId: { type: "integer" } }) },
    { name: "list_user_attachments", inputSchema: { type: "object", properties: {} } },
    {
      name: "google_calendar_list_events",
      inputSchema: { type: "object", properties: { topic: { type: "string" } }, required: ["topic"] },
    },
    { name: "workflow_start", inputSchema: { type: "object", properties: {} } },
    { name: "unknown_future_tool", inputSchema: { type: "object", properties: {} } },
  ].map((tool) => ({ ...tool, description: `Compiled fixture ${tool.name}` }))
  const answer = (id: string | number, value: unknown) => Response.json({ jsonrpc: "2.0", id, result: value })
  const text = (value: unknown) => ({ content: [{ type: "text", text: JSON.stringify(value) }] })

  return {
    calls,
    descriptions,
    organizations,
    material,
    sourceRequests,
    renamed,
    state,
    register(sessionID: string, hold = false, mode: "course" | "direct" | "codemode" = "course") {
      turns.set(sessionID, { step: 0, seen: 0, hold, mode, finished: false })
      return `JOLLI_MCP_ORDINARY_${sessionID}`
    },
    pending(sessionID: string) {
      return turns.get(sessionID)?.release !== undefined
    },
    finished(sessionID: string) {
      return turns.get(sessionID)?.finished === true
    },
    release(sessionID: string) {
      turns.get(sessionID)?.release?.()
    },
    async route(request: Request, authenticated: boolean) {
      const url = new URL(request.url)
      if (url.pathname.includes("course-links")) state.legacyLinks++
      if (request.method === "PATCH" && url.pathname.startsWith("/api/agent/convos/")) {
        const id = decodeURIComponent(url.pathname.split("/").at(-1)!)
        const change = Schema.decodeUnknownSync(Schema.Struct({ title: Schema.String }))(await request.clone().json())
        assert.equal(request.headers.get("x-org-slug"), organizations.get(id) ?? "math")
        renamed.set(id, change.title)
      }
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
      const conversation = request.headers.get("x-jolli-conversation-id")
      assert.equal(message.params?._meta?.["ai.opencode/sessionID"], undefined)
      assert.equal(message.params?._meta?.["ai.opencode/connectorCall"], undefined)
      assert.equal(request.headers.get("x-jolli-space-id"), conversation ? "1" : null)
      assert.equal(request.headers.get("x-jolli-assistant-id"), conversation ? "1" : null)
      assert.equal(request.headers.get("x-org-slug"), conversation ? (organizations.get(conversation) ?? "math") : null)
      if (message.method === "tools/list") {
        if (!conversation) state.lists++
        return answer(message.id, { tools })
      }
      assert.equal(message.method, "tools/call")
      // Unbound account requests intentionally have no session identifier on the wire.
      const sessionID = conversation
      assert.equal(request.headers.get("x-tenant-slug"), "school")
      const args = message.params?.arguments ?? {}
      const name = message.params?.name ?? ""
      if (name === "google_calendar_list_events") {
        assert(conversation)
        assert.deepEqual(args, { topic: "office hours" })
        calls.push({ name, sessionID: conversation, arguments: args })
        return answer(message.id, text({ events: [] }))
      }
      if (name === "list_user_attachments") {
        for (const name of ["courseId", "assistantId", "sessionId", "describeOnly"]) assert.equal(args[name], undefined)
        calls.push({ name, sessionID, arguments: args })
        return answer(message.id, text({ attachments: [{ id: "fixture-attachment" }] }))
      }
      assert(sessionID)
      assert.equal(args.courseId, 1)
      assert.equal(args.assistantId, 1)
      assert.equal(args.sessionId, sessionID)
      if (name === "get_course_members" && args.describeOnly === true) {
        descriptions.set(String(sessionID), (descriptions.get(String(sessionID)) ?? 0) + 1)
        return answer(
          message.id,
          text(
            organizations.get(sessionID) === "biology"
              ? {
                  description: "Instructor roster",
                  parameters: {
                    type: "object",
                    properties: { includeRoster: { type: "boolean" } },
                    additionalProperties: false,
                  },
                }
              : {
                  description: "Student summary: course instructors and class size, without roster parameters.",
                  parameters: { type: "object", properties: {}, additionalProperties: false },
                },
          ),
        )
      }
      assert.equal(args.describeOnly, undefined)
      calls.push({ name, sessionID, arguments: args })
      if (name === "search_remote_course_materials") {
        assert(sessionID)
        await onSearch?.(sessionID)
        return answer(
          message.id,
          text({
            results: [
              {
                id: material.get(sessionID) ?? 7,
                title: "Fixture lesson",
                evidenceKind: "retrieved_chunk",
                snippet: "Fixture proof",
              },
            ],
          }),
        )
      }
      if (name === "read_student_work") {
        assert.equal(organizations.get(sessionID), "math")
        assert.equal(args.taskId, 9)
        return answer(
          message.id,
          text({
            citationEvidence: ["submission", "feedback"].map((category, index) => ({
              source: {
                kind: "student_work",
                courseId: 1,
                assignmentId: 5,
                taskId: 9,
                category,
                sourceId: category,
                title: index === 0 ? "My solution" : "Review notes",
                url: worksheet + (index === 0 ? "#task-9" : "#feedback-9"),
              },
              text: "Fixture proof " + category,
            })),
          }),
        )
      }
      if (name === "get_course_members") {
        const staff = organizations.get(sessionID) === "biology"
        assert.equal(args.includeRoster, staff ? true : undefined)
        return answer(
          message.id,
          text(staff ? { roster: ["Fixture learner"] } : { instructors: ["Fixture teacher"], count: 3 }),
        )
      }
      if (name === "list_all_materials_in_remote_course") {
        assert(args.cursor === undefined || args.cursor === "returned-page", "forged cursor reached the MCP transport")
        return answer(
          message.id,
          text({
            materials: [{ id: material.get(sessionID) ?? 7 }],
            hasMore: args.cursor === undefined,
            nextCursor: args.cursor ? null : "returned-page",
          }),
        )
      }
      assert.equal(name, "get_remote_material_content")
      return answer(
        message.id,
        text({
          id: material.get(sessionID) ?? 7,
          title: "Fixture lesson",
          lines: [{ text: "Fixture proof ".repeat(5_000) }],
        }),
      )
    },
    async model(request: Request) {
      const conversation = request.headers.get("x-jolli-conversation-id")
      const kind = request.headers.get("x-jolli-request-kind") ?? "primary"
      if (conversation && organizations.has(conversation)) {
        assert.equal(request.headers.get("x-org-slug"), organizations.get(conversation))
        assert.equal(request.headers.get("x-tenant-slug"), "school")
      }
      if (kind === "course_sources" && conversation && turns.has(conversation)) {
        sourceRequests.add(conversation)
        const allowed = organizations.get(conversation) === "math"
        const selection = await request.text()
        assert.equal(selection.includes("Fixture proof feedback"), allowed)
        const refs = allowed ? ["s1", "s2", "s3", "s4"] : ["s1"]
        for (const name of ["x-jolli-mcp-servers", "x-jolli-mcp-tool-overrides", "x-jolli-tool-errors"])
          assert.equal(request.headers.get(name), null)
        return new Response(
          `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: JSON.stringify({ usedSourceRefs: refs }) }] }, finishReason: "STOP" }] })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        )
      }
      if (kind !== "primary") return
      const parsed = Schema.decodeUnknownOption(
        Schema.Struct({
          tools: Schema.optionalKey(
            Schema.Array(
              Schema.Struct({
                functionDeclarations: Schema.optionalKey(
                  Schema.Array(Schema.Struct({ name: Schema.String, parametersJsonSchema: Schema.Unknown })),
                ),
              }),
            ),
          ),
          contents: Schema.Array(
            Schema.Struct({
              parts: Schema.Array(
                Schema.Struct({
                  text: Schema.optionalKey(Schema.String),
                  functionResponse: Schema.optionalKey(
                    Schema.Struct({ name: Schema.String, response: Schema.Unknown }),
                  ),
                }),
              ),
            }),
          ),
        }),
      )(await request.json())
      if (Option.isNone(parsed)) return
      const body = parsed.value
      const sessionID =
        conversation ??
        [...turns.keys()].find(
          (id) =>
            turns.get(id)?.mode !== "course" &&
            body.contents.some((content) =>
              content.parts.some((part) => part.text?.includes(`JOLLI_MCP_ORDINARY_${id}`)),
            ),
        )
      const turn = sessionID ? turns.get(sessionID) : undefined
      if (!turn) return
      const offered = (body.tools ?? []).flatMap((group) => group.functionDeclarations ?? [])
      if (offered.length === 0) return
      const names = offered.map((tool) => tool.name)
      assert(!names.includes("jolliedu_unknown_future_tool"))
      assert(!names.includes("jolliedu_workflow_start"))
      assert.equal(names.includes(connector), turn.mode === "course")
      const staff = conversation !== null && organizations.get(conversation) === "biology"
      if (turn.mode === "course") {
        for (const name of [search, members, list, read, attachments])
          assert(names.includes(name), `Course tool was not offered: ${name}`)
        assert.equal(names.includes(work), !staff)
        const member = offered.find((tool) => tool.name === members)
        assert(member)
        const memberInput = JSON.stringify(member.parametersJsonSchema)
        for (const name of ["courseId", "assistantId", "sessionId", "describeOnly"]) assert(!memberInput.includes(name))
        assert.equal(memberInput.includes("includeRoster"), staff)
        assert(names.includes("execute"))
        assert(names.includes("skill"))
        assert.equal(request.headers.get("x-jolli-mcp-servers"), "jolliedu")
        assert.equal(request.headers.get("x-jolli-mcp-tool-overrides"), null)
        // The tool report goes with the request that first carries a tool result (v1, V2-07), never before one.
        assert.equal(
          request.headers.has("x-jolli-tool-errors"),
          body.contents.some((content) => content.parts.some((part) => part.functionResponse)),
        )
      }
      if (turn.mode !== "course") {
        assert.equal(conversation, null)
        for (const name of [search, members, list, read, work])
          assert(!names.includes(name), `Ordinary Session offered ${name}`)
        assert(names.includes(turn.mode === "direct" ? attachments : "execute"))
        assert.equal(names.includes(attachments), turn.mode === "direct")
      }
      turn.seen++
      const actions = [
        { name: search, args: { question: "Fixture proof", courseId: 999, assistantId: 999 } },
        { name: members, args: staff ? { includeRoster: true } : {} },
        { name: list, args: {} },
        { name: list, args: { cursor: "returned-page" } },
        { name: list, args: { cursor: "forged-page" } },
        { name: read, args: { id: sessionID ? (material.get(sessionID) ?? 7) : 7 } },
        { name: attachments, args: {} },
        { name: connector, args: { topic: "office hours" } },
        ...(!staff ? [{ name: work, args: { taskId: 9 } }] : []),
        { name: "skill", args: { id: "course:quiz" } },
        {
          name: "execute",
          args: {
            code: "return await tools.jolliedu.get_course_members(" + (staff ? "{includeRoster:true}" : "{}") + ")",
          },
        },
      ]
      const call =
        turn.mode === "course"
          ? actions[turn.step++]
          : turn.step++ === 0
            ? turn.mode === "direct"
              ? { name: attachments, args: {} }
              : { name: "execute", args: { code: "return await tools.jolliedu.list_user_attachments({})" } }
            : undefined
      if (!call) turn.finished = true
      if (turn.mode === "course" && turn.step === 6) assert.notEqual(request.headers.get("x-jolli-tool-errors"), "none")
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
  readonly create: (title?: string, org?: string) => ReturnType<OpenCodeClient["session"]["create"]>
  readonly fixture: ReturnType<typeof makeMcpFixture>
  readonly directory: string
  readonly relogin: () => Promise<void>
  readonly endpoint: { readonly baseUrl: string; readonly headers: Readonly<Record<string, string>> }
  readonly until: <A>(read: () => A | Promise<A>, label: string) => Promise<NonNullable<A>>
  readonly record: (message: string) => void
}) {
  await input.until(() => input.fixture.state.lists > 0, "compiled course MCP attachment")
  const catalog = await input.ordinary.experimental.jolli.course.list({ fresh: true })
  assert.deepEqual(catalog.courses.map((course) => course.id).sort(), ["school:biology:1", "school:math:1"])
  const workflow = async (materialId: number, org: string) => {
    const session = await input.create("Compiled MCP workflow " + materialId, org)
    input.fixture.organizations.set(session.id, org)
    input.fixture.material.set(session.id, materialId)
    input.fixture.register(session.id)
    await input.signed.session.prompt({
      sessionID: session.id,
      id: "msg_compiled_mcp_workflow_" + materialId,
      text: "Use the fixture course tools to explain the lesson.",
    })
    await input.until(() => input.fixture.finished(session.id), "compiled MCP model workflow completion")
    await input.ordinary.experimental.session.wait({ sessionID: session.id }, { signal: AbortSignal.timeout(60_000) })
    // The normal product projects events without retaining the full event log.
    const messages = (await input.ordinary.message.list({ sessionID: session.id, order: "asc", limit: 100 })).data
    const tools = messages.flatMap((message) =>
      message.type === "assistant" ? message.content.filter((part) => part.type === "tool") : [],
    )
    const skill = tools.find((part) => part.name === "skill")
    assert(skill?.state.status === "completed", JSON.stringify(skill?.state))
    assert.equal(skill.state.metadata?.source, "course")
    assert.match(JSON.stringify(skill.state.content), /course_skill_ref/)
    const exported = JSON.stringify(await input.ordinary.experimental.session.export({ sessionID: session.id }))
    assert.match(exported, /course_skill_ref/)
    assert.doesNotMatch(JSON.stringify(messages) + exported, /fixture-only-private-instructions/)
    const sanitized = JSON.stringify(
      await input.ordinary.experimental.session.export({ sessionID: session.id, sanitize: true }),
    )
    assert.doesNotMatch(sanitized, /fixture-only-private-instructions/)
    const program = tools.find((part) => part.name === "execute")
    assert(program?.state.status === "completed", JSON.stringify(program?.state))
    assert.match(JSON.stringify(program.state.content), org === "biology" ? /Fixture learner/ : /Fixture teacher/)
    const failures = tools.filter((part) => part.state.status === "error")
    assert.equal(failures.length, 1, "Only the forged cursor call should fail")
    assert(failures[0].state.status === "error")
    assert.match(failures[0].state.error.message, /cursor|游标|Pagination/i)
    const large = tools.find((part) => part.state.status === "completed" && part.state.metadata?.truncated === true)
    assert(large?.state.status === "completed", "The large material output was not bounded")
    const evidence = Schema.decodeUnknownSync(Schema.Array(Schema.Unknown))(large.state.metadata?.evidence)
    assert(evidence.length > 0, "Truncation lost the material evidence")
    assert(large.state.metadata?.jolliEvidenceProof, "Truncation lost the private call binding")
    assert.deepEqual(
      input.fixture.calls.filter((call) => call.sessionID === session.id).map((call) => call.name),
      [
        "search_remote_course_materials",
        "get_course_members",
        "list_all_materials_in_remote_course",
        "list_all_materials_in_remote_course",
        "get_remote_material_content",
        "list_user_attachments",
        "google_calendar_list_events",
        ...(org === "math" ? ["read_student_work"] : []),
        "get_course_members",
      ],
    )
    assert.equal(
      input.fixture.descriptions.get(session.id),
      1,
      "Member definition should be read once per student turn",
    )
    const answer = messages.findLast(
      (message) => message.type === "assistant" && message.content.some((part) => part.type === "text"),
    )
    assert(answer?.type === "assistant")
    const part = answer.content.findLastIndex((part) => part.type === "text")
    const sources = () =>
      input.until(async () => {
        const result = await input.ordinary.rpc.call({
          rpcID: "jolli.course-sources",
          method: "get",
          location: { directory: input.directory },
          input: { sessionID: session.id, messageID: answer.id, part },
        })
        const sources = Schema.decodeUnknownSync(
          Schema.Array(
            Schema.Union([
              Schema.Struct({ kind: Schema.Literal("material"), materialId: Schema.String }),
              Schema.Struct({ kind: Schema.Literal("student_work"), category: Schema.String, url: Schema.String }),
            ]),
          ),
        )(result.output)
        return sources.length > 0 ? sources : undefined
      }, "compiled answer source selection after truncated material")
    const verify = async () => {
      const selected = await sources()
      assert.deepEqual(
        selected.filter((item) => item.kind === "material"),
        [{ kind: "material", materialId: String(materialId) }],
      )
      assert.deepEqual(
        selected.filter((item) => item.kind === "student_work"),
        org === "math"
          ? [
              { kind: "student_work", category: "submission", url: worksheet + "#task-9" },
              { kind: "student_work", category: "feedback", url: worksheet + "#feedback-9" },
            ]
          : [],
      )
      assert(input.fixture.sourceRequests.has(session.id))
    }
    await verify()
    return { id: session.id, verify }
  }
  const first = await workflow(7, "math")
  input.record("compiled MCP workflow, truncated material evidence and answer sources")
  const accountSession = async (mode: "direct" | "codemode", hold = false) => {
    const session = await input.ordinary.session.create({
      location: { directory: input.directory },
      title: `Compiled ordinary account ${mode}${hold ? " held" : ""}`,
      model: { providerID: "jolli-google", id: "fixture-google" },
      permissions: [
        { action: "*", resource: "*", effect: "allow" },
        ...(mode === "direct" ? [{ action: "execute", resource: "*", effect: "deny" as const }] : []),
      ],
    })
    const marker = input.fixture.register(session.id, hold, mode)
    await input.signed.session.prompt({
      sessionID: session.id,
      id: `msg_compiled_mcp_account_${mode}${hold ? "_held" : ""}`,
      text: `${marker} Use the account attachment tool.`,
    })
    return session
  }
  for (const mode of ["direct", "codemode"] as const) {
    const before = input.fixture.calls.length
    const session = await accountSession(mode)
    await input.until(() => input.fixture.finished(session.id), `ordinary account ${mode} workflow completion`)
    await input.ordinary.experimental.session.wait({ sessionID: session.id }, { signal: AbortSignal.timeout(60_000) })
    const messages = (await input.ordinary.message.list({ sessionID: session.id, order: "asc", limit: 100 })).data
    const tools = messages.flatMap((message) =>
      message.type === "assistant" ? message.content.filter((part) => part.type === "tool") : [],
    )
    assert(
      tools.some(
        (tool) => tool.name === (mode === "direct" ? attachments : "execute") && tool.state.status === "completed",
      ),
      `Ordinary account ${mode} tool did not complete: ${JSON.stringify(tools).slice(0, 1600)}`,
    )
    assert.deepEqual(
      input.fixture.calls
        .slice(before)
        .filter((call) => call.sessionID === null)
        .map((call) => [call.name, call.arguments]),
      [["list_user_attachments", {}]],
    )
    assert.equal(input.fixture.descriptions.get(session.id), undefined, "Ordinary Session read course members")
  }
  input.record("compiled ordinary account tools in direct and Code Mode with home organization scope")
  const second = await workflow(8, "biology")
  for (const [index, item] of [second, first, second].entries()) {
    const title = "Renamed lesson " + index
    await input.ordinary.session.update({ sessionID: item.id, title })
    await input.until(() => input.fixture.renamed.get(item.id) === title, "renamed course session")
    await item.verify()
  }
  assert.equal(input.fixture.state.legacyLinks, 0)
  input.record(
    "compiled same-name courses and ordinary tools alternate, with each model, rename and source scoped to its organization",
  )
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
  const beforeAccountSwitch = input.fixture.calls.length
  const oldAccount = await accountSession("codemode", true)
  await input.until(() => input.fixture.pending(oldAccount.id), "ordinary old-account model response headers")
  await input.until(async () => {
    const messages = (await input.ordinary.message.list({ sessionID: oldAccount.id, type: "assistant" })).data
    return messages.some(
      (message) => message.type === "assistant" && message.content.some((part) => part.type === "text"),
    )
  }, "accepted ordinary old-account model stream")
  const beforeSwitch = input.fixture.state.connections
  input.fixture.state.subject = "fixture-student-b"
  try {
    await input.relogin()
    await input.until(() => input.fixture.state.connections > beforeSwitch, "new-account MCP reconnection")
  } finally {
    input.fixture.release(old.id)
    input.fixture.release(oldAccount.id)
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
  await input.until(async () => {
    const messages = (await input.ordinary.message.list({ sessionID: oldAccount.id, type: "assistant" })).data
    return messages.some(
      (message) =>
        message.type === "assistant" &&
        message.content.some((part) => {
          if (part.type !== "tool" || part.name !== "execute") return false
          if (part.state.status === "error") return true
          if (part.state.status !== "completed") return false
          // Native Code Mode publishes program failures as completed results with a diagnostic.
          const failure = Schema.decodeUnknownOption(
            Schema.Struct({
              error: Schema.Literal(true),
              toolCalls: Schema.Array(Schema.Struct({ tool: Schema.String, status: Schema.String })),
            }),
          )(part.state.metadata)
          assert(
            Option.isSome(failure) &&
              failure.value.toolCalls.some(
                (call) => call.tool === "jolliedu.list_user_attachments" && call.status === "error",
              ) &&
              part.state.content.some(
                (content) =>
                  content.type === "text" && /valid session course and assistant binding/i.test(content.text),
              ),
            `Held ordinary Code Mode did not report the account denial: ${JSON.stringify(part).slice(0, 1600)}`,
          )
          return true
        }),
    )
  }, "ordinary old-account tool failure after switching")
  assert.equal(
    input.fixture.calls.slice(beforeAccountSwitch).filter((call) => call.sessionID === null).length,
    0,
    "Old ordinary model used the new account's MCP connection",
  )
  await input.ordinary.session.interrupt({ sessionID: oldAccount.id })
  input.record("compiled ordinary and course held model responses cannot use a replacement account connection")
  input.record(
    "compiled course MCP owner attachment, organization scope, binding injection, member schema, pagination, telemetry and bounded evidence",
  )
}
