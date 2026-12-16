export * as ConfigManagedLauncher from "./managed-launcher.js"

import path from "path"
import { Effect } from "effect"
import { Info } from "@opencode/schema/config"
import { ConfigProvider } from "@opencode/schema/config/provider"
import { FSUtil } from "@opencode/util/fs-util"
import type { Location } from "../location.js"

/**
 * JOLLI: what a managed service (`Isolation` reason `managed-launcher`) changes in configuration, ported from v1 #99.
 * The service applies it in the host from its frozen startup state, so nothing a project or a client sends lifts it.
 */

/** The directory project files stay inside: the project directory when it holds the Location, else the Location. */
export interface Root {
  readonly path: string
  readonly real: string
}

export const root = Effect.fnUntraced(function* (
  fs: FSUtil.Interface,
  location: Pick<Location.Interface, "directory" | "project">,
) {
  const project = path.resolve(location.project.directory)
  const value =
    project !== path.parse(project).root && FSUtil.contains(project, location.directory)
      ? project
      : path.resolve(location.directory)
  return { path: value, real: yield* fs.resolve(value) } satisfies Root
})

/**
 * Whether a path written inside the project leads outside it, through a link or by not existing (v1
 * `resolveProjectPath`). A path written outside the project is not judged here.
 */
export const escapes = Effect.fnUntraced(function* (fs: FSUtil.Interface, root: Root, file: string) {
  const lexical = path.resolve(file)
  if (!FSUtil.contains(root.path, lexical) && !FSUtil.contains(root.real, lexical)) return false
  const real = yield* fs.realPath(lexical).pipe(Effect.option)
  return real._tag === "None" || !FSUtil.contains(root.real, real.value)
})

/**
 * Project configuration under a managed service. It cannot change permissions, the shell, agents, commands, MCP
 * servers or references, and its instruction and skill paths stay inside the project: no home, parent, URL or
 * outside absolute paths. Provider blocks keep only their timeouts, as in every untrusted document.
 */
export function project(info: Info, root: Root) {
  return new Info({
    ...providers(info),
    permissions: undefined,
    shell: undefined,
    agents: undefined,
    default_agent: undefined,
    commands: undefined,
    mcp: undefined,
    references: undefined,
    instructions: local(info.instructions, root),
    skills: local(info.skills, root),
  })
}

/**
 * An untrusted document's providers keep only the three timeouts (v1 managed provider options): no endpoint,
 * headers, body, package, canonical source or model overlays.
 */
export function providers(info: Info) {
  if (!info.providers) return info
  return new Info({
    ...info,
    providers: Object.fromEntries(
      Object.entries(info.providers).map(([id, provider]) => {
        const settings = Object.fromEntries(
          timeouts.flatMap((key) => (provider.settings?.[key] === undefined ? [] : [[key, provider.settings[key]]])),
        )
        return [id, new ConfigProvider.Info(Object.keys(settings).length ? { settings } : {})]
      }),
    ),
  })
}

const timeouts = ["timeout", "headerTimeout", "chunkTimeout"] as const

function local(sources: readonly string[] | undefined, root: Root) {
  if (!sources) return undefined
  return sources.filter((source) => {
    if (source.startsWith("~") || source.split(/[\\/]/).includes("..")) return false
    if (path.isAbsolute(source)) {
      const resolved = path.resolve(source)
      return FSUtil.contains(root.path, resolved) || FSUtil.contains(root.real, resolved)
    }
    return !/^[a-z][\w+.-]*:/i.test(source)
  })
}
