export * as HostHg from "./host-hg.js"

import { BrandEnv } from "@opencode/util/brand-env"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { AppProcess } from "@opencode/util/process"
import { Context, Effect, Layer } from "effect"
import { ChildProcess } from "effect/process"
import { HostPrograms } from "./host-programs.js"
import { Isolation } from "./isolation.js"
import { ProtectedPaths } from "./isolation/paths.js"

export interface Interface {
  readonly run: (
    args: readonly string[],
    options: { readonly cwd: string },
    runOptions?: AppProcess.RunOptions,
  ) => Effect.Effect<AppProcess.RunResult, AppProcess.AppProcessError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/HostHg") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const programs = yield* HostPrograms.Service
    const processes = yield* AppProcess.Service
    const isolation = yield* Isolation.Service
    const paths = yield* ProtectedPaths.Service
    return Service.of({
      run: Effect.fn("HostHg.run")(function* (args, options, runOptions) {
        const executable = programs.get("hg")
        if (!executable)
          return yield* new AppProcess.AppProcessError({
            command: "hg",
            cause: new Error("Mercurial was not found at startup. Install Mercurial and restart Jolli Code."),
          })
        if (isolation.active())
          yield* paths
            .assertProgram("hg")
            .pipe(Effect.mapError((cause) => new AppProcess.AppProcessError({ command: "hg configuration", cause })))
        return yield* processes.run(
          ChildProcess.make(executable, [...args], {
            cwd: options.cwd,
            env: { ...BrandEnv.childEnv(), HGPLAIN: "1", ...(isolation.active() ? { HGRCSKIPREPO: "1" } : {}) },
            stdin: "ignore",
          }),
          runOptions,
        )
      }),
    })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [HostPrograms.node, AppProcess.node, Isolation.node, ProtectedPaths.node],
})
