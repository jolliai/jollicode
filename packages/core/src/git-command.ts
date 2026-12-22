import { Effect } from "effect"
import { ChildProcess } from "effect/unstable/process"
import { Flag } from "./flag/flag"
import { AppProcessError, AppProcess } from "./process"
import { Confinement } from "./project/confinement"

const readsWorktree = new Set([
  "add",
  "apply",
  "checkout",
  "checkout-index",
  "commit",
  "diff",
  "diff-files",
  "diff-index",
  "merge",
  "read-tree",
  "reset",
  "restore",
  "stash",
  "status",
  "update-index",
  "worktree",
])

export function run(
  process: Pick<AppProcess.Interface, "run">,
  args: string[],
  options: ChildProcess.CommandOptions,
  runOptions?: AppProcess.RunOptions,
  setup: readonly string[] = [],
) {
  if (!Flag.JOLLICODE_MANAGED_CLI && !Confinement.confines(options.cwd ?? globalThis.process.cwd())) {
    return process.run(ChildProcess.make("git", [...setup, ...args], options), runOptions)
  }

  return Effect.gen(function* () {
    const env = { ...options.env, GIT_CONFIG: undefined, GIT_OPTIONAL_LOCKS: "0" }
    const prefix = [
      "--no-pager",
      ...setup,
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "submodule.recurse=false",
      "-c",
      "diff.submodule=short",
      "-c",
      "maintenance.auto=false",
    ]
    const command = args[0]
    const diff = command === "diff" || command === "diff-files" || command === "diff-index" || command === "show"
    const flags = [
      ...(diff ? ["--no-ext-diff", "--no-textconv"] : []),
      ...(diff || command === "status" ? ["--ignore-submodules=dirty"] : []),
    ]

    const filters = readsWorktree.has(command)
      ? yield* filterOverrides(process, prefix, { cwd: options.cwd, env, extendEnv: options.extendEnv })
      : []
    return yield* process.run(
      ChildProcess.make("git", [...prefix, ...filters, command, ...flags, ...args.slice(1)], { ...options, env }),
      runOptions,
    )
  })
}

function filterOverrides(
  process: Pick<AppProcess.Interface, "run">,
  prefix: string[],
  options: ChildProcess.CommandOptions,
) {
  return Effect.gen(function* () {
    // Git parses the config without running filters. Keep both repository and worktree scopes visible.
    const result = yield* process.run(
      ChildProcess.make("git", [...prefix, "config", "--includes", "--show-scope", "--null", "--name-only", "--list"], {
        ...options,
        stdin: "ignore",
      }),
      { maxOutputBytes: 256 * 1024 },
    )
    if (result.exitCode !== 0 || result.stdoutTruncated) {
      return yield* new AppProcessError({
        command: "git config",
        stderr: "Could not inspect the Git config of this project",
      })
    }

    const fields = result.stdout.toString("utf8").split("\0")
    const keys = fields.filter((_, index) => index % 2 === 1)
    // A repository include can point to a worktree file writable by the agent. Reject it so the
    // config examined here stays behind the same Git metadata boundary as the command that uses it.
    if (
      keys.some(
        (key, index) =>
          (fields[index * 2] === "local" || fields[index * 2] === "worktree") &&
          (key === "include.path" || /^includeif\..*\.path$/s.test(key)),
      )
    ) {
      return yield* new AppProcessError({
        command: "git config",
        stderr: "Repository config includes are disabled for this project",
      })
    }

    const filters = [...new Set(keys.filter((key) => /^filter\..+\.(clean|process|smudge|required)$/s.test(key)))]
    if (filters.some((key) => key.includes("=") || key.includes("\ufffd"))) {
      return yield* new AppProcessError({
        command: "git config",
        stderr: "Could not disable a Git filter of this project",
      })
    }
    return filters.flatMap((key) => ["-c", `${key}=${key.endsWith(".required") ? "false" : ""}`])
  })
}

export * as GitCommand from "./git-command"
