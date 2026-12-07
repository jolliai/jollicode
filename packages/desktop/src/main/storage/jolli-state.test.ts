import { expect, test } from "bun:test"
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { migrateJolliState } from "./jolli-state"

test("copies v1's state once, keeps it for v1, and never overwrites v2's", () => {
  const userData = mkdtempSync(path.join(tmpdir(), "jolli-state-"))
  writeFileSync(path.join(userData, "jollicode.settings"), '{"wslServers":[{"distro":"Ubuntu"}]}')
  writeFileSync(path.join(userData, "jollicode.window.main.dat"), "{}")
  writeFileSync(path.join(userData, "jollicode.global.dat"), '{"v1":true}')
  writeFileSync(path.join(userData, "opencode.global.dat"), '{"v2":true}')

  expect(migrateJolliState(userData).sort()).toEqual(["opencode.settings", "opencode.window.main.dat"])
  expect(readFileSync(path.join(userData, "opencode.settings"), "utf8")).toContain("Ubuntu")
  expect(readFileSync(path.join(userData, "opencode.global.dat"), "utf8")).toBe('{"v2":true}')
  expect(readdirSync(userData).filter((name) => name.startsWith("jollicode.")).sort()).toEqual([
    "jollicode.global.dat",
    "jollicode.settings",
    "jollicode.window.main.dat",
  ])

  // v2 later imports and removes its stores; v1's files are not copied again, not even the one whose
  // name v2 held, so its v1-only keys stay out.
  rmSync(path.join(userData, "opencode.global.dat"))
  rmSync(path.join(userData, "opencode.window.main.dat"))
  expect(migrateJolliState(userData)).toEqual([])
  expect(existsSync(path.join(userData, "opencode.global.dat"))).toBe(false)
  expect(existsSync(path.join(userData, "opencode.window.main.dat"))).toBe(false)
})

test("a copy that fails is tried again on the next launch, and the launch goes on", () => {
  const userData = mkdtempSync(path.join(tmpdir(), "jolli-state-locked-"))
  writeFileSync(path.join(userData, "jollicode.settings"), "{}")
  chmodSync(userData, 0o555)

  try {
    expect(migrateJolliState(userData)).toEqual([])
  } finally {
    chmodSync(userData, 0o755)
  }

  expect(migrateJolliState(userData)).toEqual(["opencode.settings"])
})

test("does nothing without a userData directory", () => {
  expect(migrateJolliState(path.join(tmpdir(), "jolli-state-missing-dir"))).toEqual([])
})
