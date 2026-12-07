export * as HostPrograms from "./host-programs.js"

import { BrandEnv } from "@opencode/util/brand-env"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Context, Effect, Layer } from "effect"
import path from "node:path"
import { Isolation } from "./isolation.js"
import { resolveGitExecutable } from "./util/git-executable.js"
import { which } from "./util/which.js"

export type Name = "git" | "hg" | "az" | "claude" | "plutil"

export interface Interface {
  readonly get: (name: Name) => string | undefined
  readonly aliases: readonly string[]
}

export class Service extends Context.Service<Service, Interface>()("@opencode/HostPrograms") {}

const names = ["git", "hg", "az", "claude", "plutil"] as const

function locate(name: Name, environment: NodeJS.ProcessEnv) {
  const found =
    name === "claude" ? BrandEnv.get("CLAUDE_PATH", environment) || which(name, environment) : which(name, environment)
  if (!found) return
  const resolved =
    name === "git" && process.platform === "darwin" ? resolveGitExecutable(process.platform, found) : found
  if (name === "git" && process.platform === "darwin" && resolved === "git") return
  return path.resolve(resolved)
}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const isolation = yield* Isolation.Service
    // Resolve every optional program now. Looking it up again after tools start could admit a new PATH entry.
    const environment = { ...process.env }
    const programs = new Map<Name, string>()
    const aliases = new Set<string>()
    yield* Effect.forEach(
      names,
      (name) =>
        Effect.gen(function* () {
          const file = yield* Effect.try(() => locate(name, environment))
          if (!file) return
          if (isolation.active()) {
            const physical = yield* fs.realPath(file)
            aliases.add(file)
            aliases.add(physical)
          }
          programs.set(name, file)
        }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("host program disabled because its path could not be protected", {
              program: name,
              cause,
            }),
          ),
        ),
      { discard: true },
    )
    return Service.of({
      get: (name) => {
        const found = programs.get(name)
        if (found || isolation.active()) return found
        // Outside isolation a CLI installed after startup is found on its next use, as before.
        const file = locate(name, process.env)
        if (file) programs.set(name, file)
        return file
      },
      aliases: [...aliases],
    })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [FSUtil.node, Isolation.node] })
