import { NodeFileSystem } from "@effect/platform-node"
import { Service } from "@opencode/client/effect/service"
import { Brand } from "@opencode/util/brand"
import { expect, test } from "bun:test"
import { Effect, Schema } from "effect"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { serviceFixture } from "../../client/test/fixture/service-fixture"
import { isolatedEnv } from "./fixture/environment"

// JOLLI (decision Q3): real `serve --service` processes and CLI commands. A managed launcher never adopts or replaces
// a running unmanaged service, and the service a managed launcher starts stays managed for every client.

const entry = path.join(import.meta.dir, "../src/index.ts")
const serviceTest = process.platform === "win32" ? test.skip : test

serviceTest(
  "a managed launcher refuses a running unmanaged service and leaves it running",
  async () => {
    await using home = await serviceHome()
    await cli(home, {}, "service", "start")
    const before = await registered(home)
    expect(await policy(before)).toEqual({ managed: false, policyVersion: 1 })
    expect(before.managed).toBeUndefined()

    const refused = await run(home, { JOLLICODE_MANAGED_CLI: "1" }, "session", "list")
    expect(refused.code).not.toBe(0)
    expect(refused.stderr).toContain("was not started as a managed service")
    expect(refused.stderr).toContain(`${Brand.bin} service stop`)

    // The same service still answers; the refusal neither stopped nor replaced it.
    const after = await registered(home)
    expect({ id: after.id, pid: after.pid }).toEqual({ id: before.id, pid: before.pid })
    expect(await policy(after)).toEqual({ managed: false, policyVersion: 1 })
    await cli(home, {}, "session", "list")
    await stop(home)
  },
  120_000,
)

serviceTest(
  "a managed launcher starts a managed service that ordinary clients cannot downgrade",
  async () => {
    await using home = await serviceHome()
    await cli(home, { JOLLICODE_MANAGED_CLI: "1" }, "session", "list")
    const info = await registered(home)
    expect(await policy(info)).toEqual({ managed: true, policyVersion: 1 })
    // The registration file says so before any client connects.
    expect(info.managed).toBe(true)

    // An ordinary client, even one that says it is not managed, uses the managed service as it is.
    await cli(home, { JOLLICODE_MANAGED_CLI: "0" }, "session", "list")
    const after = await registered(home)
    expect(after.pid).toBe(info.pid)
    expect(await policy(after)).toEqual({ managed: true, policyVersion: 1 })
    await stop(home)
  },
  120_000,
)

serviceTest(
  "managed service start and pair check the ready owner's policy before automatic replacement",
  async () => {
    await using home = await serviceHome()
    await using fixture = await serviceFixture()
    const old = fixture.spawn("managed-compatible", "2")
    await fixture.waitForFile()
    const before = await Bun.file(fixture.registration).text()
    await Bun.write(home.registration, before)
    for (const args of [["service", "start"], ["pair"]]) {
      const result = await Bun.$`${process.execPath} ${'--define=OPENCODE_VERSION="2.2.0"'} ${home.entry} ${args}`
        .env({ ...home.env, JOLLICODE_MANAGED_CLI: "1" })
        .quiet()
        .nothrow()
      expect(result.stderr.toString()).toContain("enforces policy version 2")
      expect(result.exitCode).not.toBe(0)
      expect(await Bun.file(home.registration).text()).toBe(before)
      expect(await Bun.file(fixture.registration + ".handoff-request").exists()).toBe(false)
      expect(old.exitCode).toBeNull()
      expect(old.signalCode).toBeNull()
    }
  },
  120_000,
)

serviceTest("a service takes the gateway pin its CLI was built with, and no other", async () => {
  await using home = await serviceHome()
  const serve = (pin: string | undefined) =>
    Bun.spawn(
      [
        process.execPath,
        ...(pin === undefined ? [] : [`--define=JOLLICODE_GATEWAY_PIN=${JSON.stringify(pin)}`]),
        home.entry,
        "serve",
        "--service",
        "--jolli-gateway",
        "https://gw.example",
      ],
      { env: home.env, stdout: "ignore", stderr: "pipe" },
    )
  // A CLI built without a pin, such as the official one, and one built with another refuse before serving.
  for (const pin of [undefined, "https://other.example"]) {
    const child = serve(pin)
    expect(await child.exited).not.toBe(0)
    expect(await new Response(child.stderr).text()).toContain("not built with that Jolli gateway pin")
    expect(await Bun.file(home.registration).exists()).toBe(false)
  }
  const child = serve("https://gw.example")
  try {
    const deadline = Date.now() + 60_000
    while (!(await Bun.file(home.registration).exists()) && child.exitCode === null && Date.now() < deadline)
      await Bun.sleep(100)
    expect(child.exitCode).toBeNull()
    const info = await registered(home)
    expect(info.pid).toBe(child.pid)
    expect(info.gatewayPinned).toBe(true)
    expect(await Bun.file(home.registration).text()).not.toContain("https://gw.example")
    await stop(home)
  } finally {
    child.kill()
  }
}, 120_000)

type Home = Awaited<ReturnType<typeof serviceHome>>

async function serviceHome() {
  // Bun resolves symlinks in the entry path, so process command lines carry the real directory.
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "opencode-managed-service-")))
  const port = await availablePort()
  await fs.mkdir(path.join(root, "config"), { recursive: true })
  await fs.writeFile(path.join(root, "config", "service-local.json"), JSON.stringify({ port }))
  // Servers spawned through this home's entry carry its path, so only this home's processes are cleaned up.
  const homeEntry = path.join(root, "opencode.ts")
  await fs.writeFile(homeEntry, `import ${JSON.stringify(entry)}\n`)
  return {
    entry: homeEntry,
    registration: path.join(root, "state", "jollicode", "service-local.json"),
    env: Object.fromEntries(
      Object.entries(isolatedEnv(root, { JOLLICODE_MANAGED_CLI: undefined, OPENCODE_MANAGED_CLI: undefined })).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    ),
    async [Symbol.asyncDispose]() {
      const output = await Bun.$`pgrep -f ${homeEntry}`.nothrow().quiet().text()
      for (const pid of output.split("\n").filter(Boolean).map(Number)) {
        try {
          process.kill(pid, "SIGKILL")
        } catch {}
      }
      await fs.rm(root, { recursive: true, force: true })
    },
  }
}

async function run(home: Home, env: Record<string, string>, ...args: string[]) {
  const child = Bun.spawn([process.execPath, home.entry, ...args], {
    env: { ...home.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  return { code, stdout, stderr }
}

async function cli(home: Home, env: Record<string, string>, ...args: string[]) {
  const result = await run(home, env, ...args)
  if (result.code !== 0) throw new Error(`opencode ${args.join(" ")} exited ${result.code}: ${result.stderr.trim()}`)
  return result.stdout
}

async function registered(home: Home) {
  return Bun.file(home.registration).json().then(Schema.decodeUnknownPromise(Service.Info))
}

async function policy(info: typeof Service.Info.Type) {
  const response = await fetch(new URL("/api/experimental/jolli/policy", info.url), {
    headers: Service.headers({
      url: info.url,
      auth:
        info.password === undefined
          ? undefined
          : { type: "basic", username: Brand.authUsername, password: info.password },
    }),
    signal: AbortSignal.timeout(5_000),
  })
  return response.json()
}

async function stop(home: Home) {
  await Effect.runPromise(Service.stop({ file: home.registration }).pipe(Effect.provide(NodeFileSystem.layer)))
}

async function availablePort() {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const port = server.port
  await server.stop(true)
  if (port === undefined) throw new Error("Server did not bind a port")
  return port
}
