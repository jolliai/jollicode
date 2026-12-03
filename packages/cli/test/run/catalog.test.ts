import { expect, test } from "bun:test"
import path from "node:path"
import { isolatedEnv } from "../fixture/environment"
import { tmpdir } from "../fixture/tmpdir"

const cli = path.join(import.meta.dir, "../..")
const command = [process.execPath, `--config=${path.join(cli, "bunfig.toml")}`, "run", path.join(cli, "src/index.ts")]

test("models reads inventory only after the expected catalog is published", async () => {
  await using directory = await tmpdir()
  const location = {
    directory: directory.path,
    project: { id: "project", directory: directory.path, canonical: directory.path },
  }
  const loading = Promise.withResolvers<void>()
  const catalog = { status: "loading", generation: "fixture", providerIDs: ["gateway"] }
  const integration = {
    id: "jolli",
    name: "Jolli",
    methods: [],
    connections: [],
    experimental: { modelCatalog: catalog },
  }
  const reads: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      reads.push(url.pathname)
      if (url.pathname === "/api/info")
        return Response.json({ version: "test", pid: 0, urls: [], paths: { tmp: directory.path } })
      if (url.pathname === "/api/config") return Response.json([])
      if (url.pathname === "/api/plugin") return Response.json({ location, data: [{ id: "fixture" }] })
      if (url.pathname === "/api/integration") return Response.json({ location, data: [integration] })
      if (url.pathname === "/api/experimental/flag") return Response.json({ location, data: { jolli_login: true } })
      if (url.pathname === "/api/integration/jolli") {
        if (catalog.status === "loading") loading.resolve()
        return Response.json({
          location,
          data: integration,
        })
      }
      if (url.pathname === "/api/model")
        return Response.json({ location, data: [{ providerID: "gateway", id: "model" }] })
      throw new Error(`Unexpected request: ${request.url}`)
    },
  })
  const child = Bun.spawn([...command, "models", "--server", server.url.toString()], {
    cwd: directory.path,
    env: isolatedEnv(directory.path),
    signal: AbortSignal.timeout(25_000),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  try {
    await Promise.race([
      loading.promise,
      child.exited.then(() => {
        throw new Error("models exited before reading the expected catalog")
      }),
    ])
    expect(reads).not.toContain("/api/model")
    catalog.status = "ready"
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect({ stdout, stderr, code }).toMatchObject({ stdout: expect.stringContaining("gateway/model"), code: 0 })
    expect(reads.at(-1)).toBe("/api/model")
  } finally {
    child.kill()
    await child.exited
    await server.stop(true)
  }
})

test("run catalog failure uses the parent location without forking or admitting a prompt", async () => {
  await using directory = await tmpdir()
  const parent = {
    id: "ses_parent",
    projectID: "project",
    location: { directory: path.join(directory.path, "parent") },
    model: { providerID: "gateway", id: "model" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 1 },
  }
  const location = {
    ...parent.location,
    project: { id: "project", directory: directory.path, canonical: directory.path },
  }
  const writes: string[] = []
  const catalogLocations: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (request.method !== "GET") {
        writes.push(url.pathname)
        return new Response(null, { status: 503 })
      }
      if (url.pathname === "/api/info")
        return Response.json({ version: "test", pid: 0, urls: [], paths: { tmp: directory.path } })
      if (url.pathname === "/api/session/ses_parent") return Response.json({ data: parent })
      if (url.pathname === "/api/location") return Response.json(location)
      if (url.pathname === "/api/plugin") return Response.json({ location, data: [{ id: "fixture" }] })
      if (url.pathname === "/api/experimental/flag") return Response.json({ location, data: {} })
      if (url.pathname === "/api/integration") {
        catalogLocations.push(url.searchParams.get("location[directory]") ?? "")
        return Response.json({
          location,
          data: [
            {
              id: "managed",
              name: "Managed",
              methods: [],
              connections: [],
              experimental: {
                modelCatalog: {
                  providerIDs: ["gateway"],
                  generation: "fixture",
                  status: "failed",
                  error: { code: "offline", message: "Gateway unavailable" },
                },
              },
            },
          ],
        })
      }
      throw new Error(`Unexpected request: ${request.url}`)
    },
  })
  const child = Bun.spawn(
    [
      ...command,
      "run",
      "--server",
      server.url.toString(),
      "--session",
      parent.id,
      "--fork",
      "--format",
      "json",
      "hello",
    ],
    {
      cwd: directory.path,
      env: isolatedEnv(directory.path),
      signal: AbortSignal.timeout(25_000),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect({ stdout, stderr, code }).toMatchObject({ stdout: expect.stringContaining("Gateway unavailable"), code: 1 })
    expect(catalogLocations).toEqual([parent.location.directory])
    expect(writes).toEqual([])
  } finally {
    child.kill()
    await child.exited
    await server.stop(true)
  }
})
