#!/usr/bin/env bun

import { OpenCode, type OpenCodeClient } from "@opencode/client"
import { Credential } from "@opencode/schema/credential"
import { Brand } from "@opencode/util/brand"
import { BrandEnv } from "@opencode/util/brand-env"
import { Database } from "bun:sqlite"
import { Schema } from "effect"
import assert from "node:assert/strict"
import { lookup } from "node:dns/promises"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { isolatedEnv } from "../test/fixture/environment"

process.env.NO_PROXY = [process.env.NO_PROXY, "localhost", "127.0.0.1", "::1", "jolli-local.me", ".jolli-local.me"]
  .filter(Boolean)
  .join(",")
process.env.no_proxy = process.env.NO_PROXY

const target = `cli-${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`
const binary = path.resolve(
  process.argv.find((arg) => arg.startsWith("--binary="))?.slice("--binary=".length) ??
    path.join(import.meta.dir, "../dist", target, "bin", `${Brand.bin}${process.platform === "win32" ? ".exe" : ""}`),
)
assert(await Bun.file(binary).exists(), "Build the CLI before running lifecycle smoke")
const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "jolli-lifecycle-smoke-")))
const secrets = new Set<string>(["lifecycle-private-password", "lifecycle-developer-secret"])
type Child = {
  process: Bun.Subprocess<"ignore", "pipe", "pipe">
  result: Promise<{ stdout: string; stderr: string; code: number }>
  stdout: () => string
}
const processes: Child[] = []
const output: string[] = []
const codes = new Map<string, string>()
const accounts = new Map<string, string>()
const modelRequests: string[] = []
const refreshRequests: string[] = []
const logicalMarkers: string[] = []
const observations: {
  sequence: number
  phase: string
  path: string
  logicalMarkers: string[]
  roles: string[]
  systemPrompt: "none" | "mentions-title" | "other"
  titlePrompt: boolean
  bodyDigest: string
  session: string | null
  usesCurrentToken: boolean
  sameTokenAsPrevious: boolean
}[] = []
const state = {
  subject: "student-a",
  sequence: 0,
  required: "",
  refresh: "rotate" as "rotate" | "reject" | "unavailable",
  gate: undefined as ReturnType<typeof Promise.withResolvers<void>> | undefined,
  token: "",
  developer: false,
  denyAll: false,
  phase: "startup",
}
let fixture: ReturnType<typeof Bun.serve> | undefined

await run()
  .catch((cause: unknown) => {
    throw new Error(
      sanitize(
        `Jolli lifecycle smoke failed: ${cause instanceof Error ? cause.stack : String(cause)}\n${output.join("\n").slice(-6000)}`,
      ),
    )
  })
  .finally(async () => {
    state.gate?.resolve()
    processes.forEach((child) => child.process.kill())
    await Promise.all(processes.map((child) => child.result))
    await fixture?.stop(true)
    assert(
      !output.some((line) => Array.from(secrets).some((secret) => line.includes(secret))),
      "public child output included a private credential",
    )
    if (!process.argv.includes("--keep"))
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    if (process.argv.includes("--keep")) console.log(`Private lifecycle fixture retained at ${root}`)
  })

async function run() {
  assert.equal((await lookup("jolli-local.me")).address, "127.0.0.1")
  const certificate = path.join(root, "ca.pem")
  const key = path.join(root, "key.pem")
  const openssl = Bun.spawn(
    [
      "openssl",
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=jolli-local.me",
      "-addext",
      "subjectAltName=DNS:jolli-local.me",
      "-addext",
      "basicConstraints=critical,CA:TRUE",
      "-keyout",
      key,
      "-out",
      certificate,
    ],
    { stdout: "ignore", stderr: "pipe" },
  )
  const certificateError = await new Response(openssl.stderr).text()
  assert.equal(await openssl.exited, 0, certificateError)
  const ca = await Bun.file(certificate).text()
  fixture = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { key: Bun.file(key), cert: Bun.file(certificate) },
    fetch: route,
  })
  const origin = `https://jolli-local.me:${fixture.port}`
  const environment = {
    ...Object.fromEntries(Object.entries(isolatedEnv(root)).filter(([name]) => !BrandEnv.isSensitive(name))),
    JOLLI_URL: origin,
    JOLLICODE_FLAGS: "jolli_login,-home_memory,-sqlite_fts",
    JOLLICODE_CONFIG_CONTENT: "{}",
    JOLLICODE_DISABLE_MODELS_FETCH: "true",
    JOLLICODE_PASSWORD: "lifecycle-private-password",
    NODE_EXTRA_CA_CERTS: certificate,
    SSL_CERT_FILE: certificate,
    NO_PROXY: "localhost,127.0.0.1,::1,jolli-local.me,.jolli-local.me",
    no_proxy: "localhost,127.0.0.1,::1,jolli-local.me,.jolli-local.me",
  }
  const first = await start(environment)
  await login(first.client, ca)
  await ready(first.client)
  const second = await start(environment)
  await ready(second.client)
  assert.notEqual(first.child.process.pid, second.child.process.pid)
  assert.notEqual(first.url, second.url)
  const initial = snapshot()
  assert(initial.native)

  state.phase = "concurrent-refresh"
  state.required = "rotate-before-accepting"
  state.gate = Promise.withResolvers<void>()
  const refreshCount = refreshRequests.length
  const oldToken = state.token
  const runs = [runModel(first.url, environment), runModel(second.url, environment)]
  await until(
    () => refreshRequests.length > refreshCount && modelRequests.filter((token) => token === oldToken).length >= 2,
    "both independent processes reached the refused token",
  )
  state.gate.resolve()
  await Promise.all(runs)
  assert.equal(refreshRequests.length - refreshCount, 1, "two processes consumed the same refresh token")
  const rotated = snapshot()
  assert(rotated.native)
  assert.notEqual(rotated.native.access, initial.native.access)
  assert.equal(rotated.native.access, rotated.legacy?.access_token)
  assert.equal(rotated.native.refresh, rotated.legacy?.refresh_token)
  assert.equal(rotated.native.metadata?.cacheIdentity, initial.native.metadata?.cacheIdentity)
  assert.equal(rotated.generation, initial.generation)
  assert.notEqual(rotated.baseline, initial.baseline)
  pass("B06: two compiled foreground processes share one refresh and commit matching native/legacy credentials")

  state.phase = "retired-refresh"
  state.required = "retired-refresh-must-not-complete"
  state.gate = Promise.withResolvers<void>()
  const beforeRetirement = refreshRequests.length
  const retired = runModel(first.url, environment, false)
  await until(() => refreshRequests.length > beforeRetirement, "retired refresh started")
  await second.client.experimental.credential.logout(
    { integrationID: "jolli" },
    { signal: AbortSignal.timeout(15_000) },
  )
  assert.equal(snapshot().native, undefined)
  state.subject = "student-b"
  state.required = ""
  await login(second.client, ca)
  const replacement = snapshot()
  assert(replacement.native)
  assert.equal(replacement.native.metadata?.subject, "student-b")
  state.gate.resolve()
  await retired
  assert.equal(snapshot().native?.access, replacement.native.access)
  assert.equal(snapshot().generation, replacement.generation)
  pass(
    "B07: cross-process logout and student B login complete before a held refresh; late student A response cannot revive or replace the identity",
  )

  state.subject = "student-a"
  state.phase = "refresh-rejected"
  state.required = ""
  await login(first.client, ca)
  await ready(first.client)
  state.refresh = "reject"
  state.required = "reject-the-current-token"
  await runModel(first.url, environment, false)
  assert.equal(snapshot().native, undefined)
  pass("B08: explicit refresh rejection clears the stored identity")

  state.refresh = "rotate"
  state.required = ""
  await login(first.client, ca)
  await ready(first.client)
  state.phase = "cli-503-inspection"
  const inspection = logicalMarker("cli-503")
  const beforeInspection = snapshot()
  state.refresh = "unavailable"
  state.required = "refuse-valid-token"
  const beforeInspectionCount = observations.length
  await runModel(first.url, environment, false, inspection)
  const inspected = observations.slice(beforeInspectionCount)
  console.log(`OBSERVE CLI503 ${JSON.stringify(inspected)}`)
  assert.equal(snapshot().native?.access, beforeInspection.native?.access)
  assert.equal(snapshot().generation, beforeInspection.generation)
  if (process.argv.includes("--inspect-cli")) return
  const matching = inspected.filter((request) => request.logicalMarkers.includes(inspection))
  assert.equal(
    matching.filter((request) => !request.titlePrompt).length,
    1,
    "the same CLI model operation sent more than once after unavailable refresh",
  )
  assert.equal(
    new Set(matching.map((request) => request.bodyDigest)).size,
    matching.length,
    "a CLI request body was replayed after unavailable refresh",
  )
  pass("B08/B09: CLI 503 request attribution distinguishes model work from title work and neither body is replayed")
  state.refresh = "rotate"
  state.required = ""
  state.phase = "stateless-503"
  await generate(first.client)
  const beforeUnavailable = snapshot()
  state.refresh = "unavailable"
  state.required = "refuse-valid-token"
  const beforeUnavailableModels = modelRequests.length
  await generate(first.client, false)
  assert.equal(modelRequests.length - beforeUnavailableModels, 1)
  assert.equal(snapshot().native?.access, beforeUnavailable.native?.access)
  assert.equal(snapshot().generation, beforeUnavailable.generation)
  pass(
    "B08/B09: a 5xx refresh during a refused request preserves an unexpired stored identity without repeated model replay",
  )

  state.refresh = "rotate"
  state.required = ""
  state.phase = "stateless-503-recovery"
  const beforeRecovery = { models: modelRequests.length, refreshes: refreshRequests.length }
  await generate(first.client)
  assert.equal(refreshRequests.length - beforeRecovery.refreshes, 1)
  assert.notEqual(snapshot().native?.access, beforeUnavailable.native?.access)
  assert.deepEqual(modelRequests.slice(beforeRecovery.models), [snapshot().native?.access])
  pass("B09: once refresh recovers, the refused token is replaced before the next model request is sent")

  state.refresh = "rotate"
  state.required = ""
  state.denyAll = true
  state.phase = "stateless-consecutive-401"
  const beforeContinuousRefusal = { models: modelRequests.length, refreshes: refreshRequests.length }
  await generate(first.client, false)
  assert.equal(modelRequests.length - beforeContinuousRefusal.models, 2, "a replayable request retried more than once")
  assert.equal(refreshRequests.length - beforeContinuousRefusal.refreshes, 1)
  state.denyAll = false
  pass("B09: consecutive model 401 responses cause exactly one token rotation and one HTTP replay")

  await stop(first.child)
  await stop(second.child)
  state.required = ""
  state.refresh = "rotate"
  state.developer = true
  state.phase = "developer-override"
  const developer = await start({
    ...environment,
    JOLLICODE_JOLLI_TOKEN: "lifecycle-developer-secret",
    JOLLICODE_JOLLI_BASE_URL: `${origin}/school`,
  })
  await ready(developer.client)
  const beforeDeveloper = snapshot()
  await runModel(developer.url, environment)
  assert.equal(modelRequests.at(-1), "lifecycle-developer-secret")
  const beforeDeveloperRefusal = refreshRequests.length
  state.required = "reject-developer"
  await runModel(developer.url, environment, false)
  assert.equal(refreshRequests.length, beforeDeveloperRefusal)
  assert.equal(snapshot().native?.access, beforeDeveloper.native?.access)
  await stop(developer.child)
  state.developer = false
  state.required = ""
  const restored = await start(environment)
  await ready(restored.client)
  await runModel(restored.url, environment)
  assert.equal(snapshot().native?.access, beforeDeveloper.native?.access)
  assert.notEqual(modelRequests.at(-1), "lifecycle-developer-secret")
  pass(
    "B10: server-side developer override is read-only, never refreshes/falls back after refusal, and stored identity survives restart",
  )

  await stop(restored.child)
  const disabled = await start({ ...environment, JOLLICODE_FLAGS: undefined, OPENCODE_FLAGS: undefined })
  assert.equal((await disabled.client.experimental.flag.get({ location: { directory: root } })).data.jolli_login, false)
  assert(
    (await disabled.client.experimental.credential.policies()).some(
      (policy) => policy.integrationID === "jolli" && !policy.create && !policy.export,
    ),
  )
  await assert.rejects(() =>
    disabled.client.credential.create({
      integrationID: "jolli",
      value: { type: "key", key: "forbidden-managed-create" },
    }),
  )
  await disabled.client.experimental.credential.logout({ integrationID: "jolli" })
  assert.equal(snapshot().native, undefined)
  pass(
    "B18: compiled beta defaults login off while global create/export protection and integration logout remain active",
  )
}

async function start(environment: Record<string, string | undefined>) {
  const child = launch(["serve", "--hostname", "127.0.0.1", "--port", "0"], environment)
  await until(() => /server listening on http:\/\/[^\s]+/.test(child.stdout()), "foreground server listener")
  const match = child.stdout().match(/server listening on (http:\/\/[^\s]+)/)
  assert(match)
  const client = OpenCode.make({
    baseUrl: match[1],
    headers: { authorization: `Basic ${btoa(`${Brand.authUsername}:lifecycle-private-password`)}` },
  })
  await until(
    async () =>
      client.server
        .info()
        .then(() => true)
        .catch(() => false),
    "foreground server health",
  )
  return { child, url: match[1], client }
}

async function stop(child: Child) {
  child.process.kill()
  await child.result
}

async function login(client: OpenCodeClient, ca: string) {
  await client.experimental.credential.preflight({ integrationID: "jolli" })
  await until(
    async () =>
      client.integration
        .get({ integrationID: "jolli", location: { directory: root } })
        .then((result) => result.data.methods.some((method) => method.type === "oauth"))
        .catch(() => false),
    "Jolli OAuth registration",
  )
  const attempt = (
    await client.integration.oauth.connect({ integrationID: "jolli", methodID: "oauth", location: { directory: root } })
  ).data
  const redirect = (await fetch(attempt.url, { redirect: "manual", tls: { ca } })).headers.get("location")
  assert(redirect)
  await client.integration.oauth.complete({
    integrationID: "jolli",
    attemptID: attempt.attemptID,
    code: redirect,
    location: { directory: root },
  })
  await until(
    async () =>
      (
        await client.integration.oauth.status({
          integrationID: "jolli",
          attemptID: attempt.attemptID,
          location: { directory: root },
        })
      ).data.status === "complete",
    "Jolli login completion",
  )
}

async function ready(client: OpenCodeClient, directory = root) {
  await until(
    async () =>
      client.model
        .list({ location: { directory } })
        .then((result) =>
          result.data.some((model) => model.providerID === "jolli-openai-compatible" && model.id === "lifecycle-model"),
        )
        .catch(() => false),
    "model publication",
  )
}

async function runModel(
  url: string,
  environment: Record<string, string | undefined>,
  success = true,
  marker = logicalMarker("cli"),
) {
  const result = await launch(
    [
      "run",
      "--server",
      url,
      "--model",
      "jolli-openai-compatible/lifecycle-model",
      "--format",
      "json",
      `Reply with the lifecycle greeting. [${marker}]`,
    ],
    environment,
  ).result
  const hasResponse = result.stdout.includes("Lifecycle fixture response.")
  assert.equal(
    hasResponse,
    success,
    success
      ? "compiled run failed to return the fixture response"
      : "refused request unexpectedly returned a model response",
  )
  if (success) assert.equal(result.code, 0)
}

async function generate(client: OpenCodeClient, success = true) {
  await ready(client, path.join(root, "config"))
  const marker = logicalMarker("generate")
  const result = await client.experimental.generate
    .text(
      {
        prompt: `Reply with the lifecycle greeting. [${marker}]`,
        model: { providerID: "jolli-openai-compatible", id: "lifecycle-model" },
      },
      { signal: AbortSignal.timeout(30_000) },
    )
    .then(
      (result) => result.text,
      (cause: unknown) => {
        if (success) throw cause
        return undefined
      },
    )
  assert.equal(
    result === "Lifecycle fixture response.",
    success,
    "stateless compiled generation returned an unexpected result",
  )
}

function logicalMarker(kind: string) {
  const marker = `lifecycle-${kind}-${logicalMarkers.length + 1}`
  logicalMarkers.push(marker)
  return marker
}

function launch(args: string[], environment: Record<string, string | undefined>) {
  const process = Bun.spawn([binary, ...args], {
    cwd: root,
    env: environment,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    ...(args[0] === "serve" ? {} : { signal: AbortSignal.timeout(45_000) }),
  })
  const state = { stdout: "", stderr: "" }
  const read = async (stream: ReadableStream<Uint8Array>, field: "stdout" | "stderr") => {
    const decoder = new TextDecoder()
    for await (const chunk of stream) state[field] += decoder.decode(chunk, { stream: true })
    state[field] += decoder.decode()
  }
  const result = Promise.all([read(process.stdout, "stdout"), read(process.stderr, "stderr"), process.exited]).then(
    ([, , code]) => {
      output.push(state.stdout, state.stderr)
      return { ...state, code }
    },
  )
  const child = { process, result, stdout: () => state.stdout }
  processes.push(child)
  return child
}

function snapshot() {
  using database = new Database(path.join(root, "jollicode.db"), { readonly: true })
  const row = database.query<{ value: string }, []>("SELECT value FROM credential WHERE integration_id = 'jolli'").get()
  const legacy = database
    .query<
      { access_token: string; refresh_token: string },
      []
    >("SELECT access_token, refresh_token FROM jolli_credential")
    .get()
  const takeover = database
    .query<{ value: string }, []>("SELECT value FROM kv WHERE key = 'jolli.credential.takeover.v1'")
    .get()
  const baseline = database
    .query<{ value: string }, []>("SELECT value FROM kv WHERE key = 'jolli.credential.mirror.v1'")
    .get()
  const generation = takeover
    ? Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ generation: Schema.String })))(takeover.value)
        .generation
    : undefined
  return {
    native: row ? Schema.decodeUnknownSync(Schema.fromJsonString(Credential.OAuth))(row.value) : undefined,
    legacy,
    generation,
    baseline: baseline?.value,
  }
}

async function until(read: () => boolean | Promise<boolean>, label: string) {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    if (await read()) return
    await Bun.sleep(25)
  }
  throw new Error(`Timed out: ${label}`)
}

function sanitize(value: string) {
  return Array.from(secrets).reduce((text, secret) => text.replaceAll(secret, "[redacted]"), value)
}

function pass(message: string) {
  console.log(`PASS ${message}`)
}

async function route(request: Request) {
  const url = new URL(request.url)
  if (url.pathname === "/login") {
    const redirect = new URL(url.searchParams.get("cli_callback") ?? "")
    const code = `lifecycle-code-${++state.sequence}`
    codes.set(code, state.subject)
    redirect.searchParams.set("code", code)
    redirect.searchParams.set("state", url.searchParams.get("state") ?? "")
    return new Response(null, { status: 302, headers: { location: redirect.href } })
  }
  if (url.pathname === "/api/auth/cli-exchange") {
    const payload = Schema.decodeUnknownSync(Schema.Struct({ code: Schema.String }))(await request.json())
    const subject = codes.get(payload.code)
    if (!subject) return Response.json({ error: "unknown code" }, { status: 404 })
    codes.delete(payload.code)
    return Response.json(issue(subject, url.origin))
  }
  if (url.pathname === "/api/auth/cli-refresh") {
    const payload = Schema.decodeUnknownSync(Schema.Struct({ refresh_token: Schema.String }))(await request.json())
    refreshRequests.push(payload.refresh_token)
    await state.gate?.promise
    const subject = accounts.get(payload.refresh_token)
    if (state.refresh === "reject" || !subject) return Response.json({ error: "invalid_grant" }, { status: 401 })
    if (state.refresh === "unavailable") return Response.json({ error: "temporary failure" }, { status: 503 })
    accounts.delete(payload.refresh_token)
    const value = issue(subject, url.origin)
    state.required = state.token
    return Response.json(value)
  }
  if (url.pathname === "/api/agent/models")
    return Response.json([
      {
        id: "lifecycle",
        name: "Lifecycle",
        protocol: "openai-compatible",
        isActive: true,
        models: [
          {
            id: "lifecycle-model",
            name: "lifecycle-upstream",
            category: "basic",
            description: null,
            isActive: true,
            inputModalities: ["text"],
          },
        ],
      },
    ])
  if (url.pathname === "/api/me/courses")
    return Response.json({ courses: [], home: { tenantSlug: "school", orgSlug: "home" } })
  if (url.pathname === "/api/courses") return Response.json([])
  if (url.pathname === "/api/v1/chat/completions") {
    const token = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? ""
    const body = await request.text()
    const payload = Schema.decodeUnknownSync(
      Schema.fromJsonString(
        Schema.Struct({
          messages: Schema.Array(Schema.Struct({ role: Schema.String, content: Schema.optionalKey(Schema.Unknown) })),
        }),
      ),
    )(body)
    const messages = JSON.stringify(payload.messages)
    const system = JSON.stringify(payload.messages.filter((message) => message.role === "system"))
    observations.push({
      sequence: observations.length + 1,
      phase: state.phase,
      path: url.pathname,
      logicalMarkers: logicalMarkers.filter((marker) => messages.includes(marker)),
      roles: payload.messages.map((message) => message.role),
      systemPrompt: payload.messages.some((message) => message.role === "system")
        ? /title/i.test(system)
          ? "mentions-title"
          : "other"
        : "none",
      titlePrompt:
        messages.includes("Reply with only the title.") || messages.includes("Reply with only a different title."),
      bodyDigest: new Bun.CryptoHasher("sha256").update(body).digest("hex"),
      session: request.headers.get("x-opencode-session"),
      usesCurrentToken: token === state.token,
      sameTokenAsPrevious: token === modelRequests.at(-1),
    })
    modelRequests.push(token)
    assert.equal(request.headers.get("x-tenant-slug"), "school")
    assert.equal(request.headers.get("x-api-key"), null)
    assert.equal(request.headers.get("x-goog-api-key"), null)
    if (
      state.denyAll ||
      (state.required && token !== state.required) ||
      token !== (state.developer ? "lifecycle-developer-secret" : state.token)
    )
      return Response.json({ error: "refused" }, { status: 401 })
    const chunk = (content: string, finish_reason: string | null = null) =>
      JSON.stringify({
        id: "lifecycle-response",
        object: "chat.completion.chunk",
        created: 1,
        model: "lifecycle-upstream",
        choices: [{ index: 0, delta: { content }, finish_reason }],
      })
    return new Response(
      `data: ${chunk("Lifecycle fixture response.")}\n\ndata: ${chunk("", "stop")}\n\ndata: [DONE]\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    )
  }
  return Response.json({ error: "unexpected fixture route" }, { status: 404 })
}

function issue(subject: string, origin: string) {
  state.token = `lifecycle-access-${++state.sequence}`
  const refresh = `lifecycle-refresh-${state.sequence}`
  secrets.add(state.token)
  secrets.add(refresh)
  accounts.set(refresh, subject)
  return {
    access_token: state.token,
    refresh_token: refresh,
    expires_in: 3600,
    sub: subject,
    email: `${subject}@example.invalid`,
    baseUrl: `${origin}/school`,
  }
}
