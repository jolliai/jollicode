import path from "node:path"
import { expect } from "bun:test"
import { OpenCode } from "@opencode/client"
import { Effect } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const authorization = `Basic ${btoa("jolli:secret")}`
const boot = Effect.fn(function* (enabled: boolean) {
  const dir = (yield* tmpdirScoped("jolli-http-api-")).path
  const handler = yield* ServerFetch.make({
    password: "secret",
    app: { channel: "dev", version: "test" },
    database: { path: path.join(dir, "opencode.db") },
    config: {
      directory: dir,
      project: false,
      claude: false,
      content: JSON.stringify({
        experimental: { jolli_login: enabled, jolli_session: enabled, jolli_group_chat: enabled },
      }),
    },
    models: { fetch: false },
    fs: { filewatcher: false },
  })
  const client = OpenCode.make({
    baseUrl: "http://opencode.local",
    headers: { authorization },
    fetch: Object.assign((input: string | URL | Request, init?: RequestInit) => handler(new Request(input, init)), {
      preconnect: fetch.preconnect,
    }),
  })
  return { handler, client, dir }
})

it.live("exposes generated Jolli endpoints with typed flag errors and Basic authentication", () =>
  Effect.gen(function* () {
    const fixture = yield* boot(false)
    yield* Effect.promise(async () => {
      const denied = await fixture.handler(new Request("http://opencode.local/api/experimental/jolli/course"))
      expect(denied.status).toBe(401)
      // The 403 names the configuration layer that was read: accounts read the global one, Sessions their directory.
      await expect(fixture.client.experimental.jolli.course.list()).rejects.toMatchObject({
        _tag: "ForbiddenError",
        message: "Enable the jolli_login flag in the global configuration to use this endpoint.",
      })
      await expect(fixture.client.experimental.jolli.groupChat.subscribe({ stream: "missing" })).rejects.toMatchObject({
        _tag: "ForbiddenError",
      })
      const response = await fixture.handler(
        new Request("http://opencode.local/api/experimental/jolli/group-chat/school:course:chat-1/attachment", {
          method: "POST",
          headers: {
            authorization,
            "content-type": "application/octet-stream",
            "x-file-size": "4",
            "x-filename": "test.txt",
          },
          body: "data",
        }),
      )
      expect(response.status).toBe(403)
      expect(await response.json()).toMatchObject({ _tag: "ForbiddenError" })
      const session = await fixture.client.session.create({ location: { directory: fixture.dir } })
      await expect(fixture.client.experimental.jolli.session.get({ sessionID: session.id })).rejects.toMatchObject({
        _tag: "ForbiddenError",
        message: "Enable the jolli_login flag for this Session's directory to use this endpoint.",
      })
    })
  }),
)

it.live("serves signed-out results, session state and stream lease errors through the generated client", () =>
  Effect.gen(function* () {
    const fixture = yield* boot(true)
    yield* Effect.promise(async () => {
      expect(await fixture.client.experimental.jolli.course.list()).toEqual({
        status: "unreachable",
        courses: [],
        assistants: [],
        modelTiers: {},
      })
      expect(await fixture.client.experimental.jolli.groupChat.list()).toEqual({ status: "signed-out" })
      const target = await fixture.handler(
        new Request("http://opencode.local/api/experimental/jolli/group-chat/school:course:chat-1/composer-target", {
          method: "PUT",
          headers: { authorization },
        }),
      )
      expect(target.status).toBe(200)
      expect(await target.json()).toMatchObject({ status: "signed-out" })
      await expect(fixture.client.experimental.jolli.groupChat.subscribe({ stream: "missing" })).rejects.toMatchObject({
        _tag: "InvalidRequestError",
        kind: "stream_not_found",
      })
      await expect(
        fixture.client.experimental.jolli.groupChat.watch({
          chatID: "school:course:chat-1",
          stream: "missing",
          active: true,
        }),
      ).rejects.toMatchObject({ _tag: "InvalidRequestError", kind: "stream_not_found" })
      const session = await fixture.client.session.create({ location: { directory: fixture.dir } })
      expect(await fixture.client.experimental.jolli.session.get({ sessionID: session.id })).toEqual({ opened: false })
      expect((await fixture.client.experimental.jolli.share.get({ sessionID: session.id })).status).toBe("refused")
      const invalid = await fixture.handler(
        new Request("http://opencode.local/api/experimental/jolli/session", {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify({ courseId: "7", assistantId: "12", assignmentId: "3", partId: "4" }),
        }),
      )
      expect(invalid.status).toBe(400)
    })
  }),
)

it.live("lists one course's root sessions through the generated client, behind the global sign-in flag", () =>
  Effect.gen(function* () {
    const off = yield* boot(false)
    const on = yield* boot(true)
    yield* Effect.promise(async () => {
      await expect(off.client.experimental.jolli.session.list({ courseId: "org:a:1" })).rejects.toMatchObject({
        _tag: "ForbiddenError",
        message: "Enable the jolli_login flag in the global configuration to use this endpoint.",
      })
      const location = { directory: on.dir }
      const bound = await on.client.session.create({
        location,
        metadata: { jolli: { courseId: "org:a:1", assistantId: "1" } },
      })
      await on.client.session.create({ location, metadata: { jolli: { courseId: "org:b:2", assistantId: "1" } } })
      await on.client.session.create({ location })
      await on.client.session.create({ location, parentID: bound.id })

      const page = await on.client.experimental.jolli.session.list({ courseId: "org:a:1" })

      expect(page.data.map((session) => session.id)).toEqual([bound.id])
      await expect(
        on.client.experimental.jolli.session.list({ courseId: "org:a:1", cursor: "not-a-cursor" }),
      ).rejects.toMatchObject({ _tag: "InvalidCursorError" })
    })
  }),
)
