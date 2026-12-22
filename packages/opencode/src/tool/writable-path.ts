import path from "node:path"
import fs from "node:fs/promises"
import { Effect } from "effect"
import { Flag } from "@opencode-ai/core/flag/flag"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Confinement } from "@opencode-ai/core/project/confinement"
import { InstanceState } from "@/effect/instance-state"
import { assertExternalDirectoryEffect, resolveExistingParent, resolvePathSegments } from "./external-directory"
import type { Tool } from "./tool"

export const assertWritablePath = Effect.fn("Tool.assertWritablePath")(function* (ctx: Tool.Context, target?: string) {
  const instance = yield* InstanceState.context
  if (target && (Flag.JOLLICODE_MANAGED_CLI || Confinement.confines(instance.directory))) {
    yield* Effect.tryPromise({
      try: async () => {
        const requested = FSUtil.windowsPath(target)
        const absolute = path.isAbsolute(requested) ? requested : `${instance.directory}${path.sep}${requested}`
        const lexical = path.resolve(absolute)
        const resolved = await resolvePathSegments(absolute)
        const candidates = absolute === lexical ? [resolved] : [resolved, await resolveExistingParent(lexical)]
        const protectedPaths = (
          await Promise.all(
            [...new Set([instance.directory, instance.worktree].filter((root) => root !== "/"))].map(
              repositoryMetadata,
            ),
          )
        ).flat()
        if (
          [absolute, ...candidates].some(isGitMetadata) ||
          protectedPaths.some((root) => candidates.some((candidate) => FSUtil.contains(root, candidate)))
        ) {
          throw new Error(
            `Git metadata is read-only for file tools in ${Flag.JOLLICODE_MANAGED_CLI ? "managed mode" : "a project you have not trusted"}`,
          )
        }
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }).pipe(Effect.orDie)
  }
  yield* assertExternalDirectoryEffect(ctx, target)
})

function isGitMetadata(target: string) {
  return target.split(process.platform === "win32" ? /[\\/]/ : "/").some((part) => part.toLowerCase() === ".git")
}

async function repositoryMetadata(root: string) {
  const marker = path.join(root, ".git")
  const stat = await fs.stat(marker).catch(missing)
  if (!stat) return []
  const realMarker = await fs.realpath(marker)
  if (!stat.isFile()) return [realMarker, ...(await configPaths(realMarker))]
  const pointer = /^gitdir: (.+)$/m.exec(await Bun.file(realMarker).slice(0, 4096).text())?.[1]?.trim()
  if (!pointer) return [realMarker]
  const gitDir = await resolveExistingParent(path.resolve(root, pointer))
  const commonFile = path.join(gitDir, "commondir")
  const common = await fs.readFile(commonFile, "utf8").catch(missing)
  const commonDir = common?.trim() ? await resolveExistingParent(path.resolve(gitDir, common.trim())) : gitDir
  const dirs = [...new Set([gitDir, commonDir])]
  return [realMarker, ...dirs, ...(await Promise.all(dirs.map(configPaths))).flat()]
}

function configPaths(gitDir: string) {
  // Protect the actual files too, if a metadata directory links to another path for its config.
  return Promise.all(["config", "config.worktree"].map((name) => resolveExistingParent(path.join(gitDir, name))))
}

function missing(error: unknown) {
  if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined
  throw error
}
