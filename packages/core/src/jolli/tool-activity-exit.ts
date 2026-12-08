export * as JolliToolActivityExit from "./tool-activity-exit"

/**
 * THE TOOL ACTIVITY REPORTER'S LAST FLUSH, FOR A PROCESS THAT EXITS WITHOUT CLOSING THE SERVICE.
 *
 * The service flushes once more as its scope closes, but no shipped surface closes it: the CLI and the TUI end with
 * `process.exit()`, and the desktop app stops its sidecar with a signal when a stop takes too long. So every service,
 * as it is built, files its last flush here, and each exit path awaits {@link flush} before it ends the process.
 *
 * ⚠ IT NEVER HOLDS AN EXIT UP PAST THE CAP, AND NEVER FAILS. What it cannot send stays queued for the next launch.
 *
 * Kept apart from the reporter so that an exit path reaches it without loading the reporter.
 */

/** How long the last flush may take. */
export const TIMEOUT_MS = 3_000

const flushes = new Set<() => Promise<void>>()

/** Files a service's last flush; the returned function takes it back, as the service closes. */
export function register(flush: () => Promise<void>): () => void {
  flushes.add(flush)
  return () => {
    flushes.delete(flush)
  }
}

/** Runs every filed flush at once, and resolves once they have all ended or `timeout` milliseconds have passed. */
export async function flush(timeout = TIMEOUT_MS): Promise<void> {
  if (flushes.size === 0) return
  const capped = Promise.withResolvers<void>()
  const timer = setTimeout(capped.resolve, timeout)
  await Promise.race([Promise.allSettled([...flushes].map((run) => Promise.resolve().then(run))), capped.promise])
  clearTimeout(timer)
}
