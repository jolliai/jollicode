import { expect, test } from "bun:test"
import { Service } from "@opencode/client/effect/service"
import { NodeFileSystem } from "@effect/platform-node"
import { OpenCode } from "@opencode/client/effect"
import { SessionID } from "@opencode/schema/session-id"
import { Effect } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import path from "node:path"
import { createAcpFixture, initialize, newSession } from "./subprocess"
import { isolatedEnv } from "../fixture/environment"

// Five real CLI processes (managed server, two ACPs and their stdio servers) load plugins before readiness.
test("independent ACP clients coexist with a managed owner on the same database", async () => {
  await using fixture = await createAcpFixture()
  const registration = path.join(fixture.root, "state", "jollicode", "service-local.json")
  const owner = Bun.spawn([process.execPath, "src/index.ts", "serve", "--service", "--port", "0"], {
    cwd: path.join(import.meta.dir, "../.."),
    env: isolatedEnv(fixture.root, { OPENCODE_FLAGS: "-full_codemode", OPENCODE_CONFIG_CONTENT: undefined }),
    stdout: "ignore",
    stderr: "pipe",
  })
  const error = new Response(owner.stderr).text()
  const discover = () =>
    Effect.runPromise(Service.discover({ file: registration }).pipe(Effect.provide(NodeFileSystem.layer)))
  try {
    const deadline = Date.now() + 30_000
    while (!(await discover())) {
      if (owner.exitCode !== null) throw new Error(await error)
      if (Date.now() >= deadline) throw new Error("Managed owner did not become ready")
      await Bun.sleep(10)
    }
    const before = await Bun.file(registration).json()
    const first = fixture.spawn()
    const second = fixture.spawn()
    await Promise.all([initialize(first), initialize(second)])
    const one = SessionID.make((await newSession(first, fixture.home)).sessionId)
    const two = SessionID.make((await newSession(second, fixture.home)).sessionId)
    expect(one).not.toBe(two)
    const endpoint = await discover()
    if (!endpoint) throw new Error("Managed owner disappeared")
    const client = await Effect.runPromise(
      OpenCode.make({ baseUrl: endpoint.url }).pipe(
        Effect.provideServiceEffect(
          HttpClient.HttpClient,
          HttpClient.HttpClient.pipe(
            Effect.map(HttpClient.mapRequest(HttpClientRequest.setHeaders(Service.headers(endpoint) ?? {}))),
          ),
        ),
        Effect.provide(FetchHttpClient.layer),
      ),
    )
    expect((await Effect.runPromise(client.session.get({ sessionID: one }))).id).toBe(one)
    expect((await Effect.runPromise(client.session.get({ sessionID: two }))).id).toBe(two)
    await first.close()
    expect((await newSession(second, fixture.home)).sessionId).toBeDefined()
    await second.close()
    expect(owner.exitCode).toBeNull()
    expect(await Bun.file(registration).json()).toEqual(before)
    expect((await Effect.runPromise(client.session.get({ sessionID: one }))).id).toBe(one)
  } finally {
    owner.kill("SIGTERM")
    await owner.exited
    await error
  }
}, 60_000)
