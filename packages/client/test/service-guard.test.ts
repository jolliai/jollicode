import { expect, test } from "bun:test"
import { NodeFileSystem } from "@effect/platform-node"
import { Effect } from "effect"
import { Service } from "../src/effect/service"
import { ensure, restart, stop } from "../src/promise/service"
import {
  ServiceManagedError,
  ServiceVersionError,
  type EnsureOptions,
  type RestartOptions,
  type StopOptions,
} from "../src/service"
import { serviceFixture, stoppedExitCode } from "./fixture/service-fixture"
import { accelerate } from "./fixture/service-timing"

const clients = [
  {
    name: "Effect",
    ensure: (options: EnsureOptions) =>
      Effect.runPromise(Service.ensure(options).pipe(Effect.provide(NodeFileSystem.layer))),
    restart: (options: RestartOptions) =>
      Effect.runPromise(Service.restart(options).pipe(Effect.provide(NodeFileSystem.layer))),
    stop: (options: StopOptions) => Effect.runPromise(Service.stop(options).pipe(Effect.provide(NodeFileSystem.layer))),
  },
  { name: "Promise", ensure, restart, stop },
]

test.each(clients)("$name timeout recovery leaves an unmanaged owner to a managed launcher", async (client) => {
  await using fixture = await serviceFixture()
  const existing = fixture.spawn("hanging")
  await fixture.waitForFile()
  const before = await Bun.file(fixture.registration).text()
  await expect(
    accelerate(client.ensure)(
      { file: fixture.registration, version: "old-client", managed: true, command: [] },
      { requestTimeout: 20, pollInterval: 1 },
    ),
  ).rejects.toBeInstanceOf(ServiceManagedError)
  expect(await Bun.file(fixture.registration).text()).toBe(before)
  expect(existing.exitCode).toBeNull()
})

test.each(clients)(
  "$name restart leaves a service on the other side of the managed launcher running",
  async (client) => {
    for (const [mode, managed] of [
      ["managed", false],
      ["compatible", true],
    ] as const) {
      await using fixture = await serviceFixture()
      const existing = fixture.spawn(mode)
      await fixture.waitForFile()
      const before = await Bun.file(fixture.registration).text()
      await expect(client.restart({ file: fixture.registration, managed, command: [] })).rejects.toBeInstanceOf(
        ServiceManagedError,
      )
      expect(await Bun.file(fixture.registration).text()).toBe(before)
      expect(existing.exitCode).toBeNull()
    }
  },
)

test.each(clients)("$name keeps a managed service on an automatic stop but not an explicit one", async (client) => {
  await using fixture = await serviceFixture()
  const existing = fixture.spawn("managed")
  await fixture.waitForFile()
  await client.stop({ file: fixture.registration, keepManaged: true })
  expect(existing.exitCode).toBeNull()
  expect(await Bun.file(fixture.registration).exists()).toBe(true)
  await client.stop({ file: fixture.registration })
  expect(await existing.exited).toBe(stoppedExitCode)
})

test.each(clients)(
  "$name keeps a newer owner across ensure/restart and refuses incompatible replacement",
  async (client) => {
    await using fixture = await serviceFixture()
    const existing = fixture.spawn("compatible")
    await fixture.waitForFile()
    const before = await Bun.file(fixture.registration).json()
    const options = {
      file: fixture.registration,
      version: (version: string) => version.startsWith("2."),
      allowReplacement: () => false,
      command: [],
    }
    expect((await client.ensure(options)).url).toBe(before.url)
    const reused: (string | undefined)[] = []
    expect((await client.restart({ ...options, onReuse: (version) => reused.push(version) })).url).toBe(before.url)
    expect(reused).toEqual([before.version])
    await expect(client.ensure({ ...options, version: "incompatible" })).rejects.toBeInstanceOf(ServiceVersionError)
    await expect(client.restart({ ...options, version: "incompatible" })).rejects.toBeInstanceOf(ServiceVersionError)
    await expect(client.stop({ ...options, preventAutomaticRestart: true })).rejects.toBeInstanceOf(ServiceVersionError)
    expect(await Bun.file(fixture.registration + ".stopped").exists()).toBe(false)
    expect((await client.ensure({ ...options, reconnect: true })).url).toBe(before.url)
    expect(await Bun.file(fixture.registration).json()).toEqual(before)
    expect(await (await fetch(new URL("/api/info", before.url))).json()).toMatchObject({ pid: existing.pid })
    expect(existing.exitCode).toBeNull()
  },
)

test.each(clients)("$name timeout recovery does not kill an owner outside the replacement policy", async (client) => {
  await using fixture = await serviceFixture()
  const existing = fixture.spawn("hanging")
  await fixture.waitForFile()
  const before = await Bun.file(fixture.registration).text()
  await expect(
    accelerate(client.ensure)(
      {
        file: fixture.registration,
        version: "old-client",
        allowReplacement: () => false,
        command: [],
      },
      { requestTimeout: 20, pollInterval: 1 },
    ),
  ).rejects.toBeInstanceOf(ServiceVersionError)
  expect(await Bun.file(fixture.registration).text()).toBe(before)
  expect(existing.exitCode).toBeNull()
})

test.each(clients)(
  "$name restart does not report reuse when a protected registration's process has died",
  async (client) => {
    await using fixture = await serviceFixture()
    const old = fixture.spawn("graceful")
    await fixture.waitForFile()
    const before = await Bun.file(fixture.registration).json()
    old.kill()
    await old.exited
    await Bun.write(fixture.registration, JSON.stringify(before))
    const reused: (string | undefined)[] = []
    const endpoint = await accelerate(client.restart)({
      file: fixture.registration,
      allowReplacement: () => false,
      command: fixture.command("graceful"),
      onReuse: (version) => reused.push(version),
    })
    const after = await Bun.file(fixture.registration).json()
    fixture.track(after.pid)
    expect(after.pid).not.toBe(before.pid)
    expect(endpoint.url).toBe(after.url)
    expect(reused).toEqual([])
  },
)

test.each(clients.flatMap((client) => ["clear", "handoff"].map((pty) => ({ ...client, pty }) as const)))(
  "$name explicit restart uses $pty terminal policy",
  async (client) => {
    await using fixture = await serviceFixture()
    const existing = fixture.spawn("handoff")
    await fixture.waitForFile()
    const endpoint = await accelerate(client.restart)({
      file: fixture.registration,
      ...(client.pty === "handoff" ? { pty: "handoff" } : {}),
      command: fixture.command("environment"),
    })
    const after = await Bun.file(fixture.registration).json()
    fixture.track(after.pid)
    expect(endpoint.url).toBe(after.url)
    expect(after.pid).not.toBe(existing.pid)
    expect(await Bun.file(fixture.registration + ".contender").text()).toBe("1")
    expect(await existing.exited).toBe(stoppedExitCode)
    expect(await Bun.file(fixture.registration + ".prepared").exists()).toBe(client.pty === "handoff")
    expect(await Bun.file(fixture.registration + ".handoff").text()).toBe(
      client.pty === "clear" ? "null" : await Bun.file(fixture.registration + ".prepared").text(),
    )
  },
)

test.each(clients)("$name can restart its own version and elect one replacement", async (client) => {
  await using fixture = await serviceFixture()
  const existing = fixture.spawn("graceful")
  await fixture.waitForFile()
  const endpoint = await accelerate(client.restart)({
    file: fixture.registration,
    version: "test",
    allowReplacement: (version) => version === "test",
    command: fixture.command("graceful"),
  })
  const after = await Bun.file(fixture.registration).json()
  fixture.track(after.pid)
  expect(endpoint.url).toBe(after.url)
  expect(after.pid).not.toBe(existing.pid)
  expect(await existing.exited).toBe(stoppedExitCode)
})
