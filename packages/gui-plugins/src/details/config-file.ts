import type { ConfigEntry } from "@opencode/client"
import { Brand } from "@opencode/util/brand"
import { containsDirectory, getDirectory, getFilename } from "@opencode/util/path"

type ConfigInfo = Extract<ConfigEntry, { type: "document" }>["info"]

/**
 * The configuration file that holds a service's entries: the last one that lists any, else the last one that sets the
 * service, else the first. An empty `"mcp": {}` in a project file does not hide the servers the global file lists.
 */
export function serviceConfigFile(entries: readonly ConfigEntry[], service: "mcp" | "plugins" | "skills") {
  const documents = configDocuments(entries)

  return (
    documents.findLast((document) => lists(document.info, service)) ??
    documents.findLast((document) => document.info[service] !== undefined) ??
    documents.at(0)
  )?.path
}

export function serviceSetupTarget(entries: readonly ConfigEntry[], directory: string) {
  const roots = entries.filter((entry) => entry.type === "directory")
  const global = roots.find((root) => root.scope === "global")

  if (global) return { directory: global.path, scope: "global" as const }

  const projectTarget = { directory, scope: "project" as const }

  if (roots.some((root) => root.scope !== undefined)) return projectTarget

  // Older SSH and WSL servers list the global root first but do not provide its scope.
  const path = roots[0]?.path.replace(/[\\/]+$/, "")

  if (path === undefined) return projectTarget

  const name = getFilename(path).toLowerCase()
  const project = (name === `.${Brand.bin}` || name === ".opencode") && containsDirectory(getDirectory(path), directory)

  return project ? projectTarget : { directory: path, scope: "global" as const }
}

// The built-in server has the app's brand. External connections can run the upstream CLI.
export function serviceSetupCopy(message: string, builtin: boolean) {
  return builtin ? message.replaceAll("OpenCode", Brand.name) : message
}

function configDocuments(entries: readonly ConfigEntry[]) {
  return entries.flatMap((entry) =>
    entry.type === "document" && entry.path !== undefined && /\.jsonc?$/.test(entry.path)
      ? [{ path: entry.path, info: entry.info }]
      : [],
  )
}

function lists(info: ConfigInfo, service: "mcp" | "plugins" | "skills") {
  if (service === "mcp") return Object.keys(info.mcp?.servers ?? {}).length > 0

  return (info[service]?.length ?? 0) > 0
}
