export * as ConfigPaths from "./paths"

import path from "path"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Global } from "@opencode-ai/core/global"
import { unique } from "remeda"
import * as Effect from "effect/Effect"
import { FSUtil } from "@opencode-ai/core/fs-util"

export function projectRoot(ctx: { directory: string; worktree: string }) {
  return ctx.worktree !== path.parse(ctx.worktree).root && FSUtil.contains(ctx.worktree, ctx.directory)
    ? ctx.worktree
    : ctx.directory
}

/** Resolve a discovered entry without following it outside the opened worktree. */
export const resolveProjectPath = Effect.fnUntraced(function* (fs: FSUtil.Interface, root: string, entry: string) {
  if (!FSUtil.contains(root, path.resolve(entry))) return
  const resolved = yield* fs.realPath(entry).pipe(Effect.catch(() => Effect.succeed(undefined)))
  if (resolved && FSUtil.contains(root, resolved)) return resolved
})

export const files = Effect.fn("ConfigPaths.projectFiles")(function* (
  name: string,
  directory: string,
  worktree?: string,
) {
  const afs = yield* FSUtil.Service
  return (yield* afs.up({
    targets: [`${name}.jsonc`, `${name}.json`],
    start: directory,
    stop: worktree,
  })).toReversed()
})

export interface Directories {
  readonly all: string[]
  readonly project: string[]
}

export const directories = Effect.fn("ConfigPaths.directories")(function* (directory: string, worktree?: string) {
  const afs = yield* FSUtil.Service
  const project = Flag.OPENCODE_DISABLE_PROJECT_CONFIG
    ? []
    : yield* afs.up({ targets: [".jollicode"], start: directory, stop: worktree })
  const home = yield* afs.up({ targets: [".jollicode"], start: Global.Path.home, stop: Global.Path.home })
  return {
    all: unique([
      Global.Path.config,
      ...project,
      ...home,
      ...(Flag.OPENCODE_CONFIG_DIR ? [Flag.OPENCODE_CONFIG_DIR] : []),
    ]),
    project: project.filter((dir) => dir !== Global.Path.config && !home.includes(dir)),
  }
})

export function fileInDirectory(dir: string, name: string) {
  return [path.join(dir, `${name}.json`), path.join(dir, `${name}.jsonc`)]
}
