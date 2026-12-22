export * as TrustSetup from "./trust-setup"

import { Global } from "@opencode-ai/core/global"
import { InstallationLocal, InstallationVersion } from "@opencode-ai/core/installation/version"
import { Npm } from "@opencode-ai/core/npm"
import { ProjectTrust } from "@opencode-ai/core/project/trust"
import { ProjectTrustContent } from "@opencode-ai/core/project/trust-content"
import { Effect } from "effect"
import fs from "fs/promises"
import path from "path"
import { isDeepStrictEqual } from "util"
import { GITIGNORE, withSchema } from "@/config/config"
import { BACKUP_SUFFIX, separateTui } from "@/config/tui-migrate"
import { TrustEvents } from "./trust-events"

const PLUGIN = "@opencode-ai/plugin"
const ADD = [{ name: PLUGIN, version: InstallationLocal ? undefined : InstallationVersion }]

type Content = ProjectTrustContent.Content
type Replacement = ProjectTrustContent.Replacement

/**
 * What Jolli Code writes into a trusted project by itself: it moves old terminal settings, adds the schema and installs
 * what plugins need. It does so before the project is loaded, one step at a time, and trust follows only a step whose
 * result is exactly the expected one. In any other project it writes nothing.
 */
export const run = Effect.fn("TrustSetup.run")(
  function* (target: ProjectTrust.Target) {
    const trust = yield* ProjectTrust.Service
    const npm = yield* Npm.Service
    let report = yield* trust.settle(target).pipe(TrustEvents.slow(target.directory, "checking"))

    for (const plan of [migrations, schemas]) {
      if (report.state !== "trusted" || !report.content) return
      const content = report.content
      if (!(yield* Effect.promise(() => plan(content))).length) continue
      report = yield* trust.update(target, (before) =>
        Effect.gen(function* () {
          const current = before.content
          if (before.state !== "trusted" || !current) return
          const files = yield* Effect.tryPromise(() => plan(current))
          yield* Effect.tryPromise(() => write(files))
          return ProjectTrustContent.replaced(current, files)
        }).pipe(logged("cannot update project settings", target.directory)),
      )
    }

    for (const directory of report.content?.directories ?? []) {
      if (report.state !== "trusted" || !(yield* Effect.promise(() => needsInstall(report, directory)))) continue
      report = yield* trust
        .update(target, (before) =>
          Effect.gen(function* () {
            const content = before.content
            // Another process may have installed them while this one waited.
            if (before.state !== "trusted" || !content) return
            if (!(yield* Effect.tryPromise(() => needsInstall(before, directory)))) return content.entries
            const manifest = text(content, path.join(directory, "package.json"))
            const lock = text(content, path.join(directory, "package-lock.json"))
            const ignore = path.join(directory, ".gitignore")
            const ignored =
              text(content, ignore) === undefined ? [{ path: ignore, from: undefined, to: GITIGNORE }] : []

            if (
              Npm.local(json(manifest), json(lock)) ||
              (yield* Effect.tryPromise(() => linked([directory, ...managed(directory)])))
            ) {
              // What this adds cannot be told apart from other changes, so the user sees the project once more.
              yield* npm.install(directory, { add: ADD })
              yield* Effect.tryPromise(() => write(ignored))
              return
            }

            const parent = yield* Effect.acquireRelease(
              Effect.tryPromise(async () => {
                await fs.mkdir(Global.Path.cache, { recursive: true })
                return fs.mkdtemp(path.join(Global.Path.cache, "install-"))
              }),
              (created) => Effect.promise(() => fs.rm(created, { recursive: true, force: true })),
            )
            // npm names the lockfile after the directory.
            const staging = path.join(parent, path.basename(directory))
            yield* Effect.tryPromise(async () => {
              await fs.mkdir(staging)
              if (manifest !== undefined) await fs.writeFile(path.join(staging, "package.json"), manifest)
              if (lock !== undefined) await fs.writeFile(path.join(staging, "package-lock.json"), lock)
            })
            yield* npm.install(staging, { add: ADD, settings: directory })
            const modules = path.join(directory, "node_modules")
            const installed = path.join(staging, "node_modules")

            const next = yield* Effect.tryPromise(async () => {
              const [nextManifest, nextLock] = await Promise.all(
                ["package.json", "package-lock.json"].map((name) => read(path.join(staging, name))),
              )
              if (nextManifest === undefined || !onlyAddsPlugin(json(manifest), json(nextManifest)))
                throw new Error("npm changed more of package.json than the plugin package")
              const files = [
                { path: path.join(directory, "package.json"), from: manifest, to: nextManifest },
                ...(nextLock === undefined
                  ? []
                  : [{ path: path.join(directory, "package-lock.json"), from: lock, to: nextLock }]),
                ...ignored,
              ]
              const entries = ProjectTrustContent.installed(
                content,
                directory,
                files,
                new Map(
                  [...(await ProjectTrustContent.packages(installed))].map(([file, item]) => [
                    path.join(modules, path.relative(installed, file)),
                    item,
                  ]),
                ),
              )
              return { files, entries }
            })
            // Downloading took time. Files that changed meanwhile are not Jolli Code's to replace.
            if ((yield* trust.inspect(target)).fingerprint !== before.fingerprint) return
            yield* Effect.tryPromise(async () => {
              await fs.rm(modules, { recursive: true, force: true })
              await move(installed, modules)
              await write(next.files)
            })
            return next.entries
          }).pipe(Effect.scoped, logged("cannot install project dependencies", directory)),
        )
        .pipe(TrustEvents.slow(target.directory, "installing"))
    }
  },
  Effect.catch((error) => Effect.logWarning("cannot prepare a trusted project", { error })),
)

/** Moves terminal settings out of `jollicode.json` where there is no `tui.json` yet. */
async function migrations(content: Content): Promise<Replacement[]> {
  const files = await Promise.all(
    configs(content).map(async (file): Promise<Replacement[]> => {
      const separated = separateTui(file.text)
      if (!separated) return []
      const target = path.join(path.dirname(file.path), "tui.json")
      const backup = file.path + BACKUP_SUFFIX
      if ((await exists(target)) || (await linked([file.path]))) return []
      return [
        { path: target, from: undefined, to: separated.tui },
        ...((await exists(backup)) ? [] : [{ path: backup, from: undefined, to: file.text }]),
        { path: file.path, from: file.text, to: separated.config },
      ]
    }),
  )
  // Two config files in one directory share a `tui.json`, which the first one fills.
  return files.filter((list, index) => files.findIndex((other) => other[0]?.path === list[0]?.path) === index).flat()
}

async function schemas(content: Content): Promise<Replacement[]> {
  const files = await Promise.all(
    configs(content).map(async (file): Promise<Replacement[]> => {
      const data = ProjectTrustContent.json(file.text)
      if (!ProjectTrustContent.isRecord(data) || data.$schema) return []
      const to = withSchema(file.text)
      if (to === file.text || (await linked([file.path]))) return []
      return [{ path: file.path, from: file.text, to }]
    }),
  )
  return files.flat()
}

async function needsInstall(report: ProjectTrust.Report, directory: string) {
  if (!report.content) return false
  const manifest = text(report.content, path.join(directory, "package.json"))
  if (manifest === undefined && !report.items.some((item) => item.kind === "plugin" || item.kind === "tool"))
    return false
  const writable = await fs.access(directory, fs.constants.W_OK).then(
    () => true,
    () => false,
  )
  if (!writable) return false
  if (!(await exists(path.join(directory, "node_modules")))) return true
  return Npm.incomplete(json(manifest), json(text(report.content, path.join(directory, "package-lock.json"))), ADD)
}

function onlyAddsPlugin(before: unknown, after: unknown) {
  const rest = (manifest: unknown) => {
    const { dependencies, ...fields } = ProjectTrustContent.isRecord(manifest) ? manifest : {}
    const { [PLUGIN]: _plugin, ...others } = ProjectTrustContent.isRecord(dependencies) ? dependencies : {}
    return { fields, others }
  }
  return isDeepStrictEqual(rest(before), rest(after))
}

function configs(content: Content) {
  return content.files.filter((file) => file.role === "config")
}

function text(content: Content, file: string) {
  return content.files.find((item) => item.path === file)?.text
}

function json(value: string | undefined) {
  return value === undefined ? undefined : ProjectTrustContent.json(value)
}

function managed(directory: string) {
  return ["package.json", "package-lock.json", "node_modules", ".gitignore"].map((name) => path.join(directory, name))
}

async function linked(files: readonly string[]) {
  const stats = await Promise.all(files.map((file) => fs.lstat(file).catch(missing)))
  return stats.some((stat) => stat?.isSymbolicLink())
}

async function exists(file: string) {
  return (await fs.lstat(file).catch(missing)) !== undefined
}

function read(file: string) {
  return fs.readFile(file, "utf8").catch(missing)
}

async function write(files: readonly Replacement[]) {
  for (const file of files) await fs.writeFile(file.path, file.to, { flag: file.from === undefined ? "wx" : "w" })
}

async function move(from: string, to: string) {
  await fs.rename(from, to).catch(async (error: unknown) => {
    if (code(error) !== "EXDEV") throw error
    // The project is on another disk.
    await ProjectTrustContent.copyPackages(from, to)
  })
}

function missing(error: unknown) {
  if (code(error) === "ENOENT") return undefined
  throw error
}

function code(error: unknown) {
  return error instanceof Error && "code" in error ? error.code : undefined
}

/** A failed step leaves trust as it is when nothing was written, and takes it away when something was. */
function logged(message: string, directory: string) {
  return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.catch((error) => Effect.logWarning(message, { directory, error }).pipe(Effect.as(undefined))))
}
