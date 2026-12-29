import { expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { PromiseSdk } from "../src/internal/promise"
import { OpenCode, Session } from "../src"

test("Promise host uses the embedded router", async () => {
  await using directory = await tmpdir("opencode-promise-sdk-")
  const config = join(directory.path, "config")
  await mkdir(config)
  const opencode = await OpenCode.create({
    events: { persist: true },
    config: { directory: config, project: false, content: "{}" },
  })

  try {
    const location = { directory: directory.path }
    expect((await opencode.experimental.projectTrust.get({ location })).data.available).toBe(false)
    const session = await opencode.sessions.create({ location })
    const selected = await opencode.sessions.get({ sessionID: session.id })
    const page = await opencode.sessions.list({ directory: directory.path })
    const events = Array.fromAsync(opencode.experimental.session.log({ sessionID: session.id }))

    expect(selected.id).toBe(session.id)
    expect(page.data.some((item) => item.id === session.id)).toBe(true)
    expect((await events).some((event) => event.type === "session.created")).toBe(true)

    const missingSessionID = Session.ID.create()
    const missing = await opencode.sessions.get({ sessionID: missingSessionID }).catch((error: unknown) => error)
    expect(missing).toMatchObject({ _tag: "SessionNotFoundError", sessionID: missingSessionID })
  } finally {
    await opencode.close()
    await opencode.close()
  }
})

test("Promise event streams support cancellation", async () => {
  await using directory = await tmpdir("opencode-promise-stream-")
  const config = join(directory.path, "config")
  await mkdir(config)
  {
    await using opencode = await OpenCode.create({ config: { directory: config, project: false, content: "{}" } })
    const controller = new AbortController()
    const events = opencode.events.subscribe({ signal: controller.signal })[Symbol.asyncIterator]()
    expect(await events.next()).toMatchObject({ value: { type: "server.connected" }, done: false })
    const pending = events.next()
    controller.abort()
    // A caller abort ends only this subscriber; client tests pin closing the shared transport after the last one.
    expect(await pending).toEqual({ done: true, value: undefined })
    await events.return?.()
  }
})

test("closing cancels active Promise event streams", async () => {
  await using directory = await tmpdir("opencode-promise-stream-close-")
  const config = join(directory.path, "config")
  await mkdir(config)
  const opencode = await OpenCode.create({ config: { directory: config, project: false, content: "{}" } })
  const events = opencode.events.subscribe()[Symbol.asyncIterator]()
  expect(await events.next()).toMatchObject({ value: { type: "server.connected" }, done: false })
  // Closing rejects the read before close resolves, so the handler has to be attached first.
  const pending = events.next().catch((error: unknown) => error)

  await opencode.close()
  const error = await pending
  expect(error).toMatchObject({ name: "ClientError", reason: "Transport" })
})

test("project decisions are opt-in and private to the embedded host", async () => {
  await using tmp = await tmpdir("sdk-trust-")
  const location = { directory: tmp.path }
  await Bun.write(join(tmp.path, "jollicode.json"), JSON.stringify({ commands: { check: { template: "ok" } } }))
  const created = await PromiseSdk.createWithHost({
    config: { directory: join(tmp.path, "global") },
    fs: { filewatcher: false },
    models: { fetch: false },
    allowProjectTrust: true,
  })
  await using host = created.sdk
  const api = host.experimental.projectTrust
  const report = (await api.get({ location })).data
  expect(report).toMatchObject({ available: true, active: "restricted" })
  const fingerprint = report.fingerprint!
  const url = new URL("http://opencode.local/api/experimental/project-trust")
  url.searchParams.set("location[directory]", tmp.path)
  const external = await created.host.handler(
    new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: "trusted", fingerprint }),
    }),
  )
  await external.body?.cancel()
  expect(external.status).toBe(403)
  // The server suite covers reopening. Here, only the host transport should be authorized to decide.
  await api.decide({ location, fingerprint, decision: "trusted" })
})
