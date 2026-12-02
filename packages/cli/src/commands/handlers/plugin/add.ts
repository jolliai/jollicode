import { EOL } from "node:os"
import path from "node:path"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { Effect } from "effect"
import { applyEdits, modify, parse, type ParseError } from "jsonc-parser"
import { Global } from "@opencode/util/global"
import { Npm } from "@opencode/util/npm"
import { Host } from "@opencode/plugin/host"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { resolveConfigPath } from "../mcp/add"
import { Config } from "../../../config"
import { matchesPluginSpec, registryPluginName } from "./spec"

export default Runtime.handler(
  Commands.commands.plugin.commands.add,
  Effect.fn("cli.plugin.add")(function* (input) {
    if (!(yield* Effect.promise(() => Npm.isInstallablePackage(input.package))))
      return yield* Effect.fail(new Error("Plugin target must be an npm registry package or Git package specifier"))
    const npm = yield* Npm.Service
    const installed = yield* npm.add(input.package)
    const target = configurationTarget(Host.resolve(installed))
    if (!target)
      return yield* Effect.fail(new Error(`Plugin package has no server, GUI, or TUI entrypoint: ${input.package}`))

    if (target === "server") {
      const global = yield* Global.Service
      const configPath = yield* Effect.promise(() => resolveConfigPath(global.config, true))
      const change = yield* Effect.tryPromise({
        try: () => writePluginConfig(configPath, input.package),
        catch: (error) => error,
      })
      process.stdout.write(
        change.type === "configured"
          ? `Plugin "${input.package}" is already configured globally${EOL}`
          : change.type === "updated"
            ? `Plugin "${input.package}" updated in ${change.file}${EOL}`
            : `Plugin "${input.package}" installed and added to ${change.file}${EOL}`,
      )
      return
    }

    const change = yield* writeTuiPluginConfig(input.package)
    process.stdout.write(
      change.type === "configured"
        ? `TUI plugin "${input.package}" is already configured${EOL}`
        : change.type === "updated"
          ? `TUI plugin "${input.package}" updated in ${change.file}${EOL}`
          : `TUI plugin "${input.package}" installed and added to ${change.file}${EOL}`,
    )
  }),
)

export const writeTuiPluginConfig = Effect.fnUntraced(function* (spec: string) {
  const config = yield* Config.Service
  const result: { type: "added" | "updated" | "configured" | "ambiguous" } = { type: "configured" }
  yield* config.update((draft) => {
    const plugins = draft.plugins ?? []
    const change = planChange(plugins, (entry) => entry, spec)
    result.type = change.type
    if (change.type === "added") draft.plugins = [...plugins, spec]
    if (change.type === "updated") {
      draft.plugins = plugins.map((entry) => {
        if (entry !== change.entry) return entry
        return typeof entry === "string" ? spec : { ...entry, package: spec }
      })
    }
  })
  if (result.type === "ambiguous") return yield* Effect.fail(ambiguous(spec))
  return { type: result.type, file: config.path }
})

// The server lists packages with a server or GUI part, and the TUI loads their TUI parts from that list; the desktop
// app reads GUI parts from global config. Only a TUI-only package belongs in the TUI's own config.
export function configurationTarget(entrypoints: Host.Entrypoints) {
  if (entrypoints.server || entrypoints.gui) return "server" as const
  if (entrypoints.tui) return "tui" as const
}

export async function writePluginConfig(configPath: string, spec: string) {
  const directory = path.dirname(configPath)
  const files = [
    configPath,
    ...Global.globalConfigNames
      .filter((name) => name !== path.basename(configPath))
      .map((name) => path.join(directory, name)),
  ]
  const documents = await Promise.all(files.map(readPluginConfig))
  const entries = documents.flatMap((document) => [
    ...document.plugins.map((entry, index) => ({
      document,
      entry,
      path: typeof entry === "string" ? ["plugins", index] : ["plugins", index, "package"],
    })),
    ...document.legacy.map((entry, index) => ({
      document,
      entry: Array.isArray(entry) ? entry[0] : entry,
      path: Array.isArray(entry) ? ["plugin", index, 0] : ["plugin", index],
    })),
  ])
  const change = planChange(entries, (item) => item.entry, spec)
  if (change.type === "configured") return { type: change.type } as const
  if (change.type === "ambiguous") throw ambiguous(spec)

  const target = change.type === "updated" ? change.entry.document : documents[0]
  const updated = applyEdits(
    target.text,
    modify(
      target.text,
      change.type === "updated" ? change.entry.path : ["plugins"],
      change.type === "updated" ? spec : [...target.plugins, spec],
      { formattingOptions: { tabSize: 2, insertSpaces: true } },
    ),
  )
  await mkdir(directory, { recursive: true })
  const temporary = target.file + ".tmp"
  await writeFile(temporary, updated.endsWith("\n") ? updated : updated + "\n", { mode: 0o600 })
  await rename(temporary, target.file)
  return { type: change.type, file: target.file } as const
}

async function readPluginConfig(configPath: string) {
  const text = await readFile(configPath, "utf8").catch((error) => {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return "{}"
    throw error
  })
  const errors: ParseError[] = []
  const config: unknown = parse(text, errors, { allowTrailingComma: true })
  if (errors.length || typeof config !== "object" || config === null || Array.isArray(config))
    throw new Error(`Invalid global configuration: ${configPath}`)
  const plugins = "plugins" in config ? config.plugins : undefined
  if (plugins !== undefined && !Array.isArray(plugins)) throw new Error(`Invalid plugins configuration: ${configPath}`)
  const legacy: readonly unknown[] = "plugin" in config && Array.isArray(config.plugin) ? config.plugin : []
  const configured: readonly unknown[] = plugins ?? []
  return { file: configPath, text, plugins: configured, legacy }
}

function planChange<T>(entries: readonly T[], target: (entry: T) => unknown, spec: string) {
  if (entries.some((entry) => matchesPluginSpec(target(entry), spec))) return { type: "configured" } as const
  const name = registryPluginName(spec)
  const matches = name ? entries.filter((entry) => registryPluginName(target(entry)) === name) : []
  if (matches.length > 1) return { type: "ambiguous" } as const
  const entry = matches[0]
  return entry === undefined ? ({ type: "added" } as const) : ({ type: "updated", entry } as const)
}

function ambiguous(spec: string) {
  return new Error(`Multiple declarations match "${spec}". Keep one package declaration before changing its version.`)
}
