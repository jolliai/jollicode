import { NodeFileSystem } from "@effect/platform-node"
import { Service } from "@opencode/client/effect/service"
import { processIdentity } from "@opencode/util/flock"
import { Brand } from "@opencode/util/brand"
import { Global } from "@opencode/util/global"
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { Effect, FileSystem, Option } from "effect"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import pair, { remoteConsent, type RemoteConsentPrompt } from "../src/commands/handlers/pair"
import { ManagedLauncher } from "../src/services/managed-launcher"
import { RemoteTunnel } from "../src/services/remote-tunnel"
import { OPENCODE_VERSION } from "../src/version"
import { ServiceConfig } from "../src/services/service-config"
import { isolatedEnv } from "./fixture/environment"

let root = ""
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-pair-remote-consent-"))
})
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true })
  process.exitCode = 0
})

const run = <A, E>(effect: Effect.Effect<A, E, Global.Service | FileSystem.FileSystem>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(Global.layerWith({ config: path.join(root, "config"), state: path.join(root, "state") })),
      Effect.provide(NodeFileSystem.layer),
    ),
  )

// Records whether the user was asked so tests can assert the prompt was skipped.
function terminal(input: { readonly interactive: boolean; readonly answer?: boolean | symbol }) {
  const asked: true[] = []
  const prompt: RemoteConsentPrompt = {
    interactive: () => input.interactive,
    confirm: async () => {
      asked.push(true)
      return input.answer ?? false
    },
  }
  return { prompt, asked }
}

const consent = (yes: boolean, prompt: RemoteConsentPrompt) =>
  run(ServiceConfig.read().pipe(Effect.flatMap((config) => remoteConsent(config, { yes }, prompt))))

test("first enable asks before remote access is enabled and remembers acceptance", async () => {
  const accepting = terminal({ interactive: true, answer: true })
  expect(await consent(false, accepting.prompt)).toBe(true)
  expect(accepting.asked).toHaveLength(1)
  expect(await run(ServiceConfig.read())).toEqual({ remoteAccepted: true })

  const again = terminal({ interactive: true, answer: false })
  expect(await consent(false, again.prompt)).toBe(true)
  expect(again.asked).toHaveLength(0)
})

test("declining enables nothing and asks again next time", async () => {
  const declining = terminal({ interactive: true, answer: false })
  expect(await consent(false, declining.prompt)).toBe(false)
  expect(declining.asked).toHaveLength(1)
  expect(await run(ServiceConfig.read())).toEqual({})

  const cancelling = terminal({ interactive: true, answer: Symbol("clack:cancel") })
  expect(await consent(false, cancelling.prompt)).toBe(false)
  expect(await run(ServiceConfig.read())).toEqual({})
})

test("already enabled or previously enabled remote access does not ask", async () => {
  await run(ServiceConfig.remote())
  const enabled = terminal({ interactive: false })
  expect(await consent(false, enabled.prompt)).toBe(true)
  expect(enabled.asked).toHaveLength(0)

  // Turning remote access off forgets the address but not that it was enabled.
  await run(ServiceConfig.set("remote", "false"))
  expect(await run(ServiceConfig.read())).toEqual({ remoteAccepted: true })
  const disabled = terminal({ interactive: false })
  expect(await consent(false, disabled.prompt)).toBe(true)
  expect(disabled.asked).toHaveLength(0)
})

test("without a terminal, first enable fails unless --yes accepts", async () => {
  const headless = terminal({ interactive: false })
  expect(await consent(false, headless.prompt)).toBe(false)
  expect(process.exitCode).toBe(1)
  expect(headless.asked).toHaveLength(0)
  expect(await run(ServiceConfig.read())).toEqual({})

  expect(await consent(true, headless.prompt)).toBe(true)
  expect(headless.asked).toHaveLength(0)
  expect(await run(ServiceConfig.read())).toEqual({ remoteAccepted: true })
})

// Exercise the real pair handler and stop path with a disposable PID. Stub the launcher flag,
// tunnel provisioning and service launch so no real tunnel or background service is started.
test.each([
  { name: "managed owner", managed: false, owner: { managed: true }, error: "was started by the managed launcher" },
  { name: "pinned owner", managed: false, owner: { gatewayPinned: true }, error: "Desktop gateway pin" },
  {
    name: "ordinary owner under a managed launcher",
    managed: true,
    owner: {},
    error: "was not started by the managed launcher",
  },
  {
    name: "incompatible managed policy",
    managed: true,
    owner: { managed: true },
    policy: 2,
    error: "enforces policy version 2",
  },
  {
    name: "unverified managed health",
    managed: true,
    owner: { managed: true },
    status: 401,
    error: "Could not verify the managed service",
  },
  { name: "starting managed owner", managed: true, owner: { managed: true }, status: 503, policy: 2, error: undefined },
  { name: "failed managed owner", managed: true, owner: { managed: true }, status: 500, policy: 2, error: undefined },
  { name: "compatible managed policy", managed: true, owner: { managed: true }, error: undefined },
  { name: "ordinary owner", managed: false, owner: {}, error: undefined },
])("pair --remote first enable with $name", async (scenario) => {
  await using child = Bun.spawn([process.execPath, "-e", "await Bun.stdin.text()"], { stdin: "pipe" })
  const version = OPENCODE_VERSION
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname === "/api/info")
        return Response.json({ version, pid: child.pid }, { status: scenario.status ?? 200 })
      return Response.json({ managed: true, policyVersion: scenario.policy ?? 1 })
    },
  })
  const file = path.join(root, "state", ServiceConfig.filename())
  const before = JSON.stringify({
    ...scenario.owner,
    version,
    pid: child.pid,
    processIdentity: await processIdentity(child.pid),
    url: server.url.origin,
  })
  await Bun.write(file, before)
  await Bun.write(file + ".pty-handoff", "ticket")
  using launcher = spyOn(ManagedLauncher, "requested").mockReturnValue(scenario.managed)
  using tunnel = spyOn(RemoteTunnel, "ensure").mockReturnValue(Effect.succeed("fixture.invalid"))
  using start = spyOn(Service, "ensure").mockReturnValue(Effect.fail(new Error("reached service launch")))
  const result = await run(pair({ remote: true, yes: true, url: Option.none() }).pipe(Effect.flip))
  expect(launcher).toHaveBeenCalled()
  expect(tunnel).toHaveBeenCalledTimes(1)
  if (scenario.error) {
    expect(child.signalCode).toBeNull()
    expect(child.exitCode).toBeNull()
    expect(String(result)).toContain(scenario.error)
    expect(await Bun.file(file).text()).toBe(before)
    expect(await Bun.file(file + ".pty-handoff").text()).toBe("ticket")
    expect((await run(ServiceConfig.read())).remote).toBeUndefined()
    expect(start).not.toHaveBeenCalled()
    return
  }
  expect(String(result)).toContain("reached service launch")
  expect(child.exitCode ?? child.signalCode).not.toBeNull()
  expect(await Bun.file(file).exists()).toBe(false)
  expect(await Bun.file(file + ".pty-handoff").exists()).toBe(false)
  expect((await run(ServiceConfig.read())).remote?.route).toBeDefined()
})

test("pair --remote leaves the successor and its ticket intact when registration changes during policy verification", async () => {
  await using original = Bun.spawn([process.execPath, "-e", "await Bun.stdin.text()"], { stdin: "pipe" })
  await using successor = Bun.spawn([process.execPath, "-e", "await Bun.stdin.text()"], { stdin: "pipe" })
  const file = path.join(root, "state", ServiceConfig.filename())
  const ticket = file + ".pty-handoff"
  const version = OPENCODE_VERSION
  using next = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ version, pid: successor.pid, urls: [] }),
  })
  const replacement = JSON.stringify({
    id: "successor",
    gatewayPinned: true,
    version,
    pid: successor.pid,
    processIdentity: await processIdentity(successor.pid),
    url: next.url.origin,
  })
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const pathname = new URL(request.url).pathname
      if (pathname === "/api/info") return Response.json({ version, pid: original.pid })
      if (pathname !== "/api/experimental/jolli/policy") return new Response(null, { status: 404 })
      // Publish the new owner before the old owner's successful policy response can reach the client.
      await Bun.write(file, replacement)
      await Bun.write(ticket, "successor ticket")
      return Response.json({ managed: true, policyVersion: 1 })
    },
  })
  await Bun.write(
    file,
    JSON.stringify({
      id: "original",
      managed: true,
      version,
      pid: original.pid,
      processIdentity: await processIdentity(original.pid),
      url: server.url.origin,
    }),
  )
  using launcher = spyOn(ManagedLauncher, "requested").mockReturnValue(true)
  using tunnel = spyOn(RemoteTunnel, "ensure").mockReturnValue(Effect.succeed("fixture.invalid"))
  using start = spyOn(Service, "ensure").mockReturnValue(Effect.fail(new Error("reached service launch")))
  const result = await run(pair({ remote: true, yes: true, url: Option.none() }).pipe(Effect.flip))
  expect(launcher).toHaveBeenCalled()
  expect(tunnel).toHaveBeenCalledTimes(1)
  expect(successor.signalCode).toBeNull()
  expect(successor.exitCode).toBeNull()
  expect(original.signalCode).toBeNull()
  expect(original.exitCode).toBeNull()
  expect(await Bun.file(file).text()).toBe(replacement)
  expect(await Bun.file(ticket).exists()).toBe(true)
  expect(await Bun.file(ticket).text()).toBe("successor ticket")
  expect((await run(ServiceConfig.read())).remote).toBeUndefined()
  expect(start).not.toHaveBeenCalled()
  expect(String(result)).toContain("registration changed")
  expect(String(result)).toContain("Retry")
})

test("pair --remote without a terminal fails before enabling anything, and help documents --yes", async () => {
  const cli = async (args: string[]) => {
    const child = Bun.spawn([process.execPath, "run", path.join(import.meta.dir, "../src/index.ts"), ...args], {
      env: isolatedEnv(root),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    return { output: stdout + stderr, exitCode }
  }
  const [pair, help] = await Promise.all([cli(["pair", "--remote"]), cli(["pair", "--help"])])

  expect(pair.exitCode).toBe(1)
  expect(pair.output).toBe(
    [
      `This will expose your ${Brand.name} server to the internet.`,
      "Traffic is end-to-end encrypted, and access requires your server password.",
      `To pair locally instead, run \`${Brand.bin} pair\` without the --remote flag.`,
      "Run interactively or pass --yes to continue.",
      "",
    ].join(os.EOL),
  )
  expect(await Array.fromAsync(new Bun.Glob("**/service*.json").scan({ cwd: root, dot: true }))).toEqual([])
  expect(help.exitCode).toBe(0)
  expect(help.output).toContain("--yes")
})
