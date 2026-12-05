import path from "node:path"
import { expect } from "bun:test"
import { Bus } from "@opencode/core/bus"
import { JolliAuth } from "@opencode/core/plugin/jolli/auth"
import { Effect, Layer } from "effect"
import { id, layer, make } from "../../core/test/fixture/jolli-group-feed"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { testEffect } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const it = testEffect(layer)
const authorization = `Basic ${btoa("jolli:secret")}`
const fixture = Effect.gen(function* () {
  const account = yield* make()
  const bus = yield* Bus.Service
  const root = (yield* tmpdirScoped("jolli-raw-api-")).path
  const state = { uploaded: 0, generated: 0, firstReceivedAfter: 0, hash: "", transcripts: [] as string[], renewed: 0 }
  const gateway = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(request) {
          const url = new URL(request.url)
          if (url.pathname === "/api/attachments/upload-ticket")
            return Response.json({
              kind: "upload",
              ticket: {
                url: `${url.origin}/signed-upload`,
                objectKey: "fixture-key",
                requiredHeaders: {},
                attachmentId: 10,
              },
            })
          if (url.pathname === "/signed-upload") {
            const hash = new Bun.CryptoHasher("sha256")
            for await (const bytes of request.body ?? []) {
              if (!state.uploaded) state.firstReceivedAfter = state.generated
              state.uploaded += bytes.length
              hash.update(bytes)
            }
            state.hash = hash.digest("hex")
            return new Response(null, { status: 204 })
          }
          if (url.pathname === "/api/attachments/10/register")
            return Response.json({ id: 10, index: { status: "ready" } })
          if (url.pathname.endsWith("/attachment-urls"))
            return Response.json({ urls: { "10": `${url.origin}/signed-download` } })
          if (url.pathname === "/signed-download") return new Response("downloaded attachment")
          if (url.pathname === "/api/voice/transcriptions" && request.method === "POST") {
            state.transcripts.push(await request.text())
            return state.transcripts.length === 1
              ? new Response(null, { status: 401 })
              : Response.json({ requestId: "recording" }, { status: 202, headers: { "retry-after": "2" } })
          }
          if (url.pathname === "/api/voice/transcriptions/recording")
            return Response.json({ text: "hello" }, { headers: { "retry-after": "1" } })
          if (url.pathname === "/api/voice/read-aloud")
            return new Response("audio bytes", {
              headers: { "content-type": "audio/wav", "x-voice-narration-version": "2", "x-voice-segment-count": "3" },
            })
          if (url.pathname === "/api/voice/session") return new Response(null, { status: 204 })
          return Response.json({ error: "Unexpected raw fixture route" }, { status: 404 })
        },
      }),
    ),
    (server) => Effect.promise(() => server.stop(true)),
  )
  const auth: JolliAuth.Interface = {
    ...account.auth,
    request: () =>
      account.auth
        .request()
        .pipe(
          Effect.map(
            (snapshot) => snapshot && { ...snapshot, request: { ...snapshot.request, origin: gateway.url.origin } },
          ),
        ),
    refused: () =>
      account.refresh().pipe(
        Effect.andThen(
          Effect.sync(() => {
            state.renewed++
            return "fixture-refreshed-token"
          }),
        ),
      ),
  }
  const handler = yield* ServerFetch.make(
    {
      password: "secret",
      app: { version: "test", channel: "dev" },
      database: { path: path.join(root, "api.db") },
      config: {
        directory: root,
        project: false,
        claude: false,
        content: JSON.stringify({ experimental: { jolli_login: true, jolli_group_chat: true } }),
      },
      models: { fetch: false },
      fs: { filewatcher: false },
    },
    {
      overrides: [
        JolliAuth.node.replace(Layer.succeed(JolliAuth.Service, auth)),
        Bus.node.replace(Layer.succeed(Bus.Service, bus)),
      ],
    },
  )
  return { state, handler }
})

it.live("streams attachment bytes, enforces declared size and keeps download headers", () =>
  Effect.gen(function* () {
    const api = yield* fixture
    yield* Effect.promise(async () => {
      const chunk = new Uint8Array(64 * 1024).fill(42)
      const size = 50 * 1024 * 1024
      const hash = new Bun.CryptoHasher("sha256")
      const state = { remaining: size }
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!state.remaining) return controller.close()
          state.remaining -= chunk.length
          api.state.generated += chunk.length
          hash.update(chunk)
          controller.enqueue(chunk)
        },
      })
      const response = await api.handler(
        new Request(
          `http://opencode.local/api/experimental/jolli/group-chat/${id}/attachment`,
          Object.assign(
            {
              method: "POST",
              headers: {
                authorization,
                "content-type": "application/octet-stream",
                "x-filename": "fixture.bin",
                "x-file-size": String(size),
              },
              body,
            },
            { duplex: "half" },
          ),
        ),
      )
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ id: 10 })
      expect(api.state.uploaded).toBe(size)
      expect(api.state.firstReceivedAfter).toBeLessThan(size)
      expect(api.state.hash).toBe(hash.digest("hex"))
      const mismatch = await api.handler(
        new Request(`http://opencode.local/api/experimental/jolli/group-chat/${id}/attachment`, {
          method: "POST",
          headers: {
            authorization,
            "content-type": "application/octet-stream",
            "x-filename": "fixture.bin",
            "x-file-size": "100",
          },
          body: "small",
        }),
      )
      expect(mismatch.status).toBe(400)
      expect(await mismatch.json()).toMatchObject({ _tag: "InvalidRequestError", kind: "size_mismatch" })
      const download = await api.handler(
        new Request(
          `http://opencode.local/api/experimental/jolli/group-chat/${id}/attachment/10/content?filename=hello.txt`,
          { headers: { authorization } },
        ),
      )
      expect(download.status).toBe(200)
      expect(download.headers.get("content-disposition")).toContain("hello.txt")
      expect(download.headers.get("cache-control")).toBe("no-store")
      expect(download.headers.get("x-content-type-options")).toBe("nosniff")
      expect(await download.text()).toBe("downloaded attachment")
      // Jolli's own failure reaches the client as the route's declared upstream error, not a bare JSON body.
      const missing = await api.handler(
        new Request(
          `http://opencode.local/api/experimental/jolli/group-chat/${id}/attachment/11/content?filename=gone.txt`,
          { headers: { authorization } },
        ),
      )
      expect(missing.status).toBe(502)
      expect(await missing.json()).toMatchObject({ _tag: "JolliGroupChatUpstreamError" })
    })
  }),
)

it.live("replays voice once after 401 and preserves polling, audio and release responses", () =>
  Effect.gen(function* () {
    const api = yield* fixture
    yield* Effect.promise(async () => {
      const root = `http://opencode.local/api/experimental/jolli/group-chat/${id}/voice`
      const transcription = await api.handler(
        new Request(`${root}/transcription`, {
          method: "POST",
          headers: { authorization, "content-type": "audio/wav", "x-request-id": "recording" },
          body: "recorded audio",
        }),
      )
      expect(transcription.status).toBe(202)
      expect(await transcription.json()).toEqual({ requestId: "recording" })
      expect(transcription.headers.get("retry-after")).toBe("2")
      expect(api.state.transcripts).toEqual(["recorded audio", "recorded audio"])
      expect(api.state.renewed).toBe(1)
      const poll = await api.handler(new Request(`${root}/transcription/recording`, { headers: { authorization } }))
      expect(await poll.json()).toEqual({ text: "hello" })
      const audio = await api.handler(
        new Request(`${root}/read-aloud`, {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify({ messageId: 1, segment: 0 }),
        }),
      )
      expect(audio.headers.get("x-voice-narration-version")).toBe("2")
      expect(audio.headers.get("x-voice-segment-count")).toBe("3")
      expect(audio.headers.get("access-control-expose-headers")).toContain("Retry-After")
      expect(await audio.text()).toBe("audio bytes")
      const released = await api.handler(
        new Request(`${root}/session`, {
          method: "DELETE",
          headers: { authorization, "x-voice-session": "recording" },
        }),
      )
      expect(released.status).toBe(204)
    })
  }),
)
