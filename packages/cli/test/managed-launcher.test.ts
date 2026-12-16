import { NodeFileSystem } from "@effect/platform-node"
import { OpenCode } from "@opencode/client/promise"
import { createClientConnection } from "@opencode/client/solid"
import { Jolli } from "@opencode/schema/jolli"
import { Global } from "@opencode/util/global"
import { WindowsInteraction } from "@opencode/util/windows-interaction"
import { expect, spyOn, test } from "bun:test"
import { Effect, FileSystem, Option, Scope } from "effect"
import { TestClock } from "effect/testing"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createRoot } from "solid-js"
import { advance } from "../../core/test/lib/clock"
import { runInteractiveDeferredMode } from "../../tui/src/mini/runtime"
import { createSessionTransport } from "../../tui/src/mini/stream-v2.transport"
import { createFooterApiFixture } from "../../tui/test/mini/fixture/footer-api"
import { createMiniHost } from "../src/mini-host"
import pair from "../src/commands/handlers/pair"
import start from "../src/commands/handlers/service/start"
import { createMiniConnection, resolveMiniTarget } from "../src/mini"
import { resolveSessionTarget } from "../src/session-target"
import { ServerConnection } from "../src/services/server-connection"
import { ServiceConfig } from "../src/services/service-config"
import { OPENCODE_VERSION } from "../src/version"

// JOLLI (decision Q3): a managed launcher reads the service's frozen policy before anything else, and again after a
// reconnect. In-process fixture servers stand in for the service; managed-service.test.ts covers real processes.

type Policy = { managed: boolean; policyVersion: number } | "missing"

async function fixture(initial: Policy) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "managed-"))
  const state: { policy: Policy; paths: string[]; onPolicy?: () => Promise<void>; disconnect?: () => void } = {
    policy: initial,
    paths: [],
  }
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const pathname = new URL(request.url).pathname
      state.paths.push(pathname)
      if (pathname === "/api/experimental/jolli/policy") {
        await state.onPolicy?.()
        return state.policy === "missing" ? new Response("Not Found", { status: 404 }) : Response.json(state.policy)
      }
      if (pathname === "/api/location") return Response.json({ directory: root })
      if (pathname === "/api/event")
        return new Response(
          new ReadableStream({
            start(controller) {
              state.disconnect = () => controller.close()
              controller.enqueue(
                new TextEncoder().encode('data: {"type":"server.connected","id":"evt_ready","data":{}}\n\n'),
              )
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        )
      if (pathname === "/api/session" && request.method === "GET") {
        const isRoot = new URL(request.url).searchParams.get("parentID") === "ses_root"
        return Response.json({ data: isRoot ? [{ id: "ses_child", title: "Child", time: { updated: 1 } }] : [] })
      }
      if (pathname === "/api/session/active") return Response.json({ data: {} })
      if (request.method === "GET" && (pathname.startsWith("/api/session/") || pathname === "/api/form"))
        return Response.json({ data: [] })
      if (pathname === "/api/session") return Response.json({ data: { id: "ses_new" } })
      if (pathname.endsWith("/environment")) return new Response(null, { status: 204 })
      if (pathname === "/api/pair") return Response.json({ code: "fixture", expires_in: 60 })
      return Response.json({ version: OPENCODE_VERSION, pid: process.pid, urls: [] })
    },
  })
  const registration = path.join(root, "state", ServiceConfig.filename())
  await fs.mkdir(path.dirname(registration), { recursive: true })
  const socket = path.join(root, "private.sock")
  const register = (id: string) =>
    fs.writeFile(
      registration,
      JSON.stringify({
        id,
        version: OPENCODE_VERSION,
        url: server.url.toString(),
        pid: process.pid,
        password: "fixture",
        interactionSocket: socket,
      }),
    )
  await register("initial")
  const layer = Global.layerWith({ config: path.join(root, "config"), state: path.join(root, "state") })
  return {
    state,
    register,
    socket,
    registration,
    url: server.url.toString(),
    run: <A, E>(effect: Effect.Effect<A, E, Global.Service | FileSystem.FileSystem | Scope.Scope>, managed = true) =>
      withManaged(managed, () =>
        Effect.runPromise(effect.pipe(Effect.provide(layer), Effect.provide(NodeFileSystem.layer), Effect.scoped)),
      ),
    async [Symbol.asyncDispose]() {
      await server.stop(true)
      await fs.rm(root, { recursive: true, force: true })
    },
  }
}

async function withManaged<A>(managed: boolean, run: () => Promise<A>) {
  const previous = process.env.JOLLICODE_MANAGED_CLI
  if (managed) process.env.JOLLICODE_MANAGED_CLI = "1"
  else delete process.env.JOLLICODE_MANAGED_CLI
  try {
    return await run()
  } finally {
    if (previous === undefined) delete process.env.JOLLICODE_MANAGED_CLI
    else process.env.JOLLICODE_MANAGED_CLI = previous
  }
}

const current = { managed: true, policyVersion: Jolli.MANAGED_POLICY_VERSION }

const refusals = [
  {
    name: "an unmanaged service",
    policy: { managed: false, policyVersion: 1 },
    message: "was not started as a managed service",
  },
  {
    name: "an old service without the policy endpoint",
    policy: "missing",
    message: "too old to report a managed policy",
  },
  {
    name: "an incompatible policy version",
    policy: { managed: true, policyVersion: 999 },
    message: "policy version 999",
  },
] as const

test.each(refusals)("a managed launcher refuses $name before using it", async (scenario) => {
  await using service = await fixture(scenario.policy)
  for (const args of [
    {},
    { autostart: false },
    { mismatch: "replace" as const },
    { mismatch: "error" as const },
    { server: service.url },
  ]) {
    const failure = await service.run(ServerConnection.resolve(args)).catch((error: unknown) => error)
    expect(String(failure)).toContain(scenario.message)
    expect(String(failure)).toContain("service stop")
  }
  // Nothing but discovery and the policy read reached the service: no Location, extension or course request.
  expect(new Set(service.state.paths)).toEqual(new Set(["/api/info", "/api/experimental/jolli/policy"]))
})

test("a managed launcher uses a managed service and checks it again after reconnecting", async () => {
  await using service = await fixture(current)
  const resolved = await service.run(ServerConnection.resolve())
  expect(resolved.endpoint.url).toBe(service.url)
  if (!resolved.service) throw new Error("Expected background service capabilities")
  expect(await service.run(resolved.service.reconnect())).toEqual(resolved.endpoint)
  // The service was replaced by one that is not managed.
  service.state.policy = { managed: false, policyVersion: Jolli.MANAGED_POLICY_VERSION }
  expect(String(await service.run(resolved.service.reconnect()).catch((error: unknown) => error))).toContain(
    "was not started as a managed service",
  )
})

test("an ordinary client neither reads the policy nor depends on it", async () => {
  await using service = await fixture("missing")
  const resolved = await service.run(ServerConnection.resolve({ interactive: true }), false)
  if (!resolved.interactivePrompt) throw new Error("Expected interactive transport")
  await resolved.interactivePrompt({ sessionID: "ses_ordinary", text: "fixture" })
  expect(service.state.paths.at(-1)).toBe("/api/session/ses_ordinary/prompt")
  expect(resolved.endpoint.url).toBe(service.url)
  expect(service.state.paths).not.toContain("/api/experimental/jolli/policy")
})

test.each(["service start", "pair"])("managed %s refuses to reuse a same-version ordinary service", async (command) => {
  await using service = await fixture({ ...current, managed: false })
  const before = await Bun.file(service.registration).text()
  const action = command === "pair" ? pair({ remote: false, yes: false, url: Option.none() }) : start({})
  await expect(service.run(action)).rejects.toThrow("was not started as a managed service")
  expect(service.state.paths).toEqual(["/api/info", "/api/experimental/jolli/policy"])
  expect(await Bun.file(service.registration).text()).toBe(before)
})

test.each([{ autostart: true }, { autostart: false }])(
  "managed interactive requests verify a new owner at the same origin (autostart $autostart)",
  async ({ autostart }) => {
    await using service = await fixture(current)
    const resolved = await service.run(ServerConnection.resolve({ interactive: true, autostart }))
    const prompt = resolved.interactivePrompt
    if (!prompt) throw new Error("Expected interactive transport")
    const input = { sessionID: "ses_fixture", text: "fixture" }
    // On POSIX exercise the real private socket. The absent socket also exercises the HTTP fallback.
    using channel =
      process.platform === "win32" || !autostart
        ? undefined
        : Bun.serve({
            unix: service.socket,
            fetch(request) {
              service.state.paths.push("private" + new URL(request.url).pathname)
              return Response.json({})
            },
          })
    await service.register("ordinary")
    service.state.policy = { ...current, managed: false }
    service.state.paths.length = 0
    await expect(prompt(input)).rejects.toThrow("was not started as a managed service")
    expect(service.state.paths).toEqual(["/api/info", "/api/experimental/jolli/policy"])

    await service.register("verified")
    service.state.policy = current
    await prompt(input)
    expect(service.state.paths.at(-1)).toBe(
      channel ? "private/api/session/ses_fixture/prompt" : "/api/session/ses_fixture/prompt",
    )
  },
)

test("managed interactive requests reject a registration change during the policy check", async () => {
  await using service = await fixture(current)
  const resolved = await service.run(ServerConnection.resolve({ interactive: true }))
  if (!resolved.interactivePrompt) throw new Error("Expected interactive transport")
  service.state.onPolicy = () => service.register("successor")
  service.state.paths.length = 0
  await expect(resolved.interactivePrompt({ sessionID: "ses_fixture", text: "fixture" })).rejects.toThrow(
    "registration changed",
  )
  expect(service.state.paths).toEqual(["/api/info", "/api/experimental/jolli/policy"])
})

test("managed one-off reuse rejects a registration change during the initial policy check", async () => {
  await using service = await fixture(current)
  service.state.onPolicy = () => service.register("successor")
  await expect(service.run(ServerConnection.resolve({ autostart: false }))).rejects.toThrow("registration changed")
  expect(service.state.paths).toEqual(["/api/info", "/api/experimental/jolli/policy"])
})

test("managed reuse rejects a registration change before completing the PTY handoff", async () => {
  await using service = await fixture(current)
  const ticket = service.registration + ".pty-handoff"
  const record = JSON.stringify({
    source: { id: "successor", pid: process.pid, url: service.url },
    handoff: null,
    expiresAt: Date.now() + 60_000,
  })
  service.state.onPolicy = async () => {
    await service.register("successor")
    await Bun.write(ticket, record)
  }
  await expect(service.run(start({}))).rejects.toThrow("registration changed")
  expect(await Bun.file(ticket).text()).toBe(record)
})

test.each([{ explicit: false }, { explicit: true }])(
  "managed event streams retry resolution after a policy refusal without contacting the old API (explicit $explicit)",
  async ({ explicit }) => {
    await using service = await fixture(current)
    const resolved: ServerConnection.Resolved = await service.run(
      ServerConnection.resolve(explicit ? { server: service.url } : {}),
    )
    if (explicit) expect(resolved.service).toBeUndefined()
    service.state.policy = { ...current, managed: false }
    service.state.paths.length = 0
    await service.run(
      Effect.gen(function* () {
        const run = Effect.runPromiseWith(yield* Effect.context<FileSystem.FileSystem>())
        const stream = ServerConnection.stream(resolved, run)
        if (!stream) throw new Error("Expected a verified stream")
        expect(stream.restart !== undefined).toBe(!explicit)
        expect(resolved.forwardSessionEnvironment).toBe(!explicit)
        const attempts: string[] = []
        const api = (name: string) =>
          OpenCode.make({
            baseUrl: service.url,
            fetch: Object.assign(
              async () => {
                attempts.push(name)
                return new Response("", { headers: { "content-type": "text/event-stream" } })
              },
              { preconnect: fetch.preconnect },
            ),
          })
        const cleanup = createRoot((dispose) => {
          createClientConnection(api("original"), {
            onEvent: () => {},
            reconnect: async (signal) => {
              await stream.reconnect(signal)
              return api("verified")
            },
          })
          return dispose
        })
        yield* Effect.addFinalizer(() => Effect.sync(cleanup))
        const checks = () => service.state.paths.filter((path) => path.endsWith("/policy")).length
        yield* advance(() => attempts.length > 1 || checks() >= 2)
        expect(attempts).toEqual(["original"])
        expect(checks()).toBeGreaterThanOrEqual(2)
        service.state.policy = current
        yield* advance(() => attempts.length > 1)
        expect(attempts[1]).toBe("verified")
        if (explicit) expect(service.state.paths).not.toContain("/api/info")
      }).pipe(Effect.provide(TestClock.layer())),
    )
  },
)

test("old SDK requests and Mini session creation stay blocked until re-verification", async () => {
  await using service = await fixture(current)
  const resolved = await service.run(ServerConnection.resolve())
  const owner = resolved.service
  if (!owner) throw new Error("Expected background service capabilities")
  const api = OpenCode.make({ baseUrl: service.url, fetch: owner.fetch })
  const mini = createMiniConnection({ endpoint: resolved.endpoint, fetch: owner.fetch })
  await api.server.info()
  service.state.policy = { ...current, managed: false }
  await expect(service.run(owner.reconnect())).rejects.toThrow("was not started as a managed service")
  service.state.paths.length = 0
  await expect(api.server.info()).rejects.toThrow("Waiting for a verified managed service")
  const create = () =>
    resolveSessionTarget({
      client: mini.sdk,
      location: { directory: process.cwd() },
      prepare: async () => ({ model: undefined, agent: undefined }),
    })
  await expect(create()).rejects.toThrow("Waiting for a verified managed service")
  expect(service.state.paths).toEqual([])

  service.state.policy = current
  await service.run(owner.reconnect())
  expect((await create()).session.id).toBe("ses_new")
  expect(service.state.paths).toEqual(["/api/info", "/api/experimental/jolli/policy", "/api/location", "/api/session"])
})

test("a request made while the stream reconnects waits for the verified owner", async () => {
  await using service = await fixture(current)
  const resolved = await service.run(ServerConnection.resolve())
  const owner = resolved.service
  if (!owner) throw new Error("Expected background service capabilities")
  const api = OpenCode.make({ baseUrl: service.url, fetch: owner.fetch })
  const reached = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  service.state.onPolicy = async () => {
    reached.resolve()
    await released.promise
  }
  // A stalled event stream reconnects to a healthy service; a prompt sent meanwhile must not fail.
  const reconnecting = service.run(owner.reconnect())
  await reached.promise
  service.state.onPolicy = undefined
  const waiting = api.server.info()
  released.resolve()
  await reconnecting
  expect((await waiting).version).toBe(OPENCODE_VERSION)
})

test("a detached request survives a reconnection that verifies the same owner meanwhile", async () => {
  await using service = await fixture(current)
  const resolved = await service.run(ServerConnection.resolve())
  const owner = resolved.service
  if (!owner?.onStreamChange) throw new Error("Expected background service capabilities")
  const api = OpenCode.make({ baseUrl: service.url, fetch: owner.fetch })
  owner.onStreamChange(false)
  const reached = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  service.state.onPolicy = async () => {
    reached.resolve()
    await released.promise
  }
  const detached = api.server.info()
  await reached.promise
  service.state.onPolicy = undefined
  // The reconnection installs a new endpoint object with the same address and credentials.
  await service.run(owner.reconnect())
  released.resolve()
  expect((await detached).version).toBe(OPENCODE_VERSION)
})

test("aborting the terminal stream adapter stops pending policy retries", async () => {
  await using service = await fixture(current)
  const resolved = await service.run(ServerConnection.resolve())
  service.state.policy = "missing"
  service.state.paths.length = 0
  await service.run(
    Effect.gen(function* () {
      const run = Effect.runPromiseWith(yield* Effect.context<FileSystem.FileSystem>())
      const stream = ServerConnection.stream(resolved, run)
      if (!stream) throw new Error("Expected a verified stream")
      const controller = new AbortController()
      const results: string[] = []
      void stream.reconnect(controller.signal).then(
        () => results.push("connected"),
        () => results.push("cancelled"),
      )
      yield* advance(
        () => results.length > 0 || service.state.paths.filter((path) => path.endsWith("/policy")).length >= 2,
      )
      expect(results).toEqual([])
      controller.abort()
      // An adapter that dropped the signal would retry and succeed instead of cancelling.
      service.state.policy = current
      yield* advance(() => results.length > 0)
      expect(results).toEqual(["cancelled"])
      service.state.paths.length = 0
      yield* TestClock.adjust("5 seconds")
      expect(service.state.paths).toEqual([])
    }).pipe(Effect.provide(TestClock.layer())),
  )
})

test("moving to another origin revokes the old SDK even after successful verification", async () => {
  await using initial = await fixture(current)
  await using next = await fixture(current)
  const resolved = await initial.run(ServerConnection.resolve())
  const owner = resolved.service
  if (!owner) throw new Error("Expected background service capabilities")
  const old = OpenCode.make({ baseUrl: initial.url, fetch: owner.fetch })
  await next.register("replacement")
  await fs.copyFile(next.registration, initial.registration)
  const endpoint = await initial.run(owner.reconnect())
  expect(endpoint.url).toBe(next.url)
  await OpenCode.make({ baseUrl: endpoint.url, fetch: owner.fetch }).server.info()
  expect(next.state.paths).toEqual(["/api/info", "/api/experimental/jolli/policy", "/api/info"])
  initial.state.paths.length = 0
  await expect(old.server.info()).rejects.toThrow("Waiting for a verified managed service")
  expect(initial.state.paths).toEqual([])
})

test("policy refusal preserves a PTY ticket already present before discovery", async () => {
  await using service = await fixture({ ...current, managed: false })
  const ticket = service.registration + ".pty-handoff"
  const record = JSON.stringify({
    source: { id: "prior", pid: process.pid, url: service.url },
    handoff: null,
    expiresAt: Date.now() + 60_000,
  })
  await Bun.write(ticket, record)
  await expect(service.run(start({}))).rejects.toThrow("was not started as a managed service")
  expect(await Bun.file(ticket).exists()).toBe(true)
  expect(await Bun.file(ticket).text()).toBe(record)
})

test("managed reuse refuses a password change with the same registration ID", async () => {
  await using service = await fixture(current)
  const info = await Bun.file(service.registration).json()
  service.state.onPolicy = async () => {
    await Bun.write(service.registration, JSON.stringify({ ...info, password: "rotated" }))
  }
  await expect(service.run(start({}))).rejects.toThrow("registration changed")
  expect(service.state.paths).toEqual(["/api/info", "/api/experimental/jolli/policy"])
})

test.each([{ managed: false }, { managed: true }])(
  "private HTTP fallback refuses a successor even at the same address (managed $managed)",
  async ({ managed }) => {
    await using service = await fixture(current)
    const info = await Bun.file(service.registration).json()
    await Bun.write(
      service.registration,
      JSON.stringify({
        ...info,
        interactionSocket: undefined,
        interactionWindows: { port: 1, sealedKey: "fixture" },
      }),
    )
    const resolved = await service.run(ServerConnection.resolve({ interactive: true }))
    if (!resolved.interactivePrompt) throw new Error("Expected interactive transport")
    // Hold the real transport at its asynchronous Windows key lookup until the replacement is published.
    using open = spyOn(WindowsInteraction, "open").mockImplementation(async () => {
      await service.register("replacement")
      service.state.policy = { ...current, managed }
      throw new Error("Private channel unavailable")
    })
    service.state.paths.length = 0
    await expect(resolved.interactivePrompt({ sessionID: "ses_fixture", text: "fixture" })).rejects.toThrow(
      managed ? "registration changed" : "was not started as a managed service",
    )
    expect(open).toHaveBeenCalledTimes(1)
    expect(service.state.paths).toEqual([
      "/api/info",
      "/api/experimental/jolli/policy",
      "/api/experimental/jolli/policy",
    ])
  },
)

test.each(refusals)("Mini refuses $name without retrying before its first event subscription", async (scenario) => {
  await using service = await fixture(current)
  const resolved = await service.run(ServerConnection.resolve())
  if (!resolved.service) throw new Error("Expected a local service")
  await service.register("replacement")
  service.state.policy = scenario.policy
  service.state.paths.length = 0
  const connection = createMiniConnection({
    endpoint: resolved.endpoint,
    fetch: resolved.service.fetch,
    onStreamChange: resolved.service.onStreamChange,
  })
  let reconnects = 0
  const failure = await resolveMiniTarget({
    sdk: connection.sdk,
    signal: AbortSignal.timeout(10_000),
    reconnect: async () => {
      reconnects++
      return connection.sdk
    },
    resolve: (client) => client.location.get(),
  }).catch((error: unknown) => error)
  expect(String(failure)).toContain(scenario.message)
  expect(String(failure)).toContain("service stop")
  expect(reconnects).toBe(0)
  expect(service.state.paths).toEqual(["/api/info", "/api/experimental/jolli/policy"])
})

test.each([{ explicit: false }, { explicit: true }])(
  "Mini rechecks the owner on SSE reconnect and between consecutive /new commands (explicit $explicit)",
  async ({ explicit }) => {
    await using service = await fixture(current)
    const resolved = await service.run(ServerConnection.resolve(explicit ? { server: service.url } : {}))
    const stream = ServerConnection.stream(
      resolved,
      Effect.runPromiseWith(await service.run(Effect.context<FileSystem.FileSystem>())),
    )
    if (!stream) throw new Error("Expected a verified stream")
    using reconnect = spyOn(stream, "reconnect")
    const connection = createMiniConnection({
      endpoint: resolved.endpoint,
      ...stream,
      environment: resolved.forwardSessionEnvironment ? { TEST_ONLY: "fixture" } : undefined,
    })
    using createSession = spyOn(connection, "createSession")
    const ui = createFooterApiFixture()
    const directory = path.dirname(service.registration)
    const first = Promise.withResolvers<void>()
    const second = Promise.withResolvers<void>()
    const recovered = Promise.withResolvers<void>()
    const completions = [first, second, recovered]
    const append = ui.api.append
    ui.api.append = (commit) => {
      append(commit)
      if (commit.kind === "error" || commit.text?.startsWith("new session ")) {
        completions.shift()?.resolve()
      }
    }
    // Finish the initial catalog and model reads before counting hydration requests.
    const catalog = Promise.withResolvers<void>()
    const event = ui.api.event
    ui.api.event = (next) => {
      event(next)
      if (next.type === "catalog") catalog.resolve()
    }
    const hydrated = Promise.withResolvers<void>()
    const rehydrated = Promise.withResolvers<void>()
    const signal = AbortSignal.timeout(10_000)
    let refreshes = 0
    let closed = 0
    const model = { providerID: "test", modelID: "fixture" }
    const task = runInteractiveDeferredMode(
      {
        ...connection,
        host: createMiniHost({
          terminal: { stdin: process.stdin, cleanup() {} },
          directory,
          paths: { home: directory, state: directory, log: directory },
        }),
        directory,
        target: async () => ({
          sessionID: "ses_root",
          location: { directory, project: { id: "proj_fixture", directory, canonical: directory } },
          model,
          variant: undefined,
        }),
        agent: "build",
        model,
        variant: undefined,
        files: [],
      },
      {
        createRuntimeLifecycle: async () => ({
          footer: ui.api,
          onResize: () => () => {},
          refreshTheme() {},
          setTitle() {},
          resetForReplay: async () => {},
          close: async () => {},
        }),
        streamTransport: Promise.resolve({
          createSessionTransport: async (input) => {
            await Promise.all([ui.promptReady, catalog.promise])
            service.state.paths.length = 0
            const handle = await createSessionTransport({
              ...input,
              onCatalogRefresh: () => {
                if (++refreshes === 2) rehydrated.resolve()
              },
              signal,
            }).catch((error) => {
              hydrated.reject(error)
              throw error
            })
            hydrated.resolve()
            return {
              ...handle,
              close: async () => {
                closed++
                await handle.close()
              },
            }
          },
          formatUnknownError: String,
        }),
      },
    )
    try {
      await hydrated.promise
      const checks = explicit ? ["/api/experimental/jolli/policy"] : ["/api/info", "/api/experimental/jolli/policy"]
      expect(service.state.paths.slice(0, checks.length + 1)).toEqual([...checks, "/api/event"])
      expect(service.state.paths).toContain("/api/session/ses_child/permission")
      expect(service.state.paths.filter((path) => checks.includes(path))).toEqual(checks)
      // Drop the live SSE response. The runtime must resolve the owner again and
      // the detached SDK must check the next subscription before trusting its first frame.
      service.state.paths.length = 0
      if (!service.state.disconnect) throw new Error("Expected an open event stream")
      signal.throwIfAborted()
      signal.addEventListener("abort", () => rehydrated.reject(signal.reason), { once: true })
      service.state.disconnect()
      await rehydrated.promise
      expect(reconnect).toHaveBeenCalledTimes(1)
      expect(service.state.paths.slice(0, checks.length * 2 + 1)).toEqual([...checks, ...checks, "/api/event"])
      expect(service.state.paths.filter((path) => checks.includes(path))).toEqual([...checks, ...checks])
      service.state.paths.length = 0
      expect(ui.submit("/new")).toBe(true)
      await first.promise
      expect(createSession).toHaveBeenCalledTimes(1)
      expect(createSession.mock.calls[0][0]).not.toBe(connection.sdk)
      expect(closed).toBe(1)
      expect(service.state.paths).toContain("/api/session")
      expect(service.state.paths).not.toContain("/api/experimental/jolli/policy")
      expect(service.state.paths.includes("/api/session/ses_new/environment")).toBe(!explicit)
      await service.register("successor")
      service.state.policy = { ...current, managed: false }
      service.state.paths.length = 0
      expect(ui.submit("/new")).toBe(true)
      await second.promise
      expect(service.state.paths).toEqual(checks)
      expect(ui.commits.at(-1)?.kind).toBe("error")

      // Still detached after the refusal. A verified successor must be usable without a new subscription.
      await service.register("recovered")
      service.state.policy = current
      service.state.paths.length = 0
      expect(ui.submit("/new")).toBe(true)
      await recovered.promise
      expect(ui.commits.at(-1)).toMatchObject({ kind: "system", text: "new session ses_new" })
      expect(service.state.paths).toEqual([
        ...checks,
        "/api/location",
        ...checks,
        "/api/session",
        ...(explicit ? [] : [...checks, "/api/session/ses_new/environment"]),
      ])
      expect(closed).toBe(1)
    } finally {
      ui.api.close()
      await task
    }
  },
)
