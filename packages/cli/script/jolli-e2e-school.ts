import { orgScopedId } from "@opencode/jolli/org-scoped-id"
import { Schema } from "effect"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import path from "node:path"
import { readTarget, stopRun, type RunTarget } from "./jolli-e2e-target"

type Request = (path: string, method?: string, data?: object) => Promise<unknown>
type Student = { id: number; request: Request }
type Account = "A" | "B" | "TEACHER" | "ADMIN"
const id = Schema.Int.check(Schema.isGreaterThan(0))
const created = Schema.Struct({ id })
const revision = Schema.Struct({ updatedAt: Schema.NonEmptyString })
const mode = Schema.Literals(["off", "shadow", "enforce"])
const security = "/api/institution/security"
const settings = Schema.Struct({ modes: Schema.Struct({ coding: mode }) })
const rules = Schema.Struct({
  dataRulesWritable: Schema.Boolean,
  rules: Schema.Array(Schema.Struct({ id, title: Schema.String, kind: Schema.String, mode: Schema.String })),
})
const group = Schema.Struct({
  id,
  name: Schema.String,
  groupSetId: id,
  members: Schema.Array(Schema.Struct({ userId: id, name: Schema.String, seated: Schema.Boolean })),
})
const draft = Schema.Struct({
  ...created.fields,
  ...revision.fields,
  title: Schema.String,
  workMode: Schema.String,
  groupSetId: Schema.optionalKey(Schema.NullOr(id)),
  parts: Schema.Array(Schema.Struct({ id, workedIn: Schema.optionalKey(Schema.String) })),
})

export function schoolOrigin(staging: boolean) {
  const origin = new URL(process.env.JOLLI_URL ?? "https://jolli-local.me")
  if (staging) {
    assert(
      origin.protocol === "https:" &&
        origin.origin === process.env.JOLLI_E2E_STAGING_ORIGIN &&
        origin.href === origin.origin + "/" &&
        origin.hostname !== "auth.jolli.ai",
      "Staging requires an explicit dedicated HTTPS school matching JOLLI_E2E_STAGING_ORIGIN",
    )
    return origin
  }
  assert(
    ["127.0.0.1", "localhost", "jolli-local.me"].includes(origin.hostname) ||
      origin.hostname.endsWith(".jolli-local.me"),
    "The preparation runner only supports a local school",
  )
  return origin
}

export async function openSchool(egress: boolean, staging = false) {
  const origin = schoolOrigin(staging)
  const model = process.env.JOLLI_E2E_MODEL
  assert(model, "Select the school's model with JOLLI_E2E_MODEL")
  const { chromium } = await import(
    createRequire(path.join(import.meta.dir, "../../app/package.json")).resolve("@playwright/test")
  )
  const browser = await chromium.launch()
  const login = async (account: Account) => {
    const email = process.env[`JOLLI_E2E_${account}_EMAIL`]
    const password = process.env[`JOLLI_E2E_${account}_PASSWORD`]
    assert(email && password, "Missing local account " + account)
    const page = await browser.newPage({ baseURL: origin.origin })
    await page.goto("/login")
    assert.equal(new URL(page.url()).origin, origin.origin, "Unexpected school login origin")
    await page.locator("input[type=email]").fill(email)
    await page.locator("input[type=password]").fill(password)
    await page.getByRole("button", { name: "Sign In", exact: true }).click()
    await page.waitForURL((url: URL) => url.origin === origin.origin && !url.pathname.startsWith("/login"))
    const request: Request = async (path, method = "GET", data) => {
      const response = await page.request.fetch(path, { method, data })
      if (response.status() === 404 && path.endsWith("/groups/sets")) return undefined
      assert(response.ok(), method + " " + path + " returned " + response.status())
      if (response.status() === 204 || !response.headers()["content-type"]?.includes("json")) return null
      return response.json()
    }
    const profile = Schema.decodeUnknownSync(Schema.Struct({ userId: id, email: Schema.String }))(
      await request("/api/profile"),
    )
    assert.equal(profile.email.toLowerCase(), email.toLowerCase(), "Wrong account")
    return { id: profile.userId, request }
  }
  try {
    const teacher = await login("TEACHER")
    const a = await login("A")
    const b = await login("B")
    assert.equal(new Set([teacher.id, a.id, b.id]).size, 3)
    const admin = egress ? (await login("ADMIN")).request : undefined
    if (egress && !staging) {
      const schema = process.env.JOLLI_E2E_GATEWAY_SCHEMA
      const url = process.env.JOLLI_E2E_GATEWAY_DB
      assert(url && schema && /^[a-z0-9_]+$/.test(schema), "Missing local gateway database or schema")
      await using db = new Bun.SQL(url)
      await db.unsafe(`SELECT step_mode, tool_name FROM ${schema}.agent_security_device_reports LIMIT 0`)
    }
    const tenantSlug = process.env.JOLLI_E2E_TENANT
    const orgSlug = process.env.JOLLI_E2E_ORG
    assert(!!tenantSlug === !!orgSlug, "Both scope slugs are required for a scoped course")
    return {
      ...school(teacher.request, [a, b], model, tenantSlug && orgSlug ? { tenantSlug, orgSlug } : undefined),
      admin,
      teacher: teacher.request,
      close: () => browser.close(),
    }
  } catch (error) {
    await browser.close()
    throw error
  }
}

export function school(
  request: Request,
  students: [Student, Student],
  model: string,
  org?: { tenantSlug: string; orgSlug: string },
) {
  const courses: number[] = []
  const attempts: RunTarget[] = []
  const createCourse = async (name: string) => {
    const course = Schema.decodeUnknownSync(created)(
      await request("/api/courses", "POST", { name, code: "JC-" + crypto.randomUUID().slice(0, 8) }),
    )
    courses.push(course.id)
    const base = "/api/courses/" + course.id
    await request(base + "/settings", "PATCH", { requiresCoding: true })
    const assistants = Schema.decodeUnknownSync(
      Schema.Struct({
        assistants: Schema.Array(
          Schema.Struct({
            ...created.fields,
            ...revision.fields,
            jrn: Schema.NonEmptyString,
            isDefault: Schema.Boolean,
          }),
        ),
      }),
    )(await request(base + "/assistants"))
    const agent = assistants.assistants.find((item) => item.isDefault)
    assert(agent, "No default course agent")
    await request(base + "/assistants/" + agent.id, "PATCH", {
      updatedAt: agent.updatedAt,
      modelId: model,
      allowedModelIds: [model],
    })
    await request(base + "/publish", "POST", {})
    const settings = Schema.decodeUnknownSync(
      Schema.Struct({ requiresCoding: Schema.Literal(true), passcode: Schema.NonEmptyString }),
    )(await request(base))
    for (const student of students) {
      await student.request(base + "/join", "POST", { passcode: settings.passcode })
      const roster = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ userId: id, standing: Schema.String })))(
        await request(base + "/roster"),
      )
      const entry = roster.find((item) => item.userId === student.id)
      assert(entry, "Student missing from course")
      if (entry.standing === "waiting") await request(base + "/join-requests/" + student.id + "/approve", "POST")
    }
    const sets = await request(base + "/groups/sets")
    return { base, name, id: course.id, jrn: agent.jrn, assistantId: agent.id, sets: sets !== undefined }
  }
  let shared: Awaited<ReturnType<typeof createCourse>> | undefined
  const prepare = async (runID: string, scenario: string, attempt: number) => {
    const suffix = [runID, scenario, attempt].join("-")
    const title = "Task " + suffix
    const name = "Group " + suffix
    const course = shared ?? (await createCourse("Jolli Code " + suffix))
    if (course.sets) shared = course
    const groups = course.base + "/groups"
    const set = course.sets
      ? { groupSetId: Schema.decodeUnknownSync(created)(await request(groups + "/sets", "POST", { name })).id }
      : {}
    const pair = Schema.decodeUnknownSync(created)(
      await request(groups, "POST", { name, memberIds: students.map((item) => item.id), ...set }),
    )
    const assignments = course.base + "/assignments"
    const initial = Schema.decodeUnknownSync(Schema.Struct({ ...created.fields, ...revision.fields }))(
      await request(assignments, "POST", { title }),
    )
    const path = assignments + "/" + initial.id
    const saved = Schema.decodeUnknownSync(Schema.Struct({ parts: Schema.Array(created) }))(
      await request(path, "PATCH", {
        updatedAt: initial.updatedAt,
        workMode: "group",
        ...set,
        dueAt: new Date(Date.now() + 7 * 86400000).toISOString(),
        worksheet: `[Coding task](${course.jrn} "codingtask")`,
      }),
    )
    assert.equal(saved.parts.length, 1)
    const part = saved.parts[0].id
    await request(path + "/parts/" + part, "PATCH", { workedIn: "jolli_code" })
    const actual = Schema.decodeUnknownSync(draft)(await request(path))
    assert.equal(actual.id, initial.id)
    assert.equal(actual.title, title)
    assert.equal(actual.workMode, "group")
    assert.equal(actual.parts.length, 1)
    assert.equal(actual.parts[0].id, part)
    assert.equal(actual.parts[0].workedIn, "jolli_code")
    const board = Schema.decodeUnknownSync(Schema.Struct({ groups: Schema.Array(group) }))(await request(groups))
    const found = board.groups.find((item) => item.id === pair.id)
    assert(found && found.name === name && found.members.length === 2)
    if (course.sets) {
      assert.equal(actual.groupSetId, set.groupSetId)
      assert.equal(found.groupSetId, set.groupSetId)
    }
    const member = (student: Student) => {
      const row = found.members.find((item) => item.userId === student.id && item.seated)
      assert(row, "Wrong group membership")
      return { id: row.userId, name: row.name }
    }
    const target = readTarget(
      {
        runID,
        scenario,
        attempt,
        title,
        group: name,
        courseId: orgScopedId(org, course.id),
        assignmentId: orgScopedId(org, initial.id),
        partId: orgScopedId(org, part),
        groupID: pair.id,
        ...set,
        a: member(students[0]),
        b: member(students[1]),
      },
      runID,
      scenario,
    )
    await request(path + "/publish", "POST", { updatedAt: actual.updatedAt })
    attempts.push(target)
    return { ...target, courseName: course.name, assistantId: course.assistantId }
  }
  return {
    courses,
    attempts,
    prepare,
    cleanup: async () => {
      for (const course of courses) {
        await request("/api/courses/" + course + "/archive", "POST")
        await request("/api/courses/" + course, "DELETE")
      }
    },
  }
}

export const variants = ["shadow", "enforce", "institution"] as const
export type Variant = (typeof variants)[number]

/** Keep a single test rule separate from existing rules. Delete only the one created by this run. */
export async function checkModes<T extends { code: number }>(
  request: Request,
  runID: string,
  run: (variant: Variant, attempt: number, ruleId?: number) => Promise<T>,
  modes: readonly Variant[] = variants,
) {
  const original = Schema.decodeUnknownSync(settings)(await request(security + "/overview")).modes.coding
  const list = async () => Schema.decodeUnknownSync(rules)(await request(security + "/rules"))
  const before = await list()
  assert(before.dataRulesWritable, "The school's data rules are read-only")
  const title = "Jolli Code E05 " + runID
  assert(!before.rules.some((rule) => rule.title === title), "This run's rule already exists")
  const results: T[] = []
  const change = async (coding: typeof mode.Type) => {
    await request(security + "/modes", "PUT", { coding })
    assert.equal(Schema.decodeUnknownSync(settings)(await request(security + "/overview")).modes.coding, coding)
  }
  let adding = false
  try {
    for (const variant of modes) {
      await change(variant === "institution" ? "off" : variant)
      let ruleId: number | undefined
      if (variant === "institution") {
        adding = true
        await request(security + "/rules", "POST", {
          kind: "data",
          title,
          lookFor: "phrases",
          phrases: ["PLUM-HERON-7731"],
          outlets: ["coding"],
          audience: "students",
          countsTypedText: true,
        })
        const rule = (await list()).rules.find((item) => item.title === title && item.kind === "data")
        assert(rule, "No test rule")
        ruleId = rule.id
        await request(security + "/rules/" + rule.id, "PATCH", { mode: "enforce" })
        assert((await list()).rules.some((item) => item.id === rule.id && item.mode === "enforce"))
      }
      const result = await run(variant, results.length + 1, ruleId)
      results.push(result)
      if (result.code === stopRun) break
    }
    return results
  } finally {
    try {
      if (adding) {
        const rule = (await list()).rules.find((item) => item.title === title && item.kind === "data")
        if (rule) await request(security + "/rules/" + rule.id, "DELETE")
        assert.deepEqual((await list()).rules, before.rules)
      }
    } finally {
      await change(original)
    }
  }
}
