#!/usr/bin/env bun

import { OpenCode, type OpenCodeClient } from "@opencode/client"
import { Service } from "@opencode/client/effect/service"
import { childReceiptTag, type ChildReceipt } from "../../core/src/plugin/jolli/egress-child-receipt"
import { refusalTag } from "../../core/src/plugin/jolli/egress-marker"
import { revisionOf } from "../../core/src/plugin/jolli/egress-rules"
import egressRules from "../../core/src/plugin/jolli/egress-rules/schema-1.json"
import egressVectors from "../../core/src/plugin/jolli/egress-rules/vectors.json"
import { ENGINE_VERSION } from "../../jolli/src/egress-rules"
import { Brand } from "@opencode/util/brand"
import { BrandEnv } from "@opencode/util/brand-env"
import { NodeFileSystem } from "@effect/platform-node"
import { Effect, Redacted, Schema } from "effect"
import { InteractivePrompt } from "@opencode/server/interactive-prompt"
import { Hash } from "@opencode/util/hash"
import { LocalInteraction } from "@opencode/util/local-interaction"
import { WindowsInteraction } from "@opencode/util/windows-interaction"
import { Database } from "bun:sqlite"
import assert from "node:assert/strict"
import { lookup } from "node:dns/promises"
import { cp, mkdir, mkdtemp, readdir, realpath, rm, stat } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { crc32 } from "node:zlib"
import { isolatedEnv } from "../test/fixture/environment"
import { verifyRemoteLogin } from "./jolli-remote-smoke"
import { makeHandInFixture, verifyHandIn } from "./jolli-hand-in-smoke"
import { makeMcpFixture, verifyMcp } from "./jolli-mcp-fixture"
import { makeApiFixture, verifyApi } from "./jolli-api-fixture"
import { makeActivityFixture, verifyActivity } from "./jolli-activity-fixture"
import { makeRevertFixture, verifyRevert } from "./jolli-revert-fixture"

const managedHandIn = process.argv.includes("--managed-course-hand-in")
const handInFixture = managedHandIn || process.argv.includes("--course-hand-in") ? makeHandInFixture() : undefined
const mcpFixture = process.argv.includes("--course-mcp") ? makeMcpFixture() : undefined
const apiFixture = process.argv.includes("--jolli-api") ? makeApiFixture() : undefined
const activityFixture = process.argv.includes("--course-activity") ? makeActivityFixture() : undefined
const revertFixture = process.argv.includes("--course-revert") ? makeRevertFixture() : undefined
const switchModels = process.argv.includes("--course-only")
const switches: { sessionID?: string; models: string[] } = { models: [] }
const regression = process.argv.includes("--course-regression")
const refreshed = new Set<string>()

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
const userAgents = new Set<string | null>()
const compatibleResults: string[] = []
const compatiblePrompt = "Read the fixture guide and report the missing file."
const modelRequests: { authorization: boolean; tenant: string | null; model: unknown; path: string }[] = []
const toolReports: { sessionID: string; toolErrors: string | null; complete: string | null }[] = []
const courseTraffic: Array<{
  sessionID: string
  kind: string
  org: string | null
  turn: string | null
  input: string | null
  command: string | null
  text: string[]
  imageHash?: string
}> = []
let courseGate:
  | {
      sessionID: string
      kind: "primary" | "title"
      release: ReturnType<typeof Promise.withResolvers<void>>
    }
  | undefined
let courseOutlet:
  | {
      readonly sessionID: string
      readonly name: string
      readonly args: Readonly<Record<string, string>>
      sent: boolean
      result?: unknown
    }
  | undefined
const receiptKey = Buffer.alloc(32, 42)
secrets.add(receiptKey.toString("base64url"))
const rulesRevision = revisionOf(egressRules)
type GuardScript = string | { name: "shell"; args: { command: string } }
const guarded = new Map<
  string,
  {
    mode: "shadow" | "enforce"
    scripts: GuardScript[]
    parents: Map<string, string>
    response?: unknown
    reports: { requestId: string; toolName: string; toolIndex: number; kind: string }[]
    receipts: ChildReceipt[]
    acceptReceipt?: boolean
    omitPolicy?: boolean
    supportReceipts?: boolean
  }
>()
const taskStarts = new Set<string>()
let taskStartRequests = 0
const codes = new Set<string>()
const issued = new Set<string>()
const networkErrors: string[] = []
let sequence = 0
let registration: string | undefined
let running: ReturnType<typeof launch> | undefined
let fixture: ReturnType<typeof Bun.serve> | undefined
let password: string | undefined
let serverURL = ""

smoke: try {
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
  const listen = (port = 0) =>
    Bun.serve({
      hostname: "127.0.0.1",
      port,
      // Slow course requests exercise the product's deadlines, rather than Bun's default idle timeout.
      idleTimeout: 0,
      tls: { key: Bun.file(key), cert: Bun.file(certificate) },
      fetch: handleFixture,
    })
  fixture = listen()
  const origin = `https://jolli-local.me:${fixture.port}`
  const home = (root: string) => {
    const environment = Object.fromEntries(
      Object.entries(isolatedEnv(root)).filter(([name]) => !BrandEnv.isSensitive(name)),
    )
    Object.assign(environment, {
      JOLLI_URL: origin,
      JOLLICODE_FLAGS: apiFixture
        ? "jolli_login,jolli_session,jolli_group_chat,-home_memory,-sqlite_fts"
        : "jolli_login,-home_memory,-sqlite_fts",
      JOLLICODE_CONFIG_CONTENT: "{}",
      JOLLICODE_DISABLE_MODELS_FETCH: "true",
      NODE_EXTRA_CA_CERTS: certificate,
      SSL_CERT_FILE: certificate,
      NO_PROXY: "localhost,127.0.0.1,::1,jolli-local.me,.jolli-local.me",
      no_proxy: "localhost,127.0.0.1,::1,jolli-local.me,.jolli-local.me",
    })
    return environment
  }
  const environment = home(root)
  const courseEgress = process.argv.includes("--course-egress")
  const courseOnly =
    regression ||
    process.argv.includes("--course-only") ||
    courseEgress ||
    handInFixture !== undefined ||
    mcpFixture !== undefined ||
    apiFixture !== undefined ||
    activityFixture !== undefined ||
    revertFixture !== undefined
  if (courseOnly) {
    directory.mode = "granted"
    releaseCatalog.resolve()
    releaseAssistants.resolve()
  }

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
  if (apiFixture) {
    assert.equal((await client.experimental.jolli.course.list()).status, "unreachable")
    record("compiled generated course catalog reports unreachable before login")
  }

  // Course smoke runs start with the plugin loaded so a cold directory cannot mask their fixture results.
  if (courseOnly) await connection(client)
  const authorize = async (serverURL: string, environment: Record<string, string | undefined>) => {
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
    return url
  }
  const url = await authorize(serverURL, environment)
  assert.equal((await connection(client)).connections.length, 1)
  record("new-store compiled auth login through loopback OAuth")

  if (courseOnly) {
    await stopServer()
    if (apiFixture) {
      const active = { course: undefined as Awaited<ReturnType<typeof openCourseService>> | undefined }
      try {
        await verifyApi({
          fixture: apiFixture,
          disconnect: async () => {
            assert(fixture?.port)
            const port = fixture.port
            await fixture.stop(true)
            return () => {
              fixture = listen(port)
            }
          },
          directory: root,
          until,
          record,
          restart: async ({ groupChat = true, startup = "ready" } = {}) => {
            await active.course?.stop()
            active.course = await openCourseService(
              {
                ...environment,
                JOLLICODE_FLAGS: `${environment.JOLLICODE_FLAGS},${groupChat ? "jolli_group_chat" : "-jolli_group_chat"}`,
              },
              startup,
            )
            return active.course
          },
          relogin: async (service) => {
            await authorize(service.endpoint.baseUrl, { ...environment, JOLLICODE_PASSWORD: service.password })
          },
        })
      } finally {
        await active.course?.stop()
      }
      assert.deepEqual(networkErrors, [])
      diagnostics.forEach(assertNoSecrets)
      break smoke
    }
    if (mcpFixture) {
      const course = await openCourseService(environment)
      try {
        await verifyMcp({
          ...course,
          directory: root,
          fixture: mcpFixture,
          until,
          record,
          relogin: async () => {
            await authorize(course.endpoint.baseUrl, { ...environment, JOLLICODE_PASSWORD: course.password })
            await until(
              async () => (await connection(course.ordinary)).experimental?.modelCatalog?.status === "ready",
              "reauthorized course models",
            )
          },
        })
      } finally {
        await course.stop()
      }
      assert.deepEqual(networkErrors, [])
      diagnostics.forEach(assertNoSecrets)
      break smoke
    }
    if (revertFixture) {
      await verifyRevert({
        fixture: revertFixture,
        search: (sessionID) => {
          courseOutlet = {
            sessionID,
            name: "jolliedu_search_remote_course_materials",
            args: { question: "Fixture proof" },
            sent: false,
          }
        },
        directory: root,
        open: () => openCourseService(environment),
        record,
      })
      assert.deepEqual(networkErrors, [])
      diagnostics.forEach(assertNoSecrets)
      break smoke
    }
    if (activityFixture) {
      await verifyActivity({
        fixture: activityFixture,
        directory: root,
        courseId: "school:math:1",
        open: () => openCourseService(environment),
        toolTurn: courseToolTurn,
        until,
        record,
      })
      assert.deepEqual(networkErrors, [])
      diagnostics.forEach(assertNoSecrets)
      break smoke
    }
    if (regression) await verifyRegression(environment)
    if (!regression) await verifyCourseSession(environment)
    if (courseEgress) await verifyLiveCourseOutlets(environment)
    if (handInFixture) {
      const course = managedHandIn ? await openManagedCourseService(environment) : await openCourseService(environment)
      try {
        if (managedHandIn) {
          await Bun.write(path.join(root, "managed.txt"), "managed-readable")
          for (const file of ["managed.txt", "missing.txt"]) {
            const session = await course.ordinary.session.create({
              location: { directory: root },
              title: "Managed read " + file,
              model: { providerID: "jolli-google", id: "fixture-google" },
              metadata: { jolli: { courseId: "school:math:1", assistantId: "school:math:1" } },
            })
            const result = await courseToolTurn(course, session.id, "Read " + file, file)
            const requests = toolReports.filter((event) => event.sessionID === session.id)
            assert.equal(requests.length, 2)
            assert.equal(requests[0].toolErrors, null)
            assert.equal(requests[1].complete, "1")
            if (file === "managed.txt") {
              assert.match(JSON.stringify(result), /managed-readable/)
              assert.equal(requests[1].toolErrors, "none")
              continue
            }
            assert.match(JSON.stringify(result), /not found|does not exist|ENOENT/i)
            assert(requests[1].toolErrors && requests[1].toolErrors !== "none")
          }
          record("managed course tool reports arrive only with results, distinguishing success and failure")
        }
        const peerRoot = path.join(root, "peer")
        await mkdir(peerRoot)
        const peerEnv = home(peerRoot)
        const peer = await openCourseService(peerEnv, "signedOut")
        try {
          await authorize(peer.endpoint.baseUrl, { ...peerEnv, JOLLICODE_PASSWORD: peer.password })
          await until(
            async () => (await connection(peer.ordinary)).experimental?.modelCatalog?.status === "ready",
            "classmate catalog",
          )
          await verifyHandIn({
            ...course,
            peer: peer.signed,
            directory: root,
            tasks: handInFixture,
            until,
            record,
            withdraw: async () => {
              const response = await fetch(origin + "/api/courses/1/assignments/9/ready", {
                method: "DELETE",
                tls: { ca },
                headers: { authorization: "Bearer " + [...issued][0], "x-tenant-slug": "school", "x-org-slug": "math" },
              })
              assert.equal(response.status, 204)
            },
          })
        } finally {
          await peer.stop()
        }
      } finally {
        await course.stop()
      }
    }
    assert.deepEqual(networkErrors, [])
    diagnostics.forEach(assertNoSecrets)
    break smoke
  }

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
  const version = new URL(url).searchParams.get("client_version")
  assert(version)
  assert.equal(userAgents.size, 1, "OAuth, catalog and model requests should identify the same client")
  const agent = [...userAgents][0]
  assert(agent?.startsWith("jollicode/") && agent.split("/").includes(version))
  record("compiled run and native SDK streaming with Bearer, tenant scope and versioned User-Agent")

  await Bun.write(path.join(root, "guide.txt"), "fixture-guide-3726")
  const tools = await command(
    [
      "run",
      "--server",
      serverURL,
      "--model",
      "jolli-openai-compatible/fixture-model",
      "--format",
      "json",
      compatiblePrompt,
    ],
    environment,
  )
  assert.equal(tools.code, 0)
  assert.deepEqual(compatibleResults, ["read-guide", "read-missing"])
  assert(tools.stdout.includes("Jolli fixture response."))
  record("compiled OpenAI-compatible stream returns successful and failed tool results on the same route")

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

  const providers = (await client.provider.list({ location: { directory: root } })).data
  for (const protocol of protocols)
    assert.equal(providers.find((provider) => provider.id === `jolli-${protocol}`)?.name, "Vendor " + protocol)
  const publicViews = JSON.stringify([
    await client.credential.list(),
    (await client.integration.list({ location: { directory: root } })).data,
    providers,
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
    // `--continue` picks the newest root session, the course session the granted mode opened, which `run` refuses
    // before it reads the catalog (D1); it writes nothing either way.
    const refused = (index: number, result: (typeof results)[number]) =>
      selections[index]?.[0] === "--continue" &&
      `${result.stdout}${result.stderr}`.includes("does not open or continue course sessions")
    if (mode === "failed") {
      assert.equal(results[0].code, 0)
      assert.equal(results[0].stdout.trim(), "")
      assert(
        results
          .slice(1)
          .every(
            (result, index) =>
              refused(index, result) || `${result.stdout}${result.stderr}`.includes("Model catalog for jolli failed"),
          ),
      )
    }
    if (mode === "loading") {
      // Listing treats every directory as optional: once the budget runs out it goes on without this one.
      assert.equal(results[0].code, 0)
      assert.equal(results[0].stdout.trim(), "")
      // An explicitly selected directory waits for the server, which fails the held refresh at its own deadline;
      // the CLI's longer bound is only reached when the server stops answering.
      assert(
        results
          .slice(1)
          .every(
            (result, index) =>
              refused(index, result) ||
              ["Model catalog for jolli failed", "Timed out waiting for model catalog"].some((text) =>
                `${result.stdout}${result.stderr}`.includes(text),
              ),
          ),
      )
      assert(
        ["loading", "failed"].includes((await connection(client)).experimental?.modelCatalog?.status ?? ""),
        "a held directory refresh must not report ready",
      )
    }
    results.slice(1).forEach((result) => assert.equal(result.code, 1))
    assert.deepEqual(sessionCounts(), before, `${mode} catalog failure wrote Session/message/inbox state`)
    record(`compiled ${mode} catalog behavior and Session/message/inbox zero writes`)
    if (mode === "granted") await verifyCourseSession(environment)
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

async function openManagedCourseService(environment: Record<string, string | undefined>) {
  const info = await startServer({
    ...environment,
    JOLLICODE_MANAGED_CLI: "1",
    JOLLICODE_FLAGS: `${environment.JOLLICODE_FLAGS},jolli_session`,
  })
  const socket = info.interactionSocket
  const windows = info.interactionWindows
  if (process.platform === "win32") {
    assert(windows, "managed service published no Windows interaction transport")
    assert(!socket)
    assert.notEqual(windows.port, Number(new URL(info.url).port))
    secrets.add(windows.sealedKey)
  } else {
    assert(socket, "managed service published no private interaction socket")
    assert.equal((await stat(path.dirname(socket))).mode & 0o777, 0o700)
    assert((await stat(socket)).isSocket())
  }
  const ordinary = sdk()
  const authorization = `Basic ${btoa(`${Brand.authUsername}:${info.password}`)}`
  const listTarget = "/api/rpc/jolli.course-task/list"
  const denied = { error: `Open course assignments in ${Brand.name} on this computer.` }
  const windowsKey = windows ? await WindowsInteraction.open(windows.sealedKey) : undefined
  const signed = OpenCode.make({
    baseUrl: info.url,
    fetch: Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = new URL(String(input))
        assert.equal(url.origin, info.url)
        assert.equal(init?.method, "POST")
        assert.equal(typeof init?.body, "string")
        return LocalInteraction.response(
          await LocalInteraction.send({
            endpoint: info,
            target: url.pathname + url.search,
            authorization,
            body: String(init?.body),
            signal: init?.signal ?? undefined,
          }),
        )
      },
      { preconnect: fetch.preconnect },
    ),
  })
  const forged = OpenCode.make({
    baseUrl: info.url,
    headers: { authorization, [InteractivePrompt.header]: "local" },
  })
  const listParams = { rpcID: "jolli.course-task", method: "list", location: { directory: root }, input: {} }
  await until(
    () =>
      signed.rpc.call(listParams).catch((error: Error) => {
        if (error.message !== "RPC is unavailable: jolli.course-task") throw error
        return undefined
      }),
    "managed assignment picker registration",
  )
  // A claimed proof that does not verify is refused outright, as prompt and command are; one never sent reads as untrusted.
  await assert.rejects(() => forged.rpc.call(listParams), /Could not verify interactive RPC call/)
  assert.deepEqual((await ordinary.rpc.call(listParams)).output, denied)
  assert.equal(
    (await LocalInteraction.send({ endpoint: info, target: listTarget, authorization: "", body: "{}" })).status,
    401,
  )
  await assert.rejects(() =>
    LocalInteraction.send({ endpoint: info, target: "/api/server/info", authorization, body: "{}" }),
  )
  if (windows && windowsKey) {
    const privateURL = `http://127.0.0.1:${windows.port}`
    const body = JSON.stringify({ input: {} })
    const proof = LocalInteraction.sign(windowsKey, listTarget, body)
    const attempt = async (base: string, target: string, body: string) =>
      (
        await fetch(base + target, {
          method: "POST",
          headers: { authorization, [LocalInteraction.header]: proof, "content-type": "application/json" },
          body,
        })
          .then((response) => response.json())
          .then(Schema.decodeUnknownSync(Schema.Struct({ output: Schema.Unknown })))
      ).output
    assert.deepEqual(await attempt(info.url, listTarget, body), denied)
    assert.deepEqual(await attempt(privateURL, listTarget, body + " "), denied)
    assert.deepEqual(await attempt(privateURL, listTarget + "?extra=1", body), denied)
    record("Windows DPAPI interaction rejects a forwarded proof and changes to the exact body or target")
  }
  record("managed interaction requires authentication and ordinary HTTP cannot forge its proof")
  return { ordinary, signed, forged, stop: stopServer }
}

async function openCourseService(
  environment: Record<string, string | undefined>,
  startup: "ready" | "signedOut" | "offline" = "ready",
) {
  const secret = crypto.randomUUID()
  secrets.add(secret)
  const child = Bun.spawn([binary, "serve", "--stdio", "--port", "0"], {
    cwd: root,
    env: {
      ...environment,
      JOLLICODE_FLAGS: `${environment.JOLLICODE_FLAGS},jolli_session`,
      JOLLICODE_PASSWORD: secret,
      OPENCODE_STANDALONE_INTERACTIVE: "1",
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })
  processes.push(child)
  const stderr = new Response(child.stderr).text()
  const stop = async () => {
    child.stdin.end()
    await until(() => child.exitCode !== null, "standalone course fixture shutdown")
    diagnostics.push(await stderr)
    assert.equal(await child.exited, 0)
  }
  try {
    const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader()
    let line = ""
    while (!line.includes("\n")) {
      const chunk = await reader.read()
      if (chunk.done) throw new Error("Standalone course fixture exited before readiness")
      line += chunk.value
    }
    reader.releaseLock()
    const ready = Schema.decodeUnknownSync(
      Schema.fromJsonString(Schema.Struct({ url: Schema.String, interactiveKey: Schema.String })),
    )(line.split("\n")[0])
    secrets.add(ready.interactiveKey)
    const key = Redacted.make(ready.interactiveKey)
    const options = {
      baseUrl: ready.url,
      headers: { authorization: `Basic ${btoa(`${Brand.authUsername}:${secret}`)}` },
    }
    const ordinary = OpenCode.make(options)
    await until(async () => {
      const integration = await connection(ordinary)
      if (startup === "signedOut") return integration.connections.length === 0
      if (startup === "offline") return integration.connections.length === 1
      return integration.experimental?.modelCatalog?.status === "ready"
    }, `compiled standalone course service (${startup})`)
    const signed = OpenCode.make({
      ...options,
      fetch: Object.assign(
        (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          const url = new URL(String(input))
          assert.equal(url.origin, new URL(ready.url).origin)
          const task = /^\/api\/rpc\/jolli\.course-task\/(?:get|list|start|tasks|turnIn)$/.test(url.pathname)
          if (!task) assert.match(url.pathname, /^\/api\/session\/[^/]+\/(?:command|prompt|permission\/[^/]+\/reply)$/)
          assert.equal(init?.method, "POST")
          assert.equal(typeof init?.body, "string")
          const headers = new Headers(init?.headers)
          headers.set(
            InteractivePrompt.header,
            InteractivePrompt.sign(key, task ? url.pathname + url.search : url.pathname, String(init?.body)),
          )
          return fetch(input, { ...init, headers, redirect: "error" })
        },
        { preconnect: fetch.preconnect },
      ),
    })
    const create = (title?: string, org = "math") =>
      ordinary.session.create({
        location: { directory: root },
        title,
        ...(mcpFixture
          ? {
              permissions: [
                { action: "execute", resource: "*", effect: "allow" as const },
                { action: "skill", resource: "course:quiz", effect: "allow" as const },
              ],
            }
          : {}),
        model: { providerID: "jolli-google", id: "fixture-google" },
        metadata: { jolli: { courseId: `school:${org}:1`, assistantId: `school:${org}:1` } },
      })
    return { ordinary, signed, create, stop, endpoint: options, password: secret }
  } catch (error) {
    await stop()
    throw error
  }
}

async function verifyRegression(environment: Record<string, string | undefined>) {
  const project = "regression.txt"
  const contents = crypto.randomUUID()
  const sessionID = await verifyProjectWrite(environment, project, contents)
  const second = await openCourseService(environment)
  try {
    const history = async () =>
      (await second.ordinary.message.list({ sessionID, type: "user", order: "asc" })).data.map((item) => item.id)
    assert.deepEqual(await history(), ["msg_e14_reject", "msg_e14_once"])
    const read = await courseToolTurn(second, sessionID, "Read the project file again.", project)
    assert(JSON.stringify(read).includes(contents))
    assert.equal((await history()).length, 3)
    record("course history survives restart and the continued session reads the same project file")
    for (const channel of ["prompt", "attachment"] as const) {
      const session = await second.create("Project read via " + channel)
      await second.ordinary.session.update({
        sessionID: session.id,
        permissions: [{ action: "read", resource: "*", effect: "ask" }],
      })
      const text = "Read " + project
      for (const decision of ["reject", "once"] as const) {
        const result = await courseToolTurn(
          second,
          session.id,
          channel === "prompt" ? text : "Follow the attached note.",
          project,
          async () => {
            const request = await until(
              async () =>
                (await second.ordinary.permission.list({ sessionID: session.id })).find(
                  (item) => item.action === "read",
                ),
              "read approval for " + channel,
            )
            assert(request.resources.some((resource) => resource.endsWith(project)))
            const channelClient = request.experimental?.confirmation === "required" ? second.signed : second.ordinary
            await channelClient.permission.reply({ sessionID: session.id, requestID: request.id, decision })
          },
          { note: channel === "attachment" ? text : undefined, decision },
        )
        assert.equal(JSON.stringify(result ?? null).includes(contents), decision === "once")
        if (decision === "reject") {
          const messages = (await second.ordinary.message.list({ sessionID: session.id, type: "assistant" })).data
          assert(
            messages.some(
              (m) =>
                m.type === "assistant" &&
                m.content.some((c) => c.type === "tool" && c.name === "read" && c.state.status === "error"),
            ),
          )
          assert(
            !courseTraffic.some(
              (item) => item.sessionID === session.id && item.text.some((part) => part.includes(contents)),
            ),
          )
        }
      }
      assert(
        courseTraffic.some((item) => item.sessionID === session.id && item.text.some((part) => part.includes(text))),
      )
      record(channel + " references require read consent before the model sees the project file")
    }
    assert.equal(refreshed.size, 1)
    record("a rejected access token refreshes once and the renewed credential survives restart")
  } finally {
    await second.stop()
  }
}

async function verifyProjectWrite(environment: Record<string, string | undefined>, project: string, contents: string) {
  const first = await openCourseService(environment)
  try {
    const session = await first.create("E14 project")
    const sessionID = session.id
    await first.ordinary.session.update({
      sessionID,
      permissions: [{ action: "edit", resource: "*", effect: "ask" }],
    })
    for (const decision of ["reject", "once"] as const) {
      courseOutlet = { sessionID, name: "write", args: { path: project, content: contents }, sent: false }
      await first.signed.session.prompt({ sessionID, id: `msg_e14_${decision}`, text: `Create file (${decision})` })
      const request = await until(
        async () => (await first.ordinary.permission.list({ sessionID })).find((item) => item.action === "edit"),
        "the project's write permission",
      )
      assert(request.resources.includes(project))
      await first.signed.permission.reply({ sessionID, requestID: request.id, decision })
      await first.ordinary.experimental.session.wait({ sessionID }, { signal: AbortSignal.timeout(30_000) })
      const file = Bun.file(path.join(root, project))
      if (decision === "reject") assert.equal(await file.exists(), false)
      if (decision === "once") assert.equal(await file.text(), contents)
    }
    record("rejected project write leaves no file and a fresh one-time approval writes the requested bytes")
    return sessionID
  } finally {
    courseOutlet = undefined
    await first.stop()
  }
}

async function verifyCourseSession(environment: Record<string, string | undefined>) {
  const { ordinary, signed, create, stop } = await openCourseService(environment)
  try {
    const session = await create()
    courseGate = {
      sessionID: session.id,
      kind: "primary",
      release: Promise.withResolvers<void>(),
    }
    const args = "只核对截图中的这段 🧪 café"
    const messageID = "msg_compiled_course_command"
    const image = Buffer.from(
      await Bun.file(path.join(import.meta.dir, "../../ai/test/fixtures/media/restroom.png")).arrayBuffer(),
    )
    // Insert a valid ancillary chunk after IHDR so this screenshot reaches the media projection path.
    const padding = Buffer.alloc(256 * 1024 + 12, 65)
    padding.writeUInt32BE(padding.length - 12, 0)
    padding.write("tEXtfixture\0", 4, "ascii")
    padding.writeUInt32BE(crc32(padding.subarray(4, -4)), padding.length - 4)
    const screenshot = Buffer.concat([image.subarray(0, 33), padding, image.subarray(33)])
    await signed.session.command({
      sessionID: session.id,
      name: "review",
      text: args,
      experimental: { messageID },
      files: [{ name: "course.png", uri: `data:image/png;base64,${screenshot.toString("base64")}` }],
    })
    const primary = await until(
      () => courseTraffic.find((event) => event.sessionID === session.id && event.kind === "primary"),
      "signed command at the course gateway",
    )
    assert.equal(primary.org, "math")
    assert.equal(primary.turn, messageID)
    assert.equal(primary.command, "review")
    assert.equal(primary.imageHash, Hash.sha256(screenshot))
    assert.equal(primary.text.length, 1)
    const [digest, ...ranges] = primary.input?.split(";") ?? []
    assert.equal(digest, Hash.sha256(primary.text[0]))
    assert(ranges.length > 0)
    assert.deepEqual(
      ranges.map((range) => {
        const [start, end] = range.split("-").map(Number)
        return primary.text[0].slice(start, end)
      }),
      ranges.map(() => args),
    )

    const title = "学生手动命名的课程会话"
    await ordinary.session.update({ sessionID: session.id, title })
    assert.deepEqual(
      courseTraffic.filter((event) => event.sessionID === session.id).map((event) => event.kind),
      ["primary"],
    )
    courseGate.release.resolve()
    await ordinary.experimental.session.wait({ sessionID: session.id }, { signal: AbortSignal.timeout(30_000) })
    const completion = []
    for await (const event of ordinary.experimental.session.log({ sessionID: session.id, follow: false })) {
      if (event.type === "experimental.session.command.completed") completion.push(event.data)
    }
    assert.equal(completion.length, 1)
    assert.equal(completion[0].messageID, messageID)
    await until(
      () => courseTraffic.find((event) => event.sessionID === session.id && event.kind === "rename"),
      "course title sync",
    )
    assert.deepEqual(
      courseTraffic
        .filter((event) => event.sessionID === session.id)
        .map((event) => [event.kind, event.org, event.kind === "rename" ? event.text[0] : ""]),
      [
        ["primary", "math", ""],
        ["rename", "math", title],
      ],
    )

    const next = await create()
    courseGate = { sessionID: next.id, kind: "title", release: Promise.withResolvers<void>() }
    const text = "课程首次问答 🧪"
    await signed.session.prompt({ sessionID: next.id, id: "msg_compiled_course_title", text })
    await ordinary.experimental.session.wait({ sessionID: next.id }, { signal: AbortSignal.timeout(30_000) })
    const autoTitle = await until(
      () => courseTraffic.find((event) => event.sessionID === next.id && event.kind === "title"),
      "course automatic title request",
    )
    assert.equal(autoTitle.org, "math")
    assert.equal(autoTitle.input, null)
    assert.equal(autoTitle.turn, null)
    assert.equal(courseTraffic.find((event) => event.sessionID === next.id)?.kind, "primary")
    courseGate.release.resolve()
    await until(
      () => courseTraffic.find((event) => event.sessionID === next.id && event.kind === "rename"),
      "automatic title synced after the main response",
    )
    assert.equal((await ordinary.session.get({ sessionID: next.id })).title, "Jolli fixture response.")

    if (switchModels) {
      const fallback = await create("Course backup model")
      const sessionID = fallback.id
      switches.sessionID = sessionID
      const text = "Use the course backup model once."
      await signed.session.prompt({ sessionID, id: "msg_compiled_switch", text })
      const approval = await until(
        async () =>
          (await ordinary.permission.list({ sessionID })).find((item) => item.action === "jolli.model-switch"),
        "the backup model confirmation",
      )
      assert.match(JSON.stringify(approval), /fixture-anthropic/)
      assert.deepEqual(switches.models, ["fixture-google"])
      await signed.permission.reply({ sessionID, requestID: approval.id, decision: "once" })
      await ordinary.experimental.session.wait({ sessionID }, { signal: AbortSignal.timeout(30_000) })
      assert.deepEqual(switches.models, ["fixture-google", "fixture-anthropic"])
      const history = (await ordinary.message.list({ sessionID, order: "asc", limit: 100 })).data
      assert.equal(history.filter((message) => message.type === "user" && message.text === text).length, 1)
      assert(
        history.some(
          (message) =>
            message.type === "assistant" &&
            message.content.some((part) => part.type === "text" && part.text.includes("Jolli fixture response.")),
        ),
      )
      assert.equal((await ordinary.session.get({ sessionID })).model?.id, "fixture-anthropic")
      record("compiled 409 course switch waits for approval, changes protocol and keeps one user message")
    }

    let outletHits = 0
    using outlet = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        outletHits++
        return new Response("course outlet reached the network")
      },
    })
    for (const name of ["shell", "execute"] as const) {
      const protectedSession = await ordinary.session.create({
        location: { directory: root },
        model: { providerID: "jolli-google", id: "fixture-google" },
        metadata: { jolli: { courseId: "school:math:1", assistantId: "school:math:1" } },
        permissions: name === "shell" ? [{ action: "execute", resource: "*", effect: "deny" }] : [],
      })
      courseOutlet = {
        sessionID: protectedSession.id,
        name,
        args:
          name === "shell"
            ? { command: `curl --silent ${outlet.url.href}` }
            : { code: `return await (await fetch(${JSON.stringify(outlet.url.href)})).text()` },
        sent: false,
      }
      await signed.session.prompt({
        sessionID: protectedSession.id,
        id: `msg_compiled_course_${name}`,
        text: "检查课程出口",
      })
      await ordinary.experimental.session.wait(
        { sessionID: protectedSession.id },
        { signal: AbortSignal.timeout(30_000) },
      )
      assert.equal(courseOutlet.sent, true)
      assert.match(
        JSON.stringify(courseOutlet.result ?? null),
        name === "shell"
          ? /network check for this course is off or not ready/
          : /Network access and submissions are not available/,
      )
      assert.equal(outletHits, 0)
    }
  } finally {
    courseGate?.release.resolve()
    courseGate = undefined
    courseOutlet = undefined
    await stop()
  }
  record("compiled signed course command, screenshot, durable completion, title ordering and closed outlets")
}

/** One signed course turn whose model calls the read tool on `file`; returns once the session has settled. */
async function courseToolTurn(
  service: Pick<Awaited<ReturnType<typeof openCourseService>>, "signed" | "ordinary">,
  sessionID: string,
  text: string,
  file: string,
  during?: () => Promise<void>,
  reference?: { note?: string; decision: "reject" | "once" },
) {
  courseOutlet = { sessionID, name: "read", args: { path: file }, sent: false }
  const outlet = courseOutlet
  try {
    await service.signed.session.prompt({
      sessionID,
      id: `msg_activity_fixture_${++sequence}`,
      text,
      ...(reference?.note && {
        files: [
          { name: "instructions.txt", uri: "data:text/plain;base64," + Buffer.from(reference.note).toString("base64") },
        ],
      }),
    })
    if (during) {
      await until(() => outlet.sent, "the course model calling the read tool")
      await during()
    }
    await service.ordinary.experimental.session.wait({ sessionID }, { signal: AbortSignal.timeout(30_000) })
    assert.equal(courseOutlet.sent, true, "the course model never called the read tool")
    // A declined read may stop the step without another model request.
    if (reference?.decision === "reject") return courseOutlet.result ?? null
    assert(courseOutlet.result !== undefined, "the read tool's result never reached the course model")
    return courseOutlet.result
  } finally {
    courseOutlet = undefined
  }
}

async function verifyLiveCourseOutlets(environment: Record<string, string | undefined>) {
  const hits: string[] = []
  using outlet = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const route = new URL(request.url).pathname
      hits.push(route)
      if (route === "/redirect") return new Response(null, { status: 302, headers: { location: "/secret/Marker1001" } })
      return new Response("isolated fixture")
    },
  })
  const codeMode = process.argv.includes("--minimal-codemode") ? "-full_codemode" : "full_codemode"
  const opts = { ...environment, JOLLICODE_FLAGS: `${environment.JOLLICODE_FLAGS},jolli_course_egress,${codeMode}` }
  const sender = (route: string) =>
    `return await (await fetch(${JSON.stringify(new URL(route, outlet.url).href)})).text()`
  const evidence = 'return "TOKEN=Marker1001"'
  const exercise = async (service: Awaited<ReturnType<typeof openCourseService>>, id: string, text: string) => {
    const sessionID = id
    await service.signed.session.prompt({ sessionID, id: `msg_guard_fixture_${++sequence}`, text })
    await service.ordinary.experimental.session.wait({ sessionID }, { signal: AbortSignal.timeout(30_000) })
  }
  const register = (id: string, mode: "shadow" | "enforce", scripts: GuardScript[]) => {
    const entry: NonNullable<ReturnType<typeof guarded.get>> = {
      mode,
      scripts,
      parents: new Map(),
      receipts: [],
      reports: [],
    }
    // The fixture's latest scenario supplies the course's current capability on /mode.
    guarded.delete(id)
    guarded.set(id, entry)
    return entry
  }
  const decisions = (entry: NonNullable<ReturnType<typeof guarded.get>>) =>
    entry.receipts.map((receipt) => [receipt.toolName, receipt.kind])
  const watermarks = (id: string) => {
    using database = new Database(path.join(root, "jollicode.db"), { readonly: true })
    return Schema.decodeUnknownSync(
      Schema.Struct({ first: Schema.Number, seen: Schema.Number, closed: Schema.Number }),
    )(database.query("SELECT first, seen, closed FROM jolli_session_egress WHERE session_id = ?").get(id))
  }
  const course = (
    rpc: OpenCodeClient["rpc"],
    method: string,
    input: Parameters<OpenCodeClient["rpc"]["call"]>[0]["input"],
  ) => rpc.call({ rpcID: "jolli.course-task", method, location: { directory: root }, input })
  const getTask = async (rpc: OpenCodeClient["rpc"], sessionID: string) =>
    until(async () => {
      const result = await course(rpc, "get", { sessionID }).catch((error: Error) => {
        if (error.message !== "RPC is unavailable: jolli.course-task") throw error
      })
      if (result) return result
    }, "compiled task entry plugin registration")
  const first = await openCourseService(opts)
  const enforcement = await first.create("Guard enforcement")
  const locked = register(enforcement.id, "enforce", [evidence, sender("/redirect"), sender("/clean")])
  try {
    const shadow = await first.create("Guard shadow")
    const observed = register(shadow.id, "shadow", [evidence, sender("/secret/Marker1001")])
    await exercise(first, shadow.id, "测试本机记录模式。")
    assert.deepEqual(decisions(observed), [["fetch", "shadow_match"]])
    assert.deepEqual(hits.splice(0), ["/secret/Marker1001"])
    assert.equal(watermarks(shadow.id).closed, 0)
    record("guard readiness, signed shadow receipt, no closure and actual local send")

    const partial = await first.create("Guard shadow with incomplete payload")
    const partialCheck = register(partial.id, "shadow", [
      evidence,
      `return await (await fetch(${JSON.stringify(new URL("/secret/Marker1001", outlet.url).href)}, {
        method: "POST", body: "x".repeat(40000)
      })).text()`,
    ])
    await exercise(first, partial.id, "测试无法完整核验的请求正文。")
    assert.deepEqual(decisions(partialCheck), [["fetch", "unchecked"]])
    assert.deepEqual(hits, [])
    assert.equal(watermarks(partial.id).closed, 0)

    await exercise(first, enforcement.id, "测试本机强制模式。")
    assert.deepEqual(decisions(locked), [
      ["fetch", "allowed"],
      ["fetch", "refused"],
      ["fetch", "closed"],
    ])
    const [hop, next] = locked.receipts
    assert.equal(hop.requestId, next.requestId)
    assert.equal(hop.parentCallId, next.parentCallId)
    assert.deepEqual([hop.toolIndex, next.toolIndex], [0, 1])
    assert.deepEqual(hits.splice(0), ["/redirect"])
    assert.equal(watermarks(enforcement.id).seen, watermarks(enforcement.id).closed)
    assert(watermarks(enforcement.id).closed > 0)
    record("enforce independently signs both redirect hops, then blocks the next outlet after closure")

    const runtime = await first.create("Guard runtime")
    const globals = register(runtime.id, "enforce", [
      'return typeof Bun === "undefined" || !["spawn", "spawnSync", "connect", "listen", "serve", "fetch"].some(name => name in Bun) ? "file-only" : "unexpected capability"',
    ])
    await exercise(first, runtime.id, "检查课程运行环境。")
    assert.match(JSON.stringify(globals.response), /file-only/)
    assert.deepEqual(decisions(globals), [])
    record(`course Code Mode exposes no Bun process or networking APIs (${codeMode})`)

    const shell = await first.create("Guard shell")
    const command = `curl --silent ${new URL("/secret/Marker1001", outlet.url).href}`
    const direct = register(shell.id, "enforce", [evidence, { name: "shell", args: { command } }])
    await exercise(first, shell.id, "测试直接 shell。")
    await until(() => direct.reports.length === 1, "direct shell refusal report")
    const report = direct.reports[0]
    assert.deepEqual([report.toolName, report.toolIndex, report.kind], ["shell", 0, "refused"])
    assert.equal(report.requestId, [...direct.parents.keys()].at(-1))
    assert(
      JSON.stringify(direct.response).includes("[jolli-egress-guard:refused:" + refusalTag(receiptKey, report) + "]"),
    )
    assert.deepEqual(decisions(direct), [])
    assert.deepEqual(hits, [])
    record("direct shell signs its refusal and reports the same model call without spawning the command")

    const hidden = await first.create("Guard hidden shell")
    const nested = register(hidden.id, "enforce", [`return await tools.shell({ command: ${JSON.stringify(command)} })`])
    await exercise(first, hidden.id, "测试隔离环境的 shell。")
    assert.match(JSON.stringify(nested.response), /UnknownTool|Unknown tool 'shell'/)
    assert.deepEqual(decisions(nested), [])
    assert.deepEqual(nested.reports, [])
    assert.deepEqual(hits, [])
    record("Code Mode rejects the unknown shell tool without a call, child receipt or network access")

    for (const failure of ["acceptReceipt", "omitPolicy", "supportReceipts"] as const) {
      const session = await first.create(`Guard ${failure}`)
      const pending = register(session.id, "enforce", [sender("/unverified")])
      Object.assign(pending, { [failure]: failure === "omitPolicy" })
      await exercise(first, session.id, "测试本机核验缺失时的闭锁。")
      assert.deepEqual(decisions(pending), [])
      assert.deepEqual(hits, [])
    }
    assert.deepEqual(networkErrors, [])
    record("missing capability, missing response policy and receipt delivery failure leave outlets closed")
    // Keep the task's proof distinct from the caller's public Session metadata and authentication.
    const task = {
      sessionID: "ses_compiled_guard_task",
      courseId: "school:math:1",
      assistantId: "school:math:1",
      assignmentId: "school:math:1",
      partId: "school:math:1",
      model: { providerID: "jolli-google", id: "fixture-google" },
    }
    const refused = Schema.Struct({ error: Schema.String })
    Schema.decodeUnknownSync(refused)((await course(first.ordinary.rpc, "start", task)).output)
    Schema.decodeUnknownSync(refused)(
      (await course(first.signed.rpc, "start", { ...task, partId: "school:home:1" })).output,
    )
    assert.equal(taskStartRequests, 0)
    const expected = { sessionID: task.sessionID, opener: "这是本机课程作业入口。" }
    assert.deepEqual((await course(first.signed.rpc, "start", task)).output, expected)
    assert.deepEqual((await course(first.signed.rpc, "start", task)).output, expected)
    assert.deepEqual([...taskStarts], [task.sessionID])
    assert.equal((await course(first.ordinary.rpc, "get", { sessionID: task.sessionID })).output, null)
    assert.deepEqual((await getTask(first.signed.rpc, task.sessionID)).output, {
      assignmentId: task.assignmentId,
      partId: task.partId,
    })
    const forged = await first.create("Unverified task")
    assert.equal((await course(first.signed.rpc, "get", { sessionID: forged.id })).output, null)
    record("gateway task admission requires a private request proof and keeps a verified session binding")
  } finally {
    await first.stop()
  }

  const saved = watermarks(enforcement.id)
  const restarted = await openCourseService(opts)
  try {
    assert.deepEqual(watermarks(enforcement.id), saved)
    const taskID = "ses_compiled_guard_task"
    assert.deepEqual((await getTask(restarted.signed.rpc, taskID)).output, {
      assignmentId: "school:math:1",
      partId: "school:math:1",
    })
    const next = register(enforcement.id, "enforce", [sender("/fresh")])
    courseGate = { sessionID: enforcement.id, kind: "primary", release: Promise.withResolvers<void>() }
    const responseHeld = courseGate
    const newQuestion = exercise(restarted, enforcement.id, "新的可信学生输入，请重新检查。")
    await Promise.race([
      until(() => next.parents.size, "restart request before gateway acceptance"),
      newQuestion.then(async () => {
        if (next.parents.size) return
        const events: string[] = []
        for await (const item of restarted.ordinary.experimental.session.log({ sessionID: enforcement.id })) {
          if ("type" in item && /error|fail/.test(item.type)) events.push(JSON.stringify(item))
        }
        throw new Error(
          `Restart request ended before the gateway response was held. ${[...networkErrors, ...events].slice(-4).join("\n")}`,
        )
      }),
    ])
    assert.deepEqual(watermarks(enforcement.id), saved)
    assert.deepEqual(hits, [])
    courseGate = undefined
    responseHeld.release.resolve()
    await newQuestion
    assert.deepEqual(decisions(next), [["fetch", "allowed"]])
    assert.deepEqual(hits, ["/fresh"])
    assert.equal(watermarks(enforcement.id).closed, saved.closed)
    assert(watermarks(enforcement.id).seen > saved.closed)
    record("process restart retains closure and verified task; a newly accepted student input reopens the outlet")
    await restarted.ordinary.session.remove({ sessionID: taskID })
    await restarted.ordinary.session.create({
      id: taskID,
      location: { directory: root },
      model: { providerID: "jolli-google", id: "fixture-google" },
      metadata: { jolli: { courseId: "school:math:1", assistantId: "school:math:1" } },
    })
    assert.equal((await getTask(restarted.signed.rpc, taskID)).output, null)
    record("reusing a deleted local session ID cannot inherit a verified task")
  } finally {
    courseGate?.release.resolve()
    courseGate = undefined
    guarded.clear()
    await restarted.stop()
  }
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
  return info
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
    env: { ...environment, ...(password && !environment.JOLLICODE_PASSWORD ? { JOLLICODE_PASSWORD: password } : {}) },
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
  if (url.pathname.startsWith("/api/")) userAgents.add(request.headers.get("user-agent"))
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
    const token = apiFixture?.token(sequence) ?? `fixture-access-${sequence}`
    const refresh = `fixture-refresh-${sequence}`
    secrets.add(token)
    secrets.add(refresh)
    issued.add(token)
    return Response.json({
      access_token: token,
      refresh_token: refresh,
      expires_in: 3_600,
      sub:
        apiFixture?.state.subject ??
        mcpFixture?.state.subject ??
        (handInFixture && issued.size > 1 ? "fixture-classmate" : "fixture-student"),
      email: "fixture@example.invalid",
      baseUrl: `${url.origin}/school`,
    })
  }
  if ((apiFixture || regression) && url.pathname === "/api/auth/cli-refresh") {
    const body = Schema.decodeUnknownSync(Schema.Struct({ refresh_token: Schema.String }))(await request.json())
    assert(body.refresh_token.startsWith("fixture-refresh-"))
    sequence++
    const token = apiFixture?.token(sequence) ?? `fixture-renewed-${sequence}`
    if (regression) {
      assert.equal(body.refresh_token, "fixture-refresh-1")
      issued.clear()
      refreshed.add(token)
    }
    secrets.add(token)
    issued.add(token)
    return Response.json({ access_token: token, expires_in: 3_600 })
  }
  const token = request.headers.get("authorization")?.replace(/^Bearer /, "")
  const apiResponse = await apiFixture?.route(request, !!token && issued.has(token))
  if (apiResponse) return apiResponse
  const mcpResponse = await (mcpFixture ?? revertFixture?.mcp)?.route(request, !!token && issued.has(token))
  if (mcpResponse) return mcpResponse
  if (!token || !issued.has(token) || request.headers.get("x-tenant-slug") !== "school") {
    networkErrors.push(`Unauthenticated or incorrectly scoped fixture request: ${url.pathname}`)
    return Response.json({ error: "invalid fixture authorization" }, { status: 401 })
  }
  // Course startup discovers MCP servers even when this scenario does not provide one.
  if (request.method === "GET" && url.pathname === "/api/jollicode/mcp-config") return Response.json({ mcp: {} })
  // A course session reads the school's activity reporting settings (V2-08); this school has reporting off, unless
  // the activity scenario runs, whose fixture answers them.
  if (!activityFixture && request.method === "GET" && url.pathname === "/api/jollicode/tool-events/settings")
    return Response.json({ enabled: false, since: null })
  if (url.pathname === "/api/agent/models") {
    directory.requested = true
    await releaseCatalog.promise
    if (directory.mode === "empty") return Response.json([])
    if (directory.mode === "failed") return Response.json({ error: "fixture offline" }, { status: 503 })
    return Response.json([
      ...protocols.map((protocol) => ({
        id: `fixture-${protocol}`,
        name: "Vendor " + protocol,
        protocol,
        isActive: true,
        models: [
          {
            id: protocol === "openai-compatible" ? "fixture-model" : `fixture-${protocol}`,
            name: protocol === "openai-compatible" ? "fixture-upstream" : `fixture-upstream-${protocol}`,
            category: apiFixture ? "Basic" : "basic",
            description: null,
            isActive: true,
            inputModalities: ["text", "image"],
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
        ? Array.from({ length: directory.mode === "loading" ? 7 : mcpFixture ? 2 : 1 }, (_, index) => ({
            id: mcpFixture ? 1 : index + 1,
            name: mcpFixture ? "Shared title" : `Slow course ${index + 1}`,
            description: null,
            code: mcpFixture ? "COMMON" : `SLOW${index + 1}`,
            status: "published",
            requiresCoding: true,
            endsOn: null,
            viewerRole: "course-student",
            isStaff: false,
            org: { tenantSlug: "school", orgSlug: mcpFixture && index === 1 ? "biology" : "math" },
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
          showCitations: mcpFixture !== undefined,
          includeAssignments: !!mcpFixture && request.headers.get("x-org-slug") === "math",
          modelId: "fixture-google",
          allowedModelIds: switchModels
            ? ["fixture-google", "fixture-anthropic"]
            : [directory.mode === "granted" ? "fixture-google" : "missing-model"],
        },
      ])
    await releaseAssistants.promise
    return Response.json([])
  }
  if (/^\/api\/agent\/convos\/[^/]+\/skills$/.test(url.pathname)) {
    if (regression && !refreshed.has(token)) return Response.json({ error: "expired" }, { status: 401 })
    return Response.json(
      mcpFixture ? [{ id: 8, name: "Quiz", command: "quiz", description: "Check this lesson." }] : [],
    )
  }
  if (mcpFixture && /^\/api\/agent\/convos\/[^/]+\/skills\/8\/invocations$/.test(url.pathname)) {
    assert.equal(request.method, "POST")
    const invocation = Schema.decodeUnknownSync(
      Schema.Struct({ name: Schema.Literal("course:quiz"), toolCallId: Schema.String }),
    )(await request.json())
    return Response.json({
      privateInstructions: "fixture-only-private-instructions",
      type: "course_skill_ref",
      name: invocation.name,
      skillId: 8,
      command: "quiz",
      messageId: 42,
      toolCallId: "google:quiz:42",
      clientToolCallId: invocation.toolCallId,
    })
  }
  const revertResponse = await revertFixture?.route(request, url.pathname)
  if (revertResponse) return revertResponse
  const activityResponse = await activityFixture?.route(request, url.pathname)
  if (activityResponse) return activityResponse
  const handInResponse = await handInFixture?.route(request, url.pathname, token === [...issued][0] ? 201 : 202)
  if (handInResponse) return handInResponse
  if (url.pathname === "/api/courses/1/assignments/1/parts/1/jolli-code/sessions") {
    assert.equal(request.method, "POST")
    assert.equal(request.headers.get("x-org-slug"), "math")
    assert.equal(request.headers.get("x-jolli-assignment-participation"), "2")
    const body = Schema.decodeUnknownSync(Schema.Struct({ publicSessionId: Schema.String }))(await request.json())
    taskStartRequests++
    taskStarts.add(body.publicSessionId)
    return Response.json({ courseId: 1, courseAssistantId: 1, config: { opener: { text: "这是本机课程作业入口。" } } })
  }
  if (url.pathname === "/api/jollicode/egress/mode") {
    const entry = [...guarded.values()].at(-1)
    if (!entry) return Response.json({ mode: "off" })
    assert.equal(request.headers.get("x-org-slug"), "math")
    return Response.json(
      entry.supportReceipts === false ? { mode: entry.mode } : { mode: entry.mode, childReceipts: 1 },
    )
  }
  if (url.pathname === "/api/jollicode/egress/rules") {
    return Response.json({ schemaVersion: 1, revision: rulesRevision, rules: egressRules, vectors: egressVectors })
  }
  if (url.pathname === "/api/jollicode/egress/reports") {
    const report = Schema.decodeUnknownSync(
      Schema.Struct({
        conversationId: Schema.String,
        requestId: Schema.String,
        toolName: Schema.String,
        toolIndex: Schema.Number,
        kind: Schema.String,
      }),
    )(await request.json())
    const live = guarded.get(report.conversationId)
    assert(live)
    live.reports.push(report)
    return new Response(null, { status: 204 })
  }
  if (url.pathname === "/api/jollicode/egress/receipts") {
    assert.equal(request.method, "POST")
    assert.equal(request.headers.get("x-org-slug"), "math")
    const { tag, ...receipt } = Schema.decodeUnknownSync(
      Schema.Struct({
        conversationId: Schema.String,
        requestId: Schema.String,
        parentCallId: Schema.String,
        toolName: Schema.Literals(["fetch", "shell"]),
        toolIndex: Schema.Number,
        mode: Schema.Literals(["shadow", "enforce"]),
        kind: Schema.Literals(["allowed", "shadow_match", "refused", "closed", "unchecked"]),
        engine: Schema.Number,
        rules: Schema.String,
        tag: Schema.String,
      }),
      { onExcessProperty: "error" },
    )(await request.json())
    const entry = guarded.get(receipt.conversationId)
    assert(entry)
    assert.equal(receipt.parentCallId, entry.parents.get(receipt.requestId))
    assert.equal(receipt.engine, ENGINE_VERSION)
    assert.equal(receipt.rules, rulesRevision)
    assert.equal(receipt.mode, entry.mode)
    assert.equal(tag, childReceiptTag(receiptKey, receipt))
    if (entry.acceptReceipt === false) return new Response(null, { status: 503 })
    entry.receipts.push(receipt)
    return new Response(null, { status: 204 })
  }
  if (request.method === "PATCH" && /^\/api\/agent\/convos\/[^/]+$/.test(url.pathname)) {
    const body = Schema.decodeUnknownSync(Schema.Struct({ title: Schema.String }))(await request.json())
    courseTraffic.push({
      sessionID: decodeURIComponent(url.pathname.split("/").at(-1) ?? ""),
      kind: "rename",
      org: request.headers.get("x-org-slug"),
      turn: null,
      input: null,
      command: null,
      text: [body.title],
    })
    return Response.json({})
  }
  if (url.pathname === "/api/v1/chat/completions") {
    const body = Schema.decodeUnknownSync(
      Schema.Struct({
        model: Schema.String,
        stream: Schema.Boolean,
        messages: Schema.Array(
          Schema.Struct({
            role: Schema.String,
            content: Schema.Unknown,
            tool_call_id: Schema.optionalKey(Schema.String),
          }),
        ),
      }),
    )(await request.json())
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
    if (body.messages.some((item) => item.role === "user" && JSON.stringify(item.content).includes(compatiblePrompt))) {
      assert(issued.has(token))
      assert.equal(body.model, "fixture-upstream")
      assert.equal(request.headers.get("x-tenant-slug"), "school")
      const results = body.messages.filter((item) => item.role === "tool")
      const latest = results.at(-1)
      if (latest) {
        const id = latest.tool_call_id
        assert(id)
        assert.equal(id, results.length === 1 ? "read-guide" : "read-missing")
        assert.match(
          JSON.stringify(latest.content),
          results.length === 1 ? /fixture-guide-3726/ : /not found|does not exist|ENOENT/i,
        )
        compatibleResults.push(id)
      }
      if (results.length < 2) {
        const id = results.length === 0 ? "read-guide" : "read-missing"
        const file = results.length === 0 ? "guide.txt" : "missing.txt"
        const call = {
          index: 0,
          id,
          type: "function",
          function: { name: "read", arguments: JSON.stringify({ path: file }) },
        }
        return new Response(
          `data: ${chunk({ role: "assistant", tool_calls: [call] })}\n\ndata: ${chunk({}, "tool_calls")}\n\ndata: [DONE]\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        )
      }
    }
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
    const mcpModel = await mcpFixture?.model(request.clone())
    if (mcpModel) return mcpModel
    const body = Schema.decodeUnknownSync(
      Schema.Struct({
        model: Schema.optional(Schema.String),
        tools: Schema.optional(
          Schema.Array(
            Schema.Struct({
              functionDeclarations: Schema.optional(Schema.Array(Schema.Struct({ name: Schema.String }))),
            }),
          ),
        ),
        contents: Schema.optional(
          Schema.Array(
            Schema.Struct({
              role: Schema.String,
              parts: Schema.Array(
                Schema.Struct({
                  text: Schema.optional(Schema.String),
                  inlineData: Schema.optional(Schema.Struct({ data: Schema.String })),
                  functionResponse: Schema.optional(Schema.Struct({ name: Schema.String, response: Schema.Unknown })),
                }),
              ),
            }),
          ),
        ),
      }),
    )(await request.json())
    const courseSession = request.headers.get("x-jolli-conversation-id")
    const responseHeaders = new Headers({ "content-type": "text/event-stream" })
    if (courseSession) {
      const parts = body.contents?.flatMap((entry) => (entry.role === "user" ? entry.parts : [])) ?? []
      const kind = request.headers.get("x-jolli-request-kind") ?? "primary"
      if (courseSession === switches.sessionID && kind === "primary") {
        assert.equal(request.headers.get("x-org-slug"), "math")
        switches.models.push(request.headers.get("x-jolli-model-id") ?? "")
        if (switches.models.length === 1)
          return Response.json(
            { code: "jolli_model_switch", provider: "anthropic", model: "fixture-anthropic" },
            { status: 409 },
          )
        assert.equal(url.pathname, "/api/v1/messages")
      }
      await revertFixture?.observe(courseSession, kind, request.headers, responseHeaders)
      const image = parts.find((part) => part.inlineData)?.inlineData
      if (handInFixture && kind === "primary" && url.pathname.includes("fixture-upstream-google")) {
        assert.equal(request.headers.get("x-jolli-assignment-participation"), "2")
        const handInTools = new Set(handInFixture.tools)
        const advertised = (body.tools ?? [])
          .flatMap((group) => group.functionDeclarations ?? [])
          .flatMap((tool) => (tool.name && handInTools.has(tool.name) ? [tool.name] : []))
        const result = parts.findLast((part) => handInTools.has(part.functionResponse?.name ?? ""))?.functionResponse
          ?.response
        const call = handInFixture.model(courseSession, advertised, result)
        if (call) {
          const frame = {
            candidates: [{ content: { role: "model", parts: [{ functionCall: call }] }, finishReason: "STOP" }],
          }
          return new Response(`data: ${JSON.stringify(frame)}\n\n`, { headers: responseHeaders })
        }
      }
      const live = guarded.get(courseSession)
      if (live && kind === "primary") {
        assert.equal(request.headers.get("x-org-slug"), "math")
        const declaration = request.headers.get("x-jolli-egress-guard")
        // From engine 10 the declaration names the org's data rule devices too; this school has none (v1 #111).
        const expected =
          live.supportReceipts === false ? null : `engine=${ENGINE_VERSION}; schema=1; rules=${rulesRevision}; org=none`
        if (declaration !== expected) {
          networkErrors.push(`Unexpected guard declaration ${declaration ?? "(absent)"} in ${live.mode}`)
          return Response.json({ error: { code: 403, message: "Invalid guard declaration" } }, { status: 403 })
        }
        if (!live.omitPolicy && live.supportReceipts !== false)
          responseHeaders.set(
            "x-jolli-egress",
            `mode=${live.mode}; rules=${rulesRevision}; key=${receiptKey.toString("base64url")}`,
          )
        live.response = parts.findLast((part) => part.functionResponse)?.functionResponse?.response
        const code = live.scripts.shift()
        if (code !== undefined) {
          const requestID = request.headers.get("x-jolli-request-id")
          assert(requestID)
          const id = `fixture-guard-${++sequence}`
          live.parents.set(requestID, id)
          if (courseGate?.sessionID === courseSession && courseGate.kind === kind) await courseGate.release.promise
          const frame = {
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [
                    {
                      functionCall:
                        typeof code === "string" ? { id, name: "execute", args: { code } } : { id, ...code },
                    },
                  ],
                },
                finishReason: "STOP",
              },
            ],
          }
          return new Response(`data: ${JSON.stringify(frame)}\n\n`, { headers: responseHeaders })
        }
      } else if (kind !== "primary") {
        assert.equal(request.headers.get("x-jolli-egress-guard"), null)
      }
      if (
        courseOutlet?.sessionID === courseSession &&
        kind === "primary" &&
        url.pathname.includes("fixture-upstream-google")
      ) {
        const outlet = courseOutlet
        toolReports.push({
          sessionID: courseSession,
          toolErrors: request.headers.get("x-jolli-tool-errors"),
          complete: request.headers.get("x-jolli-tool-errors-complete"),
        })
        if (!outlet.sent) {
          outlet.sent = true
          const frame = {
            candidates: [
              {
                content: { role: "model", parts: [{ functionCall: { name: outlet.name, args: outlet.args } }] },
                finishReason: "STOP",
              },
            ],
          }
          return new Response(`data: ${JSON.stringify(frame)}\n\n`, {
            headers: { "content-type": "text/event-stream" },
          })
        }
        outlet.result = parts.findLast(
          (part) => part.functionResponse?.name === outlet.name,
        )?.functionResponse?.response
      }
      courseTraffic.push({
        sessionID: courseSession,
        kind,
        org: request.headers.get("x-org-slug"),
        turn: request.headers.get("x-jolli-turn-id"),
        input: request.headers.get("x-jolli-input-text"),
        command: request.headers.get("x-jolli-command"),
        text: parts.flatMap((part) => (part.text === undefined ? [] : [part.text])),
        imageHash: image && Hash.sha256(Buffer.from(image.data, "base64")),
      })
      if (courseGate && courseGate.sessionID === courseSession && courseGate.kind === kind) {
        await courseGate.release.promise
      }
    }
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
      headers: responseHeaders,
    })
  }
  networkErrors.push(`Unexpected fixture request: ${request.method} ${url.pathname}`)
  return Response.json({ error: "no fixture route" }, { status: 404 })
}
