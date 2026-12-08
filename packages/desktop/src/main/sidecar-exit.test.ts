import { describe, expect, test } from "bun:test"
import { EXIT_SIGNALS, type ExitSignal, onExitSignals, sidecarExit, type SidecarExitDeps } from "./sidecar-exit"

/** A sidecar whose every step is written to `steps`, in the order it ran. */
function recorded(overrides: Partial<SidecarExitDeps> = {}) {
  const steps: string[] = []
  const exit = sidecarExit({
    closeListener: () => void steps.push("close"),
    flush: () => {
      steps.push("flush")
      return Promise.resolve()
    },
    stopped: () => void steps.push("stopped"),
    exit: (code) => void steps.push(`exit ${code}`),
    ...overrides,
  })
  return { exit, steps }
}

describe("sidecarExit", () => {
  test("a stop closes the listener, sends what was queued, then tells the app and exits 0", async () => {
    const { exit, steps } = recorded()
    await exit.stop()
    expect(steps).toEqual(["close", "flush", "stopped", "exit 0"])
  })

  test("a stop waits for the flush to finish before it says stopped", async () => {
    const steps: string[] = []
    let finish = () => {}
    const { exit } = recorded({
      flush: () => new Promise<void>((resolve) => (finish = resolve)),
      stopped: () => void steps.push("stopped"),
      exit: (code) => void steps.push(`exit ${code}`),
    })
    const stopping = exit.stop()
    await Promise.resolve()
    expect(steps).toEqual([])
    finish()
    await stopping
    expect(steps).toEqual(["stopped", "exit 0"])
  })

  test("a stop still ends when the flush fails or the listener will not close", async () => {
    const failedFlush = recorded({ flush: () => Promise.reject(new Error("gateway down")) })
    await failedFlush.exit.stop()
    expect(failedFlush.steps).toEqual(["close", "stopped", "exit 0"])

    const stuck = recorded({
      closeListener: () => Promise.reject(new Error("still listening")),
    })
    await expect(stuck.exit.stop()).rejects.toThrow("still listening")
    expect(stuck.steps).toEqual(["flush", "stopped", "exit 0"])
  })

  test("a stop before the server was imported has nothing to flush and ends at once", async () => {
    const { exit, steps } = recorded({ flush: () => undefined })
    await exit.stop()
    expect(steps).toEqual(["close", "stopped", "exit 0"])
  })

  test("a signal sends what was queued, then exits with the code the signal would have", async () => {
    for (const [signal, code] of [
      ["SIGTERM", 143],
      ["SIGINT", 130],
    ] as const) {
      const { exit, steps } = recorded()
      await exit.signal(signal)
      expect(steps).toEqual(["flush", `exit ${code}`])
    }
  })

  test("a signal exits even when the flush fails", async () => {
    const { exit, steps } = recorded({ flush: () => Promise.reject(new Error("gateway down")) })
    await exit.signal("SIGTERM")
    expect(steps).toEqual(["exit 143"])
  })
})

describe("onExitSignals", () => {
  test("handles SIGTERM and SIGINT once each, so a second signal of the kind is the default one", () => {
    const listeners = new Map<ExitSignal, () => void>()
    const handled: ExitSignal[] = []
    onExitSignals(
      { once: (signal, listener) => listeners.set(signal, listener) },
      async (signal) => void handled.push(signal),
    )
    expect([...listeners.keys()]).toEqual([...EXIT_SIGNALS])
    listeners.get("SIGINT")?.()
    expect(handled).toEqual(["SIGINT"])
  })
})
