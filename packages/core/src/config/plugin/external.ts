export * as ConfigExternalPlugin from "./external"

import type { Plugin as EffectPlugin } from "@opencode-ai/plugin/v2/effect"
import type { Plugin as PromisePlugin } from "@opencode-ai/plugin/v2/promise"
import { Effect, Schema } from "effect"
import path from "path"
import { fileURLToPath, pathToFileURL } from "url"
import { Config } from "../../config"
import { Flag } from "../../flag/flag"
import { FSUtil } from "../../fs-util"
import { Location } from "../../location"
import { Npm } from "../../npm"
import { define } from "../../plugin/internal"
import { PluginPromise } from "../../plugin/promise"
import { ProjectTrustContent } from "../../project/trust-content"
import { LocationTrust } from "../../project/trust-location"

const PluginModule = Schema.Struct({
  default: Schema.Union([
    Schema.Struct({
      id: Schema.String,
      effect: Schema.declare<EffectPlugin["effect"]>(
        (input): input is EffectPlugin["effect"] => typeof input === "function",
      ),
    }),
    Schema.Struct({
      id: Schema.String,
      setup: Schema.declare<PromisePlugin["setup"]>(
        (input): input is PromisePlugin["setup"] => typeof input === "function",
      ),
    }),
  ]),
})

export const Plugin = define({
  id: "config-plugin",
  effect: Effect.fn(function* (ctx) {
    // The opencode loader honours both flags; this one must too, or a project's plugins still run.
    if (Flag.JOLLICODE_MANAGED_CLI || Flag.OPENCODE_PURE) return
    const config = yield* Config.Service
    const fs = yield* FSUtil.Service
    const location = yield* Location.Service
    const npm = yield* Npm.Service
    const trust = yield* LocationTrust.Service
    yield* Effect.gen(function* () {
      const configured: { package: string; options?: Record<string, any>; project: boolean }[] = []

      for (const entry of yield* config.entries({ check: true })) {
        if (entry.type === "document") {
          const directory = entry.path ? path.dirname(entry.path) : location.directory
          for (const item of entry.info.plugins ?? []) {
            const ref = typeof item === "string" ? { package: item } : item
            const packageName = (() => {
              if (ref.package.startsWith("file://")) return fileURLToPath(ref.package)
              if (ref.package.startsWith("./") || ref.package.startsWith("../")) {
                return path.resolve(directory, ref.package)
              }
              return ref.package
            })()
            configured.push({ package: packageName, options: ref.options, project: entry.trust !== undefined })
          }
        }

        if (entry.type === "directory") {
          const files = yield* fs
            .glob("{plugin,plugins}/*.{ts,js}", {
              cwd: entry.path,
              absolute: true,
              include: "file",
              dot: true,
              symlink: true,
            })
            .pipe(Effect.orElseSucceed(() => []))
          files.sort()
          for (const file of files) configured.push({ package: file, project: entry.trust !== undefined })
        }
      }

      for (const ref of configured) {
        yield* Effect.gen(function* () {
          // Installing or importing the ones before took time, so the project may no longer be what was trusted.
          if (ref.project && !(yield* config.entries({ check: true })).some((entry) => entry.trust === "trusted"))
            return
          const entrypoint = yield* Effect.gen(function* () {
            if (!path.isAbsolute(ref.package)) return (yield* npm.add(ref.package)).entrypoint
            if (!ref.project) return pathToFileURL(ref.package).href
            const content = trust.report().content
            const file = content && (yield* Effect.promise(() => ProjectTrustContent.entrypoint(content, ref.package)))
            if (file) return pathToFileURL(file).href
            yield* Effect.logWarning("plugin is not part of what the user trusted", { path: ref.package })
          })
          if (!entrypoint) return

          const mod = yield* Effect.promise(() => import(entrypoint))
          const value = (yield* Schema.decodeUnknownEffect(PluginModule)(mod)).default
          const plugin = "effect" in value ? value : PluginPromise.fromPromise(value)
          yield* ctx.plugin.add({
            id: plugin.id,
            effect: (host) => plugin.effect({ ...host, options: ref.options ?? {} }),
          })
        }).pipe(Effect.ignoreCause)
      }
    }).pipe(Effect.forkScoped({ startImmediately: true }))
  }),
})
