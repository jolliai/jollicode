import type { LanguageModelV3ToolCall, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { GatewayToolOrder, type OrderedProtocol } from "./gateway-tool-order"
import type { LanguageModelMiddleware, Tool, ToolExecutionOptions } from "ai"

export type IndexedToolOptions = ToolExecutionOptions & { codingToolIndex?: number }

type DiscardedCalls = { protocol: OrderedProtocol; count: number }

/** A call's position among calls with the same wire name in one provider response. */
export class ToolCallOrdinals {
  private readonly counts = new Map<string, number>()
  private readonly calls = new Map<string, { name: string; index: number }>()

  constructor(
    readonly protocol?: OrderedProtocol,
    private readonly onDiscard?: (entry: DiscardedCalls) => void,
  ) {}

  observe(id: string, name: string) {
    if (this.calls.has(id)) return
    const index = this.counts.get(name) ?? 0
    this.counts.set(name, index + 1)
    this.calls.set(id, { name, index })
  }

  readonly middleware: LanguageModelMiddleware = {
    specificationVersion: "v3",
    wrapStream: async ({ doStream, params }) => {
      const result = await doStream()
      this.counts.clear()
      this.calls.clear()
      const protocol = this.protocol
      if (protocol) {
        const order = new GatewayToolOrder(protocol)
        const pending: LanguageModelV3ToolCall[] = []
        const settle = (delivered = 0) => {
          const count = pending.length - delivered
          pending.length = 0
          if (count > 0) this.onDiscard?.({ protocol, count })
        }
        let failed = false
        const stream = new TransformStream<LanguageModelV3StreamPart, LanguageModelV3StreamPart>({
          transform: (part, controller) => {
            if (part.type === "raw") {
              order.observe(part.rawValue)
              return
            }
            // The gateway can reorder or omit a completed call in its final projection. Text and tool
            // input still stream live. Cancellation and errors never dispatch buffered local calls.
            if (part.type === "tool-call" && !part.providerExecuted) {
              pending.push(part)
              return
            }
            if (part.type === "error") failed = true
            if (part.type === "finish") {
              let delivered = 0
              if (!failed && !params.abortSignal?.aborted && part.finishReason.unified !== "error") {
                for (const call of order.calls()) this.observe(call.id, call.name)
                for (const call of pending) {
                  if (this.calls.get(call.toolCallId)?.name !== call.toolName) continue
                  controller.enqueue(call)
                  delivered++
                }
              }
              settle(delivered)
            }
            controller.enqueue(part)
          },
          flush: () => settle(),
        })
        // flush only sees a clean EOF. Rejection also covers source errors and downstream cancellation.
        void result.stream.pipeTo(stream.writable, { signal: params.abortSignal }).catch(() => settle())
        return { ...result, stream: stream.readable }
      }
      return {
        ...result,
        stream: result.stream.pipeThrough(
          new TransformStream({
            transform: (part, controller) => {
              if (part.type === "tool-input-start") this.observe(part.id, part.toolName)
              if (part.type === "tool-call") this.observe(part.toolCallId, part.toolName)
              controller.enqueue(part)
            },
          }),
        ),
      }
    },
  }

  tools(tools: Record<string, Tool>, exactNames: boolean): Record<string, Tool> {
    return Object.fromEntries(
      Object.entries(tools).map(([name, tool]) => {
        const execute = tool.execute
        if (!execute) return [name, tool]
        return [
          name,
          {
            ...tool,
            execute: (args: unknown, options: ToolExecutionOptions) => {
              const call = this.calls.get(options.toolCallId)
              // The gateway resolves sources and verifies refusals against the original tool name.
              const codingToolIndex = call && (!exactNames || call.name === name) ? call.index : undefined
              const indexed: IndexedToolOptions = { ...options, codingToolIndex }
              return execute(args, indexed)
            },
          },
        ]
      }),
    )
  }
}
