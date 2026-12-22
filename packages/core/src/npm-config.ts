export * as NpmConfig from "./npm-config"

import os from "os"
import path from "path"
import { fileURLToPath } from "url"
// @ts-expect-error npm does not publish types for this internal config API.
import Config from "@npmcli/config"
// @ts-expect-error npm does not publish types for this internal config API.
import { definitions, flatten, nerfDarts, shorthands } from "@npmcli/config/lib/definitions/index.js"
import { Effect } from "effect"
import { Global } from "./global"
import { absoluteEntries, which } from "./util/which"

const npmPath = fileURLToPath(new URL("..", import.meta.url))

/**
 * The npm options for `dir`, except that the programs npm would start come from the user's own config.
 *
 * A project's .npmrc must not name a program to run. Dropping its own values is not enough: it can also
 * point `userconfig` or `globalconfig` at another file in the project. So the programs come from a second
 * load in global mode, where npm reads no project config. The home directory alone would not do: npm looks for
 * a project above it too.
 */
export const load = (dir: string) =>
  Effect.tryPromise({
    try: async (): Promise<Record<string, unknown>> => {
      const user = await flat(os.homedir(), ["--global"])
      return { ...(await flat(dir)), git: user.git, scriptShell: user.scriptShell, shell: user.shell }
    },
    catch: (cause) => cause,
  }).pipe(Effect.orElseSucceed(() => ({}) as Record<string, unknown>))

/**
 * The full path of the git program in `options`, or `null` when there is none.
 *
 * npm's default is the bare name "git", and npm starts it inside a dependency's clone. There, a bare name
 * could find a program that the repository ships.
 */
export const git = (options: Record<string, unknown>) =>
  which(typeof options.git === "string" ? options.git : "git", undefined, { strict: true })

/**
 * `env` for git, with only the `PATH` entries that name a directory whatever the working directory.
 *
 * Git starts other programs by name, such as `ssh` for a submodule. It does so inside the dependency's clone,
 * where a relative entry could find a program that the repository ships.
 */
export const gitEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(env).map(([key, value]) =>
      // Windows spells it `Path`.
      key.toUpperCase() === "PATH"
        ? [key, [...absoluteEntries(value ?? "", process.platform), Global.Path.bin].join(path.delimiter)]
        : [key, value],
    ),
  )

export const registry = (dir: string) =>
  load(dir).pipe(
    Effect.map((config) => {
      const registry = typeof config.registry === "string" ? config.registry : "https://registry.npmjs.org"
      return registry.endsWith("/") ? registry.slice(0, -1) : registry
    }),
  )

async function flat(cwd: string, args: string[] = []): Promise<Record<string, unknown>> {
  const config = new Config({
    npmPath,
    cwd,
    env: { ...process.env },
    argv: [process.execPath, process.execPath, ...args],
    execPath: process.execPath,
    platform: process.platform,
    definitions,
    flatten,
    nerfDarts,
    shorthands,
    warn: false,
  })
  await config.load()
  return config.flat
}
