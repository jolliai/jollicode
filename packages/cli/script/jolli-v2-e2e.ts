#!/usr/bin/env bun
// Runs the v2 catch-up end-to-end cases against one compiled CLI and writes one report for the run
// (plans/jolli-v2-catchup.md §11.3 and §12.2; the plan is kept outside the repository).
//
//   bun script/jolli-v2-e2e.ts --mode=fixture [--cases=E01-F,E13-F] [--binary=<CLI>] [--out=<dir>]
//   bun script/jolli-v2-e2e.ts --mode=local --prepare --cases=E05-A [--backend-repo=<jolliedu checkout>]
//   bun script/jolli-v2-e2e.ts --mode=local --run-id=<id> --targets=<manifest.json> --cases=E10-A,E11-A [--binary=<CLI>] [--backend-repo=<jolliedu checkout>]
//   bun script/jolli-v2-e2e.ts --mode=fixture --cases=E14  # fixed regression set, including shared cases
//   bun script/jolli-v2-e2e.ts --mode=staging --prepare --cases=E05-A,E11-A,E11-B2,E15-A
//   bun script/jolli-v2-e2e.ts --mode=local --cases=E14-D --desktop=<Linux packaged executable>
//   Add --expect-sha=<full integration SHA> to require a clean matching checkout before and after the run, with no skips.
//   With --expect-sha, use an output directory outside the checkout or ignored by Git.
//   E14-B needs JOLLI_E2E_COURSE and JOLLI_E2E_READER_ID for a demo course and consenting student.
//
// `fixture` runs the compiled-product smokes over this machine's TLS fixture gateway: deterministic, no account.
// `local` runs the real-backend cases against a full Jolli backend at JOLLI_URL. Accounts come only from the
// environment. --prepare creates disposable coursework. E11-B, E11-B2 and E15-A actually submit it.
// Use a dedicated local school. E05-A and E15-A temporarily change institution-wide policy. See specs/v2/jolli-session.md.
import { openSchool, schoolOrigin, checkModes, type Variant } from "./jolli-e2e-school"
import { runCases, manifest, readTarget, stopRun, unverified } from "./jolli-e2e-target"
import { beginEvidence, deploymentVersion, verifySubmission, type EvidenceResult } from "./jolli-staging-evidence"
import { readObservation, stagingTools, type Probe } from "./jolli-e2e-probe"
import assert from "node:assert/strict"
import { Option, Schema } from "effect"
import { checkOutput } from "./jolli-v2-regression"
import { Brand } from "@opencode/util/brand"
import { createHash } from "node:crypto"
import { mkdir } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

/** One case: the script that proves it, its flags, and the scenario it covers. */
type Case = {
  readonly id: string
  readonly mode: "fixture" | "local"
  readonly scenario: string
  readonly script: string
  readonly args: readonly string[]
}

const CASES: readonly Case[] = [
  {
    id: "E01-F",
    mode: "fixture",
    scenario: "login, catalog, four protocols, import/export",
    script: "jolli-auth-smoke.ts",
    args: [],
  },
  {
    id: "E03-F",
    mode: "fixture",
    scenario: "signed course session, durable completion, closed outlets",
    script: "jolli-auth-smoke.ts",
    args: ["--course-only"],
  },
  {
    id: "E04-F",
    mode: "fixture",
    scenario: "course egress guard on live outlets",
    script: "jolli-auth-smoke.ts",
    args: ["--course-egress"],
  },
  {
    id: "E05-F",
    mode: "fixture",
    scenario: "four outlets across three policies and three scan results with full Code Mode on and off",
    script: "jolli-auth-smoke.ts",
    args: ["--course-egress-matrix"],
  },
  {
    id: "E06-F",
    mode: "fixture",
    scenario: "group hand-in and assignment turn-in",
    script: "jolli-auth-smoke.ts",
    args: ["--course-hand-in"],
  },
  {
    id: "E07-F",
    mode: "fixture",
    scenario: "undo sync, restart, fork isolation and stopping an active MCP tool",
    script: "jolli-auth-smoke.ts",
    args: ["--course-revert"],
  },
  {
    id: "E02-F",
    mode: "fixture",
    scenario: "managed interaction channel, hand-in through it",
    script: "jolli-auth-smoke.ts",
    args: ["--managed-course-hand-in"],
  },
  {
    id: "E08-F",
    mode: "fixture",
    scenario: "course MCP, sources and account isolation",
    script: "jolli-auth-smoke.ts",
    args: ["--course-mcp"],
  },
  {
    id: "E09-C",
    mode: "fixture",
    scenario: "activity reporting faults never change a course turn; queue survives a restart",
    script: "jolli-auth-smoke.ts",
    args: ["--course-activity"],
  },
  {
    id: "E10-F",
    mode: "fixture",
    scenario: "Jolli HTTP API, group chat, EventFeed, voice",
    script: "jolli-auth-smoke.ts",
    args: ["--jolli-api"],
  },
  {
    id: "E13-F",
    mode: "fixture",
    scenario: "v1 takeover, backups and restores",
    script: "jolli-migration-smoke.ts",
    args: [],
  },
  {
    id: "E14-F",
    mode: "fixture",
    scenario: "OAuth refresh, course file permissions, project I/O and continued history after restart",
    script: "jolli-auth-smoke.ts",
    args: ["--course-regression"],
  },
  {
    id: "E16-F",
    mode: "fixture",
    scenario: "compiled CLI project trust, approval, changed fingerprint, non-interactive use and revocation",
    script: "jolli-trust-smoke.ts",
    args: ["--case=E16-F"],
  },
  {
    id: "E17-F",
    mode: "fixture",
    scenario: "helper lookup, dependency scripts, shell startup and environment file links",
    script: "jolli-trust-smoke.ts",
    args: ["--case=E17-F"],
  },
  {
    id: "E14-A",
    mode: "local",
    scenario: "course and assignment catalog after restart, persistent logout",
    script: "jolli-v2-e2e-local.ts",
    args: ["--case=E14-A"],
  },
  {
    id: "E14-B",
    mode: "local",
    scenario: "course assistant and model, continued conversation and reader grant",
    script: "jolli-v2-e2e-local.ts",
    args: ["--case=E14-B"],
  },
  {
    id: "E14-D",
    mode: "local",
    scenario: "Desktop signs in, loads courses and reopens the same account after restart",
    script: "jolli-v2-e2e-local.ts",
    args: ["--case=E14-D"],
  },
  {
    id: "E09-B",
    mode: "local",
    scenario:
      "on Desktop: the activity notice when a course session opens, before capture; a call reported; kept across a restart",
    script: "jolli-v2-e2e-local.ts",
    args: ["--case=E09-B"],
  },
  {
    id: "E09-B-T",
    mode: "local",
    scenario: "in a terminal: the TUI's notice acknowledged only by its confirm; mini prints it and acknowledges it",
    script: "jolli-v2-e2e-local.ts",
    args: ["--case=E09-B-T"],
  },
  {
    id: "E12-A",
    mode: "local",
    scenario: "on Desktop: dialogs reached outside the group chat page open styled and focused, also at a narrow width",
    script: "jolli-v2-e2e-local.ts",
    args: ["--case=E12-A"],
  },
  {
    id: "E10-A",
    mode: "local",
    scenario: "task chat open, reopen and feed for two group members",
    script: "jolli-v2-e2e-local.ts",
    args: ["--case=E10-A"],
  },
  {
    id: "E11-A",
    mode: "local",
    scenario: "share card once on retry, classmate read, withdraw",
    script: "jolli-v2-e2e-local.ts",
    args: ["--case=E11-A"],
  },
  {
    id: "E11-B",
    mode: "local",
    scenario:
      "on Desktop: share from the Share panel, the classmate reads, withdraw; share again, hand in, the frozen card can't be withdrawn",
    script: "jolli-v2-e2e-local.ts",
    args: ["--case=E11-B"],
  },
  {
    id: "E11-B2",
    mode: "local",
    scenario: "a group hand-in previews the shared session, freezes its card, and the classmate reads the snapshot",
    script: "jolli-v2-e2e-local.ts",
    args: ["--case=E11-B2"],
  },
  {
    id: "E01-A",
    mode: "local",
    scenario: "sign out and switch accounts on one computer: nothing reaches the model, nor B into A's session",
    script: "jolli-v2-e2e-local.ts",
    args: ["--case=E01-A"],
  },
  {
    id: "E05-A",
    mode: "local",
    scenario: "shadow, enforce and institutional rule checks with a separate assignment per mode",
    script: "jolli-v2-e2e-local.ts",
    args: ["--case=E05-A"],
  },
  {
    id: "E07-A",
    mode: "local",
    scenario: "a stopped answer ends interrupted and its gateway attempt ends with it; a late answer changes nothing",
    script: "jolli-v2-e2e-local.ts",
    args: ["--case=E07-A"],
  },
  {
    id: "E08-A",
    mode: "local",
    scenario:
      "each course call is stored by the gateway once, as it ran, without paths or content; a restart resends nothing",
    script: "jolli-v2-e2e-local.ts",
    args: ["--case=E08-A"],
  },
  {
    id: "E09-A",
    mode: "local",
    scenario: "an event the gateway could not take stays queued through an exit and is stored once when it is back",
    script: "jolli-v2-e2e-local.ts",
    args: ["--case=E09-A"],
  },
  {
    id: "E15-A",
    mode: "local",
    scenario: "one group task end to end: notice, tool, task chat, share, undo, hand-in, frozen read, restart",
    script: "jolli-v2-e2e-local.ts",
    args: ["--case=E15-A"],
  },
]

/** Scenarios the plan names for these modes that no case here proves yet; listed so a report never implies them. */
const UNCOVERED = {
  staging: [
    "Code Mode child receipts, database activity and outage recovery require local backend verification",
    "Strict builds on auth.jolli.ai and packaged Desktop require separate acceptance",
  ],
  fixture: [
    "jolli-lifecycle-smoke (two processes racing one refresh): obsolete since stage 9A, where one service owns a database",
  ],
  local: [
    "E01 personal key and custom login URL, E02, E03, E04 shell environment and protocol fixtures, E07 undo faults, E09-A claims and account switch, E12 beyond the Desktop entries, E13 and the remaining E14 workflows against the real backend",
    "Native Desktop on platforms other than the one recorded for this run",
  ],
}

const argument = (name: string) => process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3)
const mode = argument("mode") ?? "fixture"
const staging = mode === "staging"
if (!staging && mode !== "local" && mode !== "fixture") throw new Error(`Unknown mode: ${mode}`)
// The other cases own logout and non-course sessions, assignments, Sources, and reader grants respectively.
const regression = mode === "fixture" ? ["E01-F", "E06-F", "E08-F", "E10-F", "E14-F"] : ["E14-A", "E14-B", "E14-D"]
const wanted = argument("cases")
  ?.split(",")
  .flatMap((id) => (id === "E14" ? regression : [id]))
const target = `cli-${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`
const desktopPath = argument("desktop")
const desktop = desktopPath && path.resolve(desktopPath)
if (desktop && (mode !== "local" || process.platform !== "linux"))
  throw new Error("--desktop requires local mode and a Linux package")
const bundled = desktop && path.join(path.dirname(desktop), "resources/opencode-cli")
const binary = path.resolve(
  argument("binary") ??
    bundled ??
    path.join(import.meta.dir, "../dist", target, "bin", `${Brand.bin}${process.platform === "win32" ? ".exe" : ""}`),
)
const root = path.resolve(import.meta.dir, "../../..")
const expected = argument("expect-sha")
const checkout = await revision()
checkRevision(checkout)
const runID =
  (mode !== "fixture" ? argument("run-id") : undefined) ??
  `${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}-${crypto.randomUUID().slice(0, 8)}`
if (!/^[a-z0-9_-]{1,100}$/i.test(runID)) throw new Error("Invalid test run ID")
const out = path.resolve(argument("out") ?? path.join(os.tmpdir(), `jolli-v2-e2e-${runID}`))
const available = staging
  ? ["E05-A", "E11-A", "E11-B2", "E15-A"].flatMap((id) => CASES.filter((item) => item.id === id))
  : CASES.filter((item) => item.mode === mode)
const cases = available.filter((item) => !wanted || wanted.includes(item.id))
const unknown = (wanted ?? []).filter((id) => !available.some((item) => item.id === id))

if (!(await Bun.file(binary).exists())) throw new Error(`Missing compiled CLI at ${binary}; run bun run build --single`)

if (unknown.length) throw new Error(`Unknown ${mode} cases: ${unknown.join(", ")}`)

if (expected !== undefined) await checkOutput(root, out, cases)

if (staging) {
  assert(process.argv.includes("--prepare"), "Staging requires --prepare and a dedicated test institution")
  schoolOrigin(true)
}
if (mode !== "fixture") requireAccounts()

await mkdir(out, { recursive: true })

const identity = {
  runID,
  mode,
  ...checkout,
  expected,
  binary: { path: binary, sha256: await digest(binary), version: (await run([binary, "--version"])).stdout.trim() },
  desktop: desktop
    ? {
        path: desktop,
        sha256: await digest(desktop),
        asar: await digest(path.join(path.dirname(desktop), "resources/app.asar")),
      }
    : undefined,
  model: staging ? process.env.JOLLI_E2E_MODEL : undefined,
  backend: staging
    ? { url: schoolOrigin(true).origin, sha: "unverified" }
    : mode === "local"
      ? {
          url: process.env.JOLLI_URL ?? "https://jolli-local.me",
          sha: argument("backend-repo")
            ? await git(path.resolve(argument("backend-repo") ?? ""), ["rev-parse", "HEAD"])
            : "unrecorded",
        }
      : { url: "isolated TLS fixture gateway", sha: "fixture" },
  host: `${process.platform}-${process.arch}`,
  startedAt: new Date().toISOString(),
}

if (bundled && binary !== bundled && (await digest(bundled)) !== identity.binary.sha256)
  throw new Error("The selected CLI differs from the one in this Desktop package")

console.log(`run ${runID} (${mode}) on ${identity.client.slice(0, 10)}${identity.clientDirty ? " (dirty)" : ""}`)

// One case at a time: each starts its own services and fixture gateway, and the smokes share the build snapshot.
const file = argument("targets")
const targets: Record<string, unknown> =
  mode === "local" && file
    ? Option.getOrElse(
        Schema.decodeUnknownOption(manifest)(
          await Bun.file(file)
            .text()
            .catch(() => ""),
        ),
        () => ({}),
      )
    : {}
const prepare = mode !== "fixture" && process.argv.includes("--prepare")
if (prepare && file) throw new Error("Choose either --prepare or --targets")
let school: Awaited<ReturnType<typeof openSchool>> | undefined
const used = new Set<string>()
const observations: ReturnType<typeof readObservation>[] = []
const evidence: EvidenceResult[] = []
const submissions: Awaited<ReturnType<typeof verifySubmission>>[] = []
const deployment = { invalid: false }
async function checkDeployment() {
  if (!staging || !school) return
  try {
    const sha = identity.backend.sha
    identity.backend.sha = await deploymentVersion(school.teacher, sha === "unverified" ? undefined : sha)
  } catch (error) {
    deployment.invalid = true
    throw error
  }
}
const results = await runCases(cases, async (item) => {
  const environment: NodeJS.ProcessEnv = caseEnvironment()
  delete environment.JOLLI_E2E_TARGET
  delete environment.JOLLI_E2E_VARIANT
  delete environment.JOLLI_E2E_PROBE
  if (staging) {
    delete environment.JOLLI_E2E_GATEWAY_DB
    delete environment.JOLLI_E2E_GATEWAY_SCHEMA
    delete environment.JOLLI_E2E_BACKEND_LOG
  }
  for (const name of ["TEACHER", "ADMIN"]) {
    delete environment["JOLLI_E2E_" + name + "_EMAIL"]
    delete environment["JOLLI_E2E_" + name + "_PASSWORD"]
  }
  const execute = (...extra: string[]) =>
    run(
      [
        "bun",
        path.join(import.meta.dir, item.script),
        `--binary=${binary}`,
        ...item.args,
        ...(staging ? ["--staging"] : []),
        ...(mode !== "fixture" && process.argv.includes("--minimal-codemode") ? ["--minimal-codemode"] : []),
        ...extra,
      ],
      {
        cwd: path.join(import.meta.dir, ".."),
        env: environment,
      },
    )
  const attempt = async (variant?: Variant, index = 1, ruleId?: number, probe?: Probe) => {
    await checkDeployment()
    const prepared = await school?.prepare(runID, item.id, index)
    const value = prepared ?? readTarget(targets[item.id], runID, item.id)
    if (variant) environment.JOLLI_E2E_VARIANT = variant
    const keys = [
      ["assignment", value.courseId, value.assignmentId],
      ["group", value.courseId, value.groupID],
      ["set", value.courseId, value.groupSetId],
    ].map((key) => JSON.stringify(key))
    if (keys.some((key) => used.has(key))) throw new Error("Reused assignment, group or group set")
    keys.forEach((key) => used.add(key))
    environment.JOLLI_E2E_RUN_ID = runID
    environment.JOLLI_E2E_TARGET = JSON.stringify(value)
    if (probe) environment.JOLLI_E2E_PROBE = probe
    const snapshot = await (async () => {
      if (!probe || probe === "fetch" || probe === "provider" || !variant || variant === "shadow") return
      assert(school?.admin && prepared)
      return beginEvidence(school.admin, {
        attempt: index,
        userId: value.a.id,
        courseName: prepared.courseName,
        assistantId: prepared.assistantId,
        tool: probe,
        mode: variant === "institution" ? "off" : variant,
        ruleId,
        refusalKind: "refused",
      })
    })()
    const result = await execute()
    await checkDeployment()
    if (!staging || !school || result.code === stopRun) return result
    if (probe) {
      const line = result.stdout.split("\n").find((line) => line.startsWith("OBSERVATION "))
      if (!line && result.code) return result
      const observed = readObservation(line?.slice("OBSERVATION ".length), index, probe, variant)
      observations.push(observed)
      const proof = await snapshot?.verify(observed)
      if (proof) evidence.push(proof)
      const status = observed.status === "passed" ? (proof?.status ?? observed.status) : observed.status
      if (status !== "passed" && !result.code)
        return {
          ...result,
          code: status === "failed" ? 1 : unverified,
          stderr: result.stderr + "\n" + probe + " " + status,
        }
    }
    if (!result.code && (item.id === "E11-B2" || item.id === "E15-A")) {
      const session = result.stdout.match(/^SUBMITTED (ses_[a-zA-Z0-9_-]+)$/m)?.[1]
      assert(session, "Missing submitted session")
      submissions.push(await verifySubmission(school.teacher, value, session))
    }
    return result
  }
  const result = await (async () => {
    if (item.id === "E05-F") return combine([await execute(), await execute("--minimal-codemode")])
    if (item.script !== "jolli-v2-e2e-local.ts" || item.id.startsWith("E14-")) return execute()
    try {
      const needsModes = (id: string) => id === "E05-A" || id === "E15-A"
      if (prepare)
        school ??= await openSchool(
          cases.some((item) => needsModes(item.id)),
          staging,
        )
      await checkDeployment()
      if (!needsModes(item.id)) return await attempt()
      if (!school?.admin) throw new Error(item.id + " requires --prepare and the dedicated school's administrator")
      if (item.id === "E15-A") return combine(await checkModes(school.admin, runID, attempt, ["enforce"]))
      if (!staging) return combine(await checkModes(school.admin, runID, attempt))
      let index = 0
      return combine(
        await checkModes(school.admin, runID, async (variant, _, ruleId) => {
          const runs = []
          for (const tool of stagingTools) {
            if (tool === "provider" && variant !== "shadow") continue
            const result = await attempt(variant, ++index, ruleId, tool)
            runs.push(result)
            if (result.code === stopRun) break
          }
          return combine(runs)
        }),
      )
    } catch (error) {
      const reason =
        error instanceof Error && error.name !== "SchemaError"
          ? error.message.split("\n")[0]
          : "Invalid assignment or school response"
      return { code: stopRun, stdout: "", stderr: "Stopped while preparing or verifying " + item.id + ": " + reason }
    }
  })()
  const passed = result.code === 0
  const log = `${item.id}.log`

  await Bun.write(
    path.join(out, log),
    redact(`$ ${item.script} ${item.args.join(" ")}\n\n${result.stdout}\n${result.stderr}`),
  )
  console.log(`${passed ? "PASS" : "FAIL"} ${item.id} ${item.scenario}`)
  return {
    code: result.code,
    checks: lines(redact(result.stdout), "PASS "),
    skipped: lines(redact(result.stdout), "SKIP "),
    failure: passed ? undefined : redact(lastError(result.stderr || result.stdout)),
    log,
  }
})

if (staging && school && !deployment.invalid) await checkDeployment().catch(() => undefined)
const end = await revision()
const courses = school?.courses ?? []
const report = {
  ...identity,
  staging: staging ? { ...deployment, observations, evidence, submissions } : undefined,
  end,
  courses,
  assignments: school?.attempts.map((item) => ({
    scenario: item.scenario,
    attempt: item.attempt,
    courseId: item.courseId,
    assignmentId: item.assignmentId,
    partId: item.partId,
    groupID: item.groupID,
    groupSetId: item.groupSetId,
  })),
  finishedAt: new Date().toISOString(),
  results,
  uncovered: UNCOVERED[mode],
}

await Bun.write(path.join(out, "report.json"), JSON.stringify(report, null, 2))
await Bun.write(path.join(out, "report.md"), markdown(report))
console.log(`report: ${path.join(out, "report.md")}`)

try {
  checkRevision(end)
  if (expected && results.some((result) => result.skipped.length)) {
    console.error("Skipped checks block the integration run")
    process.exitCode = 1
  }
  if (deployment.invalid || results.some((result) => result.outcome !== "passed")) process.exitCode = 1
  else if (school && results.every((result) => result.skipped.length === 0)) await school.cleanup()
} finally {
  await school?.close()
}

function combine(runs: Awaited<ReturnType<typeof run>>[]) {
  return {
    code: runs.some((run) => run.code === stopRun)
      ? stopRun
      : runs.some((run) => run.code !== 0 && run.code !== unverified)
        ? 1
        : runs.some((run) => run.code === unverified)
          ? unverified
          : 0,
    stdout: runs.map((run) => run.stdout).join("\n"),
    stderr: runs.map((run) => run.stderr).join("\n"),
  }
}

function requireAccounts() {
  const missing = ["JOLLI_E2E_A_EMAIL", "JOLLI_E2E_A_PASSWORD"].filter((name) => !process.env[name])

  if (missing.length)
    throw new Error(`Local mode reads its accounts from the environment; missing ${missing.join(", ")}`)
}

/** The case's environment: this one's, with loopback kept off any proxy. */
function caseEnvironment() {
  const local = "localhost,127.0.0.1,::1,jolli-local.me,.jolli-local.me"

  return {
    ...process.env,
    JOLLI_E2E_DESKTOP: desktop,
    NO_PROXY: [process.env.NO_PROXY, local].filter(Boolean).join(","),
    no_proxy: local,
  }
}

/** Every account secret the environment carries, taken out of anything written to the report. */
function redact(text: string) {
  return [
    "JOLLI_E2E_A_EMAIL",
    "JOLLI_E2E_B_EMAIL",
    "JOLLI_E2E_TEACHER_EMAIL",
    "JOLLI_E2E_ADMIN_EMAIL",
    "JOLLI_E2E_A_PASSWORD",
    "JOLLI_E2E_B_PASSWORD",
    "JOLLI_E2E_TEACHER_PASSWORD",
    "JOLLI_E2E_ADMIN_PASSWORD",
    "JOLLI_E2E_GATEWAY_DB",
  ]
    .flatMap((name) => (process.env[name] ? [process.env[name] ?? ""] : []))
    .reduce((value, secret) => value.replaceAll(secret, "[redacted]"), text)
}

function lines(text: string, prefix: string) {
  return text.split("\n").flatMap((line) => (line.startsWith(prefix) ? [line.slice(prefix.length)] : []))
}

function lastError(text: string) {
  const lines = text.trim().split("\n")
  const at = lines.findLastIndex((line) => /error|assert|Timed out/i.test(line))

  return lines.slice(Math.max(0, at - 2), at + 8).join("\n")
}

async function run(command: string[], options: { cwd?: string; env?: Record<string, string | undefined> } = {}) {
  const child = Bun.spawn(command, { ...options, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])

  return { stdout, stderr, code }
}

async function git(cwd: string, args: string[]) {
  const result = await run(["git", ...args], { cwd })
  if (result.code) throw new Error(`Cannot read Git identity in ${cwd}`)
  return result.stdout.trim()
}

async function revision() {
  const client = await git(root, ["rev-parse", "HEAD"])
  const clientDirty = (await git(root, ["status", "--porcelain"])) !== ""
  return { client, clientDirty }
}

function checkRevision(checkout: Awaited<ReturnType<typeof revision>>) {
  if (expected !== undefined && (checkout.client !== expected || checkout.clientDirty))
    throw new Error(
      `Expected clean integration SHA ${expected}, found ${checkout.client}${checkout.clientDirty ? " (dirty)" : ""}`,
    )
}

async function digest(file: string) {
  return createHash("sha256")
    .update(new Uint8Array(await Bun.file(file).arrayBuffer()))
    .digest("hex")
}

function markdown(value: typeof report) {
  const rows = value.results.map(
    (result) =>
      `| ${result.id} | ${result.scenario} | ${result.outcome} | ${result.seconds}s | ${result.checks.length} | ${result.skipped.length} | ${result.log} |`,
  )
  const failures = value.results.flatMap((result) =>
    result.failure ? [`### ${result.id}`, "", "```", result.failure, "```", ""] : [],
  )

  return [
    `# Jolli v2 E2E run ${value.runID}`,
    "",
    `- Mode: ${value.mode}`,
    `- Courses created: ${value.courses.join(", ") || "none"}`,
    `- Client: ${value.client}${value.clientDirty ? " (uncommitted changes)" : ""}`,
    ...(value.expected ? [`- Required integration SHA: ${value.expected}`] : []),
    `- Client at finish: ${value.end.client}${value.end.clientDirty ? " (uncommitted changes)" : ""}`,
    `- Binary: ${value.binary.version}, sha256 ${value.binary.sha256}`,
    ...(value.desktop
      ? [`- Desktop: ${value.desktop.path}, sha256 ${value.desktop.sha256}, app.asar sha256 ${value.desktop.asar}`]
      : []),
    `- Backend: ${value.backend.url} @ ${value.backend.sha}`,
    ...(value.staging
      ? [
          `- Model: ${value.model}`,
          ...(value.staging.invalid ? ["- **INVALID RUN** Deployment changed or could not be verified."] : []),
          ...value.staging.observations.map(
            (item) =>
              `- Attempt ${item.attempt} / ${item.variant} / ${item.tool} / ${item.model}: ${item.status}, ${item.calls} calls`,
          ),
          ...value.staging.evidence.map(
            (item) =>
              `- Attempt ${item.attempt}, event ${item.eventId ?? "unknown"}: ${item.status}, ${item.verdict ?? item.reason ?? "no verdict"} ${item.refusalKind ?? ""}`,
          ),
        ]
      : []),
    `- Host: ${value.host}; ${value.startedAt} → ${value.finishedAt}`,
    "",
    "| Case | Scenario | Outcome | Time | Passed checks | Skipped checks | Log |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
    "Skipped checks and scenarios this mode does not cover (not passed):",
    "",
    ...value.results.flatMap((result) => result.skipped.map((item) => `- ${item}`)),
    ...value.uncovered.map((item) => `- ${item}`),
    "",
    ...(failures.length ? ["## Failures", "", ...failures] : []),
  ].join("\n")
}
