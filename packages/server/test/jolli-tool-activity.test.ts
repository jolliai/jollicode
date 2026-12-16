import path from "node:path"
import { expect } from "bun:test"
import { OpenCode } from "@opencode/client"
import { JolliToolActivity } from "@opencode/core/plugin/jolli/tool-activity"
import { Jolli } from "@opencode/schema/jolli"
import { Effect, Layer, Schema } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"
import { serveRoutes } from "./fixture/routes"

const authorization = { authorization: `Basic ${btoa("jolli:test-secret")}` }

/** A reporter that answers from what the test set, and records which org each call named. */
function reporter() {
  const calls: unknown[] = []
  const service: JolliToolActivity.Interface = {
    capture: () => Effect.succeed(undefined),
    enqueue: () => Effect.void,
    sessionStarted: () => Effect.void,
    gatewayKnown: () => Effect.void,
    flush: () => Effect.void,
    notice: (org) =>
      Effect.sync(() => {
        calls.push(["notice", org])
        return { pending: true, version: 1, text: "Notice", signIn: "sign-in-1" }
      }),
    acknowledge: (org, version, signIn) =>
      Effect.sync(() => {
        calls.push(["acknowledge", org, version, signIn])
        return signIn === "sign-in-1" && version === 1
      }),
  }
  return { calls, layer: Layer.succeed(JolliToolActivity.Service, service) }
}

it.live("reads and acknowledges the school activity notice for a course's org", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const fake = reporter()
    const routes = yield* serveRoutes(
      {
        app: { channel: "latest" },
        experimental: { jolli: { mode: "cli", release: true } },
        database: { path: ":memory:" },
        config: { directory: directory.path, claude: false },
        fs: { filewatcher: false },
        models: { fetch: false },
        password: "test-secret",
      },
      [JolliToolActivity.node.replace(fake.layer)],
    )
    const url = "http://opencode.local/api/experimental/jolli/tool-activity/notice"
    const read = (query: string) =>
      Effect.promise(() => routes.fetch(`${url}${query}`, { headers: authorization })).pipe(
        Effect.flatMap((response) => {
          expect(response.status).toBe(200)
          return Effect.promise(() => response.json())
        }),
        Effect.map(Schema.decodeUnknownSync(Jolli.ToolActivityNotice)),
      )
    const acknowledge = (body: unknown) =>
      Effect.promise(() =>
        routes.fetch(url, {
          method: "POST",
          headers: { ...authorization, "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      ).pipe(
        Effect.flatMap((response) => {
          expect(response.status).toBe(200)
          return Effect.promise(() => response.json())
        }),
      )

    expect(yield* read("?courseId=acme%3Acs%3A7")).toEqual({
      pending: true,
      version: 1,
      text: "Notice",
      signIn: "sign-in-1",
    })
    yield* read("?courseId=7")
    yield* read("")
    expect(yield* acknowledge({ courseId: "acme:cs:7", version: 1, signIn: "sign-in-1" })).toEqual({
      acknowledged: true,
    })
    // A stale version or another sign-in is refused, and says so.
    expect(yield* acknowledge({ version: 2, signIn: "sign-in-1" })).toEqual({ acknowledged: false })
    expect(yield* acknowledge({ courseId: "7", version: 1, signIn: "someone-else" })).toEqual({ acknowledged: false })
    expect(fake.calls).toEqual([
      ["notice", { tenantSlug: "acme", orgSlug: "cs" }],
      ["notice", undefined],
      ["notice", undefined],
      ["acknowledge", { tenantSlug: "acme", orgSlug: "cs" }, 1, "sign-in-1"],
      ["acknowledge", undefined, 2, "sign-in-1"],
      ["acknowledge", undefined, 1, "someone-else"],
    ])
  }),
)

const boot = Effect.fn(function* (enabled: boolean) {
  const dir = (yield* tmpdirScoped("jolli-tool-activity-")).path
  const handler = yield* ServerFetch.make({
    password: "test-secret",
    app: { channel: "dev", version: "test" },
    database: { path: path.join(dir, "opencode.db") },
    config: {
      directory: dir,
      project: false,
      claude: false,
      content: JSON.stringify({ experimental: { jolli_login: enabled } }),
    },
    models: { fetch: false },
    fs: { filewatcher: false },
  })
  return OpenCode.make({
    baseUrl: "http://opencode.local",
    headers: authorization,
    fetch: Object.assign((input: string | URL | Request, init?: RequestInit) => handler(new Request(input, init)), {
      preconnect: fetch.preconnect,
    }),
  })
})

it.live("the generated client reads the notice from the real reporter, and sign-in off refuses it", () =>
  Effect.gen(function* () {
    const enabled = yield* boot(true)
    const notice = yield* Effect.promise(() => enabled.experimental.jolli.toolActivity.notice.get({ courseId: "7" }))
    // Nobody is signed in: nothing to show, and nothing an acknowledgement could count for.
    expect(notice).toEqual({
      pending: false,
      version: 1,
      text: expect.stringContaining("activity report"),
      signIn: null,
    })
    expect(
      yield* Effect.promise(() =>
        enabled.experimental.jolli.toolActivity.notice.acknowledge({ version: 1, signIn: "anyone" }),
      ),
    ).toEqual({ acknowledged: false })

    const disabled = yield* boot(false)
    yield* Effect.promise(async () => {
      await expect(disabled.experimental.jolli.toolActivity.notice.get()).rejects.toMatchObject({
        _tag: "ForbiddenError",
        message: "Enable the jolli_login flag in the global configuration to use this endpoint.",
      })
      await expect(
        disabled.experimental.jolli.toolActivity.notice.acknowledge({ version: 1, signIn: "anyone" }),
      ).rejects.toMatchObject({ _tag: "ForbiddenError" })
    })
  }),
)
