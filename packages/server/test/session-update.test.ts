import { expect } from "bun:test"
import { Bus } from "@opencode/core/bus"
import { Session } from "@opencode/schema/session"
import { Context, Effect, Schema, Stream } from "effect"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const SessionResponse = Schema.Struct({ data: Schema.toEncoded(Session.Info) })
const SessionsResponse = Schema.Struct({ data: Schema.Array(Schema.toEncoded(Session.Info)) })

const makeServer = Effect.fn(function* () {
  const server = yield* ServerFetch.makeWithContext({
    app: { version: "test" },
    database: { path: ":memory:" },
    fs: { filewatcher: false },
    models: { fetch: false },
    events: { persist: true },
  })
  const request = (path: string, method: string, body?: unknown, status?: number) =>
    Effect.promise(async () => {
      const response = await server.handler(
        new Request(`http://opencode.local${path}`, {
          method,
          headers: { "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      )
      expect(response.status).toBe(status ?? (method === "PATCH" ? 204 : 200))
      return response.status === 204 ? undefined : response.json()
    })
  return { request, context: server.context }
})

it.live("updates session metadata through PATCH", () =>
  Effect.gen(function* () {
    const server = yield* makeServer()
    const created = Schema.decodeUnknownSync(SessionResponse)(
      yield* server.request("/api/session", "POST", { metadata: { source: "create", stale: true } }),
    )
    yield* server.request(`/api/session/${created.data.id}`, "PATCH", { metadata: { source: "patch" } })
    const updated = Schema.decodeUnknownSync(SessionResponse)(
      yield* server.request(`/api/session/${created.data.id}`, "GET"),
    )

    expect(updated.data.metadata).toEqual({ source: "patch" })
  }).pipe(Effect.scoped),
)

it.live(
  "rejects a first course binding after a remote open without changing the title, metadata or event sequence",
  () =>
    Effect.gen(function* () {
      const server = yield* makeServer()
      const bus = Context.get(server.context, Bus.Service)
      const id = Session.ID.create()
      const metadata = { source: "created", jolliOpener: { sessionID: id } }
      const created = Schema.decodeUnknownSync(SessionResponse)(
        yield* server.request("/api/session", "POST", { id, title: "Original title", metadata }),
      )
      const log = yield* bus.log({ aggregateID: id }).pipe(Stream.runCollect)
      expect(log.some((event) => !Bus.isSynced(event))).toBe(true)
      expect(log.at(-1)).toMatchObject({ type: "log.synced", seq: expect.any(Number) })
      const rejected = yield* server.request(
        `/api/session/${id}`,
        "PATCH",
        {
          title: "Rejected title",
          metadata: { jolli: { courseId: "school:course:7", assistantId: "school:course:8" } },
        },
        400,
      )
      expect(rejected).toMatchObject({ _tag: "InvalidRequestError", field: "metadata" })
      const updated = Schema.decodeUnknownSync(SessionResponse)(yield* server.request(`/api/session/${id}`, "GET"))
      expect(updated.data).toEqual(created.data)
      expect(yield* bus.log({ aggregateID: id }).pipe(Stream.runCollect)).toEqual(log)
    }).pipe(Effect.scoped),
)

it.live("archives and unarchives a session through PATCH", () =>
  Effect.gen(function* () {
    const server = yield* makeServer()
    const created = Schema.decodeUnknownSync(SessionResponse)(yield* server.request("/api/session", "POST", {}))
    const get = () =>
      server
        .request(`/api/session/${created.data.id}`, "GET")
        .pipe(Effect.map((body) => Schema.decodeUnknownSync(SessionResponse)(body).data))
    const listed = (archived: boolean) =>
      server
        .request(`/api/session?archived=${archived}`, "GET")
        .pipe(Effect.map((body) => Schema.decodeUnknownSync(SessionsResponse)(body).data.map((item) => item.id)))

    yield* server.request(`/api/session/${created.data.id}`, "PATCH", { archived: true })
    expect((yield* get()).time.archived).toBeNumber()
    expect(yield* listed(true)).toContain(created.data.id)
    expect(yield* listed(false)).not.toContain(created.data.id)

    yield* server.request(`/api/session/${created.data.id}`, "PATCH", { archived: false })
    expect((yield* get()).time.archived).toBeUndefined()
    expect(yield* listed(false)).toContain(created.data.id)
  }).pipe(Effect.scoped),
)
