import { parentPort, workerData } from "node:worker_threads"

export type Health = { readonly authorization: string; readonly version: string }

const health: Health = workerData
if (!parentPort) throw new Error("Service replacement worker requires a parent")

// Core startup can block its own event loop. A legacy client gives up after repeated health
// timeouts, so the waiting endpoint must keep responding on an independent event loop.
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  routes: {
    "/api/info": (request) =>
      request.headers.get("authorization") === health.authorization
        ? Response.json({ pid: process.pid, version: health.version }, { status: 503 })
        : new Response(null, { status: 401 }),
  },
  fetch: () => new Response(null, { status: 404 }),
})
parentPort.postMessage(server.url.origin)
