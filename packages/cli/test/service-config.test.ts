import { NodeServices } from "@effect/platform-node"
import { Global } from "@opencode/util/global"
import { expect, test } from "bun:test"
import { Effect, FileSystem } from "effect"
import fs from "node:fs/promises"
import path from "node:path"
import { ServiceConfig } from "../src/services/service-config"
import { OPENCODE_VERSION } from "../src/version"
import { it } from "../../core/test/lib/effect"
import { isolatedEnv } from "./fixture/environment"
import { tmpdir } from "./fixture/tmpdir"
import { Service } from "@opencode/client/service"
import { serviceFixture } from "../../client/test/fixture/service-fixture"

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
  const health = { status: 200, requests: 0 }
  using old = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => {
      health.requests += 1
      return Response.json({ version: "0.0.7", pid: process.pid, urls: [] }, { status: health.status })
    },
  })
  const legacy = path.join(root.path, "state", "jollicode", "service-prod.json")
  const file = path.join(root.path, "state", "jollicode", "service.json")
  const oldInfo = { id: "prod-owner", version: "0.0.7", pid: process.pid, url: old.url.origin, password: "fixture" }
  await Bun.write(legacy, JSON.stringify(oldInfo))
  const adopt = () =>
    Effect.runPromise(ServiceConfig.adoptSharedRegistration(legacy, file).pipe(Effect.provide(NodeServices.layer)))
  await Promise.all([adopt(), adopt()])
  expect(await Bun.file(file).json()).toEqual(oldInfo)
  expect(await Bun.file(legacy).json()).toEqual(oldInfo)
  const probes = health.requests
  await adopt()
  expect(health.requests).toBe(probes)
  await Bun.write(file, "{broken")
  await adopt()
  expect(await Bun.file(file).json()).toEqual(oldInfo)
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
      { env: isolatedEnv(root.path), stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(15_000) },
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
  health.status = 200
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
