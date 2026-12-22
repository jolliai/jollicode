import { lstat, realpath } from "fs/promises"
import path from "path"
import { containsPath, type InstanceContext } from "../project/instance-context"

/**
 * What the rules for `read` are asked about for a file: its path as given, and the path that it has on the disk. A link
 * can have any name, and where the case of letters does not matter `.ENV` is `.env`. `inside` says whether the file on
 * the disk belongs to the project, and `dev` and `ino` tell which file that is. Nothing is returned for a file that is
 * not there.
 */
export async function readPaths(ctx: InstanceContext, file: string) {
  // Unlike `FSUtil.resolve` this gives the name as it is on the disk also in the letters of it.
  const [directory, worktree, real] = await Promise.all(
    [ctx.directory, ctx.worktree, file].map((item) => realpath(item).catch(() => undefined)),
  )
  const found = real && (await lstat(real).catch(() => undefined))
  if (!directory || !worktree || !real || !found) return
  return {
    patterns: [...new Set([path.relative(ctx.worktree, file), path.relative(worktree, real)])],
    inside: containsPath(real, { ...ctx, directory, worktree }),
    dev: found.dev,
    ino: found.ino,
  }
}
