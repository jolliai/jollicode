import { expect, test } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Scope } from "effect"
import { TestClock } from "effect/testing"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { DesktopCliState } from "./desktop-cli-state"

const cli = { version: "2.0.0", command: ["opencode-cli"], binary: "opencode-cli" }

const eperm = new Error("EPERM: operation not permitted, copyfile")

test.each([
  { name: "fails", failure: Effect.fail(eperm) },
  { name: "dies", failure: Effect.die(eperm) },
])("a lookup that $name is looked up again by the next caller, and a success is kept", async (row) => {
  const calls = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const calls = { count: 0 }
        const gate = yield* Deferred.make<void>()

        const lookup = yield* DesktopCliState.make(
          Effect.suspend(() => {
            calls.count++

            return calls.count === 1 ? Deferred.await(gate).pipe(Effect.andThen(row.failure)) : Effect.succeed(cli)
          }),
        )

        const resolve = lookup.resolve
        expect(lookup.peek()).toBeUndefined()

        // The background service and the plugin host both ask at boot; on dev the shared failure stuck for both.
        const first = yield* Effect.forkChild(Effect.exit(resolve), { startImmediately: true })
        const second = yield* Effect.forkChild(Effect.exit(resolve), { startImmediately: true })
        yield* Deferred.succeed(gate, undefined)
        expect(Exit.isFailure(yield* Fiber.join(first))).toBe(true)
        expect(Exit.isFailure(yield* Fiber.join(second))).toBe(true)

        expect(yield* resolve).toEqual(cli)
        expect(yield* resolve).toEqual(cli)
        expect(lookup.peek()).toEqual(cli)
        expect(calls.count).toBe(2)

        return calls.count
      }),
    ),
  )

  expect(calls).toBe(2)
})

test("a caller that gives up does not interrupt the lookup another caller waits on", async () => {
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>()
        const lookup = yield* DesktopCliState.make(Deferred.await(gate).pipe(Effect.as(cli)))
        const resolve = lookup.resolve
        const leaving = yield* Effect.forkChild(resolve, { startImmediately: true })
        const staying = yield* Effect.forkChild(resolve, { startImmediately: true })

        yield* Fiber.interrupt(leaving)
        yield* Deferred.succeed(gate, undefined)

        return yield* Fiber.join(staying)
      }),
    ),
  )

  expect(result).toEqual(cli)
})

test("a plugin times out without cancelling the service's staged copy", async () => {
  const resources = await mkdtemp(path.join(os.tmpdir(), "desktop-cli-"))

  try {
    await Bun.write(path.join(resources, "jollicode-cli.version"), "2.4.3")
    await Effect.runPromise(
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>()
        const lookup = yield* DesktopCliState.make(Deferred.await(gate).pipe(Effect.as(cli)))

        const plugins = yield* DesktopCliState.forPlugins(
          { platform: "win32", packaged: true, resources },
          lookup.resolve,
        )

        const waiting = plugins.resolveServiceCommand(new AbortController().signal).catch((error: Error) => error)
        const service = yield* Effect.forkChild(lookup.resolve, { startImmediately: true })

        yield* TestClock.adjust("60 seconds")
        expect(yield* Effect.promise(() => waiting)).toMatchObject({
          name: "TimeoutError",
          message: expect.stringContaining("1m"),
        })
        yield* Deferred.succeed(gate, undefined)
        expect(yield* Fiber.join(service)).toBe(cli)
        expect(yield* Effect.promise(plugins.resolveServiceCommand)).toEqual(cli.command)
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    )
  } finally {
    await rm(resources, { recursive: true, force: true })
  }
})

test("closing the scope interrupts the lookup in flight and starts none after", async () => {
  const calls = { count: 0 }
  const scope = Scope.makeUnsafe()

  const lookup = await Effect.runPromise(
    DesktopCliState.make(
      Effect.suspend(() => {
        calls.count++

        return Effect.never
      }),
    ).pipe(Scope.provide(scope)),
  )

  const resolve = lookup.resolve

  const waiting = Effect.runFork(resolve)
  await Effect.runPromise(Effect.yieldNow)
  await Effect.runPromise(Scope.close(scope, Exit.void))

  expect(Exit.hasInterrupts(await Effect.runPromise(Fiber.await(waiting)))).toBe(true)
  expect(Exit.hasInterrupts(await Effect.runPromise(Effect.exit(resolve)))).toBe(true)
  expect(calls.count).toBe(1)
  expect(lookup.peek()).toBeUndefined()
})

test("boot shares the verified CLI, then each cached lookup checks the staged bytes again", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const loaded = yield* Deferred.make<void>()
        const checks: string[] = []

        const verified = {
          ...cli,
          validate: async () => {
            checks.push("revalidate")
          },
        }

        const lookup = yield* DesktopCliState.make(Deferred.await(loaded).pipe(Effect.as(verified)))
        const service = yield* Effect.forkChild(lookup.resolve, { startImmediately: true })
        const plugins = yield* Effect.forkChild(lookup.resolve, { startImmediately: true })
        yield* Deferred.succeed(loaded, undefined)
        expect(yield* Fiber.join(service)).toBe(verified)
        expect(yield* Fiber.join(plugins)).toBe(verified)
        expect(checks).toEqual([])
        yield* lookup.resolve
        yield* lookup.resolve
        expect(checks).toEqual(["revalidate", "revalidate"])
      }),
    ),
  )
})

test.each([
  { platform: "win32", packaged: true, bundled: true },
  { platform: "win32", packaged: false, bundled: false },
  { platform: "linux", packaged: true, bundled: false },
  { platform: "darwin", packaged: true, bundled: false },
] as const)("plugin CLI on $platform (packaged=$packaged) selects the correct executable", async (build) => {
  const resources = await mkdtemp(path.join(os.tmpdir(), "desktop-cli-"))

  try {
    await Bun.write(path.join(resources, "jollicode-cli.version"), "2.4.3\n")
    const binary = path.join(resources, "opencode-cli.exe")
    const command = build.packaged ? [path.join("staged", "opencode-cli.exe")] : ["bun", "run", "src/index.ts"]
    const resolved = { version: cli.version, command }
    const calls: string[] = []

    const plugins = await Effect.runPromise(
      DesktopCliState.forPlugins(
        { ...build, resources },
        Effect.sync(() => {
          calls.push("resolve")

          return resolved
        }),
      ),
    )

    expect(plugins.cli).toEqual(
      build.bundled
        ? { version: "2.4.3", command: [binary], binary, development: false }
        : { ...resolved, development: !build.packaged },
    )
    expect(calls).toHaveLength(build.bundled ? 0 : 1)
    expect(await plugins.resolveServiceCommand(new AbortController().signal)).toEqual(command)
  } finally {
    await rm(resources, { recursive: true, force: true })
  }
})
