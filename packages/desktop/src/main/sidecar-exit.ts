import { constants } from "node:os"

/** The signals the app sends when a stop runs past its deadline. */
export const EXIT_SIGNALS = ["SIGTERM", "SIGINT"] as const
export type ExitSignal = (typeof EXIT_SIGNALS)[number]

/** What the sidecar's way out needs from the process it runs in. */
export type SidecarExitDeps = {
  /** Stops the server's listener, if it started. */
  closeListener(): void | Promise<void>
  /** The tool activity reporter's last flush, capped at 3 seconds; undefined until the server bundle is imported. */
  flush(): Promise<void> | undefined
  /** Tells the app the stop finished. */
  stopped(): void
  exit(code: number): void
}

/**
 * ⚠ THE SIDECAR ENDS ONLY AFTER THE TOOL ACTIVITY REPORTER'S LAST FLUSH: on a stop command, and on a signal, which
 * the app sends when a stop runs past its deadline. Nothing else would send what the reporter queued before the next
 * launch. A flush that fails never keeps the sidecar from ending.
 */
export function sidecarExit(deps: SidecarExitDeps) {
  async function flushQuietly() {
    await deps.flush()?.catch(() => undefined)
  }

  return {
    /** A stop command: the listener closes, then what was queued goes, then the app is told and the process ends. */
    async stop() {
      try {
        await deps.closeListener()
      } finally {
        // A quit is the common way out: what the reporter queued goes now, not at the next launch.
        await flushQuietly()
        deps.stopped()
        deps.exit(0)
      }
    },

    /** A signal: what was queued goes, then the process ends with the code a process the signal killed reports. */
    async signal(signal: ExitSignal) {
      await flushQuietly()
      // So the app can still tell a forced stop from a clean exit.
      deps.exit(128 + constants.signals[signal])
    },
  }
}

/** Handles each exit signal once; a second signal of the same kind ends the process at once. */
export function onExitSignals(
  target: { once(signal: ExitSignal, listener: () => void): unknown },
  handle: (signal: ExitSignal) => Promise<void>,
) {
  EXIT_SIGNALS.forEach((signal) => target.once(signal, () => void handle(signal)))
}
