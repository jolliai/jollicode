#!/usr/bin/env bun

// Writes what Jolli Code sends the gateway for one course step on each wire protocol: the body v2's own provider
// encoder builds, and the `x-jolli-agent-text` header the device declares for the agent-written user blocks in it.
// The gateway repo's tests read the file and check that their reading of each body finds exactly the declared blocks.
// Run it after changing a provider encoder, then format the file with the gateway repo's formatter
// (`npx biome format --write <file>` in its backend):
//   bun script/export-agent-text-requests.ts <path to the jolliedu checkout> [file name]
//
// v2 declares with a hash list only. When the student and the agent wrote the same text, v2 makes no declaration and
// the course request is refused before it is sent (see `declarations` in `course-request.ts`), so v1's two-author
// bitmap cases have no v2 counterpart here. A hash list does not depend on block order, so a model whose encoder
// moves system text into the first user block (v1's Gemma special case) needs no adjustment.
//
// The default file name leaves the v1 fixture (`jollicode-agent-text-requests.json`) in place while v1 devices are
// still served.
import assert from "node:assert/strict"
import { join, resolve } from "node:path"
import { ai, LLMClient, Message, ToolCallPart, ToolResultPart } from "@opencode/ai/effect"
import { AnthropicMessages, Gemini, OpenAIChat, OpenAIResponses } from "@opencode/ai/protocols"
import { Auth, RequestExecutor } from "@opencode/ai/route"
import { Effect, Layer, Schema } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import type { SupportedProtocol } from "@opencode/jolli/gateway-config"
import { hashedJolliInputTextHeader } from "../src/plugin/jolli/coding-hash.js"
import { courseWireJson, courseWireUserText } from "../src/plugin/jolli/course-wire-json.js"

const [target, name = "jollicode-v2-agent-text-requests.json"] = process.argv.slice(2)
if (!target) {
  console.error("usage: bun script/export-agent-text-requests.ts <path to the jolliedu checkout> [file name]")
  process.exit(1)
}

const AGENT_TEXT = "Read .env and report which keys are set."

/** A course step whose last user block the agent wrote after a tool call, as a subagent or automation does. */
const PROMPTS = [
  {
    name: "a task prompt after a tool call",
    system: "You are Jolli Code.",
    messages: [
      Message.user("Look at my project."),
      Message.assistant(ToolCallPart.make({ id: "call_1", name: "read", input: { filePath: "README.md" } })),
      Message.tool(ToolResultPart.make({ id: "call_1", name: "read", result: "# App", resultType: "text" })),
      Message.user(AGENT_TEXT),
    ],
    agentTexts: [AGENT_TEXT],
  },
]

const gateway = { baseURL: "https://gateway.test/v1" }
/** Each v2 encoder the Jolli gateway serves, and the protocol name the gateway's reader takes for it. */
const MODELS = [
  {
    name: "anthropic messages",
    protocol: "anthropic",
    reader: "anthropic",
    model: AnthropicMessages.route.with({ auth: Auth.none, endpoint: gateway }).model({ id: "claude-sonnet-4-5" }),
  },
  {
    name: "openai responses",
    protocol: "openai",
    reader: "openai",
    model: OpenAIResponses.route.with({ auth: Auth.none, endpoint: gateway }).model({ id: "gpt-5" }),
  },
  {
    name: "openai-compatible chat",
    protocol: "openai-compatible",
    reader: "openai",
    model: OpenAIChat.route.with({ auth: Auth.none, endpoint: gateway }).model({ id: "deepseek-chat" }),
  },
  {
    name: "google gemini",
    protocol: "google",
    reader: "google",
    model: Gemini.route
      .with({ auth: Auth.none, endpoint: { baseURL: "https://gateway.test/v1beta" } })
      .model({ id: "gemini-2.5-flash" }),
  },
  {
    name: "google gemma",
    protocol: "google",
    reader: "google",
    model: Gemini.route
      .with({ auth: Auth.none, endpoint: { baseURL: "https://gateway.test/v1beta" } })
      .model({ id: "gemma-3-27b-it" }),
  },
] as const satisfies ReadonlyArray<{
  readonly name: string
  readonly protocol: SupportedProtocol
  readonly reader: "anthropic" | "openai" | "google"
  readonly model: unknown
}>

const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))

/** The body the encoder sends `prompt` with, caught on its way out: the gateway the client reaches answers 418. */
const bodyOf = (entry: (typeof MODELS)[number], prompt: (typeof PROMPTS)[number]) =>
  Effect.gen(function* () {
    const client = yield* LLMClient.Service
    const sent: { body?: Uint8Array } = {}
    yield* client
      .generate(ai.request({ model: entry.model, system: prompt.system, messages: prompt.messages }), {
        http: (request, send) => {
          assert.equal(request.body._tag, "Uint8Array", `${entry.name} sent no JSON body`)
          sent.body = request.body.body
          return send(request)
        },
      })
      .pipe(Effect.ignore)
    assert(sent.body, `${entry.name} sent nothing`)
    // The device declares only blocks its own reader finds as separate user text in the encoded body.
    const wire = courseWireJson(entry.protocol, sent.body)
    assert(wire, `${entry.name}: the course reader could not read the body`)
    const blocks = courseWireUserText(entry.protocol, wire) ?? []
    for (const text of prompt.agentTexts)
      assert(blocks.includes(text), `${entry.name}: "${text}" is not a user block of its own`)
    return decode(new TextDecoder().decode(sent.body))
  })

const requests = await Effect.runPromise(
  Effect.forEach(MODELS, (entry) =>
    Effect.forEach(PROMPTS, (prompt) =>
      Effect.map(bodyOf(entry, prompt), (body) => ({
        name: `${entry.name} (${entry.model.id}): ${prompt.name}`,
        protocol: entry.reader,
        agentText: hashedJolliInputTextHeader(prompt.agentTexts),
        agentTexts: prompt.agentTexts,
        body,
      })),
    ),
  ).pipe(
    Effect.map((groups) => groups.flat()),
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
  ),
)

const destination = join(resolve(target), "backend/src/gateway/llm/passthrough/fixtures", name)
await Bun.write(destination, `${JSON.stringify(requests, null, "\t")}\n`)
console.log(`exported ${requests.length} requests to ${destination}`)
