import { describe, expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { InstanceRef } from "../../src/effect/instance-ref"
import { registerDisposer } from "../../src/effect/instance-registry"
import { InstanceBootstrap } from "../../src/project/bootstrap"
import { InstanceStore } from "../../src/project/instance-store"
import { tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

let bootstrapRun: Effect.Effect<void> = Effect.void
let bootstrapOutdated: Effect.Effect<void> = Effect.never
const noopBootstrap = Layer.succeed(
  InstanceBootstrap.Service,
  InstanceBootstrap.Service.of({
    run: Effect.suspend(() => bootstrapRun),
    outdated: (reopen) => Effect.suspend(() => bootstrapOutdated).pipe(Effect.andThen(reopen)),
  }),
)

const it = testEffect(
  LayerNode.compile(LayerNode.group([InstanceStore.node, CrossSpawnSpawner.node]), [
    [InstanceStore.bootstrapNode, noopBootstrap],
  ]),
)

const setBootstrap = (run: Effect.Effect<void>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      bootstrapRun = run
    }),
    () =>
      Effect.sync(() => {
        bootstrapRun = Effect.void
      }),
  )

const setOutdated = (outdated: Effect.Effect<void>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      bootstrapOutdated = outdated
    }),
    () =>
      Effect.sync(() => {
        bootstrapOutdated = Effect.never
      }),
  )

const registerDisposerScoped = (disposer: (directory: string) => Promise<void>) =>
  Effect.acquireRelease(
    Effect.sync(() => registerDisposer(disposer)),
    (off) => Effect.sync(off),
  )

describe("InstanceStore", () => {
  it.live("loads instance context", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      const ctx = yield* store.load({ directory: dir })

      expect(ctx.directory).toBe(dir)
      expect(ctx.worktree).toBe(dir)
    }),
  )

  it.live("runs bootstrap with InstanceRef provided", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      let initializedDirectory: string | undefined

      yield* setBootstrap(
        Effect.gen(function* () {
          initializedDirectory = (yield* InstanceRef)?.directory
        }),
      )
      yield* store.load({ directory: dir })

      expect(initializedDirectory).toBe(dir)
    }),
  )

  it.live("loads an instance again once it is outdated, and no other", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const other = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      const outdated = yield* Deferred.make<void>()
      const loaded: string[] = []
      yield* setBootstrap(
        Effect.gen(function* () {
          loaded.push((yield* InstanceRef)?.directory ?? "")
        }),
      )
      yield* setOutdated(
        Effect.gen(function* () {
          const first = (yield* InstanceRef)?.directory === dir && loaded.length === 1
          return yield* first ? Deferred.await(outdated) : Effect.never
        }),
      )
      const before = yield* store.load({ directory: dir })
      yield* store.load({ directory: other })
      expect(loaded).toEqual([dir, other])
      yield* Deferred.succeed(outdated, undefined)
      while (loaded.length < 3) yield* Effect.sleep("2 millis")
      expect(loaded).toEqual([dir, other, dir])
      expect(yield* store.load({ directory: dir })).not.toBe(before)
      expect(loaded).toHaveLength(3)
    }),
  )

  it.live("stops watching an instance that is closed or loaded again", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      const watch = () => ({ started: Deferred.makeUnsafe<void>(), ended: Deferred.makeUnsafe<void>() })
      const watches = [watch(), watch()]
      const waiting = [...watches]
      yield* setOutdated(
        Effect.suspend(() => {
          const next = waiting.shift()
          if (!next) return Effect.die(new Error("watched once too often"))
          return Deferred.succeed(next.started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.succeed(next.ended, undefined)),
          )
        }),
      )
      yield* store.load({ directory: dir })
      yield* Deferred.await(watches[0].started)
      yield* store.reload({ directory: dir })
      yield* Deferred.await(watches[0].ended)
      yield* Deferred.await(watches[1].started)
      expect(Deferred.isDoneUnsafe(watches[1].ended)).toBe(false)
      yield* store.disposeDirectory(dir)
      yield* Deferred.await(watches[1].ended)
    }),
  )

  it.live("closes while an instance is loading, for the first time or again", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const close = Effect.fnUntraced(function* (loads: number) {
        const outdated = yield* Deferred.make<void>()
        const loading = yield* Deferred.make<void>()
        const count = { value: 0 }
        yield* setOutdated(Deferred.await(outdated))
        yield* setBootstrap(
          Effect.suspend(() => {
            count.value++
            if (count.value < loads) return Effect.void
            return Deferred.succeed(loading, undefined).pipe(Effect.andThen(Effect.never))
          }),
        )
        yield* Effect.gen(function* () {
          const store = yield* InstanceStore.Service
          yield* store.load({ directory: dir }).pipe(Effect.forkScoped)
          yield* Deferred.succeed(outdated, undefined)
          yield* Deferred.await(loading)
        }).pipe(
          Effect.scoped,
          Effect.provide(LayerNode.compile(InstanceStore.node, [[InstanceStore.bootstrapNode, noopBootstrap]]), {
            local: true,
          }),
          Effect.timeout("5 seconds"),
        )
      })
      yield* close(1)
      yield* close(2)
    }),
  )

  it.live("reopens an instance once, and not one that was replaced meanwhile", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      const reasons: string[] = []
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          registerDisposer(async (directory, reason) => void (directory === dir && reasons.push(reason))),
        ),
        (off) => Effect.sync(off),
      )
      const first = yield* store.load({ directory: dir })
      yield* store.reopen(first)
      const second = yield* store.load({ directory: dir })
      expect(second).not.toBe(first)
      yield* store.reopen(first)
      expect(yield* store.load({ directory: dir })).toBe(second)
      expect(reasons).toEqual(["reopened"])
      yield* store.disposeDirectory(dir)
      yield* store.reopen(second)
      expect(reasons).toEqual(["reopened", "closed"])
    }),
  )

  it.live("caches loaded instance context by directory", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      let initialized = 0

      yield* setBootstrap(
        Effect.sync(() => {
          initialized++
        }),
      )
      const first = yield* store.load({ directory: dir })
      const second = yield* store.load({ directory: dir })

      expect(second).toBe(first)
      expect(initialized).toBe(1)
    }),
  )

  it.live("dedupes concurrent loads while init is in flight", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      let initialized = 0

      yield* setBootstrap(
        Effect.gen(function* () {
          initialized++
          yield* Deferred.succeed(started, undefined)
          yield* Deferred.await(release)
        }),
      )
      const first = yield* store.load({ directory: dir }).pipe(Effect.forkScoped)

      yield* Deferred.await(started)

      yield* setBootstrap(
        Effect.sync(() => {
          initialized++
        }),
      )
      const second = yield* store.load({ directory: dir }).pipe(Effect.forkScoped)

      expect(initialized).toBe(1)
      yield* Deferred.succeed(release, undefined)

      const [firstCtx, secondCtx] = yield* Effect.all([Fiber.join(first), Fiber.join(second)])
      expect(secondCtx).toBe(firstCtx)
      expect(initialized).toBe(1)
    }),
  )

  it.live("removes failed loads from the cache", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      let attempts = 0

      yield* setBootstrap(
        Effect.sync(() => {
          attempts++
          throw new Error("init failed")
        }),
      )
      const failed = yield* store.load({ directory: dir }).pipe(
        Effect.as(false),
        Effect.catchCause(() => Effect.succeed(true)),
      )

      expect(failed).toBe(true)

      yield* setBootstrap(
        Effect.sync(() => {
          attempts++
        }),
      )
      const ctx = yield* store.load({ directory: dir })

      expect(ctx.directory).toBe(dir)
      expect(attempts).toBe(2)
    }),
  )

  it.live("reload replaces the cached context", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service

      const first = yield* store.load({ directory: dir })
      const second = yield* store.reload({ directory: dir })
      const cached = yield* store.load({ directory: dir })

      expect(second).not.toBe(first)
      expect(cached).toBe(second)
    }),
  )

  it.live("stale dispose does not delete an in-flight reload", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      const reloading = yield* Deferred.make<void>()
      const releaseReload = yield* Deferred.make<void>()
      const disposed: Array<string> = []
      yield* registerDisposerScoped(async (directory) => {
        disposed.push(directory)
      })

      const first = yield* store.load({ directory: dir })
      yield* setBootstrap(
        Effect.gen(function* () {
          yield* Deferred.succeed(reloading, undefined)
          yield* Deferred.await(releaseReload)
        }),
      )
      const reload = yield* store.reload({ directory: dir }).pipe(Effect.forkScoped)

      yield* Deferred.await(reloading)
      const staleDispose = yield* store.dispose(first).pipe(Effect.forkScoped)
      yield* Deferred.succeed(releaseReload, undefined)

      const second = yield* Fiber.join(reload)
      yield* Fiber.join(staleDispose)

      expect(disposed).toEqual([dir])
      expect(yield* store.load({ directory: dir })).toBe(second)
    }),
  )

  it.live("dedupes concurrent disposeAll calls", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      const disposing = yield* Deferred.make<void>()
      const releaseDispose = yield* Deferred.make<() => void>()
      const disposed: Array<string> = []
      yield* registerDisposerScoped((directory) => {
        disposed.push(directory)
        Deferred.doneUnsafe(disposing, Effect.void)
        return new Promise<void>((resolve) => {
          Deferred.doneUnsafe(releaseDispose, Effect.succeed(resolve))
        })
      })

      yield* store.load({ directory: dir })
      const first = yield* store.disposeAll().pipe(Effect.forkScoped)
      yield* Deferred.await(disposing)
      const release = yield* Deferred.await(releaseDispose)
      const second = yield* store.disposeAll().pipe(Effect.forkScoped)

      expect(disposed).toEqual([dir])
      yield* Effect.sync(release)
      yield* Effect.all([Fiber.join(first), Fiber.join(second)])
      expect(disposed).toEqual([dir])
    }),
  )

  it.live("re-arms disposeAll after completion", () =>
    Effect.gen(function* () {
      const dir1 = yield* tmpdirScoped({ git: true })
      const dir2 = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      const disposed: Array<string> = []
      yield* registerDisposerScoped(async (directory) => {
        disposed.push(directory)
      })

      yield* store.load({ directory: dir1 })
      yield* store.disposeAll()
      expect(disposed).toEqual([dir1])

      yield* store.load({ directory: dir2 })
      yield* store.disposeAll()
      expect(disposed).toEqual([dir1, dir2])
    }),
  )
})
