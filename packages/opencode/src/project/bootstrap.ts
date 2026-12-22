import { makeGlobalNode } from "@opencode-ai/core/effect/app-node"
import { Agent } from "../agent/agent"
import { Plugin } from "../plugin"
import { Format } from "../format"
import { LSP } from "@/lsp/lsp"
import { Snapshot } from "../snapshot"
import { InstanceTrust } from "./instance-trust"
import * as Project from "./project"
import * as Vcs from "./vcs"
import { InstanceState } from "@/effect/instance-state"
import { SessionRunState } from "@/session/run-state"
import { ShareNext } from "@/share/share-next"
import { Effect, Exit, Layer } from "effect"
import { Config } from "@/config/config"
import { Service } from "./bootstrap-service"

export { Service } from "./bootstrap-service"
export type { Interface } from "./bootstrap-service"

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    // Yield each bootstrap dep at layer init so `run` itself has R = never.
    // InstanceStore imports only the lightweight tag from bootstrap-service.ts,
    // so it can depend on bootstrap without importing this implementation graph.
    const agents = yield* Agent.Service
    const config = yield* Config.Service
    const format = yield* Format.Service
    const lsp = yield* LSP.Service
    const plugin = yield* Plugin.Service
    const project = yield* Project.Service
    const sessions = yield* SessionRunState.Service
    const shareNext = yield* ShareNext.Service
    const snapshot = yield* Snapshot.Service
    const trust = yield* InstanceTrust.Service
    const vcs = yield* Vcs.Service

    const run = Effect.gen(function* () {
      const ctx = yield* InstanceState.context
      yield* Effect.logInfo("bootstrapping", { directory: ctx.directory })
      // everything depends on config so eager load it for nice traces
      yield* config.get()
      // Plugin can mutate config so it has to be initialized before anything else.
      yield* plugin.init()
      // Each service self-manages its own slow work via Effect.forkScoped against
      // its per-instance state scope. We just await materialization here.
      yield* Effect.forEach(
        [lsp, shareNext, format, vcs, snapshot, project],
        (s) => s.init().pipe(Effect.catchCause((cause) => Effect.logWarning("init failed", { cause }))),
        { concurrency: "unbounded", discard: true },
      ).pipe(Effect.withSpan("InstanceBootstrap.init"))
    }).pipe(Effect.withSpan("InstanceBootstrap"))

    const outdated = Effect.fn("InstanceBootstrap.outdated")(function* (reopen: Effect.Effect<void>) {
      const guard = yield* trust.get()
      const loss = yield* Effect.raceFirst(guard.lost, guard.recovered)
      if (!loss) {
        yield* Effect.logInfo("project is trusted after all, now that the database can be read")
        return yield* sessions.quiet(reopen)
      }
      yield* Effect.logInfo("project lost its trust", { loss })
      // Changed files only take away what the project allowed, so replies go on, provided that the settings to go on with
      // can be built. Without them, or when the user withdrew their trust, everything stops.
      const usable = loss === "changed" && Exit.isSuccess(yield* agents.list().pipe(Effect.exit))
      if (usable) return yield* sessions.quiet(reopen)
      return yield* sessions.stop(
        loss === "revoked"
          ? "Stopped because this project is no longer trusted."
          : "Stopped because the settings of this project changed and could not be read.",
        reopen,
      )
    })

    return Service.of({ run, outdated })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer: layer,
  deps: [
    Agent.node,
    Config.node,
    Format.node,
    InstanceTrust.node,
    LSP.node,
    Plugin.node,
    Project.node,
    SessionRunState.node,
    ShareNext.node,
    Snapshot.node,
    Vcs.node,
  ],
})

export * as InstanceBootstrap from "./bootstrap"
