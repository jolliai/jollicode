import { NodeFileSystem } from "@effect/platform-node"
import { Jolli } from "@opencode/schema/jolli"
import { Global } from "@opencode/util/global"
import { expect, test } from "bun:test"
import { Effect, FileSystem, Scope } from "effect"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { ServerConnection } from "../src/services/server-connection"
import { ServiceConfig } from "../src/services/service-config"
import { OPENCODE_VERSION } from "../src/version"

// JOLLI (decision Q3): a managed launcher reads the service's frozen policy before anything else, and again after a
// reconnect. In-process fixture servers stand in for the service; managed-service.test.ts covers real processes.

type Policy = { managed: boolean; policyVersion: number } | "missing"

async function fixture(initial: Policy) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-managed-launcher-"))
  const state = { policy: initial, paths: [] as string[] }
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const pathname = new URL(request.url).pathname
      state.paths.push(pathname)
      if (pathname === "/api/experimental/jolli/policy")
        return state.policy === "missing" ? new Response("Not Found", { status: 404 }) : Response.json(state.policy)
      return Response.json({ version: OPENCODE_VERSION, pid: process.pid, urls: [] })
    },
  })
  const registration = path.join(root, "state", ServiceConfig.filename())
  await fs.mkdir(path.dirname(registration), { recursive: true })
  await fs.writeFile(
    registration,
    JSON.stringify({
      id: "managed-launcher-test",
      version: OPENCODE_VERSION,
      url: server.url.toString(),
      pid: process.pid,
    }),
  )
  const layer = Global.layerWith({ config: path.join(root, "config"), state: path.join(root, "state") })
  return {
    state,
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

test.each([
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
] as const)("a managed launcher refuses $name before using it", async (scenario) => {
  await using service = await fixture(scenario.policy)
  for (const args of [{}, { autostart: false }, { mismatch: "replace" as const }, { server: service.url }]) {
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
  const resolved = await service.run(ServerConnection.resolve(), false)
  expect(resolved.endpoint.url).toBe(service.url)
  expect(service.state.paths).not.toContain("/api/experimental/jolli/policy")
})
