import { NodeFileSystem, NodeServices } from "@effect/platform-node"
import { Global } from "@opencode/util/global"
import { OPENCODE_VERSION } from "../src/version"
import { expect, test } from "bun:test"
import { Console, Effect, FileSystem, Option, Scope } from "effect"
import { Command } from "effect/cli"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Commands, PrintLogs, Server, Standalone } from "../src/commands/commands"
import { Spec } from "../src/framework/spec"
import { ServerConnection } from "../src/services/server-connection"
import { ServiceConfig } from "../src/services/service-config"
import { withEnv } from "../../core/test/fixture/env"
import { isolatedEnv } from "./fixture/environment"
import { tmpdir } from "./fixture/tmpdir"

test("resolution groups Effect-native lifecycle operations only for the managed service", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-server-resolution-"))
  const id = "server-resolution-test"
  const calls = { health: 0 }
  const server = Bun.serve({
    port: 0,
    fetch() {
      calls.health += 1
      return Response.json({
        version: OPENCODE_VERSION,
        pid: process.pid,
        urls: [],
      })
    },
  })
  const registration = path.join(root, "state", ServiceConfig.filename())
  const layer = Global.layerWith({ config: path.join(root, "config"), state: path.join(root, "state") })
  const runPromise = <A, E>(effect: Effect.Effect<A, E, Global.Service | FileSystem.FileSystem | Scope.Scope>) =>
    Effect.runPromise(effect.pipe(Effect.provide(layer), Effect.provide(NodeFileSystem.layer), Effect.scoped))

  try {
    await fs.mkdir(path.dirname(registration), { recursive: true })
    await fs.writeFile(
      registration,
      JSON.stringify({
        id,
        version: OPENCODE_VERSION,
        url: server.url.toString(),
        pid: process.pid,
      }),
    )
    const resolved = await runPromise(ServerConnection.resolve())

    expect(resolved.endpoint.url).toBe(server.url.toString())
    expect(resolved.service).toBeDefined()
    if (!resolved.service) throw new Error("Expected managed service capabilities")
    expect(Effect.isEffect(resolved.service.reconnect())).toBe(true)
    expect(Effect.isEffect(resolved.service.restart())).toBe(true)
    expect(await runPromise(resolved.service.reconnect())).toEqual(resolved.endpoint)

    const health = calls.health
    const existing = await runPromise(ServerConnection.resolve({ autostart: false }))
    expect(calls.health).toBe(health + 1)
    expect(existing.endpoint.url).toBe(server.url.toString())
    expect(existing.service).toBeDefined()

    const explicit = await runPromise(ServerConnection.resolve({ server: server.url.toString() }))
    expect(explicit.endpoint.url).toBe(server.url.toString())
    expect(explicit.service).toBeUndefined()
  } finally {
    await server.stop(true)
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("service options only require a matching version when requested", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-service-options-"))
  const layer = Global.layerWith({ config: path.join(root, "config"), state: path.join(root, "state") })
  const runPromise = <A, E>(effect: Effect.Effect<A, E, Global.Service | FileSystem.FileSystem | Scope.Scope>) =>
    Effect.runPromise(effect.pipe(Effect.provide(layer), Effect.provide(NodeFileSystem.layer), Effect.scoped))

  try {
    expect((await runPromise(ServiceConfig.options())).version).toBeUndefined()
    const options = await runPromise(ServiceConfig.options({ checkVersion: true }))
    expect(options.version?.(OPENCODE_VERSION)).toBe(true)
    expect(options.version?.("unrecognized-service")).toBe(false)
    expect(options.allowReplacement(OPENCODE_VERSION)).toBe(true)
    // A managed launcher and an ordinary client never replace each other's service.
    const managed = (value: string | undefined) =>
      runPromise(
        withEnv({ JOLLICODE_MANAGED_CLI: value, OPENCODE_MANAGED_CLI: undefined }, () => ServiceConfig.options()),
      )
    expect((await managed("1")).managed).toBe(true)
    expect((await managed(undefined)).managed).toBe(false)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test.each([
  { name: "reuses named prod without migrating the hashed entry", registration: "service-prod.json", staleHashed: true },
  { name: "reuses named prod while an unrelated managed database starts", registration: "service-prod.json", unrelated: true },
  { name: "waits for the current replacement instead of using named prod", registration: "service-prod.json", pending: true },
  {
    name: "notices a replacement reserved during the named prod health request",
    registration: "service-prod.json",
    pendingDuringProbe: true,
  },
  { name: "reuses an eligible hashed entry without migrating it", registration: "hashed" },
  // A self-referential file symlink can require additional privileges on Windows.
  ...(process.platform === "win32"
    ? []
    : [{ name: "reuses the current service even with a broken default path", registration: "service.json", brokenDefault: true }]),
])("one-off discovery $name", async (scenario) => {
  await using root = await tmpdir()
  const state = path.join(root.path, "state", "jollicode")
  const data = path.join(root.path, "data", "jollicode")
  const database = path.join(data, "private.db")
  if (scenario.brokenDefault) {
    await fs.mkdir(data, { recursive: true })
    await fs.symlink("jollicode.db", path.join(data, "jollicode.db"))
  }
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch() {
      if (scenario.pendingDuringProbe) await Bun.write(shared, JSON.stringify(pending))
      return Response.json({ version: OPENCODE_VERSION, pid: process.pid, urls: [] })
    },
  })
  const url = server.url.origin
  const hash = ServiceConfig.legacyFilename("prod")
  if (!hash) throw new Error("Expected a legacy prod filename")
  const hashed = path.join(state, hash)
  const shared = path.join(state, "service.json")
  const registration = scenario.registration === "hashed" ? hashed : path.join(state, scenario.registration)
  const info = { id: "one-off", pid: process.pid, version: OPENCODE_VERSION, url, password: "fixture" }
  await Bun.write(registration, JSON.stringify(info))
  using unavailable = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ version: OPENCODE_VERSION, pid: process.pid }, { status: 503 }),
  })
  const old = { ...info, id: "old", url: unavailable.url.origin }
  if (scenario.staleHashed) await Bun.write(hashed, JSON.stringify(old))
  const unrelated = { ...old, databasePath: path.join(data, "unrelated.db") }
  if (scenario.unrelated) await Bun.write(shared, JSON.stringify(unrelated))
  const pending = { ...old, id: "replacement", pending: true }
  if (scenario.pending) await Bun.write(shared, JSON.stringify(pending))
  const child = Bun.spawn(
    [
      process.execPath,
      "--define",
      'OPENCODE_CHANNEL:"prod"',
      path.join(import.meta.dir, "fixture/managed-client.ts"),
      "--one-off",
      "--resolve-only",
    ],
    {
      env: isolatedEnv(root.path, { JOLLICODE_DB: database }),
      stdout: "pipe",
      stderr: "pipe",
      signal: AbortSignal.timeout(20_000),
    },
  )
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (scenario.pending || scenario.pendingDuringProbe) {
    expect(code, stderr).toBe(1)
    expect(stderr).toContain("replacement is in progress")
    expect(await Bun.file(shared).json()).toEqual(pending)
    return
  }
  expect(code, stderr).toBe(0)
  expect(JSON.parse(stdout)).toEqual({
    url,
    standalone: false,
    managedLifecycle: scenario.registration === "service.json",
    forwardSessionEnvironment: true,
  })
  expect(await Bun.file(database).exists()).toBe(false)
  expect(await Bun.file(registration).json()).toEqual(info)
  if (scenario.unrelated) expect(await Bun.file(shared).json()).toEqual(unrelated)
  if (scenario.registration !== "service.json" && !scenario.unrelated)
    expect(await Bun.file(shared).exists()).toBe(false)
  if (scenario.staleHashed) expect(await Bun.file(hashed).json()).toEqual(old)
})

// Only an unprivileged POSIX process reliably observes permission denied on this symlink target.
test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "standalone permits a private DB without probing an inaccessible default when there are no owners",
  async () => {
    await using root = await tmpdir()
    const data = path.join(root.path, "data", "jollicode")
    const restricted = path.join(root.path, "restricted")
    const target = path.join(restricted, "old.db")
    const database = path.join(data, "private.db")
    await fs.mkdir(data, { recursive: true })
    await Bun.write(target, "unavailable database fixture")
    await fs.symlink(target, path.join(data, "jollicode.db"))
    await fs.chmod(restricted, 0)
    try {
      await expect(fs.stat(path.join(data, "jollicode.db"))).rejects.toHaveProperty("code", "EACCES")
      const global = Global.make({ data, state: path.join(root.path, "state"), config: path.join(root.path, "config") })
      await Effect.runPromise(
        withEnv({ JOLLICODE_DB: database }, () => ServiceConfig.assertStandaloneDatabase()).pipe(
          Effect.provideService(Global.Service, global),
          Effect.provide(NodeFileSystem.layer),
        ),
      )
    } finally {
      await fs.chmod(restricted, 0o700)
    }
  },
)

test("global --server and --standalone flags parse in any position for server-connecting commands and reject on local-only commands", async () => {
  const captured: Array<{
    readonly path: string
    readonly server: string | undefined
    readonly standalone: boolean
  }> = []

  function bindTree(
    node: Spec.Any,
    prefix: ReadonlyArray<string> = [],
  ): Command.Command<string, unknown, unknown, unknown, never> {
    const currentPath = [...prefix, node.name].join(" ")
    const withHandler = node.spec.pipe(
      Command.withHandler((input: Record<string, unknown>) =>
        Effect.gen(function* () {
          const serverFlag = yield* Effect.serviceOption(Server).pipe(Effect.map(Option.flatten))
          const standaloneFlag = yield* Effect.serviceOption(Standalone)
          const inputServer = Option.isOption(input.server)
            ? Option.getOrUndefined(input.server as Option.Option<string>)
            : undefined
          const inputStandalone = typeof input.standalone === "boolean" ? input.standalone : undefined
          captured.push({
            path: currentPath,
            server: inputServer ?? Option.getOrUndefined(serverFlag),
            standalone: inputStandalone ?? Option.getOrElse(standaloneFlag, () => false),
          })
        }),
      ),
    ) as Command.Command<string, unknown, unknown, unknown, never>
    const children = Object.values(node.commands)
    if (children.length === 0) return withHandler
    return withHandler.pipe(
      Command.withSubcommands(children.map((child) => bindTree(child, [...prefix, node.name]))),
    ) as Command.Command<string, unknown, unknown, unknown, never>
  }

  const silentConsole: Console.Console = Object.assign(Object.create(console), {
    log: () => {},
    error: () => {},
  })

  const runArgs = (args: ReadonlyArray<string>) =>
    Effect.runPromise(
      Command.runWith(bindTree(Commands).pipe(Command.withGlobalFlags([PrintLogs])), {
        version: OPENCODE_VERSION,
        renderErrors: false,
      })(args).pipe(Effect.provideService(Console.Console, silentConsole), Effect.provide(NodeServices.layer)),
    )

  const url = "http://127.0.0.1:43210"
  const serverCases: ReadonlyArray<readonly [ReadonlyArray<string>, string]> = [
    [["--server", url, "session", "list"], "jollicode session list"],
    [["session", "--server", url, "list"], "jollicode session list"],
    [["session", "list", "--server", url], "jollicode session list"],
    [["session", "--server", url, "delete", "ses_123"], "jollicode session delete"],
    [["--server", url, "plugin", "list"], "jollicode plugin list"],
    [["plugin", "--server", url, "list"], "jollicode plugin list"],
    [["plugin", "list", "--server", url], "jollicode plugin list"],
    [["plugin", "--server", url, "check"], "jollicode plugin check"],
    [["plugin", "--server", url, "update"], "jollicode plugin update"],
    [["--server", url, "mcp", "list"], "jollicode mcp list"],
    [["mcp", "--server", url, "list"], "jollicode mcp list"],
    [["mcp", "list", "--server", url], "jollicode mcp list"],
    [["mcp", "--server", url, "auth", "linear"], "jollicode mcp auth"],
    [["mcp", "--server", url, "logout", "linear"], "jollicode mcp logout"],
    [["auth", "--server", url, "list"], "jollicode auth list"],
    [["debug", "--server", url, "config"], "jollicode debug config"],
    [["debug", "--server", url, "agents"], "jollicode debug agents"],
    [["debug", "--server", url, "heap-dump"], "jollicode debug heap-dump"],
    [["--server", url, "models"], "jollicode models"],
    [["models", "--server", url], "jollicode models"],
    [["--server", url, "run", "hello"], "jollicode run"],
    [["run", "hello", "--server", url], "jollicode run"],
  ]

  for (const [args, expectedPath] of serverCases) {
    captured.length = 0
    await runArgs(args)
    expect(captured).toEqual([{ path: expectedPath, server: url, standalone: false }])
  }

  captured.length = 0
  await runArgs(["session", "--standalone", "list"])
  expect(captured).toEqual([{ path: "jollicode session list", server: undefined, standalone: true }])

  await expect(runArgs(["plugin", "add", "some-plugin", "--server", url])).rejects.toThrow()
  await expect(runArgs(["plugin", "remove", "some-plugin", "--server", url])).rejects.toThrow()
  await expect(runArgs(["mcp", "add", "my-mcp", "--url", "https://example.com/mcp", "--server", url])).rejects.toThrow()
  await expect(runArgs(["serve", "--server", url])).rejects.toThrow()
  await expect(runArgs(["--server", url, "serve"])).rejects.toThrow()
  await expect(runArgs(["service", "status", "--server", url])).rejects.toThrow()
  await expect(runArgs(["service", "--server", url, "start"])).rejects.toThrow()
})

test("an explicit server reports an empty password variable before probing", async () => {
  let probes = 0
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      probes += 1
      return Response.json({ version: OPENCODE_VERSION, pid: process.pid, urls: [] })
    },
  })

  await expect(
    Effect.runPromise(
      withEnv({ JOLLICODE_PASSWORD: "", OPENCODE_PASSWORD: "legacy-password-fixture" }, () =>
        ServerConnection.resolve({ server: server.url.href }),
      ).pipe(Effect.provide(Global.layerWith({})), Effect.provide(NodeFileSystem.layer), Effect.scoped),
    ),
  ).rejects.toThrow("JOLLICODE_PASSWORD is empty. Set a password or unset the variable.")
  expect(probes).toBe(0)
})

test("a foreground server identifies an explicitly empty password variable", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "jollicode-empty-password-"))
  try {
    const child = Bun.spawn(
      [
        process.execPath,
        path.join(import.meta.dir, "../src/index.ts"),
        "serve",
        "--hostname",
        "127.0.0.1",
        "--port",
        "0",
      ],
      {
        env: isolatedEnv(root, { JOLLICODE_PASSWORD: "", OPENCODE_PASSWORD: "legacy-password-fixture" }),
        stdout: "pipe",
        stderr: "pipe",
        signal: AbortSignal.timeout(15_000),
      },
    )
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    const output = stdout + stderr
    expect(output).toContain("JOLLICODE_PASSWORD is empty")
    expect(output).not.toContain("legacy-password-fixture")
    expect(exitCode).toBe(1)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("local config commands do not start or require a server", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-local-config-cmd-"))
  try {
    const env = isolatedEnv(root)
    const child = Bun.spawn(
      [
        process.execPath,
        "run",
        path.join(import.meta.dir, "../src/index.ts"),
        "mcp",
        "add",
        "demo",
        "--global",
        "--url",
        "https://example.com/mcp",
      ],
      {
        cwd: path.join(import.meta.dir, ".."),
        env,
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" })
    expect(stdout).toContain('MCP server "demo" added')
    const config = await Bun.file(path.join(root, "config", "jollicode.jsonc")).json()
    expect(config).toMatchObject({
      mcp: {
        servers: {
          demo: { type: "remote", url: "https://example.com/mcp" },
        },
      },
    })
    expect(await Bun.file(path.join(root, "state", "jollicode", ServiceConfig.filename())).exists()).toBe(false)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
