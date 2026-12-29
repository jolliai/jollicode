import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { LocalInteraction } from "../src/local-interaction.js"

const target = "/api/session/ses_test/prompt"

test("a channel whose socket is gone is unreachable, and the request goes over the ordinary API instead", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "local-interaction-"))
  const received: Array<{ authorization: string | null; proof: string | null; body: string }> = []
  using server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      received.push({
        authorization: request.headers.get("authorization"),
        proof: request.headers.get(LocalInteraction.header),
        body: await request.text(),
      })
      return Response.json({ ok: true }, { status: 202 })
    },
  })
  const input = {
    endpoint: { interactionSocket: path.join(directory, "removed.sock") },
    target,
    body: '{"text":"hello"}',
    authorization: "Basic dGVzdA==",
  }

  expect(await LocalInteraction.send(input).catch((error: unknown) => error)).toBeInstanceOf(
    LocalInteraction.UnreachableError,
  )
  expect(await LocalInteraction.sendOrFallback({ ...input, origin: server.url.origin })).toEqual({
    status: 202,
    body: '{"ok":true}',
  })
  const trust = await LocalInteraction.sendOrFallback({
    ...input,
    origin: server.url.origin,
    target: "/api/experimental/project-trust?location=project",
  })
  expect(trust.status).toBe(503)
  expect(trust.body).toContain("jollicode service restart")
  // The ordinary API gets no proof, so a course Session still refuses it.
  expect(received).toEqual([{ authorization: "Basic dGVzdA==", proof: null, body: '{"text":"hello"}' }])
  await rm(directory, { recursive: true, force: true })
})

test("a request that reached the channel is never sent again over the ordinary API", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "local-interaction-"))
  const socket = path.join(directory, "interactive.sock")
  // Accepts the connection, then drops it: the service may already have admitted the prompt.
  const channel = createServer((connection) => connection.destroy())
  await new Promise<void>((resolve) => channel.listen(socket, resolve))
  let fallbacks = 0
  using server = Bun.serve({
    port: 0,
    fetch: () => {
      fallbacks++
      return new Response(null, { status: 204 })
    },
  })

  const error = await LocalInteraction.sendOrFallback({
    endpoint: { interactionSocket: socket },
    origin: server.url.origin,
    target,
    body: "{}",
    authorization: "Basic dGVzdA==",
  }).catch((error: unknown) => error)
  expect(error).toBeInstanceOf(Error)
  expect(error).not.toBeInstanceOf(LocalInteraction.UnreachableError)
  expect(fallbacks).toBe(0)
  await new Promise<void>((resolve) => channel.close(() => resolve()))
  await rm(directory, { recursive: true, force: true })
})
