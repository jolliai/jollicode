import { Location } from "@opencode-ai/core/location"
import { LocationServiceMap } from "@opencode-ai/core/location-services"
import { Pty } from "@opencode-ai/core/pty"
import { LocationTrust } from "@opencode-ai/core/project/trust-location"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import path from "path"
import { disposeInstance } from "../../src/effect/instance-registry"
import { LocationTrustReload } from "../../src/server/location-trust"
import { tmpdirScoped } from "../fixture/fixture"
import { trustProject, trustStoreLayer } from "../fixture/trust"
import { testEffect } from "../lib/effect"

const it = testEffect(
  Layer.mergeAll(LocationTrustReload.locations, trustStoreLayer, LayerNode.compile(CrossSpawnSpawner.node)),
)

it.live("a location takes up new trust when its instance is loaded again, and stays open otherwise", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped({ git: true })
    yield* Effect.promise(() => Bun.write(path.join(directory, "jollicode.json"), `{"shell":"/bin/zsh"}`))
    const locations = yield* LocationServiceMap.Service
    const guard = LocationTrust.Service.pipe(
      Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory) }))),
    )
    const first = yield* guard
    expect(first.state()).toBe("restricted")
    yield* Effect.promise(() => disposeInstance(directory))
    expect(yield* guard).toBe(first)

    yield* trustProject(directory)
    expect((yield* guard).state()).toBe("restricted")
    yield* Effect.promise(() => disposeInstance(directory))
    expect((yield* guard).state()).toBe("trusted")
  }),
)

const unlessWindows = process.platform === "win32" ? it.live.skip : it.live

unlessWindows("terminals go on in a location that opens again, and end with one that is closed", () =>
  Effect.gen(function* () {
    const ref = Location.Ref.make({ directory: AbsolutePath.make(yield* tmpdirScoped({ git: true })) })
    const locations = yield* LocationServiceMap.Service
    const guard = LocationTrust.Service.pipe(Effect.provide(locations.get(ref)))
    const list = Pty.Service.use((pty) => pty.list()).pipe(Effect.provide(locations.get(ref)))
    const create = Pty.Service.use((pty) => pty.create({ command: "/bin/sh", args: ["-c", "sleep 60"] })).pipe(
      Effect.provide(locations.get(ref)),
    )
    const first = yield* guard
    const terminal = yield* create
    // Twice, because the instance and the location each notice a change of trust.
    yield* locations.reopen(ref)
    yield* locations.reopen(ref)
    expect((yield* list).map((item) => item.id)).toEqual([terminal.id])
    expect(yield* guard).not.toBe(first)

    yield* locations.invalidate(ref)
    expect(yield* list).toEqual([])

    // Also one that waits for its location to open again.
    const waiting = yield* create
    yield* locations.reopen(ref)
    yield* locations.invalidate(ref)
    expect(yield* list).toEqual([])
    yield* Effect.sleep("200 millis")
    for (const pid of [terminal.pid, waiting.pid]) expect(() => process.kill(pid, 0)).toThrow()
  }),
)
