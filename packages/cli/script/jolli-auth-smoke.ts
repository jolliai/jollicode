#!/usr/bin/env bun

import { OpenCode, type OpenCodeClient } from "@opencode/client"
import { Service } from "@opencode/client/effect/service"
import { Brand } from "@opencode/util/brand"
import { BrandEnv } from "@opencode/util/brand-env"
import { NodeFileSystem } from "@effect/platform-node"
import { Effect, Schema } from "effect"
import { Database } from "bun:sqlite"
import assert from "node:assert/strict"
import { lookup } from "node:dns/promises"
import { cp, mkdtemp, readdir, realpath, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { isolatedEnv } from "../test/fixture/environment"
import { verifyRemoteLogin } from "./jolli-remote-smoke"

process.env.NO_PROXY = [process.env.NO_PROXY, "localhost", "127.0.0.1", "::1", "jolli-local.me", ".jolli-local.me"]
  .filter(Boolean)
  .join(",")
process.env.no_proxy = process.env.NO_PROXY

// This runs a compiled product server and CLI. Full callback URLs are submitted through the
// generated SDK and, on POSIX, a real terminal. The fixture and service stay on this machine.
const target = `cli-${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`
const artifact = path.resolve(
  process.argv.find((arg) => arg.startsWith("--binary="))?.slice("--binary=".length) ??
    path.join(import.meta.dir, "../dist", target, "bin", `${Brand.bin}${process.platform === "win32" ? ".exe" : ""}`),
)
assert(
  await Bun.file(artifact).exists(),
  `Missing compiled CLI at ${artifact}; run bun run build --single --skip-install`,
)
const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "jolli-auth-smoke-")))
const binary = path.join(root, "compiled", path.basename(artifact))
const processes: Bun.Subprocess[] = []
const diagnostics: string[] = []
const secrets = new Set<string>()
const completed: string[] = []
const releaseCatalog = Promise.withResolvers<void>()
const releaseAssistants = Promise.withResolvers<void>()
const directory = {
  requested: false,
  mode: "ready" as "ready" | "granted" | "revoked" | "empty" | "failed" | "loading",
}
const protocols = ["openai-compatible", "anthropic", "openai", "google"] as const
const modelRequests: { authorization: boolean; tenant: string | null; model: unknown; path: string }[] = []
const codes = new Set<string>()
const issued = new Set<string>()
const networkErrors: string[] = []
let sequence = 0
let registration: string | undefined
let running: ReturnType<typeof launch> | undefined
let fixture: ReturnType<typeof Bun.serve> | undefined
let password: string | undefined
let serverURL = ""

try {
  // A concurrent rebuild may replace dist; every process in this acceptance run uses the same build snapshot.
  await cp(path.dirname(artifact), path.dirname(binary), { recursive: true })
  // An allow-listed development hostname must resolve locally before any fixture credentials exist.
  assert.equal((await lookup("jolli-local.me")).address, "127.0.0.1", "jolli-local.me must resolve to loopback")
  const certificate = path.join(root, "fixture-ca.pem")
  const key = path.join(root, "fixture-key.pem")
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
  assert.equal(await openssl.exited, 0, `openssl is required to create the isolated HTTPS fixture: ${certificateError}`)
  const ca = await Bun.file(certificate).text()
  fixture = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    // Slow course requests exercise the product's deadlines, rather than Bun's default idle timeout.
    idleTimeout: 0,
    tls: { key: Bun.file(key), cert: Bun.file(certificate) },
    fetch: handleFixture,
  })
  const origin = `https://jolli-local.me:${fixture.port}`
  const environment = Object.fromEntries(
    Object.entries(isolatedEnv(root)).filter(([name]) => !BrandEnv.isSensitive(name)),
  )
  Object.assign(environment, {
    JOLLI_URL: origin,
    JOLLICODE_FLAGS: "jolli_login,-home_memory,-sqlite_fts",
    JOLLICODE_CONFIG_CONTENT: "{}",
    JOLLICODE_DISABLE_MODELS_FETCH: "true",
    NODE_EXTRA_CA_CERTS: certificate,
    SSL_CERT_FILE: certificate,
    NO_PROXY: "localhost,127.0.0.1,::1,jolli-local.me,.jolli-local.me",
    no_proxy: "localhost,127.0.0.1,::1,jolli-local.me,.jolli-local.me",
  })

  await startServer(environment)
  let client = sdk()
  const policies = await client.experimental.credential.policies()
  assert(
    policies.some((policy) => policy.integrationID === "jolli" && !policy.export && !policy.create && policy.logout),
  )
  await assert.rejects(() =>
    client.credential.create({ integrationID: "jolli", value: { type: "key", key: "public-create-must-fail" } }),
  )
  assert.deepEqual(await client.credential.list(), [])
  record("cold global capabilities and public-create rejection")

  const login = launch(["auth", "login", "jolli", "--method", "oauth", "--server", serverURL], environment)
  const url = await until(() => {
    const match = login
      .stdout()
      .replace(/\x1b\[[0-9;]*m/g, "")
      .match(/https:\/\/jolli-local\.me:\d+\/login\?[^\s│]+/)
    if (match) return match[0]
    assert.equal(login.process.exitCode, null, "auth login exited before publishing its authorization URL")
  }, "local CLI authorization URL")
  const browser = await fetch(url, { redirect: "manual", tls: { ca } })
  const localRedirect = browser.headers.get("location")
  assert(localRedirect, "fixture login did not return its loopback redirect")
  assert.equal(new URL(localRedirect).hostname, "127.0.0.1")
  assert((await fetch(localRedirect)).ok, "local callback was rejected")
  assert.equal((await login.result).code, 0, "compiled auth login failed")
  assert.equal((await connection(client)).connections.length, 1)
  record("new-store compiled auth login through loopback OAuth")

  await until(() => directory.requested, "initial model-directory request")
  const models = launch(["models", "--server", serverURL], environment)
  // The fixture holds the actual directory request beyond the old five-second plugin heuristic.
  await Bun.sleep(6_000)
  assert.equal(models.process.exitCode, null, "models exited before the held cold directory completed")
  releaseCatalog.resolve()
  const listed = await models.result
  assert.equal(listed.code, 0, `models failed: ${listed.stderr}`)
  assert(
    listed.stdout.includes("jolli-openai-compatible/fixture-model"),
    "compiled models did not publish the fixture model",
  )
  assert(
    listed.stdout
      .trim()
      .split(/\r?\n/)
      .every((model) => model.startsWith("jolli-")),
    "the product CLI defaults exposed a provider outside Jolli",
  )
  assert.deepEqual(
    listed.stdout.trim().split(/\r?\n/).toSorted(),
    protocols
      .map(
        (protocol) => `jolli-${protocol}/${protocol === "openai-compatible" ? "fixture-model" : `fixture-${protocol}`}`,
      )
      .toSorted(),
    "the compiled catalog published an inactive or unknown-protocol model, or omitted a supported protocol",
  )
  record("cold model directory held for six seconds, then published to compiled models")

  const reply = await command(
    [
      "run",
      "--server",
      serverURL,
      "--model",
      "jolli-openai-compatible/fixture-model",
      "--format",
      "json",
      "Reply with the fixture greeting.",
    ],
    environment,
  )
  assert(
    reply.stdout.includes("Jolli fixture response."),
    "compiled run did not render the gateway's streamed response",
  )
  assert(modelRequests.length > 0, "run never reached the native SDK transport")
  assert(modelRequests.every((request) => request.authorization && request.tenant === "school"))
  assert(
    modelRequests.some(
      (request) => request.path === "/api/v1/chat/completions" && request.model === "fixture-upstream",
    ),
  )
  record("compiled run and native SDK streaming with Bearer and tenant scope")

  for (const protocol of protocols.filter((protocol) => protocol !== "openai-compatible")) {
    const reply = await command(
      [
        "run",
        "--server",
        serverURL,
        "--model",
        `jolli-${protocol}/fixture-${protocol}`,
        "--format",
        "json",
        "Reply with the fixture greeting.",
      ],
      environment,
    )
    assert(reply.stdout.includes("Jolli fixture response."), `${protocol} did not render the streamed response`)
    const sent = modelRequests.find((request) => request.model === `fixture-upstream-${protocol}`)
    assert(sent?.authorization && sent.tenant === "school", `${protocol} request lost Bearer or tenant scope`)
    assert.equal(
      sent.path,
      protocol === "google"
        ? "/api/v1beta/models/fixture-upstream-google:streamGenerateContent"
        : `/api/v1/${protocol === "anthropic" ? "messages" : "responses"}`,
    )
    record(`compiled ${protocol} native SDK streaming with Bearer and tenant scope`)
  }

  const publicViews = JSON.stringify([
    await client.credential.list(),
    (await client.integration.list({ location: { directory: root } })).data,
    (await client.provider.list({ location: { directory: root } })).data,
    await client.config.get({ location: { directory: root } }),
  ])
  assertNoSecrets(publicViews)
  const exported = await command(["auth", "export", "--server", serverURL], environment)
  assert.deepEqual(JSON.parse(exported.stdout), [])
  const mixed = path.join(root, "mixed-import.json")
  await Bun.write(
    mixed,
    JSON.stringify([
      {
        id: "cre_fixture_other",
        integrationID: "fixture-other",
        label: "Other",
        active: true,
        value: { type: "key", key: "fixture-other-key" },
      },
      {
        id: "cre_fixture_managed",
        integrationID: "jolli",
        label: "Managed",
        active: true,
        value: { type: "key", key: "managed-import-must-fail" },
      },
    ]),
  )
  const imported = await command(["auth", "import", mixed, "--server", serverURL], environment, 1)
  assert(imported.stderr.includes("no credentials were written"))
  assert.deepEqual(await client.credential.list(), [], "mixed import wrote its unprotected first item")
  record("safe public views/export and mixed-import zero writes")

  await command(["auth", "logout", "jolli", "--server", serverURL], environment)
  assert.equal((await connection(client)).connections.length, 0)
  await client.experimental.credential.preflight({ integrationID: "jolli" })
  const remote = (
    await client.integration.oauth.connect({ integrationID: "jolli", methodID: "oauth", location: { directory: root } })
  ).data
  assert.equal(remote.mode, "auto")
  assert.equal(remote.paste, true)
  const pasted = await fetch(remote.url, { redirect: "manual", tls: { ca } })
  const remoteRedirect = pasted.headers.get("location")
  assert(remoteRedirect, "remote fixture login did not return its complete redirect URL")
  const wrongState = new URL(remoteRedirect)
  wrongState.searchParams.set("state", "wrong-state")
  await assert.rejects(() =>
    client.integration.oauth.complete({
      integrationID: "jolli",
      attemptID: remote.attemptID,
      code: wrongState.href,
      location: { directory: root },
    }),
  )
  assert.equal(
    (
      await client.integration.oauth.status({
        integrationID: "jolli",
        attemptID: remote.attemptID,
        location: { directory: root },
      })
    ).data.status,
    "pending",
  )
  // Deliberately submit the full URL through the generated SDK, without fetching remoteRedirect.
  await client.integration.oauth.complete({
    integrationID: "jolli",
    attemptID: remote.attemptID,
    code: remoteRedirect,
    location: { directory: root },
  })
  await until(
    async () =>
      (
        await client.integration.oauth.status({
          integrationID: "jolli",
          attemptID: remote.attemptID,
          location: { directory: root },
        })
      ).data.status === "complete",
    "SDK redirect submission",
  )
  const selected = (await connection(client)).connections[0]
  assert(selected && selected.type === "credential")
  record("remote full-URL submit via generated SDK, wrong-state recovery, no callback fetch")

  const cancelled = (
    await client.integration.oauth.connect({ integrationID: "jolli", methodID: "oauth", location: { directory: root } })
  ).data
  await client.integration.oauth.cancel({
    integrationID: "jolli",
    attemptID: cancelled.attemptID,
    location: { directory: root },
  })
  const cancelledRedirect = await fetch(cancelled.url, { redirect: "manual", tls: { ca } })
  await assert.rejects(() =>
    client.integration.oauth.complete({
      integrationID: "jolli",
      attemptID: cancelled.attemptID,
      code: cancelledRedirect.headers.get("location") ?? "",
      location: { directory: root },
    }),
  )
  assert.equal((await connection(client)).connections.find((item) => item.type === "credential")?.id, selected.id)
  record("cancelled OAuth cannot replace the selected account")

  await stopServer()
  await startServer(environment)
  client = sdk()
  assert.equal(
    (await connection(client)).connections.find((item) => item.type === "credential")?.id,
    selected.id,
    "restart lost the native credential",
  )
  await stopServer()
  const customized = {
    ...environment,
    JOLLICODE_CONFIG_CONTENT: JSON.stringify({
      providers: {
        "fixture-user": {
          package: "@opencode/ai/providers/openai-compatible",
          settings: { apiKey: "fixture-user-key", baseURL: `${origin}/api/v1` },
          models: { chat: {} },
        },
      },
      policies: [{ action: "provider.use", resource: "fixture-user", effect: "allow" }],
    }),
  }
  await startServer(customized)
  client = sdk()
  const customizedModels = await command(["models", "--server", serverURL], customized)
  assert(
    customizedModels.stdout.includes("fixture-user/chat"),
    "the CLI product default could not be overridden by user configuration",
  )
  record("CLI product default restricts Jolli inventory while explicit user configuration can open another provider")
  const remoteChecks = await verifyRemoteLogin({
    binary,
    environment,
    root,
    serverURL,
    password: password!,
    client,
    ca,
    diagnostics,
  })
  record(
    remoteChecks.terminal
      ? "compiled remote CLI full-URL paste, wrong-state retry, cancellation, and non-interactive rejection"
      : "compiled non-interactive remote login rejection; terminal checks unavailable on this platform",
  )
  await command(["auth", "logout", "jolli", "--server", serverURL], environment)
  await until(
    async () => (await connection(client)).experimental?.modelCatalog?.status === "failed",
    "signed-out catalog",
  )
  assert((await command(["models", "--server", serverURL], customized)).stdout.includes("fixture-user/chat"))
  assert.equal((await client.model.default({ location: { directory: root } })).data?.providerID, "fixture-user")
  record("signed-out optional Jolli directory preserves ordinary models and their default")
  await stopServer()
  await startServer(environment)
  client = sdk()
  assert.equal((await connection(client)).connections.length, 0, "restart revived a signed-out account")
  await command(["auth", "logout", "jolli", "--server", serverURL], environment)
  assert.deepEqual(await client.credential.list(), [])
  record("native credential survives restart; logout and empty logout remain signed out after restart")

  for (const mode of ["granted", "revoked", "empty", "failed", "loading"] as const) {
    directory.mode = mode
    directory.requested = false
    await client.experimental.credential.preflight({ integrationID: "jolli" })
    const attempt = (
      await client.integration.oauth.connect({
        integrationID: "jolli",
        methodID: "oauth",
        location: { directory: root },
      })
    ).data
    const browser = await fetch(attempt.url, { redirect: "manual", tls: { ca } })
    await client.integration.oauth.complete({
      integrationID: "jolli",
      attemptID: attempt.attemptID,
      code: browser.headers.get("location") ?? "",
      location: { directory: root },
    })
    await until(() => directory.requested, `${mode} directory request`)
    const expected = mode === "granted" ? "ready" : mode === "revoked" ? "empty" : mode
    await until(
      async () => (await connection(client)).experimental?.modelCatalog?.status === expected,
      `${mode} catalog state`,
    )
    const before = sessionCounts()
    const listed = launch(["models", "--server", serverURL], environment)
    const selections = ["failed", "loading"].includes(mode)
      ? [[], ["--continue"], ["--session", parentSession(), "--fork"]]
      : []
    const runs = selections.map((selection) =>
      launch(
        [
          "run",
          "--server",
          serverURL,
          ...selection,
          "--model",
          "jolli-openai-compatible/fixture-model",
          "--format",
          "json",
          "This must not write a Session.",
        ],
        environment,
      ),
    )
    const results = await Promise.all([listed.result, ...runs.map((run) => run.result)])
    if (mode === "empty" || mode === "revoked") {
      assert.equal(results[0].code, 0)
      assert.equal(results[0].stdout.trim(), "")
    }
    if (mode === "granted") {
      assert.equal(results[0].code, 0)
      assert.deepEqual(results[0].stdout.trim().split(/\r?\n/), ["jolli-google/fixture-google"])
      assert.equal((await client.model.default({ location: { directory: root } })).data?.providerID, "jolli-google")
    }
    if (mode === "failed") {
      assert.equal(results[0].code, 0)
      assert.equal(results[0].stdout.trim(), "")
      assert(
        results
          .slice(1)
          .every((result) => `${result.stdout}${result.stderr}`.includes("Model catalog for jolli failed")),
      )
    }
    if (mode === "loading") {
      // Listing treats every directory as optional: once the budget runs out it goes on without this one.
      assert.equal(results[0].code, 0)
      assert.equal(results[0].stdout.trim(), "")
      assert(
        results
          .slice(1)
          .every((result) => `${result.stdout}${result.stderr}`.includes("Timed out waiting for model catalog")),
      )
      assert.equal((await connection(client)).experimental?.modelCatalog?.status, "loading")
    }
    results.slice(1).forEach((result) => assert.equal(result.code, 1))
    assert.deepEqual(sessionCounts(), before, `${mode} catalog failure wrote Session/message/inbox state`)
    record(`compiled ${mode} catalog behavior and Session/message/inbox zero writes`)
    await command(["auth", "logout", "jolli", "--server", serverURL], environment)
  }
  releaseAssistants.resolve()
  assert.deepEqual(networkErrors, [])
  await stopServer()
  diagnostics.forEach(assertNoSecrets)
  console.log(
    remoteChecks.terminal
      ? "Remote paste includes local PTY input; real cross-machine accounts and platform certification remain separate acceptance checks."
      : "Remote paste uses SDK submission; terminal input, real cross-machine accounts and platform certification remain separate acceptance checks.",
  )
} catch (cause) {
  throw new Error(
    `Jolli compiled authentication smoke failed after: ${completed.join("; ") || "startup"}\n${sanitize(diagnostics.join("\n")).slice(-8_000)}`,
    { cause: cause instanceof Error ? new Error(sanitize(cause.message)) : undefined },
  )
} finally {
  releaseCatalog.resolve()
  releaseAssistants.resolve()
  processes.forEach((process) => process.kill())
  await Promise.all(processes.map((process) => process.exited))
  await fixture?.stop(true)
  if (!process.argv.includes("--keep"))
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  if (process.argv.includes("--keep")) console.log(`Private fixture directory retained at ${root}`)
}

function sdk() {
  return OpenCode.make({
    baseUrl: serverURL,
    headers: { authorization: `Basic ${btoa(`${Brand.authUsername}:${password}`)}` },
  })
}

async function startServer(environment: Record<string, string | undefined>) {
  password = undefined
  running = launch(["serve", "--service", "--hostname", "127.0.0.1", "--port", "0"], environment)
  registration = await until(async () => {
    const directory = path.join(root, "state", Brand.bin)
    const files = await readdir(directory).catch(() => [])
    const file = files.find(
      (name) => name === "service.json" || (name.startsWith("service-") && name.endsWith(".json")),
    )
    assert.equal(running?.process.exitCode, null, "compiled server exited before registration")
    return file && path.join(directory, file)
  }, "compiled service registration")
  const info = await Schema.decodeUnknownPromise(Service.Info)(await Bun.file(registration).json())
  assert(info.password, "compiled service published no private credential")
  password = info.password
  secrets.add(password)
  serverURL = info.url
  const health = { error: "No response" }
  await until(
    async () =>
      sdk()
        .server.info({ signal: AbortSignal.timeout(1_000) })
        .then(() => true)
        .catch((cause: unknown) => {
          health.error = cause instanceof Error ? cause.message : String(cause)
          return false
        }),
    "compiled server health",
  ).catch((cause: unknown) => {
    throw new Error(`Compiled server health at ${serverURL}: ${health.error}`, { cause })
  })
}

async function stopServer() {
  if (!registration || !running) return
  await Effect.runPromise(Service.stop({ file: registration }).pipe(Effect.provide(NodeFileSystem.layer)))
  await until(() => running?.process.exitCode !== null, "compiled server shutdown")
  await running.result
}

function launch(args: string[], environment: Record<string, string | undefined>) {
  const process = Bun.spawn([binary, ...args], {
    cwd: root,
    env: { ...environment, ...(password ? { JOLLICODE_PASSWORD: password } : {}) },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    ...(args[0] === "serve" ? {} : { signal: AbortSignal.timeout(45_000) }),
  })
  processes.push(process)
  const state = { stdout: "", stderr: "" }
  const read = async (stream: ReadableStream<Uint8Array>, key: "stdout" | "stderr") => {
    const decoder = new TextDecoder()
    for await (const chunk of stream) state[key] += decoder.decode(chunk, { stream: true })
    state[key] += decoder.decode()
  }
  const result = Promise.all([read(process.stdout, "stdout"), read(process.stderr, "stderr"), process.exited]).then(
    ([, , code]) => {
      diagnostics.push(state.stdout, state.stderr)
      return { ...state, code }
    },
  )
  return { process, result, stdout: () => state.stdout }
}

async function command(args: string[], environment: Record<string, string | undefined>, code = 0) {
  const result = await launch(args, environment).result
  assert.equal(result.code, code, `${args.slice(0, 2).join(" ")} failed: ${sanitize(result.stderr)}`)
  assertNoSecrets(result.stdout)
  assertNoSecrets(result.stderr)
  return result
}

async function until<A>(read: () => A | Promise<A>, label: string): Promise<NonNullable<A>> {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const value = await read()
    if (value) return value
    await Bun.sleep(25)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function connection(client: OpenCodeClient) {
  return until(
    async () =>
      client.integration
        .get({ integrationID: "jolli", location: { directory: root } })
        .then((value) => value.data)
        .catch(() => undefined),
    "Jolli integration",
  )
}

function assertNoSecrets(text: string) {
  assert(!Array.from(secrets).some((secret) => text.includes(secret)), "A public output contained a fixture credential")
}

function sanitize(text: string) {
  return Array.from(secrets).reduce((value, secret) => value.replaceAll(secret, "[redacted]"), text)
}

function record(message: string) {
  completed.push(message)
  console.log(`PASS ${message}`)
}

function sessionCounts() {
  using database = new Database(path.join(root, "jollicode.db"), { readonly: true })
  return ["session_v2", "session_message", "session_part", "session_inbox"].map((table) =>
    database.query(`SELECT COUNT(*) AS count FROM ${table}`).get(),
  )
}

function parentSession() {
  using database = new Database(path.join(root, "jollicode.db"), { readonly: true })
  return Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(
    database.query("SELECT id FROM session_v2 ORDER BY time_created LIMIT 1").get(),
  ).id
}

async function handleFixture(request: Request) {
  const url = new URL(request.url)
  if (url.pathname === "/login") {
    const redirect = new URL(url.searchParams.get("cli_callback") ?? "")
    assert.equal(redirect.hostname, "127.0.0.1")
    assert.equal(redirect.pathname, "/callback")
    const code = `fixture-code-${++sequence}`
    codes.add(code)
    redirect.searchParams.set("state", url.searchParams.get("state") ?? "")
    redirect.searchParams.set("code", code)
    return new Response(null, { status: 302, headers: { location: redirect.href } })
  }
  if (url.pathname === "/api/auth/cli-exchange") {
    const body = Schema.decodeUnknownSync(Schema.Struct({ code: Schema.String }))(await request.json())
    if (!codes.delete(body.code)) return Response.json({ error: "unknown code" }, { status: 404 })
    const token = `fixture-access-${sequence}`
    const refresh = `fixture-refresh-${sequence}`
    secrets.add(token)
    secrets.add(refresh)
    issued.add(token)
    return Response.json({
      access_token: token,
      refresh_token: refresh,
      expires_in: 3_600,
      sub: "fixture-student",
      email: "fixture@example.invalid",
      baseUrl: `${url.origin}/school`,
    })
  }
  const token = request.headers.get("authorization")?.replace(/^Bearer /, "")
  if (!token || !issued.has(token) || request.headers.get("x-tenant-slug") !== "school") {
    networkErrors.push(`Unauthenticated or incorrectly scoped fixture request: ${url.pathname}`)
    return Response.json({ error: "invalid fixture authorization" }, { status: 401 })
  }
  if (url.pathname === "/api/agent/models") {
    directory.requested = true
    await releaseCatalog.promise
    if (directory.mode === "empty") return Response.json([])
    if (directory.mode === "failed") return Response.json({ error: "fixture offline" }, { status: 503 })
    return Response.json([
      ...protocols.map((protocol) => ({
        id: `fixture-${protocol}`,
        name: "Fixture",
        protocol,
        isActive: true,
        models: [
          {
            id: protocol === "openai-compatible" ? "fixture-model" : `fixture-${protocol}`,
            name: protocol === "openai-compatible" ? "fixture-upstream" : `fixture-upstream-${protocol}`,
            category: "basic",
            description: null,
            isActive: true,
            inputModalities: ["text"],
          },
        ],
      })),
      {
        id: "inactive",
        name: "Inactive",
        protocol: "anthropic",
        isActive: false,
        models: [
          { id: "inactive-model", name: "inactive-upstream", category: "basic", description: null, isActive: true },
        ],
      },
      {
        id: "unknown",
        name: "Unknown",
        protocol: "unknown",
        isActive: true,
        models: [
          { id: "unknown-model", name: "unknown-upstream", category: "basic", description: null, isActive: true },
        ],
      },
    ])
  }
  if (url.pathname === "/api/me/courses")
    return Response.json({
      courses: ["granted", "revoked", "loading"].includes(directory.mode)
        ? Array.from({ length: directory.mode === "loading" ? 7 : 1 }, (_, index) => ({
            id: index + 1,
            name: `Slow course ${index + 1}`,
            description: null,
            code: `SLOW${index + 1}`,
            status: "active",
            requiresCoding: true,
            endsOn: null,
            viewerRole: "course-student",
            isStaff: false,
            org: { tenantSlug: "school", orgSlug: "home" },
          }))
        : [],
      home: { tenantSlug: "school", orgSlug: "home" },
    })
  if (url.pathname === "/api/courses") return Response.json([])
  if (/^\/api\/courses\/\d+\/assistant-choices$/.test(url.pathname)) {
    if (directory.mode === "granted" || directory.mode === "revoked")
      return Response.json([
        {
          id: 1,
          name: "Granted tutor",
          blurb: "",
          icon: "bot",
          accent: 1,
          worksThroughProblems: false,
          answersFromMaterialsOnly: false,
          showCitations: false,
          modelId: "fixture-google",
          allowedModelIds: [directory.mode === "granted" ? "fixture-google" : "missing-model"],
        },
      ])
    await releaseAssistants.promise
    return Response.json([])
  }
  if (url.pathname === "/api/v1/chat/completions") {
    const body = Schema.decodeUnknownSync(Schema.Struct({ model: Schema.String, stream: Schema.Boolean }))(
      await request.json(),
    )
    modelRequests.push({
      authorization: issued.has(token),
      tenant: request.headers.get("x-tenant-slug"),
      model: body.model,
      path: url.pathname,
    })
    assert.equal(body.stream, true)
    const chunk = (delta: Record<string, unknown>, finish_reason: string | null = null) =>
      JSON.stringify({
        id: "fixture-response",
        object: "chat.completion.chunk",
        created: 1,
        model: "fixture-upstream",
        choices: [{ index: 0, delta, finish_reason }],
      })
    return new Response(
      new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder()
          controller.enqueue(encoder.encode(`data: ${chunk({ role: "assistant", content: "Jolli fixture " })}\n\n`))
          controller.enqueue(encoder.encode(`data: ${chunk({ content: "response." })}\n\n`))
          controller.enqueue(encoder.encode(`data: ${chunk({}, "stop")}\n\ndata: [DONE]\n\n`))
          controller.close()
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    )
  }
  if (
    [
      "/api/v1/messages",
      "/api/v1/responses",
      "/api/v1beta/models/fixture-upstream-google:streamGenerateContent",
    ].includes(url.pathname)
  ) {
    const body = Schema.decodeUnknownSync(Schema.Struct({ model: Schema.optional(Schema.String) }))(
      await request.json(),
    )
    const protocol = url.pathname.endsWith("messages")
      ? "anthropic"
      : url.pathname.endsWith("responses")
        ? "openai"
        : "google"
    modelRequests.push({
      authorization: issued.has(token),
      tenant: request.headers.get("x-tenant-slug"),
      model: body.model ?? "fixture-upstream-google",
      path: url.pathname,
    })
    assert.equal(request.headers.get("x-api-key"), null)
    assert.equal(request.headers.get("x-goog-api-key"), null)
    const frames =
      protocol === "anthropic"
        ? [
            { type: "message_start", message: { id: "fixture-response", usage: { input_tokens: 5 } } },
            { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
            { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Jolli fixture response." } },
            { type: "content_block_stop", index: 0 },
            { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } },
            { type: "message_stop" },
          ]
        : protocol === "openai"
          ? [
              { type: "response.output_item.added", item: { type: "message", id: "fixture-message" } },
              { type: "response.output_text.delta", item_id: "fixture-message", delta: "Jolli fixture response." },
              { type: "response.completed", response: { id: "fixture-response" } },
            ]
          : [
              {
                candidates: [
                  { content: { role: "model", parts: [{ text: "Jolli fixture response." }] }, finishReason: "STOP" },
                ],
              },
            ]
    return new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""), {
      headers: { "content-type": "text/event-stream" },
    })
  }
  networkErrors.push(`Unexpected fixture request: ${request.method} ${url.pathname}`)
  return Response.json({ error: "no fixture route" }, { status: 404 })
}
