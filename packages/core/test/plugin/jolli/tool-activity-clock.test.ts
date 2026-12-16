import { describe, expect, test } from "bun:test"
import { Effect, Fiber, Logger } from "effect"
import { TestClock } from "effect/testing"
import { JolliToolActivityClock } from "../../../src/plugin/jolli/tool-activity-clock.js"
import { it } from "../../lib/effect.js"

const HOUR = 60 * 60 * 1000

/** Collects the messages `effect` logs. */
function collecting() {
  const messages: unknown[] = []
  const layer = Logger.layer([
    Logger.make((options) => {
      messages.push(options.message)
    }),
  ])
  return { messages, layer }
}

/** Runs a load under the test clock, moving it through the 1, 2, 4 and 8 second retries. */
const loaded = (clock: JolliToolActivityClock.DeviceClock, layer: ReturnType<typeof collecting>["layer"]) =>
  Effect.gen(function* () {
    const fiber = yield* clock.load.pipe(Effect.provide(layer), Effect.forkChild({ startImmediately: true }))
    for (const seconds of [1, 2, 4, 8]) {
      yield* Effect.yieldNow
      yield* TestClock.adjust(`${seconds} seconds`)
    }
    yield* Fiber.join(fiber)
  })

/** A device whose wall clock and time since boot the test moves. */
function device() {
  const state = { wall: 1_765_000_000_000, uptimeSeconds: 3_600 }
  const clock = JolliToolActivityClock.make({
    source: async () => "boot-1",
    now: () => state.wall,
    uptime: () => state.uptimeSeconds,
  })
  return { state, clock }
}

describe("JolliToolActivityClock.make", () => {
  test("the base is the wall clock less the time since boot", () => {
    const { clock } = device()
    // 1_765_000_000_000 ms less 3_600 s.
    expect(clock.read().base).toBe(1_764_996_400_000)
  })

  test("a sleep moves the wall clock and the time since boot together, so the base stays", () => {
    const { state, clock } = device()
    state.wall += 8 * HOUR
    state.uptimeSeconds += 8 * 3_600
    expect(clock.read().base).toBe(1_764_996_400_000)
  })

  test("setting the clock moves the wall clock alone, so the base moves by as much", () => {
    const { state, clock } = device()
    state.wall += 3 * HOUR
    expect(clock.read().base).toBe(1_764_996_400_000 + 3 * HOUR)
  })

  it.effect("the boot is unknown until it is loaded, then read from the source once", () =>
    Effect.gen(function* () {
      let calls = 0
      const clock = JolliToolActivityClock.make({
        source: async () => {
          calls++
          return " boot-1\n"
        },
      })
      expect(clock.read().boot).toBeUndefined()
      yield* clock.load
      expect(clock.read().boot).toBe("boot-1")
      expect(clock.read().boot).toBe("boot-1")
      expect(calls).toBe(1)
    }),
  )

  it.effect("a failed read is tried again after 1 and 2 seconds, and only a success is kept", () =>
    Effect.gen(function* () {
      let calls = 0
      const clock = JolliToolActivityClock.make({
        source: async () => {
          calls++
          if (calls < 3) throw new Error("sysctl timed out")
          return "boot-1"
        },
      })
      const log = collecting()
      yield* loaded(clock, log.layer)
      expect(log.messages).toEqual([])
      expect(calls).toBe(3)
      expect(clock.read().boot).toBe("boot-1")
    }),
  )

  it.effect(
    "a read that fails every try (1, 2, 4, 8 seconds) leaves the boot unknown and is logged once, by name and code",
    () =>
      Effect.gen(function* () {
        let calls = 0
        const clock = JolliToolActivityClock.make({
          source: async () => {
            calls++
            throw Object.assign(new Error("Command failed: /usr/sbin/sysctl -n kern.bootsessionuuid"), {
              code: "ETIMEDOUT",
            })
          },
        })
        const log = collecting()
        yield* loaded(clock, log.layer)
        expect(calls).toBe(5)
        // No message, command line or stack.
        expect(log.messages).toEqual([
          ["Jolli: tool activity could not read this boot's id", { error: "Error", code: "ETIMEDOUT" }],
        ])
        expect(clock.read().boot).toBeUndefined()
      }),
  )

  it.effect("a source that is not there, as Linux without boot_id, is not tried again", () =>
    Effect.gen(function* () {
      let calls = 0
      const clock = JolliToolActivityClock.make({
        source: async () => {
          calls++
          throw Object.assign(new Error("no such file"), { code: "ENOENT" })
        },
      })
      const log = collecting()
      yield* clock.load.pipe(Effect.provide(log.layer))
      expect(log.messages).toHaveLength(1)
      expect(calls).toBe(1)
      expect(clock.read().boot).toBeUndefined()
    }),
  )

  it.effect("a platform with no boot id, as Windows or a VM guest, is not tried again", () =>
    Effect.gen(function* () {
      let calls = 0
      const clock = JolliToolActivityClock.make({
        source: async () => {
          calls++
          return undefined
        },
      })
      const log = collecting()
      yield* clock.load.pipe(Effect.provide(log.layer))
      expect(log.messages).toEqual([])
      expect(calls).toBe(1)
      expect(clock.read().boot).toBeUndefined()
    }),
  )

  test.if(process.platform === "darwin" || process.platform === "linux")(
    "this machine reads its boot id unless it is a VM guest (WSL among them), and two readings of an unchanged clock move nothing",
    async () => {
      const clock = JolliToolActivityClock.make()
      await Effect.runPromise(clock.load)
      const first = clock.read()
      if (process.platform === "linux" && JolliToolActivityClock.linuxGuest(await JolliToolActivityClock.linuxMarks()))
        expect(first.boot).toBeUndefined()
      if (first.boot !== undefined) expect(first.boot).toMatch(/^[0-9a-f-]{36}$/i)
      const second = clock.read()
      expect(second.boot).toBe(first.boot)
      expect(JolliToolActivityClock.shift({ boot: first.boot ?? null, base: first.base }, second)).toBe(0)
    },
  )
})

describe("JolliToolActivityClock virtual machines", () => {
  const host: JolliToolActivityClock.LinuxMarks = {
    osrelease: "6.8.0-45-generic\n",
    cpuinfo: "processor\t: 0\nflags\t\t: fpu vme de pse tsc msr pae mce cx8 apic sep\n",
    firmware: "LENOVO\n21CB\n",
    deviceTree: "",
    virtio: false,
  }

  test("a Linux host, a Surface among them, is not a guest", () => {
    expect(JolliToolActivityClock.linuxGuest(host)).toBe(false)
    expect(JolliToolActivityClock.linuxGuest({ ...host, firmware: "Microsoft Corporation\nSurface Laptop 5\n" })).toBe(
      false,
    )
    // An Arm host's cpuinfo has no flags line, and no hypervisor.
    expect(JolliToolActivityClock.linuxGuest({ ...host, cpuinfo: "processor\t: 0\nFeatures\t: fp asimd\n" })).toBe(
      false,
    )
  })

  test("virtio devices mark a guest, as under Apple's Virtualization framework, which reports no firmware", () => {
    // As Docker Desktop's guest on Apple silicon reports, but for its kernel's name.
    const appleVirtualization = {
      osrelease: "6.12.54\n",
      cpuinfo: "processor\t: 0\nFeatures\t: fp asimd\nCPU implementer\t: 0x61\n",
      firmware: "\n",
      deviceTree: "",
      virtio: true,
    }
    expect(JolliToolActivityClock.linuxGuest(appleVirtualization)).toBe(true)
    expect(
      JolliToolActivityClock.linuxGuest({ ...host, firmware: "Apple Inc.\nApple Virtualization Generic Platform\n" }),
    ).toBe(true)
  })

  test("WSL, Docker Desktop and OrbStack kernels are guests", () => {
    for (const osrelease of [
      "5.15.167.4-microsoft-standard-WSL2",
      "6.12.54-linuxkit",
      "6.14.10-orbstack-00291-g1b252bd3edea",
    ])
      expect(JolliToolActivityClock.linuxGuest({ ...host, osrelease })).toBe(true)
  })

  test("the x86 hypervisor flag, a hypervisor's firmware, or QEMU's Arm board marks a guest", () => {
    expect(
      JolliToolActivityClock.linuxGuest({
        ...host,
        cpuinfo: "processor\t: 0\nflags\t\t: fpu vme hypervisor lahf_lm\n",
      }),
    ).toBe(true)
    for (const firmware of [
      "QEMU\nStandard PC (Q35 + ICH9, 2009)\n",
      "VMware, Inc.\nVMware Virtual Platform\n",
      "Parallels International GmbH.\nParallels ARM Virtual Machine\n",
      "Microsoft Corporation\nVirtual Machine\n",
      "innotek GmbH\nVirtualBox\n",
    ])
      expect(JolliToolActivityClock.linuxGuest({ ...host, firmware })).toBe(true)
    expect(JolliToolActivityClock.linuxGuest({ ...host, deviceTree: "linux,dummy-virt\u0000" })).toBe(true)
  })

  test("macOS gives its boot id only when no hypervisor is present", () => {
    expect(JolliToolActivityClock.darwinBoot("0\n65D2DB55-07A2-4F1D-9FAD-87C74AB82BEC\n")).toBe(
      "65D2DB55-07A2-4F1D-9FAD-87C74AB82BEC",
    )
    expect(JolliToolActivityClock.darwinBoot("1\n65D2DB55-07A2-4F1D-9FAD-87C74AB82BEC\n")).toBeUndefined()
    expect(JolliToolActivityClock.darwinBoot("")).toBeUndefined()
  })
})

describe("JolliToolActivityClock.shift", () => {
  const captured = { boot: "boot-1", base: 1_000_000 }

  test("a clock set forward or back since the capture gives that change", () => {
    expect(JolliToolActivityClock.shift(captured, { boot: "boot-1", base: 1_000_000 + 3 * HOUR })).toBe(3 * HOUR)
    expect(JolliToolActivityClock.shift(captured, { boot: "boot-1", base: 1_000_000 - 3 * HOUR })).toBe(-3 * HOUR)
  })

  test("a change under the minimum gives nothing", () => {
    const under = JolliToolActivityClock.MIN_CHANGE_MS - 1
    expect(JolliToolActivityClock.shift(captured, { boot: "boot-1", base: 1_000_000 + under })).toBe(0)
    expect(JolliToolActivityClock.shift(captured, { boot: "boot-1", base: 1_000_000 - under })).toBe(0)
    const at = JolliToolActivityClock.MIN_CHANGE_MS
    expect(JolliToolActivityClock.shift(captured, { boot: "boot-1", base: 1_000_000 + at })).toBe(at)
  })

  test("readings that cannot be related give nothing", () => {
    const later = 1_000_000 + 3 * HOUR
    expect(JolliToolActivityClock.shift(captured, { boot: "boot-2", base: later })).toBe(0)
    expect(JolliToolActivityClock.shift(captured, { boot: undefined, base: later })).toBe(0)
    expect(JolliToolActivityClock.shift({ boot: null, base: 1_000_000 }, { boot: "boot-1", base: later })).toBe(0)
    expect(JolliToolActivityClock.shift({ boot: "boot-1", base: null }, { boot: "boot-1", base: later })).toBe(0)
  })
})

describe("JolliToolActivityClock.moved", () => {
  const event = { startedAt: "2026-12-07T10:00:00.000Z", endedAt: "2026-12-07T10:00:02.500Z" }

  test("moves both times by the shift", () => {
    expect(JolliToolActivityClock.moved(event, 3 * HOUR)).toMatchObject({
      startedAt: "2026-12-07T13:00:00.000Z",
      endedAt: "2026-12-07T13:00:02.500Z",
    })
  })

  test("a shift of zero hands back the same event", () => {
    expect(JolliToolActivityClock.moved(event, 0)).toBe(event)
  })

  test("a time that is no date is left as it is", () => {
    const odd = { ...event, startedAt: "not a date" }
    expect(JolliToolActivityClock.moved(odd, HOUR)).toMatchObject({
      startedAt: "not a date",
      endedAt: "2026-12-07T11:00:02.500Z",
    })
  })
})
