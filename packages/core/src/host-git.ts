export * as HostGit from "./host-git.js"

import { BrandEnv } from "@opencode/util/brand-env"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { Context, Effect, Layer } from "effect"
import { ChildProcess } from "effect/process"
import path from "node:path"
import type { Git } from "./git.js"
import { HostPrograms } from "./host-programs.js"
import { Isolation } from "./isolation.js"
import { ProtectedPaths } from "./isolation/paths.js"
import { AbsolutePath } from "./schema.js"
import { parseGitConfig } from "./util/git-config.js"

export interface Options {
  readonly cwd: string
  readonly repository?: Git.Repository
  readonly env?: Readonly<Record<string, string>>
  readonly mode?: "local" | "network"
}

export interface Interface {
  readonly repository: (directory: string) => Effect.Effect<Git.Repository | undefined, AppProcess.AppProcessError>
  readonly run: (
    args: readonly string[],
    options: Options,
    runOptions?: AppProcess.RunOptions,
  ) => Effect.Effect<AppProcess.RunResult, AppProcess.AppProcessError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/HostGit") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const programs = yield* HostPrograms.Service
    const processes = yield* AppProcess.Service
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const isolation = yield* Isolation.Service
    const protectedPaths = yield* ProtectedPaths.Service
    // Reusing a directory could run a hook left there before isolation was enabled.
    if (isolation.active()) yield* fs.ensureDir(global.cache).pipe(Effect.orDie)
    const hooks = isolation.active()
      ? yield* fs.makeTempDirectoryScoped({ directory: global.cache, prefix: "host-git-hooks-" }).pipe(Effect.orDie)
      : global.cache

    const repository: Interface["repository"] = Effect.fn("HostGit.repository")(
      function* (directory) {
        const dotgit = (yield* fs.up({ targets: [".git"], start: path.resolve(directory), mode: "first" }))[0]
        if (!dotgit) return
        const info = yield* fs.stat(dotgit)
        const target =
          info.type === "File" ? (yield* fs.readFileString(dotgit)).match(/^gitdir:\s*(.+)$/m)?.[1]?.trim() : undefined
        if (info.type !== "Directory" && !target) return
        const gitDirectory = yield* fs.resolve(target ? path.resolve(path.dirname(dotgit), target) : dotgit)
        const common = yield* fs.readFileStringSafe(path.join(gitDirectory, "commondir"))
        const commonDirectory = common?.trim()
          ? yield* fs.resolve(path.resolve(gitDirectory, common.trim()))
          : gitDirectory
        if (isolation.active()) {
          // A writable `.git` file or `commondir` must not point host Git, which writes the index, refs and
          // worktree records, into storage the file tools protect. A protected worktree may keep its own directory.
          const worktree = yield* protectedPaths.classify(path.dirname(dotgit))
          const kinds = [yield* protectedPaths.classify(gitDirectory), yield* protectedPaths.classify(commonDirectory)]
          if (kinds.includes("secret") || (worktree === "ordinary" && kinds.includes("readonly")))
            return yield* Effect.fail(new Error(`Git repository metadata is in a protected location: ${dotgit}`))
        }
        return {
          // The selected directory owns the worktree; core.worktree is not authority to move it.
          worktree: AbsolutePath.make(path.dirname(dotgit)),
          gitDirectory: AbsolutePath.make(gitDirectory),
          commonDirectory: AbsolutePath.make(commonDirectory),
        }
      },
      (effect) =>
        effect.pipe(
          Effect.mapError((cause) => new AppProcess.AppProcessError({ command: "git repository discovery", cause })),
        ),
    )

    const run: Interface["run"] = Effect.fn("HostGit.run")(function* (args, options, runOptions) {
      const executable = programs.get("git")
      if (!executable)
        return yield* new AppProcess.AppProcessError({
          command: "git",
          cause: new Error("Git was not found at startup. Install Git and restart Jolli Code."),
        })
      if (!isolation.active())
        return yield* processes.run(
          ChildProcess.make(
            executable,
            [
              ...(options.repository
                ? ["--git-dir", options.repository.gitDirectory, "--work-tree", options.repository.worktree]
                : []),
              ...args,
            ],
            {
              cwd: options.cwd,
              env: { ...BrandEnv.childEnv(), ...options.env },
              stdin: "ignore",
            },
          ),
          runOptions,
        )

      yield* protectedPaths
        .assertProgram("git")
        .pipe(Effect.mapError((cause) => new AppProcess.AppProcessError({ command: "git configuration", cause })))

      const network = options.mode === "network"
      const index = args.findIndex(
        (arg, index) =>
          !arg.startsWith("-") && !["-c", "-C", "--git-dir", "--work-tree", "--config-env"].includes(args[index - 1]),
      )
      const command = args[index]
      const clone = command === "clone"
      const selected = clone
        ? undefined
        : (options.repository ??
          (yield* repository(options.cwd)) ??
          (command === "init"
            ? {
                worktree: AbsolutePath.make(path.resolve(options.cwd)),
                gitDirectory: AbsolutePath.make(path.resolve(options.cwd, ".git")),
                commonDirectory: AbsolutePath.make(path.resolve(options.cwd, ".git")),
              }
            : undefined))
      const fixed = selected ? ["--git-dir", selected.gitDirectory, "--work-tree", selected.worktree] : []
      const environment = Object.fromEntries(
        Object.entries(BrandEnv.childEnv()).filter(
          ([name]) =>
            !/^(GIT_(DIR|WORK_TREE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|INDEX_FILE|NAMESPACE|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM|CONFIG|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+|SSH|SSH_COMMAND|ASKPASS|EXTERNAL_DIFF|PAGER|EXEC_PATH|ALLOW_PROTOCOL))$/.test(
              name,
            ),
        ),
      )
      // Optional locks let read-only commands such as status rewrite the index of a repository the user is editing.
      const env = { ...environment, ...options.env, GIT_PAGER: "", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" }
      const base = [
        "-c",
        `core.hooksPath=${hooks}`,
        "-c",
        "core.fsmonitor=false",
        "-c",
        "diff.external=",
        "-c",
        "log.showSignature=false",
        "-c",
        "submodule.recurse=false",
        // Automatic maintenance starts a detached Git that outlives this command and its configuration overrides.
        "-c",
        "maintenance.auto=false",
        "-c",
        "commit.gpgSign=false",
        "-c",
        "tag.gpgSign=false",
        "-c",
        "gpg.program=",
        "-c",
        "protocol.ext.allow=never",
        "-c",
        "protocol.allow=never",
        ...(network
          ? ["-c", "protocol.https.allow=always", "-c", "protocol.ssh.allow=always"]
          : ["-c", "core.sshCommand=", "-c", "core.askPass=", "-c", "credential.helper="]),
      ]
      // `git config` only reads configuration. Pin its repository before inspecting origins; no worktree operation
      // may run first. Clone and a new repository inspect global configuration from our own empty directory.
      const initialized = selected && (yield* fs.isFile(path.join(selected.gitDirectory, "HEAD")))
      const config = yield* processes
        .run(
          ChildProcess.make(
            executable,
            [...base, ...(initialized ? fixed : []), "config", "--null", "--list", "--show-origin", "--show-scope"],
            { cwd: initialized ? selected.worktree : hooks, env, stdin: "ignore" },
          ),
          { maxOutputBytes: 4 * 1024 * 1024 },
        )
        .pipe(Effect.flatMap(AppProcess.requireSuccess))
      if (config.stdoutTruncated)
        return yield* new AppProcess.AppProcessError({
          command: "git config",
          cause: new Error("Git configuration is too large to inspect safely."),
        })
      const entries = yield* Effect.try({
        try: () => parseGitConfig(config.stdout.toString("utf8")),
        catch: (cause) => new AppProcess.AppProcessError({ command: "git config", cause }),
      })
      const overrides = new Map<string, string>()
      const trustedScalars = new Map<string, string>()
      const trustedHelpers: string[] = []
      yield* Effect.forEach(entries, (entry) =>
        Effect.gen(function* () {
          if (/^protocol\..+\.allow$/i.test(entry.key)) {
            overrides.set(
              entry.key,
              network && /^protocol\.(?:https|ssh)\.allow$/i.test(entry.key) ? "always" : "never",
            )
            return
          }
          const driver =
            /^(?:filter\..+\.(?:clean|smudge|process|required)|diff\..+\.(?:textconv|command)|merge\..+\.driver)$/i.test(
              entry.key,
            )
          const helper = network && /^credential(?:\..+)?\.helper$/i.test(entry.key)
          const authentication = helper || (network && /^core\.(?:sshcommand|askpass)$/i.test(entry.key))
          const alternateRefs = entry.key.toLowerCase() === "core.alternaterefscommand"
          if (!driver && !authentication && !alternateRefs) return
          const trusted =
            (entry.scope === "system" || entry.scope === "global") &&
            entry.origin.startsWith("file:") &&
            (yield* protectedPaths.classify(
              path.resolve(initialized ? selected.worktree : hooks, entry.origin.slice(5)),
            )) === "readonly"
          if (helper && trusted) {
            trustedHelpers.push("-c", `${entry.key}=${entry.value}`)
            return
          }
          if (helper) {
            overrides.set("credential.helper", "")
            return
          }
          const boolean = /\.required$/i.test(entry.key)
          if (trusted) {
            trustedScalars.set(entry.key, entry.implicit && boolean ? "true" : entry.value)
            return
          }
          // Git can still launch a configured command when its value is empty.
          overrides.set(entry.key, alternateRefs ? ": #" : boolean ? "false" : "")
        }),
      ).pipe(Effect.mapError((cause) => new AppProcess.AppProcessError({ command: "git config origins", cause })))
      const resetHelpers = overrides.delete("credential.helper")

      // Inline submodule diffs start child Git processes that read the child's executable configuration.
      const hardened = ["diff", "log", "show"].includes(command ?? "")
        ? ["--no-ext-diff", "--no-textconv", "--ignore-submodules=all"]
        : command === "status"
          ? ["--ignore-submodules=all"]
          : []
      // Configuration inspection cannot close the filesystem race; platform sandbox wiring is a later phase.
      return yield* processes.run(
        ChildProcess.make(
          executable,
          [
            ...(index === -1 ? [] : args.slice(0, index)),
            ...base,
            ...Array.from(overrides, ([key, value]) => ["-c", `${key}=${trustedScalars.get(key) ?? value}`]).flat(),
            // An unscoped empty helper resets the matched list, including helpers from URL-specific sections.
            ...(resetHelpers ? ["-c", "credential.helper=", ...trustedHelpers] : []),
            ...fixed,
            ...(index === -1 ? args : [command, ...hardened, ...args.slice(index + 1)]),
          ],
          { cwd: clone ? hooks : options.cwd, env, stdin: "ignore" },
        ),
        runOptions,
      )
    })
    return Service.of({ repository, run })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [HostPrograms.node, AppProcess.node, FSUtil.node, Global.node, Isolation.node, ProtectedPaths.node],
})
