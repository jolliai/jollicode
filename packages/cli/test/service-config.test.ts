import { NodeServices } from "@effect/platform-node"
import { Global } from "@opencode/util/global"
import { Flock, processIdentity } from "@opencode/util/flock"
import { expect, test } from "bun:test"
import { Effect, FileSystem } from "effect"
import fs from "node:fs/promises"
import path from "node:path"
import { ServiceConfig } from "../src/services/service-config"
import { OPENCODE_VERSION } from "../src/version"
import { it } from "../../core/test/lib/effect"
import { isolatedEnv } from "./fixture/environment"
import { tmpdir } from "./fixture/tmpdir"
import { Service, ServiceContenderEnv, ServiceManagedError } from "@opencode/client/service"
import { stop } from "@opencode/client/effect/service"
import { catchesSigterm, serviceFixture } from "../../client/test/fixture/service-fixture"
import { accelerate } from "../../client/test/fixture/service-timing"

// Four cold CLI invocations plus two owned service fixtures exercise actual signal targets and channel isolation.
test("diagnostics and stop survive conflicting registrations without targeting another channel", async () => {
  await using root = await tmpdir()
  await using shared = await serviceFixture()
  await using prod = await serviceFixture()
  const sharedOwner = shared.spawn("graceful")
  const prodOwner = prod.spawn("graceful")
  await Promise.all([shared.waitForFile(), prod.waitForFile()])
  const current = path.join(root.path, "state", "jollicode", "service.json")
  const legacy = path.join(root.path, "state", "jollicode", "service-prod.json")
  const old = await Bun.file(prod.registration).json()
  await Bun.write(legacy, JSON.stringify(old))
  await Bun.write(current, JSON.stringify({ ...old, pid: 2_147_483_647 }))
  const run = async (channel: string, ...args: string[]) => {
    const child = Bun.spawn(
      [
        process.execPath,
        "--define",
        `OPENCODE_CHANNEL:${JSON.stringify(channel)}`,
        "--define",
        'OPENCODE_VERSION:"0.0.6"',
        path.join(import.meta.dir, "../src/index.ts"),
        ...args,
      ],
      { env: isolatedEnv(root.path), stdout: "pipe", stderr: "pipe" },
    )
    const [output, error, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    return { output: output.trim(), error, code }
  }
  expect(await run("prod", "service", "status")).toEqual({ output: old.url, error: "", code: 0 })
  const active = await Bun.file(shared.registration).json()
  await Bun.write(current, JSON.stringify({ ...active, version: "0.0.6" }))
  expect(await run("review-branch", "service", "status")).toEqual({ output: "stopped", error: "", code: 0 })
  expect(sharedOwner.exitCode).toBeNull()
  await Bun.write(current, JSON.stringify(active))
  expect(await run("prod", "service", "stop")).toEqual({ output: "", error: "", code: 0 })
  await sharedOwner.exited
  expect(prodOwner.exitCode).toBeNull()
  expect(await run("prod", "service", "status")).toEqual({ output: old.url, error: "", code: 0 })
  expect(await Bun.file(current).exists()).toBe(false)
  expect(await Bun.file(legacy).json()).toEqual(old)
  await Service.stop({ file: legacy })
  await prodOwner.exited
}, 60_000)

test("prod registration migration adopts a live owner at its old port and refuses conflicting owners", async () => {
  await using root = await tmpdir()
  const health = { status: 200, requests: 0, version: "0.0.7", hangAfter: Infinity }
  using old = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => {
      health.requests += 1
      if (health.requests > health.hangAfter) return new Promise<Response>(() => {})
      return Response.json({ version: health.version, pid: process.pid, urls: [] }, { status: health.status })
    },
  })
  const legacy = path.join(root.path, "state", "jollicode", "service-prod.json")
  const file = path.join(root.path, "state", "jollicode", "service.json")
  const oldInfo = { id: "prod-owner", version: "0.0.7", pid: process.pid, url: old.url.origin, password: "fixture" }
  await Bun.write(legacy, JSON.stringify(oldInfo))
  await fs.utimes(legacy, new Date(0), new Date(0))
  const adopt = () =>
    Effect.runPromise(ServiceConfig.adoptSharedRegistration(legacy, file).pipe(Effect.provide(NodeServices.layer)))
  await Promise.all([adopt(), adopt()])
  expect(await Bun.file(file).json()).toMatchObject({
    ...oldInfo,
    legacyOwner: true,
    processIdentity: expect.any(String),
  })
  expect(await Bun.file(legacy).json()).toEqual(oldInfo)
  const probes = health.requests
  await adopt()
  expect(health.requests).toBe(probes)
  await Bun.write(file, "{broken")
  await adopt()
  expect(await Bun.file(file).json()).toMatchObject({ ...oldInfo, legacyOwner: true })
  const launch = { contender: false }
  const run = async (...args: string[]) => {
    const child = Bun.spawn(
      [
        process.execPath,
        "--define",
        'OPENCODE_CHANNEL:"prod"',
        "--define",
        'OPENCODE_VERSION:"0.0.6"',
        path.join(import.meta.dir, "../src/index.ts"),
        ...args,
      ],
      {
        env: isolatedEnv(root.path, { [ServiceContenderEnv]: launch.contender ? "1" : undefined }),
        stdout: "pipe",
        stderr: "pipe",
        signal: AbortSignal.timeout(15_000),
      },
    )
    const [output, error, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    return { output: output.trim(), error, code }
  }
  expect(await run("serve", "--service", "--port", "0")).toEqual({ output: "", error: "", code: 0 })
  health.status = 500
  const failed = await run("serve", "--service", "--port", "0")
  expect(failed.code).toBe(1)
  expect(failed.error).toContain("Existing background service is failed")
  launch.contender = true
  expect((await run("serve", "--service", "--port", "0")).code).toBe(0)
  launch.contender = false
  health.status = 200
  // An older service in an authenticated transitional state must not make an ensure contender fail.
  health.status = 503
  health.version = "0.0.5"
  await Bun.write(legacy, JSON.stringify({ ...oldInfo, version: health.version }))
  await Bun.write(file, JSON.stringify({ ...oldInfo, version: health.version }))
  expect((await run("serve", "--service", "--port", "0")).code).toBe(0)
  // The old service answers the adoption probe, then stops responding before discovery.
  await fs.rm(file)
  health.hangAfter = health.requests + 1
  const unverified = await run("serve", "--service", "--port", "0")
  expect(unverified.code).toBe(1)
  expect(unverified.error).toContain("health could not be verified")
  expect(unverified.error).toContain("If you confirm that the registered Jolli service has stopped")
  expect(unverified.error).toContain(`move the stale registration ${legacy} aside and retry`)
  expect(health.requests).toBeGreaterThan(health.hangAfter)
  health.hangAfter = Infinity
  health.status = 200
  health.version = "0.0.7"
  await Bun.write(legacy, JSON.stringify(oldInfo))
  await Bun.write(file, JSON.stringify(oldInfo))
  expect(await Bun.file(path.join(root.path, "jollicode.db")).exists()).toBe(false)
  const config = { port: 12345, env: { KEEP: "1" } }
  // The named prod config is newer than a leftover hash-form config and must win the migration.
  await Bun.write(
    path.join(root.path, "config", ServiceConfig.legacyFilename("prod")!),
    JSON.stringify({ port: 23456 }),
  )
  await Bun.write(path.join(root.path, "config", "service-prod.json"), JSON.stringify(config))
  expect(await run("service", "get", "port")).toEqual({ output: "12345", error: "", code: 0 })
  expect(await Bun.file(path.join(root.path, "config", "service.json")).json()).toEqual(config)
  await Bun.write(file, JSON.stringify({ ...oldInfo, id: "other-owner", url: "http://127.0.0.1:9" }))
  await expect(adopt()).rejects.toThrow("Conflicting prod and shared service registrations")
  expect(await Bun.file(file).json()).toMatchObject({ id: "other-owner" })
  expect((await fetch(new URL("/api/info", old.url))).status).toBe(200)
  old.stop(true)
  const replacement = { ...oldInfo, id: "replacement", url: "http://127.0.0.1:9" }
  await Bun.write(file, JSON.stringify(replacement))
  await Bun.write(legacy, JSON.stringify({ ...oldInfo, pid: 2_147_483_647 }))
  const previousProbes = health.requests
  await adopt()
  expect(await Bun.file(legacy).exists()).toBe(false)
  await adopt()
  expect(health.requests).toBe(previousProbes)
  expect(await Bun.file(file).json()).toEqual(replacement)
})

test("a stale prod registration is not copied into shared discovery", async () => {
  await using root = await tmpdir()
  const legacy = path.join(root.path, "service-prod.json")
  const file = path.join(root.path, "service.json")
  await Bun.write(
    legacy,
    JSON.stringify({ id: "stale", version: "0.0.7", pid: 2_147_483_647, url: "http://127.0.0.1:9" }),
  )
  await Effect.runPromise(ServiceConfig.adoptSharedRegistration(legacy, file).pipe(Effect.provide(NodeServices.layer)))
  expect(await Bun.file(file).exists()).toBe(false)
  expect(await Bun.file(legacy).exists()).toBe(false)
})

test("stop retains an unverified shared owner and migration clears a proven stale registration", async () => {
  await using root = await tmpdir()
  await using fixture = await serviceFixture()
  const unrelated = fixture.spawn("graceful")
  await fixture.waitForFile()
  using unverified = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ pid: unrelated.pid, version: "0.0.7" }, { status: 401 }),
  })
  const legacy = path.join(root.path, "state", "jollicode", "service-prod.json")
  const file = path.join(root.path, "state", "jollicode", "service.json")
  const owner = { pid: unrelated.pid, url: unverified.url.origin, version: "0.0.7", password: "fixture" }
  const text = JSON.stringify(owner)
  await Bun.write(file, text)
  const child = Bun.spawn(
    [
      process.execPath,
      "--define",
      'OPENCODE_CHANNEL:"prod"',
      path.join(import.meta.dir, "../src/index.ts"),
      "service",
      "stop",
    ],
    { env: isolatedEnv(root.path), stdout: "ignore", stderr: "pipe", signal: AbortSignal.timeout(15_000) },
  )
  const [status, error] = await Promise.all([child.exited, new Response(child.stderr).text()])
  expect(status).toBe(1)
  expect(error).toContain("health could not be verified")
  expect(error).toContain(file)
  expect(await Bun.file(file).text()).toBe(text)
  expect(unrelated.exitCode).toBeNull()
  await Bun.write(legacy, text)
  await fs.utimes(legacy, new Date(0), new Date(0))
  const adopt = () =>
    Effect.runPromise(ServiceConfig.adoptSharedRegistration(legacy, file).pipe(Effect.provide(NodeServices.layer)))
  await expect(adopt()).rejects.toThrow("health could not be verified")
  expect(await Bun.file(legacy).exists()).toBe(true)
  await Bun.write(file, JSON.stringify({ ...owner, legacyOwner: true, processIdentity: "previous-process" }))
  await adopt()
  expect(await Bun.file(legacy).exists()).toBe(false)
  expect(await Bun.file(file).exists()).toBe(false)
  expect(unrelated.exitCode).toBeNull()
})

test("an adopted copy without identity is verified again and enriched after recovery", async () => {
  await using root = await tmpdir()
  await using fixture = await serviceFixture()
  const owner = fixture.spawn("graceful", "serve", "--service")
  await fixture.waitForFile()
  const health = { status: 401 }
  using listener = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) =>
      Response.json(
        { version: "0.0.7", pid: owner.pid },
        { status: request.headers.get("authorization") === "Basic " + btoa("opencode:fixture") ? health.status : 401 },
      ),
  })
  const file = path.join(root.path, "service.json")
  const legacy = path.join(root.path, "service-prod.json")
  const info = { id: "old", pid: owner.pid, version: "0.0.7", url: listener.url.origin, password: "fixture" }
  const stop = (legacyOwner?: true) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        yield* fs.writeFileString(file, JSON.stringify({ ...info, legacyOwner }))
        yield* ServiceConfig.ownerChecks.verifyOwner(file, { ...info, legacyOwner })
      }).pipe(Effect.provide(NodeServices.layer)),
    )
  await expect(stop()).rejects.toThrow(file)
  await expect(stop(true)).rejects.toThrow(file)
  expect(owner.exitCode).toBeNull()
  const copy = JSON.stringify({ ...info, legacyOwner: true })
  await Bun.write(legacy, JSON.stringify(info))
  await Bun.write(file, copy)
  const adopt = () =>
    Effect.runPromise(ServiceConfig.adoptSharedRegistration(legacy, file).pipe(Effect.provide(NodeServices.layer)))
  await expect(adopt()).rejects.toThrow("health could not be verified")
  expect(await Bun.file(file).text()).toBe(copy)
  health.status = 200
  await adopt()
  expect(await Bun.file(file).json()).toEqual({
    ...info,
    legacyOwner: true,
    processIdentity: expect.any(String),
  })
})

type RunDatabaseScenario = {
  name: string
  owner: "named" | "adopted" | "hashed" | "pending" | "current"
  status: number
  channel?: string
  db?: string
  reported?: string
  dangling?: boolean
  junction?: string
  standalone?: boolean
  disabled?: boolean
  reused?: boolean
  saved?: string
  stalled?: boolean
  invalidURL?: boolean
  shared?: boolean
  error?: string
}

test.each<RunDatabaseScenario>([
  {
    name: "protects an unreachable named legacy owner",
    owner: "named",
    status: 401,
    error: "health could not be verified",
  },
  { name: "protects a waiting adopted owner", owner: "adopted", status: 503, error: "is starting or stopping" },
  { name: "protects a waiting hashed owner", owner: "hashed", status: 503, error: "is starting or stopping" },
  {
    name: "protects a private channel's database when the hashed legacy owner fails authentication",
    channel: "pr",
    owner: "hashed",
    status: 401,
    error: "health could not be verified",
  },
  { name: "waits for a coordinated replacement", owner: "pending", status: 503, error: "replacement is in progress" },
  { name: "uses memory during a coordinated replacement", owner: "pending", status: 503, db: ":memory:" },
  {
    name: "waits for a registered modern service during startup",
    owner: "current",
    status: 503,
    error: "is starting or stopping",
  },
  // File symlinks can require additional privileges on Windows.
  ...(process.platform === "win32"
    ? []
    : [false, true].map<RunDatabaseScenario>((standalone) => ({
        name: `rejects a dangling database alias with ${standalone ? "--standalone" : "automatic fallback"}`,
        owner: "current",
        status: 503,
        db: "other.db",
        reported: "opening.db",
        dangling: true,
        standalone,
        error: "is starting or stopping",
      }))),
  {
    name: "allows a separate file database during modern service startup",
    owner: "current",
    status: 503,
    db: "other.db",
    reported: "legacy.db",
  },
  {
    name: "protects a starting service's database through a directory alias before its parents exist",
    owner: "current",
    status: 503,
    db: "actual/new/other.db",
    reported: "alias/new/other.db",
    standalone: true,
    junction: "actual",
    error: "is starting or stopping",
  },
  {
    name: "creates missing parents for a separate database during service startup",
    owner: "current",
    status: 503,
    db: "new/nested/other.db",
    reported: "legacy.db",
    standalone: true,
  },
  {
    name: "allows a separate file database after the registered parent directory disappears",
    owner: "current",
    status: 200,
    db: "other.db",
    reported: "removed/a.db",
    standalone: true,
  },
  {
    name: "asks to retry when an identified managed service times out",
    owner: "current",
    status: 200,
    db: "other.db",
    reported: "other.db",
    standalone: true,
    stalled: true,
    error: "did not return a usable health response",
  },
  {
    name: "offers a safe stop when the managed service health protocol is incompatible",
    owner: "current",
    status: 404,
    db: "other.db",
    reported: "other.db",
    standalone: true,
    error: "If the problem persists, run jollicode service stop",
  },
  {
    name: "keeps standalone access to a ready managed database",
    owner: "current",
    status: 200,
    db: "other.db",
    reported: "other.db",
    standalone: true,
  },
  {
    name: "protects the shared database with --standalone",
    owner: "named",
    status: 401,
    standalone: true,
    error: "health could not be verified",
  },
  {
    name: "identifies the recorded database when a legacy service fails authentication",
    owner: "named",
    status: 401,
    db: "other.db",
    reported: "other.db",
    standalone: true,
    error: "health could not be verified",
  },
  {
    name: "identifies the shared default through an alias with the service disabled",
    owner: "named",
    status: 401,
    db: "alias/jollicode.db",
    junction: ".",
    disabled: true,
    error: "health could not be verified",
  },
  {
    name: "keeps legacy ownership precautions when a private run finds an invalid service URL",
    owner: "named",
    status: 401,
    db: "other.db",
    standalone: true,
    invalidURL: true,
    error: "health could not be verified",
  },
  {
    name: "explains uncertainty when a private channel sees a starting service without a recorded path",
    owner: "current",
    channel: "pr",
    status: 503,
    db: "other.db",
    shared: true,
    standalone: true,
    error: "The service did not record its database, so separation",
  },
  { name: "allows memory with a named legacy owner", owner: "named", status: 401, db: ":memory:" },
  {
    name: "recognizes PID reuse from the adopted copy of a named legacy registration",
    owner: "named",
    status: 401,
    db: "other.db",
    reused: true,
    standalone: true,
  },
  {
    name: "allows an independent file when a healthy owner records a different open database",
    owner: "named",
    status: 200,
    db: "other.db",
    reported: "legacy.db",
    standalone: true,
  },
  {
    name: "protects a custom database while its legacy owner is shutting down",
    owner: "named",
    status: 503,
    db: "other.db",
    reported: "other.db",
    error: "is starting or stopping",
  },
  {
    name: "does not infer isolation from a saved DB override when a legacy service times out",
    owner: "named",
    status: 200,
    db: "other.db",
    saved: "legacy.db",
    standalone: true,
    error: "health could not be verified",
    stalled: true,
  },
  {
    name: "directs a healthy legacy DB conflict to service stop",
    owner: "named",
    status: 200,
    db: "other.db",
    saved: "legacy.db",
    standalone: true,
    error: "run jollicode service stop",
  },
])("run $name", async (scenario) => {
  await using root = await tmpdir()
  const channel = scenario.channel ?? "prod"
  const version = scenario.owner === "hashed" ? `0.0.0-${channel}-7` : "0.0.7"
  const request = Promise.withResolvers<Response>()
  const health = { requests: 0 }
  using listener = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      health.requests += 1
      if (scenario.stalled) return request.promise
      // Once the first probe observed startup, this invocation should not fall through to a same-DB stdio server.
      const status = scenario.owner === "current" && health.requests > 1 ? 200 : scenario.status
      return Response.json({ version, pid: process.pid }, { status })
    },
  })
  const state = path.join(root.path, "state", "jollicode")
  const data = path.join(root.path, "data", "jollicode")
  const aliasTarget = scenario.dangling ? scenario.reported : undefined
  if (aliasTarget && scenario.db) {
    await fs.mkdir(data, { recursive: true })
    await fs.symlink(aliasTarget, path.join(data, scenario.db))
  }
  if (scenario.junction) {
    const actual = path.join(data, scenario.junction)
    await fs.mkdir(actual, { recursive: true })
    await fs.symlink(actual, path.join(data, "alias"), "junction")
  }
  const info = {
    id: "old",
    pid: process.pid,
    version,
    url: scenario.invalidURL ? "invalid service URL" : listener.url.origin,
    ...(scenario.reported ? { databasePath: path.join(data, scenario.reported) } : {}),
  }
  const current = path.join(state, ServiceConfig.filename(scenario.shared ? "prod" : channel))
  const legacy = path.join(state, "service-prod.json")
  const hashedName = ServiceConfig.legacyFilename(channel)
  if (!hashedName) throw new Error("Expected a legacy filename")
  const hashed = path.join(state, hashedName)
  const record =
    scenario.owner === "pending" || scenario.owner === "current"
      ? {
          ...info,
          ...(scenario.owner === "pending" ? { pending: true } : {}),
          processIdentity: await processIdentity(process.pid),
        }
      : { ...info, legacyOwner: true, ...(scenario.reused ? { processIdentity: "previous process" } : {}) }
  if (scenario.owner === "named") await Bun.write(legacy, JSON.stringify(info))
  if (scenario.owner === "hashed") await Bun.write(hashed, JSON.stringify(info))
  if (scenario.owner !== "hashed") await Bun.write(current, JSON.stringify(record))
  if (scenario.disabled)
    await Bun.write(path.join(root.path, "config", "service.json"), JSON.stringify({ disabled: true }))
  if (scenario.saved)
    await Bun.write(
      path.join(root.path, "config", "service-prod.json"),
      JSON.stringify({ env: { JOLLICODE_DB: scenario.saved } }),
    )

  const child = Bun.spawn(
    [
      process.execPath,
      "--define",
      `OPENCODE_CHANNEL:${JSON.stringify(channel)}`,
      path.join(import.meta.dir, "../src/index.ts"),
      "run",
      ...(scenario.standalone ? ["--standalone"] : []),
      "--format",
      "json",
      "--model",
      "missing/missing",
      "fixture",
    ],
    {
      env: isolatedEnv(root.path, { JOLLICODE_DB: scenario.db }),
      stdout: "pipe",
      stderr: "pipe",
      signal: AbortSignal.timeout(20_000),
    },
  )
  const [output, error, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  request.resolve(new Response(null, { status: 503 }))
  expect(code, error).toBe(1)
  const event = JSON.parse(output.trim().split("\n").at(-1)!)
  expect(event.type).toBe("error")
  if (!scenario.error) expect(event.sessionID, event.error.message).toMatch(/^ses_/)
  if (scenario.error) {
    expect(event.sessionID).toBe("")
    expect(event.error.message).toContain(scenario.error)

    if (scenario.error === "health could not be verified") {
      expect(event.error.message).toContain("If you confirm that the registered Jolli service has stopped")
      expect(event.error.message).toContain("and no service is using its database")
      expect(event.error.message).toContain("move the stale registration")
      if (scenario.reported)
        expect(event.error.message).toContain(
          `The service registered its database as ${path.join(data, scenario.reported)}`,
        )
      if ((!scenario.db && channel === "prod") || scenario.junction === ".")
        expect(event.error.message).toContain(`${path.join(data, "jollicode.db")} is the default database`)
    }
    if (scenario.error !== "health could not be verified")
      expect(event.error.message).not.toContain("move the stale registration")
    if (scenario.stalled && scenario.owner === "current") {
      expect(event.error.message).toContain("Retry when the service responds")
      expect(event.error.message).not.toContain("OS process manager")
      expect(health.requests).toBe(1)
    }
  }
  if (scenario.invalidURL) {
    expect(health.requests).toBe(0)
    expect(event.error.message).toContain("The service did not record its database, so separation")
  }
  if (scenario.owner === "current" && scenario.status === 503)
    expect(health.requests).toBe(scenario.standalone && !scenario.error ? 0 : 1)
  expect(await Bun.file(path.join(data, "jollicode.db")).exists()).toBe(false)
  expect(await Bun.file(path.join(data, "jollicode-pr.db")).exists()).toBe(false)
  if (aliasTarget) expect(await Bun.file(path.join(data, aliasTarget)).exists()).toBe(false)
  if (scenario.db && scenario.db !== ":memory:")
    expect(await Bun.file(path.join(data, scenario.db)).exists()).toBe(!scenario.error)
  if (scenario.owner === "named") expect(await Bun.file(legacy).json()).toEqual(info)
  if (scenario.owner === "hashed") {
    expect(await Bun.file(current).exists()).toBe(false)
    expect(await Bun.file(hashed).json()).toEqual(info)
  }
  if (scenario.owner !== "hashed") expect(await Bun.file(current).json()).toEqual(record)
})

test("legacy prod cleanup and shared registration acquire the same lock", async () => {
  await using root = await tmpdir()
  const shared = path.join(root.path, "service.json")
  const legacy = path.join(root.path, "service-prod.json")
  await Effect.runPromise(
    ServiceConfig.withRegistrationLock(
      legacy,
      Effect.promise(async () => {
        await expect(
          Flock.acquire(`service-registration:${shared}`, { dir: root.path, timeoutMs: 0, processBound: true }).then(
            (lease) => lease.release(),
          ),
        ).rejects.toBeInstanceOf(Flock.TimeoutError)
      }),
    ),
  )
})

// Node on Linux can rewrite the kernel's argv via process.title.
const node = Bun.which("node")
test.skipIf(process.platform !== "linux" || !node)(
  "stop retains an identityless registration when its live Node process rewrites argv",
  async () => {
    await using root = await tmpdir()
    const child = Bun.spawn(
      [
        node!,
        "-e",
        "process.title = 'jollicode background'; console.log('ready'); process.stdin.resume()",
        "--",
        "serve",
        "--service",
      ],
      { stdin: "pipe", stdout: "pipe", stderr: "inherit", signal: AbortSignal.timeout(10_000) },
    )
    const reader = child.stdout.getReader()
    try {
      expect(new TextDecoder().decode((await reader.read()).value)).toContain("ready")
      expect(await fs.readFile(`/proc/${child.pid}/cmdline`, "utf8")).not.toContain("--service")
      const file = path.join(root.path, "service.json")
      const info = { pid: child.pid, url: "http://127.0.0.1:9" }
      await Bun.write(file, JSON.stringify(info))
      const stopped = Effect.runPromise(
        stop({ file, ...ServiceConfig.ownerChecks }).pipe(Effect.provide(NodeServices.layer)),
      )
      await expect(stopped).rejects.toThrow("health could not be verified")
      expect(await Bun.file(file).json()).toEqual(info)
      expect(child.exitCode).toBeNull()
    } finally {
      reader.releaseLock()
      child.kill()
      await child.exited
    }
  },
)

test.skipIf(process.platform !== "linux")(
  "a proven reused PID does not block real shared service startup",
  async () => {
    await using root = await tmpdir()
    const file = path.join(root.path, "state", "jollicode", "service.json")
    await Bun.write(
      file,
      JSON.stringify({
        pid: process.pid,
        url: "http://127.0.0.1:9",
        legacyOwner: true,
        processIdentity: "previous-process",
      }),
    )
    const child = Bun.spawn(
      [
        process.execPath,
        "--define",
        'OPENCODE_CHANNEL:"prod"',
        path.join(import.meta.dir, "../src/index.ts"),
        "serve",
        "--service",
        "--port",
        "0",
      ],
      { env: isolatedEnv(root.path), stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(20_000) },
    )
    const errors = new Response(child.stderr).text()
    try {
      const output = { text: "" }
      for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
        output.text += chunk
        if (output.text.includes("server listening on ")) break
      }
      if (!output.text.includes("server listening on ")) throw new Error(await errors)
      expect(await Bun.file(file).json()).toMatchObject({ pid: child.pid, processIdentity: expect.any(String) })
    } finally {
      child.kill()
      await child.exited
    }
  },
)

test("uninstall reports partial failure, continues past an unverified owner, and retains the shared cache", async () => {
  await using root = await tmpdir()
  await using fixture = await serviceFixture()
  const owner = fixture.spawn("graceful")
  await fixture.waitForFile()
  const state = path.join(root.path, "state", "jollicode")
  const cache = path.join(root.path, "cache", "jollicode", "keep")
  const protectedFile = path.join(state, "service-a.json")
  const removableFile = path.join(state, "service-z.json")
  await Bun.write(cache, "cached")
  await Bun.write(protectedFile, JSON.stringify({ pid: process.pid, url: "http://127.0.0.1:9", legacyOwner: true }))
  await Bun.write(
    removableFile,
    JSON.stringify({
      ...(await Bun.file(fixture.registration).json()),
      processIdentity: await processIdentity(owner.pid),
    }),
  )
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "../src/index.ts"), "uninstall", "--force"], {
    env: isolatedEnv(root.path),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  expect(stdout + stderr).toContain("Uninstall incomplete")
  expect(status).toBe(1)
  expect(stdout).not.toContain("Done")
  expect(stdout).toContain(protectedFile)
  expect(stdout).toContain("Kept cache")
  expect(await Bun.file(cache).text()).toBe("cached")
  expect(await Bun.file(protectedFile).exists()).toBe(true)
  expect(await Bun.file(removableFile).exists()).toBe(false)
  expect(await owner.exited).toBe(catchesSigterm ? 0 : 1)
})

// Windows services exit on the first signal and never reach the escalation branch.
test.skipIf(!catchesSigterm)(
  "verified legacy stop escalates after the service removes its original registration",
  async () => {
    await using fixture = await serviceFixture()
    const pid = fixture.spawn("lingering", "15000")
    try {
      await fixture.waitForFile()
      await Effect.runPromise(
        accelerate(stop)({ file: fixture.registration, verifyOwner: ServiceConfig.verifyServiceOwner }).pipe(
          Effect.provide(NodeServices.layer),
        ),
      )
      expect(await fixture.signal()).toBe("SIGTERM")
      expect(await pid.exited).toBeGreaterThan(0)
      expect(await Bun.file(fixture.registration).exists()).toBe(false)
    } finally {
      if (pid.exitCode === null) pid.kill("SIGKILL")
    }
  },
)

test("stale-copy cleanup preserves a successor published during the read", async () => {
  await using root = await tmpdir()
  const legacy = path.join(root.path, "service-prod.json")
  const file = path.join(root.path, "service.json")
  const stale = { id: "expired", pid: 2_147_483_647, url: "http://127.0.0.1:9" }
  const successor = { ...stale, id: "new-owner", pid: process.pid }
  await Bun.write(legacy, JSON.stringify(stale))
  await Bun.write(file, JSON.stringify(stale))
  const state = { reads: 0 }
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      yield* ServiceConfig.adoptSharedRegistration(legacy, file).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readFileString: (name, encoding) =>
            fs
              .readFileString(name, encoding)
              .pipe(
                Effect.tap(() =>
                  name === file && ++state.reads === 2
                    ? fs.writeFileString(file, JSON.stringify(successor))
                    : Effect.void,
                ),
              ),
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )
  expect(await Bun.file(file).json()).toEqual(successor)
  expect(await Bun.file(legacy).exists()).toBe(false)
})

test("an unresponsive live legacy prod owner blocks initial adoption", async () => {
  await using root = await tmpdir()
  using server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Promise<Response>(() => {}) })
  const legacy = path.join(root.path, "service-prod.json")
  const file = path.join(root.path, "service.json")
  const owner = { id: "unresponsive-legacy", pid: process.pid, version: "0.0.7", url: server.url.origin }
  await Bun.write(legacy, JSON.stringify(owner))
  await expect(
    Effect.runPromise(ServiceConfig.adoptSharedRegistration(legacy, file).pipe(Effect.provide(NodeServices.layer))),
  ).rejects.toThrow("health could not be verified")
  expect(await Bun.file(file).exists()).toBe(false)
  expect(await Bun.file(legacy).json()).toEqual(owner)
})

test("a concurrent registration wins the exclusive adoption write without failing or being overwritten", async () => {
  await using root = await tmpdir()
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ pid: process.pid, version: "0.0.7" }),
  })
  const legacy = path.join(root.path, "service-prod.json")
  const file = path.join(root.path, "service.json")
  const old = { id: "legacy", pid: process.pid, version: "0.0.7", url: server.url.origin }
  const winner = { ...old, id: "new-registration" }
  await Bun.write(legacy, JSON.stringify(old))
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      yield* ServiceConfig.adoptSharedRegistration(legacy, file).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          // Real filesystem writes: publish the competing registration precisely between the read and wx write.
          writeFileString: (...args: Parameters<typeof fs.writeFileString>) =>
            args[0] === file && args[2]?.flag === "wx"
              ? fs
                  .writeFileString(file, JSON.stringify(winner), { flag: "wx" })
                  .pipe(Effect.andThen(fs.writeFileString(...args)))
              : fs.writeFileString(...args),
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )
  expect(await Bun.file(file).json()).toEqual(winner)
})

it.live("missing service.json returns an empty config and initializes cleanly on first write", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "opencode-service-config-missing-" })
    const config = path.join(root, "config")
    const state = path.join(root, "state")

    yield* Effect.gen(function* () {
      expect(yield* ServiceConfig.read()).toEqual({})
      const created = yield* ServiceConfig.password()
      yield* ServiceConfig.set("port", "4321")
      expect(yield* ServiceConfig.read()).toEqual({ password: created, port: 4321 })
    }).pipe(Effect.provideService(Global.Service, Global.make({ config, state })))
  }).pipe(Effect.provide(NodeServices.layer)),
)

it.live("an ordinary client refuses every configuration change that would stop a live managed service", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "opencode-service-config-managed-" })
    const config = path.join(root, "config")
    const state = path.join(root, "state")
    const file = path.join(config, ServiceConfig.filename())
    const registration = path.join(state, ServiceConfig.filename())
    yield* fs.makeDirectory(config)
    yield* fs.makeDirectory(state)
    const saved = JSON.stringify({ port: 4096, hostname: "127.0.0.1" })
    yield* fs.writeFileString(file, saved)
    // A live process stands in for the managed owner. It is refused from its registration, never signalled.
    const owner = yield* Effect.acquireRelease(
      Effect.sync(() => Bun.spawn(["sleep", "60"], { stdout: "ignore", stderr: "ignore" })),
      (child) => Effect.promise(() => (child.kill(), child.exited)),
    )
    const registered = JSON.stringify({
      id: "managed",
      version: OPENCODE_VERSION,
      url: "http://127.0.0.1:9",
      pid: owner.pid,
      processIdentity: yield* Effect.promise(() => processIdentity(owner.pid)),
      managed: true,
    })
    yield* fs.writeFileString(registration, registered)

    yield* Effect.gen(function* () {
      yield* Effect.forEach(
        [
          ServiceConfig.set("port", "5000"),
          ServiceConfig.set("hostname", "0.0.0.0"),
          ServiceConfig.set("password", "other"),
          ServiceConfig.set("cors", "https://app.example.com"),
          ServiceConfig.set("env", "KEEP", "1"),
          ServiceConfig.set("disabled", "true"),
          ServiceConfig.set("remote", "false"),
          ServiceConfig.unset("port"),
          ServiceConfig.unset("remote"),
        ],
        (change) =>
          Effect.gen(function* () {
            expect(yield* change.pipe(Effect.flip)).toBeInstanceOf(ServiceManagedError)
            expect(yield* fs.readFileString(file)).toBe(saved)
            expect(yield* fs.readFileString(registration)).toBe(registered)
          }),
      )
      expect(owner.exitCode).toBe(null)
    }).pipe(Effect.provideService(Global.Service, Global.make({ config, state })))
  }).pipe(Effect.provide(NodeServices.layer)),
)

it.live("a crashed managed service's registration does not block an ordinary client's configuration change", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "opencode-service-config-crashed-" })
    const config = path.join(root, "config")
    const state = path.join(root, "state")
    const registration = path.join(state, ServiceConfig.filename())
    yield* fs.makeDirectory(config)
    yield* fs.makeDirectory(state)
    const crashed = { id: "managed", version: OPENCODE_VERSION, url: "http://127.0.0.1:9", managed: true }

    yield* Effect.gen(function* () {
      yield* fs.writeFileString(registration, JSON.stringify({ ...crashed, pid: 2_147_483_647 }))
      yield* ServiceConfig.set("port", "5000")
      expect((yield* ServiceConfig.read()).port).toBe(5000)
      expect(yield* fs.exists(registration)).toBe(false)

      yield* fs.writeFileString(registration, JSON.stringify({ ...crashed, pid: 2_147_483_646 }))
      yield* ServiceConfig.set("disabled", "true")
      expect((yield* ServiceConfig.read()).disabled).toBe(true)
      expect(yield* fs.exists(registration)).toBe(false)
    }).pipe(Effect.provideService(Global.Service, Global.make({ config, state })))
  }).pipe(Effect.provide(NodeServices.layer)),
)

it.live("corrupt or unreadable service.json fails cleanly and is never overwritten", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "opencode-service-config-corrupt-" })
    const config = path.join(root, "config")
    const state = path.join(root, "state")
    const file = path.join(config, ServiceConfig.filename())
    const registration = path.join(state, ServiceConfig.filename())
    yield* fs.makeDirectory(config)
    yield* fs.makeDirectory(state)

    const registered = JSON.stringify({ id: "keep-running", url: "http://127.0.0.1:9", pid: 2_147_483_647 })
    yield* fs.writeFileString(registration, registered)

    yield* Effect.gen(function* () {
      const samples = [
        '{"hostname":"0.0.0.0","port":"4096","password":"keep-me","env":{"KEEP":"1"}}\n',
        '{"port": 4096,',
        '{"remote":true,"port":"4096","password":"keep-me"}',
      ]

      yield* Effect.forEach(samples, (raw) =>
        Effect.gen(function* () {
          yield* fs.writeFileString(file, raw)
          const error = yield* ServiceConfig.read().pipe(Effect.flip)
          expect(error).toBeInstanceOf(ServiceConfig.InvalidError)
          expect(error.message).toContain(file)

          yield* Effect.forEach(
            [
              ServiceConfig.password(),
              ServiceConfig.set("port", "4097"),
              ServiceConfig.set("remote", "true"),
              ServiceConfig.unset("port"),
            ],
            (write) =>
              Effect.gen(function* () {
                expect(yield* write.pipe(Effect.flip)).toBeInstanceOf(ServiceConfig.InvalidError)
                expect(yield* fs.readFileString(file)).toBe(raw)
                expect(yield* fs.readFileString(registration)).toBe(registered)
              }),
          )
        }),
      )

      yield* fs.remove(file)
      yield* fs.makeDirectory(file)
      expect(yield* ServiceConfig.set("port", "4097").pipe(Effect.flip)).toMatchObject({ _tag: "PlatformError" })
      expect((yield* fs.stat(file)).type).toBe("Directory")
    }).pipe(Effect.provideService(Global.Service, Global.make({ config, state })))
  }).pipe(Effect.provide(NodeServices.layer)),
)

test("CLI refuses to overwrite an invalid service.json on serve --service while status and stop still work", async () => {
  await using root = await tmpdir()
  const file = path.join(root.path, "config", ServiceConfig.filename())
  const registration = path.join(root.path, "state", "jollicode", ServiceConfig.filename())
  const raw = '{"hostname":"127.0.0.1","port":"4096","password":"keep-me","env":{"KEEP":"1"}}\n'
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.mkdir(path.dirname(registration), { recursive: true })
  await fs.writeFile(file, raw)

  const cli = async (...args: string[]) => {
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "../src/index.ts"), ...args], {
      env: isolatedEnv(root.path),
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    return { stdout: stdout.trim(), stderr: stderr.trim(), exitCode }
  }

  const serve = await cli("serve", "--service")
  expect(serve.exitCode).toBe(1)
  expect(serve.stderr).toContain(`Invalid service config at ${file}`)
  expect(serve.stderr).toContain('["port"]')
  expect(await Bun.file(file).text()).toBe(raw)
  expect(await Bun.file(registration).exists()).toBe(false)

  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ version: OPENCODE_VERSION, pid: 2_147_483_647, urls: [] }),
  })
  const url = server.url.origin
  await fs.writeFile(
    registration,
    JSON.stringify({ id: "running", version: OPENCODE_VERSION, url, pid: 2_147_483_647 }),
  )

  expect(await cli("service", "status")).toEqual({ stdout: url, stderr: "", exitCode: 0 })
  expect(await cli("service", "stop")).toEqual({ stdout: "", stderr: "", exitCode: 0 })
  expect(await Bun.file(registration).exists()).toBe(false)
  expect(await Bun.file(file).text()).toBe(raw)
})
