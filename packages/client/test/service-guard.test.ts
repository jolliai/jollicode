import { expect, spyOn, test } from "bun:test"
import { NodeFileSystem } from "@effect/platform-node"
import { Effect, FileSystem, PlatformError } from "effect"
import { mkdirSync, writeFileSync } from "node:fs"
import { Service } from "../src/effect/service"
import { PtyHandoff } from "../src/pty-handoff"
import { ServiceProbe, matchesRegistration, same } from "../src/service-probe"
import { ensure, restart, stop } from "../src/promise/service"
import {
  ServiceGatewayPinError,
  ServiceManagedError,
  ServiceVersionError,
  type EnsureOptions,
  type Info,
  type RestartOptions,
  type StopOptions,
} from "../src/service"
import { catchesSigterm, serviceFixture, stoppedExitCode } from "./fixture/service-fixture"
import { processIdentity } from "../../util/src/flock"
import { accelerate } from "./fixture/service-timing"

const clients = [
  {
    name: "Effect",
    ensure: (options?: EnsureOptions) =>
      Effect.runPromise(Service.ensure(options).pipe(Effect.provide(NodeFileSystem.layer))),
    restart: (options?: RestartOptions) =>
      Effect.runPromise(Service.restart(options).pipe(Effect.provide(NodeFileSystem.layer))),
    stop: (options?: StopOptions) =>
      Effect.runPromise(Service.stop(options).pipe(Effect.provide(NodeFileSystem.layer))),
  },
  { name: "Promise", ensure, restart, stop },
]

test("Effect ensure checks the selected ready owner before replacing it", async () => {
  await using fixture = await serviceFixture()
  const existing = fixture.spawn("managed", "2")
  await fixture.waitForFile()
  const before = await Bun.file(fixture.registration).json()
  const error = new Error("Old service policy was refused")
  const checked: string[] = []
  await expect(
    Effect.runPromise(
      Service.ensure({
        file: fixture.registration,
        version: "2.1.0-next.1",
        managed: true,
        command: [],
        verifyReadyReplacement: (endpoint) =>
          Effect.sync(() => checked.push(endpoint.url)).pipe(Effect.andThen(Effect.fail(error))),
      }).pipe(Effect.provide(NodeFileSystem.layer)),
    ),
  ).rejects.toBe(error)
  expect(checked).toEqual([before.url])
  expect(await Bun.file(fixture.registration).json()).toEqual(before)
  expect(existing.exitCode).toBeNull()
})

test("Effect restart keeps a live managed owner whose policy it cannot check", async () => {
  await using fixture = await serviceFixture()
  const existing = fixture.spawn("managed-hanging")
  await fixture.waitForFile()
  const before = await Bun.file(fixture.registration).text()
  const checked: string[] = []
  await expect(
    Effect.runPromise(
      Service.restart({
        file: fixture.registration,
        managed: true,
        command: [],
        verifyReadyReplacement: (endpoint) => Effect.sync(() => checked.push(endpoint.url)),
        // The owner's process is still the registered one.
        verifyOwner: () => Effect.succeed(true),
      }).pipe(Effect.provide(NodeFileSystem.layer)),
    ),
  ).rejects.toThrow("Could not verify the managed service before replacement.")
  expect(checked).toEqual([])
  expect(await Bun.file(fixture.registration).text()).toBe(before)
  expect(existing.exitCode).toBeNull()
})

test("Effect ensure preserves the successor when registration changes during a ready policy check", async () => {
  await using fixture = await serviceFixture()
  await using next = await serviceFixture()
  const existing = fixture.spawn("managed", "1")
  const successor = next.spawn("managed-compatible")
  await fixture.waitForFile()
  await next.waitForFile()
  const before = await Bun.file(fixture.registration).json()
  const after = await Bun.file(next.registration).json()
  const checked: string[] = []
  const endpoint = await Effect.runPromise(
    Service.ensure({
      file: fixture.registration,
      version: "2.1.0-next.1",
      managed: true,
      command: [],
      verifyReadyReplacement: (owner) =>
        Effect.promise(async () => {
          checked.push(owner.url)
          await Bun.write(fixture.registration, JSON.stringify(after))
        }),
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  )
  expect(checked).toEqual([before.url])
  expect(endpoint.url).toBe(after.url)
  expect(await Bun.file(fixture.registration).json()).toEqual(after)
  expect(existing.exitCode).toBeNull()
  expect(successor.exitCode).toBeNull()
})

test.each(clients)("$name leaves a pinned owner running when the new command has no pin", async (client) => {
  await using fixture = await serviceFixture()
  const existing = fixture.spawn("pinned")
  await fixture.waitForFile()
  const before = await Bun.file(fixture.registration).text()
  const options = { file: fixture.registration, version: "2.1.0-next.1", command: [] }
  await expect(client.ensure(options)).rejects.toBeInstanceOf(ServiceGatewayPinError)
  await expect(client.restart(options)).rejects.toBeInstanceOf(ServiceGatewayPinError)
  expect(await Bun.file(fixture.registration).text()).toBe(before)
  expect(existing.exitCode).toBeNull()
  await client.stop({ file: fixture.registration })
  expect(await existing.exited).toBe(stoppedExitCode)
})

async function publishTicket(file: string, directory: string, source: Info) {
  const expiresAt = Date.now() + 30_000
  await Bun.write(
    file + ".pty-handoff",
    JSON.stringify({
      source,
      expiresAt,
      handoff: { directory, instanceID: source.id, ticket: "old", expiresAt },
    }),
  )
}

test.each(clients)("$name restart recovers a pinned registration after its process exits", async (client) => {
  await using fixture = await serviceFixture()
  const old = fixture.spawn("pinned")
  await fixture.waitForFile()
  old.kill("SIGKILL")
  await old.exited
  const source = await Bun.file(fixture.registration).json()
  expect(source).toMatchObject({ pid: old.pid, gatewayPinned: true })
  await publishTicket(fixture.registration, fixture.directory, source)

  const endpoint = await accelerate(client.restart)({
    file: fixture.registration,
    command: fixture.command("environment"),
  })
  const next = await Bun.file(fixture.registration).json()
  fixture.track(next.pid)
  expect(next.pid).not.toBe(old.pid)
  expect(await Bun.file(fixture.registration + ".handoff").text()).toBe("null")
  expect(next.gatewayPinned).toBeUndefined()
  expect(endpoint.url).toBe(next.url)
})

test.each(clients)("$name timeout recovery drops a dead pin owner and its terminal ticket", async (client) => {
  await using fixture = await serviceFixture()
  // A closed port may time out on Windows. Keep a nonresponding endpoint independent of the dead PID.
  const endpoint = fixture.spawn("hanging")
  await fixture.waitForFile()
  const old = fixture.spawn("failed")
  await old.exited
  const file = fixture.registration
  const source = { ...(await Bun.file(file).json()), pid: old.pid, gatewayPinned: true }
  await Bun.write(file, JSON.stringify(source))
  await publishTicket(file, fixture.directory, source)
  const next = await accelerate(client.ensure)(
    { file, command: fixture.command("environment") },
    { spawnDelay: 10_000 },
  )
  expect(await Bun.file(file + ".requests").text()).toBe((endpoint.pid + "\n").repeat(3))
  expect(await Bun.file(file + ".handoff").text()).toBe("null")
  expect(next.url).not.toBe(source.url)
  expect((await Bun.file(file).json()).url).toBe(next.url)
})

test("Effect reports a pinned registration removal failure after three probes", async () => {
  await using fixture = await serviceFixture()
  fixture.spawn("hanging")
  await fixture.waitForFile()
  const file = fixture.registration
  const info = { ...(await Bun.file(file).json()), gatewayPinned: true, processIdentity: "previous start" }
  await Bun.write(file, JSON.stringify(info))
  const denied = PlatformError.systemError({
    _tag: "PermissionDenied",
    module: "FileSystem",
    method: "remove",
    pathOrDescriptor: file,
  })
  const fs = await Effect.runPromise(FileSystem.FileSystem.pipe(Effect.provide(NodeFileSystem.layer)))
  const options = { file, command: fixture.command("environment") }
  using probes = spyOn(ServiceProbe, "probeResult")
  const result = await Effect.runPromise(
    accelerate(Service.ensure)(options, { promiseTimeout: 2_000 }).pipe(
      Effect.provideService(FileSystem.FileSystem, { ...fs, remove: () => Effect.fail(denied) }),
      Effect.flip,
    ),
  )
  expect(result).toBe(denied)
  expect(probes).toHaveBeenCalledTimes(3)
  expect(await fixture.starts()).toEqual([])
  expect(await Bun.file(file).json()).toEqual(info)
})

test.each(clients)("$name keeps a dead registration if its readable ticket cannot be removed", async (client) => {
  await using fixture = await serviceFixture()
  fixture.spawn("hanging")
  await fixture.waitForFile()
  const old = fixture.spawn("failed")
  await old.exited
  const file = fixture.registration
  const source = { ...(await Bun.file(file).json()), pid: old.pid, gatewayPinned: true }
  await Bun.write(file, JSON.stringify(source))
  await publishTicket(file, fixture.directory, source)
  const ticket = await Bun.file(file + ".pty-handoff").text()
  // Deny only the ticket deletion. The registration and ticket remain readable.
  using clear = spyOn(PtyHandoff, "clear").mockRejectedValue(new Error("ticket locked"))
  const options = { file, command: fixture.command("environment"), gatewayPinned: true }
  await expect(accelerate(client.ensure)(options)).rejects.toThrow()
  expect(await fixture.starts()).toEqual([])
  expect(await Bun.file(file).json()).toEqual(source)
  await expect(client.restart(options)).rejects.toThrow()
  expect(await fixture.starts()).toEqual([])
  expect(await Bun.file(file).json()).toEqual(source)
  expect(await Bun.file(file + ".pty-handoff").text()).toBe(ticket)
  expect(clear).toHaveBeenCalledTimes(2)
})

test.each(clients)("$name recovers a dead pin owner even if the ticket path is a directory", async (client) => {
  await using fixture = await serviceFixture()
  fixture.spawn("hanging")
  await fixture.waitForFile()
  const old = fixture.spawn("failed")
  await old.exited
  const file = fixture.registration
  const source = { ...(await Bun.file(file).json()), pid: old.pid, gatewayPinned: true }
  await Bun.write(file, JSON.stringify(source))
  mkdirSync(file + ".pty-handoff")
  const next = await accelerate(client.ensure)({ file, command: fixture.command("environment") })
  expect(next.url).not.toBe(source.url)
  expect(await Bun.file(file + ".handoff").text()).toBe("null")
})

test.each(clients)(
  "$name protects a hung pin owner but never signals a reused PID",
  async (client) => {
    await using fixture = await serviceFixture()
    const other = fixture.spawn("hanging")
    await fixture.waitForFile()
    const file = fixture.registration
    const identity = await processIdentity(other.pid)
    expect(identity).toBeTruthy()
    const source = { ...(await Bun.file(file).json()), gatewayPinned: true, processIdentity: identity }
    await Bun.write(file, JSON.stringify(source))
    const options = { file, command: fixture.command("environment") }
    const ensure = accelerate(client.ensure)
    const timing = { spawnDelay: 10_000 }
    await expect(ensure(options, timing)).rejects.toBeInstanceOf(ServiceGatewayPinError)
    expect(await Bun.file(file).json()).toEqual(source)
    // Keep the PID alive but make the registration refer to a different start identity.
    const reused = { ...source, processIdentity: identity + "0" }
    await Bun.write(file, JSON.stringify(reused))
    await expect(ensure({ ...options, managed: true }, timing)).rejects.toBeInstanceOf(ServiceManagedError)
    expect(await Bun.file(file).json()).toEqual(reused)
    for (const action of [ensure, accelerate(client.restart)]) {
      await Bun.write(file, JSON.stringify(reused))
      const next = await action({ ...options, pty: "handoff" }, timing)
      expect(next.url).not.toBe(source.url)
      expect(other.exitCode).toBeNull()
      expect(other.signalCode).toBeNull()
      expect(await fixture.signal()).toBeUndefined()
      expect(await Bun.file(file + ".handoff-request").exists()).toBe(false)
      expect(await Bun.file(file + ".handoff").text()).toBe("null")
    }
  },
  20_000,
)

test("an unreadable start identity does not authorize recovery of a live pinned process", async () => {
  const info = { pid: process.pid, url: "http://localhost", gatewayPinned: true, processIdentity: "recorded" } as const
  using lookup = spyOn(ServiceProbe, "processIdentity").mockResolvedValue(undefined)
  expect(await ServiceProbe.recovery(info, { gatewayPinned: true })).toBeInstanceOf(Error)
  expect(lookup).toHaveBeenCalledWith(info.pid)
})

test("a pinned process that exits during the identity lookup is gone on the first attempt", async () => {
  await using fixture = await serviceFixture()
  const old = fixture.spawn("pinned")
  await fixture.waitForFile()
  const info = { ...(await Bun.file(fixture.registration).json()), processIdentity: "recorded" }
  using lookup = spyOn(ServiceProbe, "processIdentity").mockImplementation(async () => {
    old.kill("SIGKILL")
    await old.exited
    return undefined
  })
  expect(await ServiceProbe.recovery(info, { gatewayPinned: true })).toBe("exited")
  expect(lookup).toHaveBeenCalledWith(old.pid)
})

test.each(clients)("$name refuses pinned recovery when the live PID has no recorded identity", async (client) => {
  await using fixture = await serviceFixture()
  await using unrelated = await serviceFixture()
  fixture.spawn("hanging")
  const other = unrelated.spawn("compatible")
  await fixture.waitForFile()
  await unrelated.waitForFile()
  const file = fixture.registration
  const source = { ...(await Bun.file(file).json()), pid: other.pid, gatewayPinned: true }
  await Bun.write(file, JSON.stringify(source))
  await publishTicket(file, fixture.directory, source)
  const ticket = await Bun.file(file + ".pty-handoff").text()
  const options = { file, command: fixture.command("environment"), gatewayPinned: true, pty: "handoff" as const }
  // Even when the spawn delay has expired, no contender should start before ownership is verified.
  await expect(accelerate(client.ensure)(options, { spawnDelay: 0 })).rejects.toThrow("verify")
  await expect(client.restart(options)).rejects.toThrow("verify")
  expect(other.exitCode).toBeNull()
  expect(other.signalCode).toBeNull()
  expect(await unrelated.signal()).toBeUndefined()
  expect(await Bun.file(file).json()).toEqual(source)
  expect(await Bun.file(file + ".pty-handoff").text()).toBe(ticket)
  expect(await fixture.starts()).toEqual([])
})

test.each(clients)(
  "$name can replace a verified unresponsive pinned owner with a pinned command",
  async (client) => {
    await using fixture = await serviceFixture()
    const old = fixture.spawn("hanging")
    await fixture.waitForFile()
    const file = fixture.registration
    const source = {
      ...(await Bun.file(file).json()),
      gatewayPinned: true,
      processIdentity: await processIdentity(old.pid),
    }
    expect(source.processIdentity).toBeTruthy()
    await Bun.write(file, JSON.stringify(source))
    await publishTicket(file, fixture.directory, source)
    const next = await accelerate(client.ensure)(
      { file, gatewayPinned: true, command: fixture.command("environment") },
      { spawnDelay: 10_000 },
    )
    expect(await old.exited).toBe(stoppedExitCode)
    expect(next.url).not.toBe(source.url)
    expect(await Bun.file(file + ".handoff").text()).toBe("null")
  },
  15_000,
)

for (const action of ["ensure", "restart"] as const) {
  test.each(clients.flatMap((client) => ["matching", "unknown"].map((identity) => ({ ...client, identity }))))(
    `$name ${action} rediscovers a takeover during the SIGTERM check (identity=$identity)`,
    async (client) => {
      await using fixture = await serviceFixture()
      await using successor = await serviceFixture()
      const old = fixture.spawn("hanging")
      const next = successor.spawn("compatible")
      await fixture.waitForFile()
      await successor.waitForFile()
      const file = fixture.registration
      const info = { ...(await Bun.file(file).json()), gatewayPinned: true, processIdentity: "first" }
      await Bun.write(file, JSON.stringify(info))
      const after = await Bun.file(successor.registration).json()
      await publishTicket(successor.registration, successor.directory, after)
      const ticket = await Bun.file(successor.registration + ".pty-handoff").text()
      using lookup = spyOn(ServiceProbe, "processIdentity")
        .mockResolvedValueOnce("first")
        .mockImplementation(async () => {
          writeFileSync(file, JSON.stringify(after))
          writeFileSync(file + ".pty-handoff", ticket)
          return client.identity === "matching" ? "first" : undefined
        })
      const endpoint = accelerate(client[action])({ file, gatewayPinned: true, command: [] })
      await expect(endpoint).resolves.toMatchObject({ url: after.url })
      expect(lookup).toHaveBeenCalledTimes(2)
      expect(await Bun.file(file).json()).toEqual(after)
      expect(await Bun.file(file + ".pty-handoff").text()).toBe(ticket)
      expect(await fixture.signal()).toBeUndefined()
      expect(old.exitCode).toBeNull()
      expect(old.signalCode).toBeNull()
      expect(next.exitCode).toBeNull()
    },
  )
}

for (const signal of ["SIGTERM", "SIGKILL"] as const) {
  // Windows has no catchable SIGTERM, so it cannot exercise escalation.
  test.skipIf(signal === "SIGKILL" && !catchesSigterm).each(clients)(
    `$name refuses an unreadable identity before ${signal}`,
    async (client) => {
      await using fixture = await serviceFixture()
      const old = fixture.spawn("hanging", "ignore-term")
      try {
        await fixture.waitForFile()
        const file = fixture.registration
        const info = { ...(await Bun.file(file).json()), gatewayPinned: true, processIdentity: "first" }
        await Bun.write(file, JSON.stringify(info))
        using lookup = spyOn(ServiceProbe, "processIdentity").mockResolvedValueOnce("first")
        if (signal === "SIGKILL") lookup.mockResolvedValueOnce("first")
        lookup.mockResolvedValue(undefined)
        await expect(
          accelerate(client.ensure)({ file, command: fixture.command("environment"), gatewayPinned: true }),
        ).rejects.toThrow()
        expect(lookup).toHaveBeenCalledTimes(signal === "SIGKILL" ? 3 : 2)
        expect(await fixture.signal()).toBe(signal === "SIGKILL" ? "SIGTERM" : undefined)
        expect(old.exitCode).toBeNull()
        expect(old.signalCode).toBeNull()
        expect(await fixture.starts()).toEqual([])
        expect(await Bun.file(file).json()).toEqual(info)
      } finally {
        old.kill("SIGKILL")
        await old.exited
      }
    },
  )
}

test.each(clients)("$name rechecks pinned identity before SIGTERM", async (client) => {
  await using fixture = await serviceFixture()
  const old = fixture.spawn("hanging")
  await fixture.waitForFile()
  const file = fixture.registration
  const info = { ...(await Bun.file(file).json()), gatewayPinned: true, processIdentity: "first" }
  await Bun.write(file, JSON.stringify(info))
  using lookup = spyOn(ServiceProbe, "processIdentity").mockResolvedValueOnce("first").mockResolvedValue("second")
  await accelerate(client.ensure)({ file, command: fixture.command("environment"), gatewayPinned: true })
  expect(old.exitCode).toBeNull()
  expect(old.signalCode).toBeNull()
  expect(await fixture.signal()).toBeUndefined()
  expect(lookup).toHaveBeenCalledTimes(2)
})

// Windows terminates the process immediately on SIGTERM, so it cannot exercise escalation.
test.skipIf(!catchesSigterm).each(clients)("$name rechecks pinned identity before SIGKILL", async (client) => {
  await using fixture = await serviceFixture()
  const old = fixture.spawn("hanging", "ignore-term")
  try {
    await fixture.waitForFile()
    const file = fixture.registration
    const info = { ...(await Bun.file(file).json()), gatewayPinned: true, processIdentity: "first" }
    await Bun.write(file, JSON.stringify(info))
    using lookup = spyOn(ServiceProbe, "processIdentity")
      .mockResolvedValueOnce("first")
      .mockResolvedValueOnce("first")
      .mockResolvedValue("second")
    await accelerate(client.ensure)({ file, command: fixture.command("environment"), gatewayPinned: true })
    expect(await fixture.signal()).toBe("SIGTERM")
    expect(old.exitCode).toBeNull()
    expect(old.signalCode).toBeNull()
    expect(lookup).toHaveBeenCalledTimes(3)
  } finally {
    old.kill("SIGKILL")
    await old.exited
  }
})

// On Windows SIGTERM cannot leave a live, unregistered process.
test.skipIf(!catchesSigterm).each(clients)(
  "$name escalates a verified pin owner after it unregisters",
  async (client) => {
    await using fixture = await serviceFixture()
    const old = fixture.spawn("lingering", "15000")
    try {
      await fixture.waitForFile()
      const file = fixture.registration
      const identity = await processIdentity(old.pid)
      expect(identity).toBeTruthy()
      await Bun.write(
        file,
        JSON.stringify({ ...(await Bun.file(file).json()), gatewayPinned: true, processIdentity: identity }),
      )
      await accelerate(client.restart)({ file, gatewayPinned: true, command: fixture.command("environment") })
      expect(await Bun.file(file + ".unregistered").exists()).toBe(true)
      expect(old.signalCode).toBe("SIGKILL")
    } finally {
      old.kill("SIGKILL")
      await old.exited
    }
  },
)

test("Desktop timeout recovery never signals the process that reused a pinned PID", async () => {
  await using fixture = await serviceFixture()
  const other = fixture.spawn("hanging")
  await fixture.waitForFile()
  const file = fixture.registration
  const before = await Bun.file(file).json()
  await Bun.write(file, JSON.stringify({ ...before, gatewayPinned: true, processIdentity: "previous start" }))
  const next = await accelerate(ensure)(
    { file, command: fixture.command("environment"), coordinatedReplacement: true, gatewayPinned: true },
    { spawnDelay: 10_000 },
  )
  expect(next.url).not.toBe(before.url)
  expect(other.exitCode).toBeNull()
  expect(other.signalCode).toBeNull()
  expect(await fixture.signal()).toBeUndefined()
})

test.each(clients)(
  "$name rediscovers a successor before starting a replacement for a dead pin owner",
  async (client) => {
    await using fixture = await serviceFixture()
    await using successor = await serviceFixture()
    fixture.spawn("hanging")
    successor.spawn("compatible")
    await fixture.waitForFile()
    await successor.waitForFile()
    const file = fixture.registration
    const before = await Bun.file(file).json()
    const after = await Bun.file(successor.registration).json()
    await Bun.write(file, JSON.stringify({ ...before, gatewayPinned: true, processIdentity: "previous start" }))
    await publishTicket(file, fixture.directory, after)
    const endpoint = await accelerate(client.ensure)(
      {
        file,
        command: [],
        allowReplacement: () => {
          // Another service takes over after the last probe, before stale-owner cleanup.
          writeFileSync(file, JSON.stringify(after))
          return true
        },
      },
      { spawnDelay: 10_000 },
    )
    expect(endpoint.url).toBe(after.url)
    expect(await Bun.file(file).json()).toEqual(after)
    expect(await Bun.file(file + ".pty-handoff").exists()).toBe(true)
  },
)

test("registration checks distinguish start identities and both replacement policy flags", () => {
  const info = { id: "same", pid: 42, url: "http://localhost", processIdentity: "first" }
  const reused = { ...info, processIdentity: "second" }
  expect(same(info, reused)).toBe(false)
  expect(matchesRegistration(info, reused)).toBe(false)
  expect(matchesRegistration(info, { ...info, managed: true })).toBe(false)
  expect(matchesRegistration(info, { ...info, gatewayPinned: true })).toBe(false)
  expect(matchesRegistration(info, { ...info })).toBe(true)
})

test.each(clients)("$name rediscovers a successor when the previous pin owner cannot be verified", async (client) => {
  await using fixture = await serviceFixture()
  await using successor = await serviceFixture()
  const old = fixture.spawn("hanging")
  const next = successor.spawn("compatible")
  await fixture.waitForFile()
  await successor.waitForFile()
  const file = fixture.registration
  const before = { ...(await Bun.file(file).json()), gatewayPinned: true }
  expect(before.processIdentity).toBeUndefined()
  const after = await Bun.file(successor.registration).json()
  await publishTicket(file, successor.directory, after)
  const ticket = await Bun.file(file + ".pty-handoff").text()
  for (const action of [accelerate(client.ensure), accelerate(client.restart)]) {
    await Bun.write(file, JSON.stringify(before))
    const endpoint = await action({
      file,
      command: [],
      gatewayPinned: true,
      allowReplacement: () => {
        // The selected registration changes before the identity check returns its error.
        writeFileSync(file, JSON.stringify(after))
        return true
      },
    })
    expect(endpoint.url).toBe(after.url)
    expect(await Bun.file(file).json()).toEqual(after)
    expect(await Bun.file(file + ".pty-handoff").text()).toBe(ticket)
    expect(old.exitCode).toBeNull()
    expect(next.exitCode).toBeNull()
  }
})

test.each(clients.flatMap((client) => [true, false].map((pinned) => ({ ...client, pinned }))))(
  "$name preserves a successor's ticket during timeout recovery (pinned=$pinned)",
  async (client) => {
    await using fixture = await serviceFixture()
    await using successor = await serviceFixture()
    const old = fixture.spawn("hanging")
    const next = successor.spawn("compatible")
    await fixture.waitForFile()
    await successor.waitForFile()
    const file = fixture.registration
    const before = {
      ...(await Bun.file(file).json()),
      gatewayPinned: client.pinned || undefined,
      processIdentity: await processIdentity(old.pid),
    }
    expect(before.processIdentity).toBeTruthy()
    const after = await Bun.file(successor.registration).json()
    await Bun.write(file, JSON.stringify(before))
    await publishTicket(successor.registration, successor.directory, after)
    const ticket = await Bun.file(successor.registration + ".pty-handoff").text()
    const takeover = Promise.withResolvers<void>()
    // Publish once after the third probe, before the client resumes from its recovery check.
    const published = takeover.promise.then(() => {
      writeFileSync(file, JSON.stringify(after))
      writeFileSync(file + ".pty-handoff", ticket)
    })
    const starts: string[] = []
    const endpoint = await accelerate(client.ensure)(
      {
        file,
        gatewayPinned: true,
        command: fixture.command("record-start"),
        onStart: (reason) => starts.push(reason),
        allowReplacement: () => {
          takeover.resolve()
          return true
        },
      },
      { spawnDelay: 10_000 },
    )
    await published
    expect(endpoint.url).toBe(after.url)
    expect(await Bun.file(file).json()).toEqual(after)
    expect(await Bun.file(file + ".pty-handoff").text()).toBe(ticket)
    expect(starts).toEqual([])
    expect(old.exitCode).toBeNull()
    expect(next.exitCode).toBeNull()
    expect(await Bun.file(file + ".started").exists()).toBe(false)
  },
  10_000,
)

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
