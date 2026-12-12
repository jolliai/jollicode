export * as JolliToolActivityClock from "./tool-activity-clock"

import { execFile } from "node:child_process"
import { readdir, readFile } from "node:fs/promises"
import os from "node:os"
import { promisify } from "node:util"
import { Cause, type Duration, Effect, Schedule } from "effect"
import type { ToolEvent } from "./tool-activity-event"

/**
 * HOW THIS DEVICE'S CLOCK STANDS AGAINST ITS BOOT, SO A CLOCK CHANGED WHILE EVENTS WAIT IN THE QUEUE CAN BE UNDONE.
 *
 * The gateway moves a batch by one offset, measured as it arrives. An event captured before the clock was set
 * forward or back has to be put on the clock as it stands at the send first, or that offset moves it by the change.
 *
 * `base` is the wall clock less the time since boot. Setting the clock moves it by as much; a sleep does not, since
 * every uptime read here counts sleep: on macOS the wall clock less `kern.boottime`, which setting the clock moves
 * by the same amount; on Linux `CLOCK_BOOTTIME`; on Windows `GetTickCount64`. The queue is shared by every process
 * on the machine and outlives them, so a reading kept in memory would not do: each row carries its own.
 *
 * ⚠ ONLY WITHIN ONE BOOT. Two bases from different boots differ by the time between the boots, not by a clock
 * change. A row from another boot, or from a boot with no id (Windows has none that can be read), is not moved
 * here; the gateway's per-batch offset is all it gets.
 *
 * ⚠ NOT IN A VIRTUAL MACHINE. A guest (WSL, Docker Desktop, a Linux or macOS VM) is paused while its host sleeps,
 * and its time since boot does not count the pause; when it wakes, time sync steps its wall clock forward by the
 * whole sleep, which reads here as the clock set forward within the boot, and would move every queued event as
 * late. A guest is given no boot id, as Windows, so nothing is moved there. It is recognised as best it can be
 * from what its kernel, devices, CPU and firmware report ({@link linuxGuest}, {@link darwinBoot}); a guest none of
 * them marks is treated as a host.
 */
export interface Reading {
  /** This boot's id; `undefined` where none can be read. */
  readonly boot: string | undefined
  /** Epoch milliseconds: the wall clock less the time since boot. */
  readonly base: number
}

/** What a queued row stored of the reading at its capture. `null` for a row queued before readings were kept. */
export interface Captured {
  readonly boot: string | null
  readonly base: number | null
}

/**
 * The smallest change that counts. macOS and Linux give the time since boot in whole seconds, so two readings of
 * an unchanged clock differ by up to one.
 */
export const MIN_CHANGE_MS = 2_000

/** Reads this boot's id: `undefined` where the platform has none to read. */
export type BootSource = () => Promise<string | undefined>

/** This device's clock, as the service reads it. */
export interface DeviceClock {
  /** The clock as it stands now. Never throws. Its `boot` is `undefined` until `load` has read the id. */
  readonly read: () => Reading
  /**
   * Reads this boot's id, in the background: it cannot change while the process runs, so it is read once. A failed
   * read is tried again after 1, 2, 4 and 8 seconds (not when the source is missing), and logged once if every try
   * fails. Until it succeeds, this process queues its events with no boot, and they are never moved. Never fails.
   */
  readonly load: Effect.Effect<void>
}

export interface MakeOptions {
  /** Defaults to the platform's boot id. */
  readonly source?: BootSource
  /** The first retry's delay. */
  readonly retryDelay?: Duration.Input
  /** The wall clock, epoch milliseconds. */
  readonly now?: () => number
  /** The time since boot, in seconds. */
  readonly uptime?: () => number
}

export function make(options: MakeOptions = {}): DeviceClock {
  const now = options.now ?? Date.now
  const uptime = options.uptime ?? os.uptime
  let boot: string | undefined
  return {
    read: () => ({ boot, base: Math.round(now() - uptime() * 1000) }),
    load: Effect.tryPromise({ try: options.source ?? readBootId, catch: (error) => error }).pipe(
      // A file that is not there will not appear: Linux without `boot_id` is not asked again.
      Effect.retry({
        schedule: Schedule.exponential(options.retryDelay ?? "1 second"),
        times: 4,
        while: (error) => errorName(error).code !== "ENOENT",
      }),
      Effect.tap((id) =>
        Effect.sync(() => {
          boot = id?.trim() || undefined
        }),
      ),
      // The error's name and code alone, as the service logs its errors.
      Effect.catchCause((cause) =>
        Effect.logWarning("Jolli: tool activity could not read this boot's id", errorName(Cause.squash(cause))),
      ),
    ),
  }
}

/**
 * How far to move the times of an event captured at `captured` to put them on the clock as it stands at `now`:
 * forward for a clock set forward since, back for one set back. Zero when the two cannot be related, or the clock
 * moved by less than {@link MIN_CHANGE_MS}.
 */
export function shift(captured: Captured, now: Reading): number {
  if (captured.boot === null || captured.base === null || now.boot === undefined) return 0
  if (captured.boot !== now.boot) return 0
  const change = now.base - captured.base
  return Math.abs(change) < MIN_CHANGE_MS ? 0 : change
}

/** `event` with its `startedAt` and `endedAt` moved by `ms`. A time that is no date is left as it is. */
export function moved<Event extends Pick<ToolEvent, "startedAt" | "endedAt">>(event: Event, ms: number): Event {
  if (ms === 0) return event
  return { ...event, startedAt: movedTime(event.startedAt, ms), endedAt: movedTime(event.endedAt, ms) }
}

function movedTime(time: string, ms: number) {
  const parsed = Date.parse(time)
  return Number.isFinite(parsed) ? new Date(parsed + ms).toISOString() : time
}

function errorName(error: unknown): { readonly error: string; readonly code?: string } {
  if (!(error instanceof Error)) return { error: "unknown" }
  const code = "code" in error && typeof error.code === "string" ? error.code : undefined
  return code ? { error: error.name, code } : { error: error.name }
}

/**
 * The platform's boot id: Linux's `boot_id`, macOS's `kern.bootsessionuuid`; none elsewhere, nor in a virtual
 * machine. Rejects on failure.
 */
async function readBootId() {
  if (process.platform === "linux") {
    if (linuxGuest(await linuxMarks())) return undefined
    return readFile("/proc/sys/kernel/random/boot_id", "utf8")
  }
  if (process.platform !== "darwin") return undefined
  // One call for both. One that exits with a status, as it does on a macOS that does not know an OID, gives no id
  // and is not tried again; one that times out or cannot start rejects, and is.
  const result = await promisify(execFile)("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present", "kern.bootsessionuuid"], {
    encoding: "utf8",
    timeout: 2_000,
  }).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && typeof error.code === "number") return undefined
    throw error
  })
  return result ? darwinBoot(result.stdout) : undefined
}

/** What a Linux kernel, CPU and firmware report that can mark it a virtual machine's guest; "" for what is not there. */
export interface LinuxMarks {
  /** `/proc/sys/kernel/osrelease`. */
  readonly osrelease: string
  /** `/proc/cpuinfo`. */
  readonly cpuinfo: string
  /** `/sys/class/dmi/id/sys_vendor` and `product_name`, one per line. */
  readonly firmware: string
  /** `/proc/device-tree/compatible`. */
  readonly deviceTree: string
  /** Whether `/sys/bus/virtio/devices` lists any device. */
  readonly virtio: boolean
}

async function linuxMarks(): Promise<LinuxMarks> {
  const read = (path: string) => readFile(path, "utf8").catch(() => "")
  const [osrelease, cpuinfo, vendor, product, deviceTree, virtio] = await Promise.all([
    read("/proc/sys/kernel/osrelease"),
    read("/proc/cpuinfo"),
    read("/sys/class/dmi/id/sys_vendor"),
    read("/sys/class/dmi/id/product_name"),
    read("/proc/device-tree/compatible"),
    readdir("/sys/bus/virtio/devices").then(
      (devices) => devices.length > 0,
      () => false,
    ),
  ])
  return { osrelease, cpuinfo, firmware: `${vendor}\n${product}`, deviceTree, virtio }
}

/**
 * Whether Linux runs as a virtual machine's guest: a WSL, Docker Desktop or OrbStack kernel, virtio devices (the
 * paravirtual devices of QEMU, KVM and Apple's Virtualization framework, which Lima, Colima, Rancher Desktop, Tart
 * and UTM run on; no machine's own hardware has them), the CPU's hypervisor flag (x86), firmware a hypervisor names,
 * or QEMU's Arm board. A guest with none of these, as Hyper-V's outside WSL can be on Arm, reads as a host.
 */
export function linuxGuest(marks: LinuxMarks) {
  if (/microsoft|wsl|linuxkit|orbstack/i.test(marks.osrelease)) return true
  if (marks.virtio) return true
  if (/^flags\s*:.*\bhypervisor\b/m.test(marks.cpuinfo)) return true
  if (
    /qemu|kvm|vmware|virtualbox|innotek|parallels|xen|bochs|virtual machine|virtualization|amazon ec2|google compute/i.test(
      marks.firmware,
    )
  )
    return true
  return marks.deviceTree.includes("dummy-virt")
}

/** The boot id in `sysctl -n kern.hv_vmm_present kern.bootsessionuuid`'s output; none in a virtual machine. */
export function darwinBoot(stdout: string) {
  const [vmm, id] = stdout.split("\n")
  return vmm?.trim() === "0" ? id : undefined
}
