import { isRecord } from "@/util/record"

type Call = { id: string; name: string }
export type OrderedProtocol = "responses" | "anthropic"

/** Mirrors the identities in the gateway's ProviderTranscriptObserver without retaining tool arguments. */
export class GatewayToolOrder {
  private readonly items = new Map<string, Call>()
  private readonly blocks = new Map<number, Call>()
  private hasOutput = false
  private complete = false
  private failed = false

  constructor(private readonly protocol: OrderedProtocol) {}

  observe(raw: unknown) {
    if (!isRecord(raw)) return
    if (raw.type === "error" || raw.type === "response.failed") this.failed = true
    if (this.protocol === "anthropic") {
      if (raw.type === "message_stop") this.complete = true
      if (Array.isArray(raw.content)) {
        this.blocks.clear()
        raw.content.forEach((block, index) => this.block(index, block))
      }
      if (raw.type === "content_block_start" && typeof raw.index === "number" && Number.isInteger(raw.index))
        this.block(raw.index, raw.content_block)
      return
    }

    if (raw.type === "response.completed" || raw.type === "response.incomplete") this.complete = true
    const output = isRecord(raw.response) && Array.isArray(raw.response.output) ? raw.response.output : raw.output
    if (Array.isArray(output)) {
      // The gateway replaces its incremental projection even when output is empty.
      this.hasOutput = true
      this.items.clear()
      output.forEach((item) => this.item(item))
      return
    }
    if (this.hasOutput) return
    if (raw.type === "response.output_item.added" || raw.type === "response.output_item.done") this.item(raw.item)
    if (raw.type === "response.function_call_arguments.delta") {
      // A delta can reserve an item position before its name or final call ID arrives.
      const key = typeof raw.item_id === "string" ? raw.item_id : raw.call_id
      if (typeof key === "string" && !this.items.has(key) && ![...this.items.values()].some((call) => call.id === key))
        this.items.set(key, { id: key, name: "" })
    }
  }

  calls() {
    if (!this.complete || this.failed) return []
    const calls =
      this.protocol === "anthropic"
        ? [...this.blocks.entries()].sort(([a], [b]) => a - b).map(([, call]) => call)
        : [...this.items.values()].filter((call) => call.name)
    // Two distinct slots sharing an ID cannot be correlated with an SDK execution.
    return new Set(calls.map((call) => call.id)).size === calls.length ? calls : []
  }

  private item(item: unknown) {
    if (!isRecord(item) || item.type !== "function_call") return
    const id = typeof item.call_id === "string" ? item.call_id : item.id
    if (typeof id !== "string" || !id) return
    const key = typeof item.id === "string" ? item.id : id
    const name = typeof item.name === "string" ? item.name : (this.items.get(key)?.name ?? "")
    this.items.set(key, { id, name })
  }

  private block(index: number, block: unknown) {
    if (!isRecord(block)) return
    if (block.type === "tool_use") {
      if (typeof block.id === "string" && block.id && typeof block.name === "string" && block.name) {
        this.blocks.set(index, { id: block.id, name: block.name })
        return
      }
      this.blocks.delete(index)
      return
    }
    if (block.type === "text" || block.type === "thinking" || block.type === "redacted_thinking")
      this.blocks.delete(index)
  }
}
