import { expect, test } from "bun:test"
import { Schema } from "effect"
import { school, checkModes, variants } from "../script/jolli-e2e-school"
import { stopRun } from "../script/jolli-e2e-target"

for (const sets of [false, true]) {
  test(`prepares separate assignments and unchanged membership across two cases and a retry (sets=${sets})`, async () => {
    const groups: {
      id: number
      name: string
      groupSetId: number
      members: { userId: number; name: string; seated: boolean }[]
    }[] = []
    const assignments: {
      id: number
      title: string
      groupSetId?: number
      workMode?: string
      parts: { id: number; workedIn?: string }[]
      updatedAt: string
    }[] = []
    const saved: string[] = []
    const calls: string[] = []
    let course = 0
    let set = 0
    const fixture = school(
      async (url, method = "GET", data) => {
        calls.push(method + " " + url)
        if (url === "/api/courses") return { id: ++course }
        const base = "/api/courses/" + course
        const route = url.slice(base.length)
        if (route === "/assistants")
          return { assistants: [{ id: 10, isDefault: true, jrn: "jrn:fixture", updatedAt: "1" }] }
        if (route === "") return { requiresCoding: true, passcode: "fixture" }
        if (route === "/roster") return [1, 2].map((userId) => ({ userId, standing: "seated" }))
        if (route === "/groups/sets") {
          if (method === "GET") return sets ? { sets: [] } : undefined
          expect(sets).toBe(true)
          return { id: ++set }
        }
        if (route === "/groups") {
          if (method === "GET") return { groups }
          const row = Schema.decodeUnknownSync(
            Schema.Struct({
              name: Schema.String,
              memberIds: Schema.Array(Schema.Number),
              groupSetId: Schema.optionalKey(Schema.Number),
            }),
          )(data)
          expect(row.groupSetId).toBe(sets ? set : undefined)
          const group = {
            id: groups.length + 1,
            name: row.name,
            groupSetId: set || course,
            members: row.memberIds.map((userId) => ({ userId, name: "Learner " + userId, seated: true })),
          }
          groups.push(group)
          return group
        }
        if (route === "/assignments") {
          const id = assignments.length + 1
          const item = {
            id,
            title: Schema.decodeUnknownSync(Schema.Struct({ title: Schema.String }))(data).title,
            updatedAt: "1",
            parts: [{ id: id + 10 }],
          }
          assignments.push(item)
          return item
        }
        const item = assignments.at(-1)
        if (item && route === "/assignments/" + item.id) {
          if (method === "PATCH") {
            Object.assign(item, data)
            expect(item.groupSetId).toBe(sets ? set : undefined)
            expect(item.workMode).toBe("group")
          }
          return item
        }
        if (item && route.endsWith("/parts/" + item.parts[0].id)) Object.assign(item.parts[0], data)
        if (item && route === "/assignments/" + item.id + "/publish") {
          expect(calls.at(-2)).toBe("GET " + base + "/groups")
          saved.push(JSON.stringify([item, groups.at(-1)]))
        }
        return null
      },
      [
        { id: 1, request: async () => null },
        { id: 2, request: async () => null },
      ],
      "fixture",
    )
    const one = await fixture.prepare("local", "E11-B", 1)
    const two = await fixture.prepare("local", "E15-A", 1)
    const retry = await fixture.prepare("local", "E11-B", 2)
    expect(fixture.courses).toHaveLength(sets ? 1 : 3)
    expect(new Set([one, two, retry].map((item) => item.assignmentId)).size).toBe(3)
    expect(new Set([one, two, retry].map((item) => item.groupSetId ?? item.courseId)).size).toBe(3)
    expect(saved).toEqual(assignments.map((item, index) => JSON.stringify([item, groups[index]])))
    expect(calls.some((item) => item.startsWith("DELETE"))).toBe(false)
    await fixture.cleanup()
    for (const id of fixture.courses) {
      const index = calls.indexOf("DELETE /api/courses/" + id)
      expect(calls[index - 1]).toBe("POST /api/courses/" + id + "/archive")
    }
  })
}

for (const outcome of ["complete", "stop", "throw"] as const) {
  test("restores the original coding mode and preserves existing rules on " + outcome, async () => {
    const settings = { coding: "shadow" }
    const existing = { id: 1, title: "School rule", kind: "data", mode: "enforce" }
    const rules = [existing]
    const started: string[] = []
    const result = checkModes(
      async (url, method = "GET", data) => {
        if (url.endsWith("/overview")) return { modes: settings }
        if (url.endsWith("/modes")) Object.assign(settings, data)
        if (url.endsWith("/rules") && method === "POST")
          rules.push({ id: 2, title: "Jolli Code E05 local", kind: "data", mode: "shadow" })
        if (url.endsWith("/rules/2") && method === "PATCH") Object.assign(rules[1], data)
        if (url.endsWith("/rules/2") && method === "DELETE") rules.pop()
        return { rules, dataRulesWritable: true }
      },
      "local",
      async (variant, attempt, ruleId) => {
        expect(ruleId).toBe(variant === "institution" ? 2 : undefined)
        started.push(variant)
        expect(attempt).toBe(started.length)
        expect(settings.coding).toBe(variant === "institution" ? "off" : variant)
        if (variant === "institution") {
          expect(rules.at(-1)?.mode).toBe("enforce")
          if (outcome === "throw") throw new Error("fixture failed")
        }
        return { code: outcome === "stop" && variant === "enforce" ? stopRun : 0 }
      },
    )
    if (outcome === "throw") await expect(result).rejects.toThrow("fixture failed")
    else expect((await result).at(-1)?.code).toBe(outcome === "stop" ? stopRun : 0)
    expect(started).toEqual(outcome === "stop" ? ["shadow", "enforce"] : [...variants])
    expect(settings.coding).toBe("shadow")
    expect(rules).toEqual([existing])
  })
}
