import assert from "node:assert/strict"

const marker = process.env.WSL_FIXTURE_PORT

if (!marker) throw new Error("WSL fixture requires a port file")

await (process.argv[2] === "serve" ? serve(marker) : verifySidecar(marker))

async function serve(marker: string) {
  const port = Number(process.argv[process.argv.indexOf("--port") + 1])
  const password = process.env.OPENCODE_PASSWORD
  assert.ok(password && !password.startsWith("inherited-"))
  assert.equal(process.env.OPENCODE_SERVER_PASSWORD, password)
  assert.equal(process.env.JOLLICODE_PASSWORD, undefined)
  assert.equal(process.env.JOLLICODE_SERVER_PASSWORD, undefined)

  const auth = "Basic " + btoa("opencode:" + password)
  await Bun.write(marker, String(port))
  Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch(request) {
      if (new URL(request.url).pathname !== "/api/info") return new Response(null, { status: 404 })

      if (request.headers.get("authorization") === auth) return Response.json({ status: "ready" })

      return new Response(null, { status: Number(process.env.WSL_FIXTURE_STATUS ?? "401") })
    },
  })
}

async function verifySidecar(marker: string) {
  const [{ createWslRuntime }, { spawnWslSidecar }] = await Promise.all([import("./runtime"), import("./sidecar")])
  const t: Parameters<typeof createWslRuntime>[0] = (key) => key
  const runtime = createWslRuntime(t)
  const start = () => spawnWslSidecar("fixture", { runtime, t, packaged: true, signal: AbortSignal.timeout(8_000) })
  const error = process.env.WSL_FIXTURE_ERROR

  if (error) {
    await assert.rejects(
      start().then(async (unexpected) => {
        await unexpected.stop()
      }),
      { message: error },
    )
    const port = await Bun.file(marker).text()

    await assert.rejects(fetch("http://127.0.0.1:" + port + "/api/info", { signal: AbortSignal.timeout(1_000) }))

    return
  }

  const ready = await start()

  try {
    const endpoint = new URL("/api/info", ready.url)
    assert.equal((await fetch(endpoint, { signal: AbortSignal.timeout(1_000) })).status, 401)
    assert.equal(
      (
        await fetch(endpoint, {
          headers: { authorization: "Basic " + btoa("opencode:" + ready.password) },
          signal: AbortSignal.timeout(1_000),
        })
      ).status,
      200,
    )
  } finally {
    await ready.stop()
  }
}
