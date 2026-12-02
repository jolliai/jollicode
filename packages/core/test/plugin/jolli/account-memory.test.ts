import { expect } from "bun:test"
import { Effect } from "effect"
import { AbsolutePath } from "@opencode/core/schema"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { JolliAccountMemory } from "../../../src/plugin/jolli/account-memory.js"
import { tempGlobalLayer } from "../../fixture/global.js"
import { offlineModels } from "../../fixture/models.js"
import { tmpdirScoped } from "../../fixture/tmpdir.js"
import { it } from "../../lib/effect.js"

it.live("two Locations share assignment and assistant invalidation for the host", () =>
  Effect.gen(function* () {
    const first = Location.Ref.make({ directory: AbsolutePath.make((yield* tmpdirScoped()).path) })
    const second = Location.Ref.make({ directory: AbsolutePath.make((yield* tmpdirScoped()).path) })
    const layer = AppNodeBuilder.build(LayerNode.group([LocationServiceMap.node, JolliAccountMemory.node]), [
      Global.node.replace(tempGlobalLayer),
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      offlineModels,
    ])
    yield* Effect.gen(function* () {
      const locations = yield* LocationServiceMap.Service
      const read = (ref: Location.Ref) =>
        Effect.gen(function* () {
          const location = yield* Location.Service
          expect(location.directory).toBe(ref.directory)
          return yield* JolliAccountMemory.Service
        }).pipe(Effect.provide(locations.get(ref)), Effect.scoped)

      const one = yield* read(first)
      const two = yield* read(second)
      expect(one).toBe(two)
      one.assignments.putList("test-student", [], 100)
      expect(two.assignments.list("test-student", 100)).toEqual([])
      yield* locations.invalidate(first)
      expect((yield* read(second)).assignments.list("test-student", 100)).toEqual([])
      two.reset()
      expect((yield* read(first)).assignments.list("test-student", 100)).toBeUndefined()
    }).pipe(Effect.provide(layer), Effect.scoped)
  }),
)
