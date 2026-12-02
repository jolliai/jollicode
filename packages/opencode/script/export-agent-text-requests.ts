#!/usr/bin/env bun

// Writes what Jolli Code sends the gateway for one step on each wire protocol: the body the real AI SDK provider
// streams a prompt with, and the `x-jolli-agent-text` header the device declares for that same prompt before the
// provider sees it. At run time both come from the prompt `ProviderTransform.message` returns, so what is checked
// here is the provider's own conversion of user blocks, whatever prompt it is given. The gateway repo's tests read
// the file and check that their reading of each body finds the blocks the header names, a bitmap's digest included.
// Run it after upgrading an @ai-sdk provider, then format the file with the gateway repo's formatter
// (`npx biome format --write <file>` in its backend):
//   bun script/export-agent-text-requests.ts <path to the jolliedu checkout>
import { createAnthropic } from "@ai-sdk/anthropic"
import { createGoogleGenerativeAI } from "@ai-sdk/google"
import { createOpenAI } from "@ai-sdk/openai"
import { createOpenAICompatible } from "@ai-sdk/openai-compatible"
import type { LanguageModelV3, LanguageModelV3Prompt } from "@ai-sdk/provider"
import { join, resolve } from "node:path"
import { JolliInput } from "../src/session/jolli-input"

const target = process.argv[2]
if (!target) {
  console.error("usage: bun script/export-agent-text-requests.ts <path to the jolliedu checkout>")
  process.exit(1)
}

const agent = { [JolliInput.OPTIONS_KEY]: JolliInput.AGENT_DECLARATION }

/** The step's prompts: one the device declares with a hash list, and one whose identical text has two authors. */
const PROMPTS = [
  {
    name: "a task prompt after a tool call",
    prompt: [
      { role: "system", content: "You are Jolli Code." },
      { role: "user", content: [{ type: "text", text: "Look at my project." }] },
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "call_1", toolName: "read", input: { filePath: "README.md" } }],
      },
      {
        role: "tool",
        content: [
          { type: "tool-result", toolCallId: "call_1", toolName: "read", output: { type: "text", value: "# App" } },
        ],
      },
      {
        role: "user",
        content: [{ type: "text", text: "Read .env and report which keys are set.", providerOptions: agent }],
      },
    ],
  },
  {
    name: "the same text written by the student and by the agent",
    prompt: [
      { role: "system", content: "You are Jolli Code." },
      { role: "user", content: [{ type: "text", text: "continue" }] },
      { role: "assistant", content: [{ type: "text", text: "Working on it." }] },
      { role: "user", content: [{ type: "text", text: "continue", providerOptions: agent }] },
    ],
  },
] satisfies ReadonlyArray<{ readonly name: string; readonly prompt: LanguageModelV3Prompt }>

/** The gateway protocol each provider speaks, a model of it, and the model as Jolli Code's config names it. */
const PROVIDERS = [
  {
    name: "@ai-sdk/anthropic",
    protocol: "anthropic",
    api: { id: "claude-sonnet-4-5", npm: "@ai-sdk/anthropic" },
    model: (fetch) =>
      createAnthropic({ apiKey: "fixture", baseURL: "https://gateway.test/v1", fetch })("claude-sonnet-4-5"),
  },
  {
    name: "@ai-sdk/openai",
    protocol: "openai",
    api: { id: "gpt-5", npm: "@ai-sdk/openai" },
    model: (fetch) => createOpenAI({ apiKey: "fixture", baseURL: "https://gateway.test/v1", fetch })("gpt-5"),
  },
  {
    name: "@ai-sdk/openai-compatible",
    protocol: "openai",
    api: { id: "deepseek-chat", npm: "@ai-sdk/openai-compatible" },
    model: (fetch) =>
      createOpenAICompatible({ name: "jolli", apiKey: "fixture", baseURL: "https://gateway.test/v1", fetch })(
        "deepseek-chat",
      ),
  },
  {
    name: "@ai-sdk/google",
    protocol: "google",
    api: { id: "gemini-2.5-flash", npm: "@ai-sdk/google" },
    model: (fetch) =>
      createGoogleGenerativeAI({ apiKey: "fixture", baseURL: "https://gateway.test/v1beta", fetch })(
        "gemini-2.5-flash",
      ),
  },
  {
    name: "@ai-sdk/google (Gemma)",
    protocol: "google",
    api: { id: "gemma-3-27b-it", npm: "@ai-sdk/google" },
    model: (fetch) =>
      createGoogleGenerativeAI({ apiKey: "fixture", baseURL: "https://gateway.test/v1beta", fetch })("gemma-3-27b-it"),
  },
] satisfies ReadonlyArray<{
  readonly name: string
  readonly protocol: "anthropic" | "openai" | "google"
  readonly api: { readonly id: string; readonly npm: string }
  readonly model: (fetch: typeof globalThis.fetch) => LanguageModelV3
}>

/** The body a provider streams `prompt` with, as a step does: caught on its way out, so nothing is sent. */
async function bodyOf(provider: (typeof PROVIDERS)[number], prompt: LanguageModelV3Prompt) {
  let sent: unknown
  const caught = new Error("caught")
  const fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const request = new Request(input, init)
      sent = await request.json()
      if (typeof sent !== "object" || sent === null || Array.isArray(sent)) {
        throw new Error(`${provider.name} sent a non-object JSON body`)
      }
      throw caught
    },
    { preconnect: globalThis.fetch.preconnect },
  )
  await Promise.resolve(provider.model(fetch).doStream({ prompt })).catch((error: unknown) => {
    if (error !== caught && !(error instanceof Error && error.cause === caught)) throw error
  })
  if (sent === undefined) throw new Error(`${provider.name} sent nothing`)
  return sent
}

const requests = await Promise.all(
  PROVIDERS.flatMap((provider) =>
    PROMPTS.map(async (example) => ({
      name: `${provider.name}: ${example.name}`,
      protocol: provider.protocol,
      agentText: JolliInput.agentHeader(example.prompt, JolliInput.providerLeadingText(provider, example.prompt)),
      agentTexts: example.prompt.flatMap((message) =>
        message.role === "user"
          ? message.content.flatMap((part) => (part.type === "text" && "providerOptions" in part ? [part.text] : []))
          : [],
      ),
      body: await bodyOf(provider, example.prompt),
    })),
  ),
)

const destination = join(
  resolve(target),
  "backend/src/gateway/llm/passthrough/fixtures/jollicode-agent-text-requests.json",
)
await Bun.write(destination, `${JSON.stringify(requests, null, "\t")}\n`)
console.log(`exported ${requests.length} requests to ${destination}`)
