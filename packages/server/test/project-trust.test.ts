import { $ } from "bun"
import { NodeFileSystem } from "@effect/platform-node"
import { ConfigDiscovery } from "@opencode/core/config/discovery"
import { Location } from "@opencode/core/location"
import { ProjectTrustContent } from "@opencode/core/project/trust-content"
import { AbsolutePath } from "@opencode/core/schema"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { location } from "../../core/test/fixture/location"
import { withEnv } from "../../core/test/fixture/env"
import { expectedFingerprint } from "../src/project-trust-edit"
import fs from "node:fs/promises"
import { expect } from "bun:test"
import path from "node:path"
import { Context, Effect, Layer, Option, Redacted, Schedule, Schema } from "effect"
import { HttpEffect, HttpRouter, HttpServer } from "effect/http"
import { initGit } from "../../core/test/fixture/git"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { createRoutes } from "../src/routes"
import { InteractivePrompt } from "../src/interactive-prompt"
import { ServerAuth } from "../src/auth"

const setup = Effect.fnUntraced(function* (directory: string, fingerprint?: string) {
  const context = yield* Layer.build(
    createRoutes({
      password: "secret",
      database: { path: ":memory:" },
      models: { fetch: false },
      fs: { filewatcher: false },
      config: {
        directory: path.join(directory, "global"),
        projectApproval: fingerprint ? { directory, fingerprint } : undefined,
      },
    }).pipe(Layer.provide(HttpServer.layerServices)),
  )
  const key = Redacted.make("fixture")
  const handler = Context.get(context, HttpRouter.HttpRouter)
    .asHttpEffect()
    .pipe(Effect.provideService(InteractivePrompt.Key, key), HttpEffect.toWebHandlerWith(context))
  return (directory: string) => {
    const url = new URL("http://opencode.local/api/experimental/project-trust")
    url.searchParams.set("location[directory]", directory)
    const request = (method: string, password = "secret", fingerprint?: string, proof = true, decision = "trusted") => {
      const body = fingerprint ? JSON.stringify({ fingerprint, decision }) : undefined
      const headers = new Headers({
        authorization: `Basic ${btoa("jolli:" + password)}`,
        "content-type": "application/json",
      })
      if (body && proof)
        headers.set(InteractivePrompt.header, InteractivePrompt.sign(key, url.pathname + url.search, body))
      return Effect.promise(() => handler(new Request(url, { method, headers, body })))
    }
    const read = Effect.fnUntraced(function* (password?: string) {
      const response = yield* request("GET", password)
      expect(response.status).toBe(200)
      return Schema.decodeUnknownSync(
        Schema.Struct({
          data: Schema.Struct({
            available: Schema.Boolean,
            fingerprint: Schema.String,
            active: Schema.String,
            declined: Schema.Boolean,
          }),
        }),
      )(yield* Effect.promise(() => response.json())).data
    })
    const send = (route: string, init: { method: string; body?: string }) => {
      const target = new URL(route, url)
      target.search = url.search
      const headers = { authorization: `Basic ${btoa("jolli:secret")}`, "content-type": "application/json" }
      return Effect.promise(() => handler(new Request(target, { ...init, headers })))
    }
    return { read, request, send }
  }
})
const config = JSON.stringify({ commands: { check: { template: "check" } } })

it.live("an explicit MCP edit retains the server fingerprint mode when isolation masks a plugin path", () =>
  withEnv({ JOLLICODE_EDITOR_AUTH_TOKEN: "fixture" }, () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const directory = AbsolutePath.make(path.join(tmp.path, "project"))
      const project = location({ directory })
      const file = path.join(directory, "jollicode.json")
      const plugins = ["{env:JOLLICODE_EDITOR_AUTH_TOKEN}./tools/p"]
      const from = JSON.stringify({ plugins })
      const to = JSON.stringify({ plugins, mcp: { servers: { demo: { type: "local", command: ["demo"] } } } })
      yield* Effect.promise(async () => {
        await Bun.write(file, from)
        await Bun.write(path.join(directory, "tools/p/index.js"), "export default {}")
      })
      const global = Global.make({ home: tmp.path, config: path.join(tmp.path, "global") })
      const sources = yield* ConfigDiscovery.discover().pipe(
        Effect.provideService(Global.Service, global),
        Effect.provideService(Location.Service, project),
        Effect.provide(FSUtil.layer),
      )
      const scan = (isolated: boolean) =>
        Effect.promise(() => ProjectTrustContent.read({ directory, worktree: directory }, global, sources, isolated))
      const edit = (before: string) =>
        expectedFingerprint({ directory, project: project.project }, before, { path: file, from, to }).pipe(
          Effect.provideService(Global.Service, global),
        )
      const isolated = yield* scan(true)
      const ordinary = yield* scan(false)
      expect(isolated.fingerprint).not.toBe(ordinary.fingerprint)
      const masked = yield* edit(isolated.fingerprint)
      const raw = yield* edit(ordinary.fingerprint)
      expect(yield* edit("stale")).toBeUndefined()
      yield* Effect.promise(() => Bun.write(file, to))
      expect(masked).toBe((yield* scan(true)).fingerprint)
      expect(raw).toBe((yield* scan(false)).fingerprint)
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  ),
)

it.live("an edit keeps an approval in a repository whose plugin has already built something", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const file = path.join(tmp.path, "jollicode.json")
    const to = JSON.stringify({ mcp: { servers: { demo: { type: "local", command: ["demo"] } } } })
    yield* Effect.promise(async () => {
      await initGit(tmp.path)
      await Bun.write(path.join(tmp.path, ".gitignore"), "dist/")
      await Bun.write(path.join(tmp.path, "dist/x.js"), "export {}")
      await Bun.write(path.join(tmp.path, ".jollicode/plugins/demo.ts"), 'execSync("node ./dist/x.js")')
    })
    const api = yield* setup(tmp.path)
    const { fingerprint } = yield* api(tmp.path).read()
    const response = yield* api(tmp.path).send("/api/location", { method: "GET" })
    const project = yield* Effect.promise(() => response.json())
    const expected = yield* expectedFingerprint(project, fingerprint!, { path: file, from: undefined, to }).pipe(
      Effect.provideService(Global.Service, Global.make({ home: path.join(tmp.path, "home") })),
      Effect.provide(NodeFileSystem.layer),
    )
    yield* Effect.promise(() => Bun.write(file, to))
    expect((yield* api(tmp.path).read()).fingerprint).toBe(expected!)
  }),
)

it.live(
  "approval requires the server password and local proof, and changes reopen the location",
  () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const file = path.join(tmp.path, "jollicode.json")
      yield* Effect.promise(() => Bun.write(file, config))
      const api = yield* setup(tmp.path)
      const { read, request } = api(tmp.path)
      const paired = ServerAuth.issueSession({ password: Option.some("secret"), username: "opencode" })
      if (!paired) throw new Error("missing fixture session")
      const initial = yield* read()
      expect(initial).toMatchObject({ active: "restricted", available: true })
      expect((yield* read(paired)).available).toBe(false)
      expect((yield* request("POST", paired, initial.fingerprint)).status).toBe(403)
      expect((yield* request("POST", "secret", initial.fingerprint, false)).status).toBe(403)
      expect((yield* request("POST", "secret", initial.fingerprint, false, "declined")).status).toBe(204)
      yield* Effect.promise(() => Bun.write(file, config + " "))
      expect((yield* request("POST", "secret", initial.fingerprint)).status).toBe(409)
      expect((yield* request("POST", "secret", initial.fingerprint, false)).status).toBe(409)
      const current = yield* read()
      expect((yield* request("POST", "secret", current.fingerprint)).status).toBe(204)
      expect((yield* read()).active).toBe("trusted")
      expect((yield* request("POST", paired, current.fingerprint, false)).status).toBe(403)
      expect((yield* request("POST", "secret", current.fingerprint, false)).status).toBe(204)
      expect((yield* request("DELETE", paired)).status).toBe(403)
      expect((yield* request("DELETE")).status).toBe(204)
      expect((yield* read()).active).toBe("restricted")
      yield* Effect.promise(() => Bun.write(file, "{}"))
      const plain = yield* read()
      expect((yield* request("POST", "secret", plain.fingerprint, false)).status).toBe(204)
      expect((yield* read()).active).toBe("plain")
    }),
  30_000,
)

it.live("a startup approval can be revoked without granting it to another server", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    yield* Effect.promise(() => Bun.write(path.join(tmp.path, "jollicode.json"), config))
    const nested = path.join(tmp.path, "nested")
    const other = path.join(tmp.path, "other")
    yield* Effect.promise(async () => {
      await fs.mkdir(nested)
      await $`git init ${tmp.path}`.quiet()
      await $`git init ${other}`.quiet()
    })
    const ordinary = (yield* setup(tmp.path))(tmp.path)
    const initial = yield* ordinary.read()
    const api = yield* setup(tmp.path, initial.fingerprint)
    const pinned = api(tmp.path)
    expect((yield* pinned.read()).active).toBe("trusted")
    expect((yield* ordinary.read()).active).toBe("restricted")
    expect((yield* api(nested).read()).active).toBe("restricted")
    expect((yield* api(other).request("DELETE")).status).toBe(204)
    expect((yield* pinned.read()).active).toBe("trusted")
    expect((yield* api(nested).request("DELETE")).status).toBe(204)
    expect((yield* pinned.read()).active).toBe("restricted")
  }),
)

it.live("a mismatched startup fingerprint honors decline but cannot reuse a saved approval", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    yield* Effect.promise(() => Bun.write(path.join(tmp.path, "jollicode.json"), config))
    const api = (yield* setup(tmp.path, "other"))(tmp.path)
    const initial = yield* api.read()
    expect((yield* api.request("POST", "secret", initial.fingerprint)).status).toBe(204)
    expect((yield* api.read()).active).toBe("restricted")
    expect((yield* api.request("POST", "secret", initial.fingerprint, false, "declined")).status).toBe(204)
    expect(yield* api.read()).toMatchObject({ active: "restricted", declined: true })
  }),
)

it.live(
  "worktrees and nested directories share only matching decisions, and revocation leaves other repositories alone",
  () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const main = path.join(tmp.path, "main")
      const sibling = path.join(tmp.path, "sibling")
      const nested = path.join(main, "nested")
      const other = path.join(tmp.path, "other")
      yield* Effect.promise(async () => {
        await fs.mkdir(nested, { recursive: true })
        await $`git init ${main}`.quiet()
        await $`git -c user.name=Trust -c user.email=fixture@example.test -c commit.gpgsign=false commit --allow-empty -m initial`
          .cwd(main)
          .quiet()
        await $`git worktree add --detach ${sibling} HEAD`.cwd(main).quiet()
        await $`git init ${other}`.quiet()
        await Promise.all(
          [main, sibling, other].map((directory) => Bun.write(path.join(directory, "jollicode.json"), config)),
        )
      })
      const api = yield* setup(tmp.path)
      const states = () =>
        Effect.forEach([main, sibling, nested, other], (directory) =>
          api(directory)
            .read()
            .pipe(Effect.map((result) => result.active)),
        )
      const approve = Effect.fnUntraced(function* (directory: string) {
        const report = yield* api(directory).read()
        expect((yield* api(directory).request("POST", "secret", report.fingerprint)).status).toBe(204)
      })
      expect(yield* states()).toEqual(["restricted", "restricted", "restricted", "restricted"])
      yield* approve(other)
      yield* approve(main)
      expect(yield* states()).toEqual(["trusted", "trusted", "trusted", "trusted"])
      expect((yield* api(sibling).request("DELETE")).status).toBe(204)
      yield* Effect.promise(() => Bun.write(path.join(sibling, "jollicode.json"), config + " "))
      yield* Effect.promise(() => Bun.write(path.join(nested, "jollicode.json"), config))
      yield* approve(main)
      expect(yield* states()).toEqual(["trusted", "restricted", "restricted", "trusted"])
      yield* approve(sibling)
      yield* approve(nested)
      expect(yield* states()).toEqual(["trusted", "trusted", "trusted", "trusted"])
      expect((yield* api(nested).request("DELETE")).status).toBe(204)
      expect(yield* states()).toEqual(["restricted", "restricted", "restricted", "trusted"])
    }),
  60000,
)

it.live(
  "a decision restarts only the Locations that it changes",
  () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const nested = path.join(tmp.path, "nested")
      yield* Effect.promise(async () => {
        await initGit(tmp.path)
        await Bun.write(path.join(tmp.path, "jollicode.json"), config)
        await Bun.write(path.join(nested, "jollicode.json"), config)
      })
      const api = yield* setup(tmp.path)
      const terminals = Effect.fnUntraced(function* (directory: string, method = "GET") {
        const body =
          method === "POST"
            ? JSON.stringify({ command: process.execPath, args: ["-e", "setTimeout(() => {}, 60_000)"] })
            : undefined
        const response = yield* api(directory).send("/api/pty", { method, body })
        return Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Unknown }))(
          yield* Effect.promise(() => response.json()),
        ).data
      })
      for (const directory of [tmp.path, nested]) yield* terminals(directory, "POST")
      const { fingerprint } = yield* api(tmp.path).read()
      expect((yield* api(tmp.path).request("POST", "secret", fingerprint, false, "declined")).status).toBe(204)
      expect((yield* api(tmp.path).read()).declined).toBe(true)
      expect(yield* terminals(tmp.path)).toHaveLength(1)
      expect(yield* terminals(nested)).toHaveLength(1)

      expect((yield* api(tmp.path).request("POST", "secret", fingerprint)).status).toBe(204)
      expect((yield* api(tmp.path).read()).active).toBe("trusted")
      expect(yield* terminals(tmp.path)).toHaveLength(0)
      expect(yield* terminals(nested)).toHaveLength(1)

      yield* terminals(tmp.path, "POST")
      expect((yield* api(nested).request("DELETE")).status).toBe(204)
      expect((yield* api(tmp.path).read()).active).toBe("restricted")
      expect(yield* terminals(tmp.path)).toHaveLength(0)
      expect(yield* terminals(nested)).toHaveLength(1)

      // The project loses its trust on its own first. What it loaded before that still has to stop.
      expect((yield* api(tmp.path).request("POST", "secret", fingerprint)).status).toBe(204)
      yield* terminals(tmp.path, "POST")
      yield* Effect.promise(() => Bun.write(path.join(tmp.path, "jollicode.json"), config + " "))
      const changed = yield* api(tmp.path).read()
      expect(changed.active).toBe("restricted")
      expect((yield* api(tmp.path).request("POST", "secret", changed.fingerprint, false, "declined")).status).toBe(204)
      expect(yield* terminals(tmp.path)).toHaveLength(0)

      // This one had nothing to approve when it opened, so declining what was added since has nothing to stop.
      const plain = (yield* tmpdirScoped()).path
      yield* terminals(plain, "POST")
      yield* Effect.promise(() => Bun.write(path.join(plain, "jollicode.json"), config))
      const added = yield* api(plain).read()
      expect(added.active).toBe("restricted")
      expect((yield* api(plain).request("POST", "secret", added.fingerprint, false, "declined")).status).toBe(204)
      expect(yield* terminals(plain)).toHaveLength(1)
      expect((yield* api(plain).request("POST", "secret", added.fingerprint)).status).toBe(204)
      expect((yield* api(plain).read()).active).toBe("trusted")
      expect(yield* terminals(plain)).toHaveLength(0)
    }),
  30_000,
)

it.live(
  "an unapproved Location does not load project plugin packages or start configured MCP commands",
  () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const plugin = path.join(tmp.path, ".jollicode", "plugins", "demo", "server.ts")
      const mark = (name: string) => path.join(tmp.path, name)
      const source = (name: string) => `await Bun.write(${JSON.stringify(mark(name))}, "started")`
      const module = `${source("plugin-ran")}; export default { id: "demo", async setup() {} }`
      yield* Effect.promise(() => Bun.write(plugin, module))
      yield* Effect.promise(() =>
        Bun.write(
          path.join(tmp.path, "jollicode.json"),
          JSON.stringify({
            mcp: { servers: { local: { type: "local", command: [process.execPath, "-e", source("mcp-ran")] } } },
          }),
        ),
      )
      const api = yield* setup(tmp.path)
      const project = api(tmp.path)
      const initial = yield* project.read()
      expect(initial.active).toBe("restricted")
      const markers = Effect.promise(() =>
        Promise.all(["plugin-ran", "mcp-ran"].map((name) => Bun.file(mark(name)).exists())),
      )
      expect(yield* markers).toEqual([false, false])
      expect((yield* project.request("POST", "secret", initial.fingerprint)).status).toBe(204)
      expect((yield* project.read()).active).toBe("trusted")
      yield* markers.pipe(
        Effect.repeat({ until: (files) => files.every(Boolean), schedule: Schedule.spaced("30 millis") }),
        Effect.timeout("10 seconds"),
      )
      yield* Effect.promise(() => Bun.write(plugin, module + " "))
      expect((yield* project.read()).active).toBe("restricted")
    }),
  30000,
)
