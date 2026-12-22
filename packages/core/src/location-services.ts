import { Effect, Layer, LayerMap, Scope } from "effect"
import { AgentV2 } from "./agent"
import { AISDK } from "./aisdk"
import { Catalog } from "./catalog"
import { CommandV2 } from "./command"
import { Config } from "./config"
import { LayerNode } from "./effect/layer-node"
import { Node } from "./effect/app-node"
import { FileMutation } from "./file-mutation"
import { FileSystem } from "./filesystem"
import { FileSystemSearch } from "./filesystem/search"
import { Watcher } from "./filesystem/watcher"
import { Image } from "./image"
import { Integration } from "./integration"
import { Location } from "./location"
import { LocationMutation } from "./location-mutation"
import { LocationServiceMap } from "./location-service-map"
import { PermissionV2 } from "./permission"
import { PluginV2 } from "./plugin"
import { PluginInternal } from "./plugin/internal"
import { Policy } from "./policy"
import { ProjectCopy } from "./project/copy"
import { LocationTrust } from "./project/trust-location"
import { Pty } from "./pty"
import { PtyStore } from "./pty/store"
import { QuestionV2 } from "./question"
import { Reference } from "./reference"
import { ReferenceGuidance } from "./reference/guidance"
import * as SessionRunnerLLM from "./session/runner/llm"
import { SessionRunnerModel } from "./session/runner/model"
import { SessionTodo } from "./session/todo"
import { SkillV2 } from "./skill"
import { SkillGuidance } from "./skill/guidance"
import { Snapshot } from "./snapshot"
import { SystemContextBuiltIns } from "./system-context/builtins"
import { SystemContextRegistry } from "./system-context/registry"
import { BuiltInTools } from "./tool/builtins"
import { ReadToolFileSystem } from "./tool/read-filesystem"
import { ToolRegistry } from "./tool/registry"
import { ToolOutputStore } from "./tool-output-store"

export { LocationServiceMap } from "./location-service-map"

const IDLE = "60 minutes"

export const locationServices = LayerNode.group([
  Location.node,
  LocationTrust.node,
  Policy.node,
  Config.node,
  AgentV2.node,
  CommandV2.node,
  Reference.node,
  Integration.node,
  Catalog.node,
  AISDK.node,
  PluginV2.node,
  PluginInternal.node,
  ProjectCopy.node,
  ProjectCopy.refreshNode,
  FileSystemSearch.node,
  FileSystem.node,
  Watcher.node,
  PtyStore.node,
  Pty.node,
  SkillV2.node,
  SystemContextRegistry.node,
  SystemContextBuiltIns.node,
  LocationMutation.node,
  FileMutation.node,
  PermissionV2.node,
  ToolOutputStore.node,
  ToolRegistry.node,
  ToolRegistry.toolsNode,
  Image.node,
  SkillGuidance.node,
  ReferenceGuidance.node,
  SessionTodo.node,
  QuestionV2.node,
  ReadToolFileSystem.node,
  BuiltInTools.node,
  SessionRunnerModel.node,
  Snapshot.node,
  SessionRunnerLLM.node,
])

export type LocationServices = LayerNode.Output<typeof locationServices>
export type LocationError = LayerNode.Error<typeof locationServices>

export function buildLocationServiceMap(
  replacements: LayerNode.Replacements = [],
): Layer.Layer<LocationServiceMap.Service> {
  return Layer.effect(
    LocationServiceMap.Service,
    Effect.gen(function* () {
      const scope = yield* Scope.Scope
      type Lease = { readonly terminals: PtyStore.Interface; passedOn: boolean }
      const leases = new Map<string, Lease>()
      /** Terminals that wait for their location to open again. */
      const waiting = new Map<string, { readonly terminals: PtyStore.Interface }>()
      yield* Effect.addFinalizer(() => Effect.sync(() => waiting.forEach((entry) => PtyStore.close(entry.terminals))))
      const key = (ref: Location.Ref) => JSON.stringify([ref.directory, ref.workspaceID])

      const terminals = (ref: Location.Ref) =>
        Layer.effect(
          PtyStore.Service,
          Effect.acquireRelease(
            Effect.sync((): Lease => {
              const lease = { terminals: waiting.get(key(ref))?.terminals ?? PtyStore.make(), passedOn: false }
              waiting.delete(key(ref))
              leases.set(key(ref), lease)
              return lease
            }),
            (lease) =>
              Effect.sync(() => {
                if (leases.get(key(ref)) === lease) leases.delete(key(ref))
                if (!lease.passedOn) PtyStore.close(lease.terminals)
              }),
          ).pipe(Effect.map((lease) => lease.terminals)),
        )

      const end = (ref: Location.Ref) =>
        Effect.sync(() => {
          const entry = waiting.get(key(ref))
          if (!entry) return
          waiting.delete(key(ref))
          PtyStore.close(entry.terminals)
        })

      const reopen = Effect.fnUntraced(function* (ref: Location.Ref) {
        const lease = leases.get(key(ref))
        if (lease && !lease.passedOn) {
          lease.passedOn = true
          const entry = { terminals: lease.terminals }
          waiting.set(key(ref), entry)
          // As long as an unused location stays open, and longer while someone looks at one of the terminals.
          yield* Effect.gen(function* () {
            while (true) {
              yield* Effect.sleep(IDLE)
              // The location opened again, and may even wait once more with a time of its own.
              if (waiting.get(key(ref)) !== entry) return
              if (![...entry.terminals.sessions.values()].some((session) => session.subscribers.size)) break
            }
            yield* end(ref)
          }).pipe(Effect.forkIn(scope))
        }
        yield* locations.invalidate(ref)
      })

      const locations: LayerMap.LayerMap<Location.Ref, LocationServices, LocationError> = yield* LayerMap.make(
        (ref: Location.Ref) => {
          const allReplacements = replacements.concat([
            [Location.node, Location.boundNode(ref)],
            [PtyStore.node, terminals(ref)],
          ])
          // Apply replacements during hoist, not afterward: replacements can
          // introduce new tagged dependencies (Location.boundNode depends on
          // Project), and the hoist walk is the only pass that can still slice
          // those back out.
          const location = LayerNode.hoist(locationServices, Node.tags.values.global, allReplacements)

          // What a location holds was built from its project. Once that lost or regained its trust, the next use opens
          // it again.
          const follow = Effect.gen(function* () {
            const trust = yield* LocationTrust.Service
            yield* Effect.raceFirst(trust.lost, trust.recovered).pipe(
              // Not from the location's own scope, which this may close.
              Effect.andThen(reopen(ref).pipe(Effect.forkIn(scope))),
              Effect.forkScoped,
            )
          })

          return Layer.effectDiscard(follow).pipe(
            Layer.provideMerge(LayerNode.compile(location.node)),
            Layer.fresh,
            Layer.tap(() =>
              Effect.logInfo("booting location services", {
                directory: ref.directory,
                workspaceID: ref.workspaceID,
              }),
            ),
            Layer.provide(LayerNode.compile(location.hoisted)),
          )
        },
        { idleTimeToLive: IDLE },
      )
      return LocationServiceMap.Service.of({
        ...locations,
        reopen,
        invalidate: (ref) => end(ref).pipe(Effect.andThen(locations.invalidate(ref))),
      })
    }),
  )
}

// This is temporary for backwards compatibility
export const locationServiceMapLayer = buildLocationServiceMap()
