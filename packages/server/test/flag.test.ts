import { approvedProject } from "../../core/test/fixture/project-trust"
import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { Flag } from "@opencode/core/flag"
import { Effect } from "effect"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

/** Requests the flags of a fresh location, written with `project` as its jollicode.json, on a server of `channel`. */
const request = (input: { channel: "dev" | "latest"; overrides?: string; project?: object }) =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-flag-endpoint-")))
    const global = path.join(tmp.path, "global")
    const project = path.join(tmp.path, "project")
    yield* Effect.promise(() => fs.mkdir(global))
    yield* Effect.promise(() => fs.mkdir(project))
    if (input.project)
      yield* Effect.promise(() => Bun.write(path.join(project, "jollicode.json"), JSON.stringify(input.project)))
    const handler = yield* ServerFetch.make(
      {
        app: { channel: input.channel, version: "test" },
        database: { path: ":memory:" },
        config: { directory: global, claude: false },
        fs: { filewatcher: false },
        models: { fetch: false },
      },
      { overrides: input.project ? [approvedProject] : [] },
    ).pipe(Effect.provideService(Flag.Overrides, input.overrides))
    const url = new URL("/api/experimental/flag", "http://opencode.local")
    url.searchParams.set("location[directory]", project)
    const response = yield* Effect.promise(() => handler(new Request(url)))
    return { status: response.status, body: yield* Effect.promise(() => response.json()), project }
  })

it.live("reports full_codemode on by default in dev builds", () =>
  Effect.gen(function* () {
    const result = yield* request({ channel: "dev" })
    expect(result.status).toBe(200)
    expect(result.body).toEqual({
      location: expect.objectContaining({ directory: result.project }),
      data: {
        full_codemode: true,
        jolli_login: true,
        jolli_session: true,
        jolli_group_chat: true,
        jolli_coaching: false,
        same_user_isolation: true,
      },
    })
  }),
)

it.live("reports full_codemode off by default in releases", () =>
  Effect.gen(function* () {
    const result = yield* request({ channel: "latest" })
    expect(result.body.data).toEqual({
      full_codemode: false,
      jolli_login: false,
      jolli_session: false,
      jolli_group_chat: false,
      jolli_coaching: false,
      same_user_isolation: false,
    })
  }),
)

it.live("follows the project's jollicode.json", () =>
  Effect.gen(function* () {
    const on = yield* request({ channel: "latest", project: { experimental: { full_codemode: true } } })
    const off = yield* request({ channel: "dev", project: { experimental: { full_codemode: false } } })
    expect(on.body.data).toEqual({
      full_codemode: true,
      jolli_login: false,
      jolli_session: false,
      jolli_group_chat: false,
      jolli_coaching: false,
      same_user_isolation: false,
    })
    expect(off.body.data).toEqual({
      full_codemode: false,
      jolli_login: true,
      jolli_session: true,
      jolli_group_chat: true,
      jolli_coaching: false,
      same_user_isolation: true,
    })
  }),
)

it.live("lets OPENCODE_FLAGS override config", () =>
  Effect.gen(function* () {
    const on = yield* request({
      channel: "latest",
      overrides: "full_codemode",
      project: { experimental: { full_codemode: false } },
    })
    const off = yield* request({ channel: "dev", overrides: "-full_codemode" })
    expect(on.body.data).toEqual({
      full_codemode: true,
      jolli_login: false,
      jolli_session: false,
      jolli_group_chat: false,
      jolli_coaching: false,
      same_user_isolation: false,
    })
    expect(off.body.data).toEqual({
      full_codemode: false,
      jolli_login: true,
      jolli_session: true,
      jolli_group_chat: true,
      jolli_coaching: false,
      same_user_isolation: true,
    })
  }),
)

it.live("only reports allowlisted flags", () =>
  Effect.gen(function* () {
    const result = yield* request({ channel: "dev", overrides: "all" })
    expect(Object.keys(result.body.data)).toEqual([
      "full_codemode",
      "jolli_login",
      "jolli_session",
      "jolli_group_chat",
      "jolli_coaching",
      "same_user_isolation",
    ])
    expect(result.body.data.jolli_session).toBe(true)
    expect(result.body.data.jolli_group_chat).toBe(true)
    expect(result.body.data.jolli_coaching).toBe(false)
  }),
)

it.live("defaults courses and group chat to the effective login setting", () =>
  Effect.gen(function* () {
    const result = yield* request({ channel: "latest", project: { experimental: { jolli_login: true } } })
    expect(result.body.data).toEqual({
      full_codemode: false,
      jolli_login: true,
      jolli_session: true,
      jolli_group_chat: true,
      jolli_coaching: false,
      same_user_isolation: false,
    })
  }),
)

it.live("keeps course and chat defaults off with development sign-in disabled", () =>
  Effect.gen(function* () {
    const result = yield* request({ channel: "dev", overrides: "-jolli_login" })
    expect(result.body.data).toMatchObject({ jolli_login: false, jolli_session: false, jolli_group_chat: false })
  }),
)

it.live("honors explicit Jolli feature overrides", () =>
  Effect.forEach(
    ["jolli_session", "jolli_group_chat", "jolli_coaching"] as const,
    (key) =>
      Effect.gen(function* () {
        const configured = yield* request({ channel: "latest", project: { experimental: { [key]: true } } })
        const enabled = yield* request({ channel: "latest", overrides: key })
        const disabled = yield* request({
          channel: "dev",
          project: { experimental: { [key]: true } },
          overrides: `-${key}`,
        })
        expect(configured.body.data[key]).toBe(true)
        expect(enabled.body.data[key]).toBe(true)
        expect(disabled.body.data[key]).toBe(false)
      }),
    { discard: true },
  ),
)
