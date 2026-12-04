import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { crc32, deflateSync } from "node:zlib"
import { ai, LLMClient, Media, Message } from "@opencode/ai/effect"
import { AnthropicMessages, Gemini, OpenAIChat, OpenAIResponses } from "@opencode/ai/protocols"
import { Auth, RequestExecutor } from "@opencode/ai/route"
import { Effect, Layer, Schema } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { isSupportedProtocol, type SupportedProtocol } from "@opencode/jolli/gateway-config"
import { courseWireJson, courseWireUserText } from "../src/plugin/jolli/course-wire-json.js"

const model = {
  anthropic: AnthropicMessages.route.with({ auth: Auth.none }).model({ id: "wire-fixture" }),
  openai: OpenAIResponses.route.with({ auth: Auth.none }).model({ id: "wire-fixture" }),
  "openai-compatible": OpenAIChat.route.with({ auth: Auth.none }).model({ id: "wire-fixture" }),
  google: Gemini.route.with({ auth: Auth.none }).model({ id: "wire-fixture" }),
} satisfies Record<SupportedProtocol, unknown>
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))
const decodeDigest = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ sha256: Schema.String })))
const text = '学生输入 café 🧪 "看截图"'
const modes = ["full-json", "media-projection"] as const

const measure = (protocol: SupportedProtocol, mode: (typeof modes)[number], png: string) =>
  Effect.gen(function* () {
    const image = Buffer.from(yield* Effect.promise(() => Bun.file(png).arrayBuffer())).toString("base64")
    const client = yield* LLMClient.Service
    const result = yield* client
      .generate(
        ai.request({
          model: model[protocol],
          messages: [Message.user([Message.text(text), Message.media(Media.base64(image, "image/png"))])],
        }),
        {
          http: (request, send) =>
            Effect.gen(function* () {
              assert.equal(request.body._tag, "Uint8Array")
              const original = mode === "full-json" ? yield* HttpClientRequest.toWeb(request) : undefined
              const wire =
                mode === "full-json"
                  ? decode(request.body.text ?? new TextDecoder().decode(request.body.body))
                  : courseWireJson(protocol, request.body.body)
              assert(wire)
              assert.deepEqual(courseWireUserText(protocol, wire), [text])
              if (original) assert(original.body && !original.bodyUsed)
              const { maxRSS: peakKiB } = process.resourceUsage()
              const sha256 = createHash("sha256").update(request.body.body).digest("hex")
              console.log(JSON.stringify({ protocol, mode, wireBytes: request.body.body.byteLength, sha256, peakKiB }))
              if (mode === "media-projection") assert(JSON.stringify(wire).length < 16 * 1024)
              return yield* send(request)
            }),
        },
      )
      .pipe(Effect.result)
    assert.equal(result._tag, "Failure")
    assert.match(result.failure.message, /418/)
  }).pipe(
    Effect.provide(
      LLMClient.layer.pipe(
        Layer.provide(RequestExecutor.layer),
        Layer.provide(
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 418 }))),
            ),
          ),
        ),
      ),
    ),
  )

// Build a valid RGB PNG outside the measured processes. Stored DEFLATE blocks keep the fixture near the inline cap.
function pngFixture() {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(2048, 0)
  header.writeUInt32BE(2880, 4)
  header[8] = 8
  header[9] = 2
  const chunk = (type: string, data: Uint8Array) => {
    const frame = Buffer.allocUnsafe(data.byteLength + 12)
    frame.writeUInt32BE(data.byteLength, 0)
    frame.write(type, 4, "ascii")
    frame.set(data, 8)
    frame.writeUInt32BE(crc32(frame.subarray(4, -4)), frame.byteLength - 4)
    return frame
  }
  const raster = Buffer.alloc((1 + 2048 * 3) * 2880)
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raster, { level: 0 })),
    chunk("IEND", new Uint8Array()),
  ])
}

const [protocol, mode, imagePath] = process.argv.slice(2)
if (protocol && mode && imagePath) {
  assert(isSupportedProtocol(protocol))
  assert(mode === "full-json" || mode === "media-projection")
  await Effect.runPromise(measure(protocol, mode, imagePath))
} else {
  const dir = await mkdtemp(path.join(os.tmpdir(), "jolli-wire-memory-"))
  try {
    const image = path.join(dir, "screen.png")
    await Bun.write(image, pngFixture())
    for (const protocol of Object.keys(model)) {
      const digests = new Set<string>()
      for (let sample = 0; sample < 3; sample++) {
        for (const mode of modes) {
          const child = Bun.spawnSync([process.execPath, import.meta.path, protocol, mode, image], {
            stdout: "pipe",
            stderr: "pipe",
          })
          assert.equal(child.exitCode, 0, child.stderr.toString())
          digests.add(decodeDigest(child.stdout.toString().trim()).sha256)
          process.stdout.write(child.stdout)
        }
      }
      assert.equal(digests.size, 1, `${protocol}: wire bytes changed between runs`)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
