import { Predicate } from "effect"

export function parseCliVersion(output: string) {
  const marker = output.lastIndexOf(" v")
  const version = marker === -1 ? output : output.slice(marker + 2)

  if (!version) throw new Error("V2 CLI did not provide a version")

  return version
}

/**
 * The service versions this app accepts: exactly the bundled CLI's when it first connects (prod, and an isolated
 * build), otherwise any no older than it. JOLLI: beta's first connect and every reconnect used to take any version, so
 * an older CLI service kept running without the Jolli endpoints and the release lock this app relies on; `ensure`
 * replaces one that is older.
 */
export function serviceVersion(input: {
  readonly channel: "local" | "dev" | "beta" | "prod"
  readonly isolated?: boolean
  readonly mode: "initial" | "reconnect"
  readonly version: string
}) {
  if (input.mode === "initial" && (input.channel !== "beta" || input.isolated)) return input.version

  return (running: string) => atLeast(running, input.version)
}

/**
 * Whether `running` is the same release as `minimum` or a later one; a prerelease comes before its release. A version
 * that is not `major.minor.patch`, as a source build's, cannot be ordered and passes. A preview build's
 * `0.0.0-<channel>-<build>` says nothing of where it stands among releases, so it accepts only the same channel's
 * builds from its own on: a newer beta service the person started keeps running, and a release or another channel's
 * build is replaced.
 */
export function atLeast(running: string, minimum: string) {
  if (/^v?0\.0\.0-/.test(minimum)) {
    const wanted = PREVIEW.exec(minimum.replace(/^v/, ""))
    const found = PREVIEW.exec(running.replace(/^v/, ""))

    if (!wanted || !found) return running.replace(/^v/, "") === minimum.replace(/^v/, "")

    return found[1] === wanted[1] && found[2]!.localeCompare(wanted[2]!, undefined, { numeric: true }) >= 0
  }

  const parse = (version: string) => /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(version.replace(/^v/, ""))
  const left = parse(running)
  const right = parse(minimum)

  if (!left || !right) return true

  const core = [1, 2, 3].map((index) => Number(left[index]) - Number(right[index])).find((difference) => difference)

  if (core !== undefined) return core > 0

  if (!left[4] || !right[4]) return !left[4]

  return left[4].localeCompare(right[4], undefined, { numeric: true }) >= 0
}

// A preview build's version: its channel, which may hold hyphens, and its build number (a run, `run.attempt`, or a
// local build's timestamp).
const PREVIEW = /^0\.0\.0-(.+)-(\d+(?:\.\d+)?)$/

// Retrying on timeout can also replace a server stuck in a migration longer than 120 s, which is accepted.
export function shouldRetryEnsure(version: string | ((running: string) => boolean) | undefined, message: string) {
  if (Predicate.isString(version)) return false

  return (
    message === "Background service failed to start" ||
    message === "Timed out waiting for the background service to start"
  )
}

export function stageName(version: string, arch = process.arch) {
  return `${version}-${arch}`.replace(/[^a-zA-Z0-9._-]/g, "-")
}

export function keptStages(bundledVersion: string, runningVersion?: string, arch = process.arch) {
  const stages = [stageName(bundledVersion, arch)]

  if (runningVersion && runningVersion !== bundledVersion) stages.push(stageName(runningVersion, arch))

  return stages
}
