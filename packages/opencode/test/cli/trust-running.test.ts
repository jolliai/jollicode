// A real server with a project that loses its trust while replies are running.
import { describe, expect } from "bun:test"
import { createOpencodeClient } from "@opencode-ai/sdk/v2"
import { $ } from "bun"
import { Effect } from "effect"
import fs from "fs/promises"
import path from "path"
import { cliIt, type CliFixture } from "../lib/cli-process"
import { pollWithTimeout } from "../lib/effect"
import { testProviderConfig } from "../lib/test-provider"

const model = { providerID: "test", modelID: "test-model" }
const settings = { permission: { bash: "allow" }, username: "from the project" }

/** A trusted project that lets every shell command run without asking, open in a server. */
const setup = Effect.fnUntraced(function* ({ home, llm, opencode }: CliFixture, trusted = true) {
  const root = path.join(yield* Effect.promise(() => fs.realpath(home)), "project")
  yield* Effect.promise(async () => {
    await fs.mkdir(root, { recursive: true })
    await $`git init`.cwd(root).quiet()
    await $`git config core.fsmonitor false`.cwd(root).quiet()
    await Bun.write(path.join(root, "jollicode.json"), JSON.stringify(settings))
  })
  const env = {
    OPENCODE_CONFIG_CONTENT: JSON.stringify(testProviderConfig(llm.url)),
    OPENCODE_DISABLE_PROJECT_CONFIG: "false",
    OPENCODE_DB: path.join(home, "trust.db"),
    OPENCODE_PURE: "0",
    JOLLICODE_PURE: "0",
  }
  const cli = (...args: string[]) =>
    opencode.spawn(args, { env }).pipe(Effect.tap((result) => Effect.sync(() => opencode.expectExit(result, 0))))
  if (trusted) yield* cli("trust", "--yes", root)
  const server = yield* opencode.serve({ env })
  const client = createOpencodeClient({ baseUrl: server.url, directory: root, throwOnError: true })
  const call = <A>(run: () => Promise<{ data?: A }>) =>
    Effect.promise(run).pipe(Effect.map((result) => result.data as A))
  const subscribe = (route: string, headers: Record<string, string> = {}) =>
    Effect.acquireRelease(
      Effect.promise(async () => {
        const abort = new AbortController()
        const response = await fetch(`${server.url}${route}?directory=${encodeURIComponent(root)}`, {
          headers,
          signal: abort.signal,
        })
        // The first event says that the subscription is active.
        await response.body?.getReader().read()
        return abort
      }),
      (abort) => Effect.sync(() => abort.abort()),
    )
  const session = call(() => client.session.create({ title: "test" })).pipe(Effect.map((info) => info.id))
  const say = (sessionID: string, text: string) =>
    call(() => client.session.promptAsync({ sessionID, model, parts: [{ type: "text", text }] }))
  const busy = (sessionID: string) =>
    call(() => client.session.status({})).pipe(Effect.map((status) => status[sessionID]?.type === "busy"))
  const until = <A>(probe: Effect.Effect<A | undefined | false>, message: string) =>
    pollWithTimeout(probe.pipe(Effect.map((value) => (value === false ? undefined : value))), message, "15 seconds")
  const exists = (name: string) => Effect.promise(() => Bun.file(path.join(root, name)).exists())
  const username = call(() => client.config.get({})).pipe(Effect.map((config) => config.username))
  return { root, env, url: server.url, subscribe, cli, client, call, session, say, busy, until, exists, username }
})

function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe("trust that ends while a server runs", () => {
  cliIt.live(
    "stops every reply and command by itself after another process removed it, and opens the project again",
    (fixture) =>
      Effect.gen(function* () {
        const { llm } = fixture
        const { root, cli, client, call, session, say, busy, until, exists, username } = yield* setup(fixture)
        expect(yield* username).toBe("from the project")
        const id = yield* session
        yield* llm.tool("bash", { command: "echo x > started; sleep 8; echo x > finished", description: "long" })
        yield* say(id, "run it")
        yield* until(exists("started"), "the command did not start")

        yield* cli("trust", "--revoke", root)
        // Nothing is sent to the server that would make it look.
        yield* Effect.sleep("9 seconds")
        expect(yield* exists("finished")).toBe(false)
        yield* until(busy(id).pipe(Effect.map((value) => !value)), "the reply did not stop")
        yield* until(username.pipe(Effect.map((value) => value !== "from the project")), "the project stayed trusted")
        const messages = yield* call(() => client.session.messages({ sessionID: id }))
        expect(JSON.stringify(messages)).toContain("aborted")
      }),
    60_000,
  )

  cliIt.live(
    "runs no further command of a reply after another process removed the trust",
    (fixture) =>
      Effect.gen(function* () {
        const { llm } = fixture
        const { root, cli, session, say, busy, until, exists } = yield* setup(fixture)
        const id = yield* session
        yield* llm.tool("bash", { command: "echo x > one; while [ ! -f go ]; do sleep 0.1; done", description: "one" })
        yield* llm.tool("bash", { command: "echo x > two", description: "two" })
        yield* llm.text("done")
        yield* say(id, "run it")
        yield* until(exists("one"), "the first command did not start")
        yield* cli("trust", "--revoke", root)
        yield* Effect.promise(() => Bun.write(path.join(root, "go"), "x"))
        yield* until(busy(id).pipe(Effect.map((value) => !value)), "the reply did not stop")
        expect(yield* exists("two")).toBe(false)
      }),
    60_000,
  )

  cliIt.live(
    "finishes a reply without what the project allowed when its files change, then opens it again",
    (fixture) =>
      Effect.gen(function* () {
        const { llm } = fixture
        const { root, subscribe, cli, client, call, session, say, busy, until, exists, username } =
          yield* setup(fixture)
        yield* subscribe("/global/event", { "x-jolli-approver": "1" })
        const id = yield* session
        const other = yield* session
        yield* llm.tool("bash", { command: "echo x > one; while [ ! -f go ]; do sleep 0.1; done", description: "one" })
        yield* say(id, "run it")
        yield* until(exists("one"), "the first command did not start")

        yield* Effect.promise(() =>
          Bun.write(path.join(root, "jollicode.json"), JSON.stringify({ ...settings, username: "changed" })),
        )
        yield* llm.textMatch((hit) => JSON.stringify(hit.body).includes("notice this"), "noticed")
        yield* llm.tool("bash", { command: "echo x > two", description: "two" })
        const open = Promise.withResolvers<void>()
        yield* llm.hold("done", open.promise)
        // Any message finds the change.
        yield* say(other, "notice this")
        yield* until(
          call(() => client.session.messages({ sessionID: other })).pipe(
            Effect.map((messages) => JSON.stringify(messages).includes("noticed")),
          ),
          "the other session got no reply",
        )
        expect(yield* busy(id)).toBe(true)
        yield* Effect.promise(() => Bun.write(path.join(root, "go"), "x"))

        const request = yield* until(
          call(() => client.permission.list({})).pipe(Effect.map((list) => list.find((item) => item.sessionID === id))),
          "the second command was not asked about",
        )
        expect(yield* exists("two")).toBe(false)
        yield* call(() => client.permission.reply({ requestID: request.id, reply: "once" }))
        yield* until(exists("two"), "the approved command did not run")
        // Trusted meanwhile in another terminal. The open instance does not take it up before the reply ends.
        yield* cli("trust", "--yes", root)
        expect(yield* username).not.toBe("changed")
        open.resolve()
        yield* until(busy(id).pipe(Effect.map((value) => !value)), "the reply did not end")
        yield* until(username.pipe(Effect.map((value) => value === "changed")), "the project was not opened again")
      }),
    60_000,
  )

  cliIt.live(
    "keeps the user's terminals running while the project is opened again",
    (fixture) =>
      Effect.gen(function* () {
        if (process.platform === "win32") return
        const { root, url, client, call, session, say, until, username } = yield* setup(fixture)
        const input = { command: "/bin/sh", args: ["-c", "sleep 300"] }
        const api = (method: string, body?: unknown) =>
          Effect.promise(async () => {
            const response = await fetch(`${url}/api/pty?location[directory]=${encodeURIComponent(root)}`, {
              method,
              headers: { "content-type": "application/json", "x-jollicode-directory": root },
              body: body ? JSON.stringify(body) : undefined,
            })
            expect(response.status).toBe(200)
            return (await response.json()).data
          })
        const legacy = yield* call(() => client.pty.create(input))
        const current = yield* api("POST", input)
        const pids = [legacy.pid, current.pid]
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            for (const pid of pids.filter(alive)) process.kill(pid, "SIGKILL")
          }),
        )
        expect(pids.map(alive)).toEqual([true, true])

        yield* Effect.promise(() => Bun.write(path.join(root, ".jollicode/command/a.md"), "hello"))
        yield* fixture.llm.text("hello")
        yield* say(yield* session, "hi")
        yield* until(username.pipe(Effect.map((value) => value !== "from the project")), "the project stayed trusted")
        yield* Effect.sleep("1 second")
        expect((yield* call(() => client.pty.list({}))).map((item) => item.id)).toEqual([legacy.id])
        expect((yield* api("GET")).map((item: { id: string }) => item.id)).toEqual([current.id])
        expect(pids.map(alive)).toEqual([true, true])

        // Only the user ends them, as before.
        yield* call(() => client.instance.dispose({}))
        yield* until(
          Effect.sync(() => !alive(legacy.pid)),
          "closing the project did not end its terminal",
        )
      }),
    60_000,
  )
})

describe("shell commands of an untrusted project", () => {
  cliIt.live(
    "are refused at once unless a client says that it answers requests",
    (fixture) =>
      Effect.gen(function* () {
        const { llm } = fixture
        const { subscribe, client, call, session, say, busy, until, exists } = yield* setup(fixture, false)
        const requests = call(() => client.permission.list({}))

        // The first one only listens, and the other one does not get these requests.
        yield* subscribe("/global/event")
        yield* subscribe("/api/event", { "x-jolli-approver": "1" })
        const refused = yield* session
        yield* llm.tool("bash", { command: "echo x > refused", description: "refused" })
        yield* llm.text("I could not run it.")
        yield* say(refused, "run it")
        yield* until(
          call(() => client.session.messages({ sessionID: refused })).pipe(
            Effect.map((messages) => JSON.stringify(messages).includes("I could not run it.")),
          ),
          "the reply did not go on",
        )
        yield* until(busy(refused).pipe(Effect.map((value) => !value)), "the reply did not end")
        expect(yield* exists("refused")).toBe(false)
        expect(JSON.stringify(yield* llm.inputs)).toContain("jollicode trust")

        for (const [index, route] of ["/event", "/global/event"].entries()) {
          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* subscribe(route, { "x-jolli-approver": "1" })
              const id = yield* session
              yield* llm.tool("bash", { command: `echo x > run${index}`, description: "run" })
              yield* llm.text("done")
              yield* say(id, "run it")
              const request = yield* until(
                requests.pipe(Effect.map((list) => list.find((item) => item.sessionID === id))),
                `nothing was asked with ${route}`,
              )
              yield* call(() => client.permission.reply({ requestID: request.id, reply: "once" }))
              yield* until(exists(`run${index}`), "the approved command did not run")
              yield* until(busy(id).pipe(Effect.map((value) => !value)), "the reply did not end")
            }),
          )
        }

        // Someone was there a moment ago, so this one waits, until the user stops the reply.
        const stopped = yield* session
        yield* llm.tool("bash", { command: "echo x > stopped", description: "stopped" })
        yield* say(stopped, "run it")
        yield* until(requests.pipe(Effect.map((list) => list.length === 1)), "nothing was asked")
        yield* call(() => client.session.abort({ sessionID: stopped }))
        yield* until(requests.pipe(Effect.map((list) => list.length === 0)), "the request outlived its reply")
        expect(yield* exists("stopped")).toBe(false)
      }),
    90_000,
  )

  cliIt.live(
    "are asked about only if the client shows that session, or if it is a subagent of one it shows",
    (fixture) =>
      Effect.gen(function* () {
        const { llm } = fixture
        const { subscribe, client, call, session, say, busy, until } = yield* setup(fixture, false)
        const create = (parentID: string) =>
          call(() => client.session.create({ title: "test", parentID })).pipe(Effect.map((info) => info.id))
        const shown = yield* session
        const subagent = yield* create(shown)
        yield* subscribe("/global/event", { "x-jolli-approver": shown })

        for (const id of [yield* session, yield* create(subagent)]) {
          yield* llm.tool("bash", { command: "echo x", description: "run" })
          yield* llm.text("I could not run it.")
          yield* say(id, "run it")
          yield* until(
            call(() => client.session.messages({ sessionID: id })).pipe(
              Effect.map((messages) => JSON.stringify(messages).includes("I could not run it.")),
            ),
            "the reply waited for a client that does not show its session",
          )
        }
        for (const id of [shown, subagent]) {
          yield* llm.tool("bash", { command: "echo x", description: "run" })
          yield* llm.text("done")
          yield* say(id, "run it")
          const request = yield* until(
            call(() => client.permission.list({})).pipe(
              Effect.map((list) => list.find((item) => item.sessionID === id)),
            ),
            "nothing was asked",
          )
          yield* call(() => client.permission.reply({ requestID: request.id, reply: "once" }))
          yield* until(busy(id).pipe(Effect.map((value) => !value)), "the reply did not end")
        }
      }),
    60_000,
  )

  cliIt.live(
    "are asked about in a session of the native API only if the client listens to native events",
    (fixture) =>
      Effect.gen(function* () {
        const { home, llm } = fixture
        // These sessions do not read the settings that the environment brings along. Naming `env` asks for a credential.
        const { env: _, ...provider } = testProviderConfig(llm.url).provider.test
        yield* Effect.promise(() =>
          Bun.write(
            path.join(home, ".config/jollicode/jollicode.json"),
            JSON.stringify({ provider: { test: provider } }),
          ),
        )
        const { root, url, subscribe, until, exists } = yield* setup(fixture, false)
        const api = (route: string, body?: unknown) =>
          Effect.promise(async () => {
            const response = await fetch(`${url}/api${route}`, {
              method: body ? "POST" : "GET",
              headers: { "content-type": "application/json" },
              body: body ? JSON.stringify(body) : undefined,
            })
            expect(response.ok).toBe(true)
            return response.status === 204 ? undefined : (await response.json()).data
          })
        yield* until(
          api(`/model?location[directory]=${encodeURIComponent(root)}`).pipe(
            Effect.map((models) => JSON.stringify(models).includes(model.modelID)),
          ),
          "the model did not load",
        )
        const { id } = yield* api("/session", {
          location: { directory: root },
          model: { providerID: model.providerID, id: model.modelID },
        })
        const run = Effect.fnUntraced(function* (name: string) {
          yield* llm.tool("bash", { command: `echo x > ${name}`, description: name })
          yield* llm.text(`answered ${name}`)
          yield* api(`/session/${id}/prompt`, { prompt: { text: "run it" } })
        })
        const answered = (name: string) =>
          until(
            api(`/session/${id}/context`).pipe(
              Effect.map((messages) => JSON.stringify(messages).includes(`answered ${name}`)),
            ),
            `${name}: the reply did not go on`,
          )

        // Their clients show `permission.asked` only.
        yield* subscribe("/global/event", { "x-jolli-approver": "1" })
        yield* subscribe("/event", { "x-jolli-approver": "1" })
        yield* run("refused")
        yield* answered("refused")
        expect(yield* exists("refused")).toBe(false)
        expect(JSON.stringify(yield* llm.inputs)).toContain("jollicode trust")

        yield* subscribe("/api/event", { "x-jolli-approver": "1" })
        yield* run("approved")
        const request = yield* until(
          api(`/session/${id}/permission`).pipe(Effect.map((list) => list[0])),
          "nothing was asked",
        )
        expect(yield* exists("approved")).toBe(false)
        yield* api(`/session/${id}/permission/${request.id}/reply`, { reply: "once" })
        yield* answered("approved")
        expect(yield* exists("approved")).toBe(true)
      }),
    60_000,
  )
})
