import type { OpenCodeClient } from "@opencode/client"
import { localPluginDirectories, type LocalPlugins } from "./plugin/discovery"

/**
 * The plugins on this computer that may load now. Those of the project need a service on this computer that says it runs
 * the project's code. Pass no `api` for another computer's service, which can have a different project at this path.
 */
export async function localPlugins(
  api: OpenCodeClient | undefined,
  directory: string,
  configDirectory: string,
  timeout = 5_000,
): Promise<LocalPlugins> {
  const signal = AbortSignal.timeout(timeout)
  const report = await api?.experimental.projectTrust
    .get({ location: { directory } }, { signal })
    .then((response) => response.data)
    .catch(() => undefined)
  const trusted = report !== undefined && report.active !== "restricted" && !report.problem
  return {
    trusted,
    retry: !report && signal.aborted,
    directories: await localPluginDirectories(directory, configDirectory, trusted),
  }
}
