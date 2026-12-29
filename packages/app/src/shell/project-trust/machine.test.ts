import { expect, test } from "bun:test"
import type { ProjectTrustReport } from "@opencode/client/promise"
import { transition, view } from "./machine"

const report: ProjectTrustReport = {
  active: "restricted",
  state: "restricted",
  available: true,
  declined: false,
  fingerprint: "first",
  items: [{ kind: "plugin", path: "plugin.ts" }],
}

test("only the current report and its own timer can enable approval", () => {
  const ready = transition({ type: "checking", attempt: 0 }, { type: "loaded", attempt: 0, report })
  expect(view(ready).actions).toEqual(["declined", "trusted"])
  expect(transition(ready, { type: "choose", action: "trusted" })).toBe(ready)
  expect(transition(ready, { type: "choose", action: "declined" }).type).toBe("saving")
  const refresh = transition(ready, { type: "refresh" })
  expect(transition(refresh, { type: "loaded", attempt: 0, report })).toBe(refresh)
  const next = transition(refresh, { type: "loaded", attempt: 1, report: { ...report, fingerprint: "second" } })
  expect(view(next).changed).toBe(true)
  expect(transition(next, { type: "elapsed", attempt: 0 })).toBe(next)
  const unlocked = transition(next, { type: "elapsed", attempt: 1 })
  const saving = transition(unlocked, { type: "choose", action: "trusted" })
  expect(saving).toMatchObject({ type: "saving", report: { fingerprint: "second" } })
  expect(transition(saving, { type: "refresh" })).toBe(saving)
  expect(transition(saving, { type: "failed", attempt: 2 })).toMatchObject({ type: "checking", attempt: 3 })
})

test("managed and unreadable projects offer no trust actions", () => {
  for (const change of [{ available: false }, { problem: { reason: "database" as const } }]) {
    const state = transition(
      { type: "checking", attempt: 0 },
      { type: "loaded", attempt: 0, report: { ...report, ...change } },
    )

    expect(view(state).actions).toEqual([])
    expect(transition(state, { type: "choose", action: "trusted" })).toBe(state)
  }
})
