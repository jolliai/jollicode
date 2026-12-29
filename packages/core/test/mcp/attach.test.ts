import { describe, expect } from "bun:test"
import {
  InMemoryTransport,
  StreamableHTTPClientTransport,
  type JSONRPCMessage,
  type Transport,
} from "@modelcontextprotocol/client"
import { McpEvent } from "@opencode/schema/mcp-event"
import { ConfigMCP } from "@opencode/schema/config/mcp"
import { Session } from "@opencode/schema/session"
import { Mcp } from "@opencode/core/mcp/index"
import { McpBuiltin } from "@opencode/core/mcp/builtin"
import { Deferred, Effect, Exit, Fiber, Layer, Scope } from "effect"
import { testEffect } from "../lib/effect"
import { make } from "./fixture/server"
import { serve } from "./fixture/http"
import { until, world, type Place } from "./harness"

const it = testEffect(Layer.empty)

// A client-hosted fixture listing `tools` after its own, attached to `place` in `scope`.
const attach = (place: Place, tools: string[], scope?: Scope.Scope) =>
  Effect.gen(function* () {
    const [client, transport] = InMemoryTransport.createLinkedPair()
    const state = { added: tools }
    const server = make({}, state, () => void server.sendToolListChanged())
    yield* Effect.promise(() => server.connect(transport))
    const attached = place.mcp.attach("client", client)
    yield* scope ? attached.pipe(Scope.provide(scope)) : attached
    return { server, state, disconnect: Effect.promise(() => server.close()) }
  })

const names = (place: Place) =>
  place.mcp
    .tools()
    .pipe(Effect.map((tools) => tools.filter((tool) => tool.server === "client").map((tool) => tool.name)))
const changes = (place: Place) =>
  place.published(McpEvent.ToolsChanged).filter((event) => event.data.server === "client").length

const builtin = (place: Place, name: string) =>
  Effect.gen(function* () {
    const [client, transport] = InMemoryTransport.createLinkedPair()
    const calls: JSONRPCMessage[] = []
    const watched: Transport = {
      start: () => client.start(),
      close: () => client.close(),
      send: (message, options) => {
        if ("method" in message && message.method === "tools/call") calls.push(message)
        return client.send(message, options)
      },
    }
    client.onmessage = (message, extra) => watched.onmessage?.(message, extra)
    client.onclose = () => watched.onclose?.()
    client.onerror = (error) => watched.onerror?.(error)
    const server = make({}, { added: [name] }, () => {})
    yield* Effect.promise(() => server.connect(transport))
    yield* place.mcp.attach("jolliedu", watched, { owner: McpBuiltin.jolliedu })
    return calls
  })

describe("MCP attached clients", () => {
  Array.of(false, true).forEach((manageSession) => {
    it.live(
      `${manageSession ? "host-owned" : "public"} HTTP attachment ${manageSession ? "terminates" : "preserves"} its remote session on close`,
      () =>
        Effect.gen(function* () {
          const place = yield* (yield* world).open({ unconfigured: true })
          const server = yield* serve({ era: "legacy" })
          const root = yield* Scope.Scope
          const scope = yield* Scope.fork(root)
          const deletions: string[] = []
          server.intercept((request) => {
            if (request.method === "DELETE") deletions.push(request.headers.get("mcp-session-id") ?? "")
          })
          yield* place.mcp
            .attach(
              manageSession ? "jolliedu" : "client",
              new StreamableHTTPClientTransport(new URL(server.url)),
              manageSession ? { owner: McpBuiltin.jolliedu, manageSession: true } : undefined,
            )
            .pipe(Scope.provide(scope))
          expect(server.sessions()).toBe(1)
          yield* Scope.close(scope, Exit.void)
          expect(deletions).toHaveLength(manageSession ? 1 : 0)
          expect(server.sessions()).toBe(manageSession ? 0 : 1)
        }),
    )

    it.live(
      `${manageSession ? "host-owned" : "public"} HTTP attachment ${manageSession ? "detaches" : "stays attached"} after a session 404`,
      () =>
        Effect.gen(function* () {
          const place = yield* (yield* world).open({ unconfigured: true })
          const server = yield* serve({ era: "legacy" })
          const name = manageSession ? "jolliedu" : "client"
          yield* place.mcp.attach(
            name,
            new StreamableHTTPClientTransport(new URL(server.url)),
            manageSession ? { owner: McpBuiltin.jolliedu, manageSession: true } : undefined,
          )
          const restore = server.intercept((_request, body) =>
            body?.method === "tools/call" ? Response.json({ error: "session expired" }, { status: 404 }) : undefined,
          )
          const call = place.mcp.callTool({
            server: name,
            name: "echo",
            args: { text: "after refusal" },
            sessionID: Session.ID.make("ses_a"),
          })
          const invoked = manageSession
            ? call.pipe(
                Effect.provideService(McpBuiltin.Invocation, {
                  server: name,
                  action: `${name}_echo`,
                  sessionID: Session.ID.make("ses_a"),
                  valid: Effect.succeed(true),
                }),
              )
            : call
          expect(yield* invoked.pipe(Effect.flip)).toBeInstanceOf(Mcp.ToolCallError)
          restore()
          if (manageSession) {
            yield* until("expired host attachment removed", place.mcp.servedBy(name), (owner) => owner === undefined)
            expect((yield* place.mcp.tools()).filter((tool) => tool.server === name)).toEqual([])
            return
          }
          expect((yield* invoked).content).toEqual([{ type: "text", text: "after refusal" }])
          expect((yield* place.mcp.tools()).some((tool) => tool.server === name)).toBe(true)
        }),
    )
  })

  it.live("reserves built-in namespaces before activation and refreshes only their owner's connection", () =>
    Effect.gen(function* () {
      const place = yield* (yield* world).open({
        servers: {
          jolliedu: new ConfigMCP.Remote({ type: "remote", url: "https://fixture.jolli.ai/mcp" }),
          "jolliedu.get": new ConfigMCP.Remote({ type: "remote", url: "https://fixture.jolli.ai/mcp" }),
        },
      })
      expect(yield* place.mcp.servers()).toEqual([])
      for (const name of ["jolliedu", "jolliedu_x", "jolliedu.get"]) {
        const [client] = InMemoryTransport.createLinkedPair()
        expect(yield* place.mcp.attach(name, client).pipe(Effect.flip)).toHaveProperty(
          "message",
          "MCP namespace is reserved by the host",
        )
      }
      const [client, transport] = InMemoryTransport.createLinkedPair()
      const state = { added: ["get_course_members", "google_drive_search_files"] }
      const server = make({}, state, () => {})
      yield* Effect.promise(() => server.connect(transport))
      yield* place.mcp.attach("jolliedu", client, { owner: McpBuiltin.jolliedu, executionTimeout: 30_000 })
      expect(yield* place.mcp.servedBy("jolliedu")).toBe(McpBuiltin.jolliedu)
      expect((yield* place.mcp.tools()).map((t) => t.name)).toEqual(["get_course_members"])
      state.added.push("list_user_attachments", "google_calendar_list_events")
      yield* place.mcp.relist("jolliedu", {})
      expect((yield* place.mcp.tools()).some((tool) => tool.name === "list_user_attachments")).toBe(false)
      yield* place.mcp.relist("jolliedu", McpBuiltin.jolliedu)
      expect((yield* place.mcp.tools()).map((t) => t.name).sort()).toEqual([
        "get_course_members",
        "list_user_attachments",
      ])
      expect(
        (yield* place.mcp
          .callTool({ server: "jolliedu", name: "list_user_attachments", sessionID: Session.ID.make("ses_a") })
          .pipe(
            Effect.provideService(McpBuiltin.Invocation, {
              server: "jolliedu",
              action: "jolliedu_list_user_attachments",
              sessionID: Session.ID.make("ses_a"),
              valid: Effect.succeed(true),
            }),
          )).content,
      ).toEqual([{ type: "text", text: "list_user_attachments" }])
    }),
  )

  it.live("requires a fresh built-in invocation capability matching the server, action and Session", () =>
    Effect.gen(function* () {
      const host = yield* world
      const place = yield* host.open({ unconfigured: true })
      const calls = yield* builtin(place, "original")
      const input = { server: "jolliedu", name: "original", sessionID: Session.ID.make("ses_a") }
      const permit = {
        server: "jolliedu",
        action: "jolliedu_original",
        sessionID: input.sessionID,
        valid: Effect.succeed(true),
      }
      for (const invocation of [
        undefined,
        { ...permit, server: "other" },
        { ...permit, action: "jolliedu_other" },
        { ...permit, sessionID: Session.ID.make("ses_b") },
        { ...permit, valid: Effect.succeed(false) },
      ]) {
        expect(
          yield* place.mcp.callTool(input).pipe(Effect.provideService(McpBuiltin.Invocation, invocation), Effect.flip),
        ).toBeInstanceOf(Mcp.ToolCallError)
      }
      expect(calls).toHaveLength(0)
      const active = { current: false }
      const invocation = { ...permit, valid: Effect.sync(() => active.current) }
      expect(
        yield* place.mcp.callTool(input).pipe(Effect.provideService(McpBuiltin.Invocation, invocation), Effect.flip),
      ).toBeInstanceOf(Mcp.ToolCallError)
      active.current = true
      yield* place.mcp.callTool(input).pipe(Effect.provideService(McpBuiltin.Invocation, invocation))
      expect(calls).toHaveLength(1)
    }),
  )

  it.live("keeps the selected built-in connection when another attaches during the invocation check", () =>
    Effect.gen(function* () {
      const host = yield* world
      const place = yield* host.open({ unconfigured: true })
      const first = yield* builtin(place, "original")
      const selected = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const call = yield* place.mcp
        .callTool({ server: "jolliedu", name: "original", sessionID: Session.ID.make("ses_a") })
        .pipe(
          Effect.provideService(McpBuiltin.Invocation, {
            server: "jolliedu",
            action: "jolliedu_original",
            sessionID: Session.ID.make("ses_a"),
            valid: Deferred.succeed(selected, undefined).pipe(Effect.andThen(Deferred.await(release)), Effect.as(true)),
          }),
          Effect.forkScoped,
        )
      yield* Deferred.await(selected)
      const second = yield* builtin(place, "replacement")
      yield* Deferred.succeed(release, undefined)
      expect((yield* Fiber.join(call)).content).toEqual([{ type: "text", text: "original" }])
      expect(first).toHaveLength(1)
      expect(second).toHaveLength(0)
    }),
  )

  it.live("stack under one name: the newest serves, and the one below takes over when it goes", () =>
    Effect.gen(function* () {
      const place = yield* (yield* world).open({})
      const first = yield* attach(place, ["first"])
      const second = yield* attach(place, ["second"])
      expect(yield* names(place)).toContain("second")
      expect(yield* names(place)).not.toContain("first")
      yield* until(
        "both attaches announced",
        Effect.sync(() => changes(place)),
        (count) => count === 2,
      )

      // Changes below the top stay hidden until it takes over, which lists its tools again.
      first.state.added.push("later")
      yield* second.disconnect
      yield* until("the fallback", names(place), (list) => list.includes("later"))
      expect((yield* place.mcp.callTool({ server: "client", name: "later" })).content).toEqual([
        { type: "text", text: "later" },
      ])

      // The top relists when it announces a change.
      yield* place.mcp.callTool({ server: "client", name: "change" })
      yield* until("the change", names(place), (list) => list.includes("added_3"))

      yield* first.disconnect
      yield* until("the last to go", names(place), (list) => list.length === 0)
      expect(yield* place.mcp.callTool({ server: "client", name: "echo" }).pipe(Effect.flip)).toBeInstanceOf(
        Mcp.NotFoundError,
      )
    }),
  )

  it.live("change nothing visible when the one below the top goes, or when one with the same tools takes over", () =>
    Effect.gen(function* () {
      const place = yield* (yield* world).open({})
      const below = yield* Scope.make()
      const top = yield* Scope.make()
      yield* attach(place, ["same"], below)
      yield* attach(place, ["same"])
      yield* attach(place, ["same"], top)
      yield* until(
        "the attaches announced",
        Effect.sync(() => changes(place)),
        (count) => count === 3,
      )
      yield* Scope.close(below, Exit.void)
      yield* Scope.close(top, Exit.void)
      // Events arrive in order, so once a later attach shows, any change the closes caused would have too.
      yield* attach(place, ["marker"])
      yield* until(
        "the marker",
        Effect.sync(() => changes(place)),
        (count) => count >= 4,
      )
      expect(changes(place)).toBe(4)
    }),
  )

  it.live("fail an attach whose first tool list fails, and close its transport", () =>
    Effect.gen(function* () {
      const place = yield* (yield* world).open({})
      const [client, transport] = InMemoryTransport.createLinkedPair()
      const server = make({}, { added: [] }, () => {})
      yield* Effect.promise(() => server.connect(transport))
      const state = { closed: false }
      // Answers tools/list with an error, as a client that broke mid-handshake would.
      const failing: Transport = {
        start: () => client.start(),
        close: () => ((state.closed = true), client.close()),
        send: (message: JSONRPCMessage, options) =>
          "method" in message && message.method === "tools/list" && "id" in message
            ? Promise.resolve(
                queueMicrotask(() =>
                  failing.onmessage?.({
                    jsonrpc: "2.0",
                    id: message.id,
                    error: { code: -32603, message: "list failed" },
                  }),
                ),
              )
            : client.send(message, options),
      }
      client.onmessage = (message, extra) => failing.onmessage?.(message, extra)
      client.onclose = () => failing.onclose?.()
      expect((yield* place.mcp.attach("client", failing).pipe(Effect.flip)).message).toContain("list failed")
      expect(state.closed).toBe(true)
      expect(yield* names(place)).toEqual([])
    }),
  )

  it.live("stay out of server status, and own their tools over a configured server of the same name", () =>
    Effect.gen(function* () {
      const place = yield* (yield* world).open({})
      yield* attach(place, ["mine"])
      expect(yield* place.mcp.servers()).toEqual([])
      // An unknown tool still goes to the client that holds the name, and fails there.
      expect(yield* place.mcp.callTool({ server: "client", name: "missing" }).pipe(Effect.flip)).toBeInstanceOf(
        Mcp.ToolCallError,
      )
      yield* place.mcp.add("client", new ConfigMCP.Local({ type: "local", command: ["unused"], disabled: true }))
      yield* place.mcp.reload()
      expect((yield* place.mcp.servers()).map((server) => [server.name, server.status.status])).toEqual([
        ["client", "disabled"],
      ])
      expect((yield* place.mcp.callTool({ server: "client", name: "mine" })).content).toEqual([
        { type: "text", text: "mine" },
      ])
      yield* place.mcp.remove("client")
      expect(yield* names(place)).toContain("mine")
    }),
  )
})
