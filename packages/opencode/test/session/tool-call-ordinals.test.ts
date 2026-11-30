import { expect, test } from "bun:test"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { wrapLanguageModel } from "ai"
import { MockLanguageModelV3 } from "ai/test"
import { ToolCallOrdinals } from "@/session/llm/tool-call-ordinals"

const call = { type: "tool-call", toolCallId: "private-id", toolName: "private-name", input: "private-input" } as const
const finish: LanguageModelV3StreamPart = {
  type: "finish",
  finishReason: { unified: "tool-calls", raw: "tool_calls" },
  usage: {
    inputTokens: { total: 1, cacheRead: 0, cacheWrite: 0, noCache: 1 },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  },
}
const terminal = {
  type: "raw",
  rawValue: {
    type: "response.completed",
    response: { output: [{ type: "function_call", call_id: call.toolCallId, name: call.toolName }] },
  },
} as const

async function read(parts: Array<LanguageModelV3StreamPart | Error>, stop?: "abort" | "cancel") {
  const diagnostics: unknown[] = []
  const delivered: LanguageModelV3StreamPart[] = []
  const abort = new AbortController()
  const source = new ReadableStream<LanguageModelV3StreamPart>({
    pull(controller) {
      const part = parts.shift()
      if (!part) {
        if (!stop) controller.close()
        return
      }
      if (part instanceof Error) return controller.error(part)
      controller.enqueue(part)
    },
  })
  const model = wrapLanguageModel({
    model: new MockLanguageModelV3({ doStream: { stream: source } }),
    middleware: new ToolCallOrdinals("responses", (entry) => diagnostics.push(entry)).middleware,
  })
  const { stream } = await model.doStream({ prompt: [], abortSignal: abort.signal })
  const reader = stream.getReader()
  const drain = async () => {
    while (true) {
      const next = await reader.read()
      if (next.done) return
      delivered.push(next.value)
      if (stop === "abort") abort.abort(new Error("private-reason"))
      if (stop === "cancel") await reader.cancel(new Error("private-reason"))
    }
  }
  const failure = await drain().then(
    () => undefined,
    (error: unknown) => error,
  )
  return { diagnostics, delivered, failure }
}

test("reports only the number of calls omitted by the terminal gateway projection", async () => {
  const result = await read([call, { ...call, toolCallId: "omitted-id" }, terminal, finish])
  expect(result.delivered).toEqual([call, finish])
  expect(result.diagnostics).toEqual([{ protocol: "responses", count: 1 }])
})

test("a confirmed call produces no discard diagnostic", async () => {
  const result = await read([call, terminal, finish])
  expect(result.delivered).toEqual([call, finish])
  expect(result.diagnostics).toEqual([])
})

test.each([
  ["EOF", [call]],
  ["SDK finish without a gateway terminal", [call, finish]],
  ["provider error followed by terminal", [call, { type: "error", error: "private-error" }, terminal, finish]],
] satisfies Array<[string, Array<LanguageModelV3StreamPart | Error>]>)(
  "reports pending calls once on %s",
  async (_label, parts) => {
    const result = await read(parts)
    expect(result.delivered.some((part) => part.type === "tool-call")).toBe(false)
    expect(result.diagnostics).toEqual([{ protocol: "responses", count: 1 }])
  },
)

test("preserves the upstream failure when buffered calls are discarded", async () => {
  const error = new Error("private-error")
  const result = await read([call, { type: "text-start", id: "barrier" }, error])
  expect(result.failure).toBe(error)
  expect(result.delivered).toEqual([{ type: "text-start", id: "barrier" }])
  expect(result.diagnostics).toEqual([{ protocol: "responses", count: 1 }])
})

test.each(["abort", "cancel"] as const)("reports calls still pending on %s", async (stop) => {
  const result = await read([call, { type: "text-start", id: "barrier" }], stop)
  expect(result.delivered).toEqual([{ type: "text-start", id: "barrier" }])
  expect(result.diagnostics).toEqual([{ protocol: "responses", count: 1 }])
})
