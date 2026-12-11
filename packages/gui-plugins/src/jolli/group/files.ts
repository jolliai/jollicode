import { Option, Schema } from "effect"
import { safeChatFilename } from "@opencode/jolli/group-chat-rules"
import type { GroupResult } from "./types"

const Attachment = Schema.Struct({
  id: Schema.Int,
  state: Schema.String,
  index: Schema.optionalKey(Schema.Struct({ status: Schema.String })),
})

const decode = Schema.decodeUnknownOption(Attachment)

export const groupPath = (id: string) => `/api/experimental/jolli/group-chat/${encodeURIComponent(id)}` as const

export function wait(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal.aborted) return resolve()

    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener("abort", done)
      resolve()
    }

    const timer = setTimeout(done, ms)

    signal.addEventListener("abort", done, { once: true })
  })
}

export async function uploadAttachment(input: {
  readonly file: File
  readonly signal: AbortSignal
  readonly upload: (file: File, name: string, signal: AbortSignal) => Promise<Response>
  /** Undefined retries the read. Null ends processing after a definitive rejection. */
  readonly status: (id: number, signal: AbortSignal) => Promise<GroupResult["resource"]>
}) {
  const name = safeChatFilename(input.file.name)
  const response = await input.upload(input.file, name, AbortSignal.any([input.signal, AbortSignal.timeout(60_000)]))

  if (!response.ok || input.signal.aborted) return
  const initial = Option.getOrUndefined(decode(await response.json()))

  if (!initial) return
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(10 * 60_000)])
  let state = initial

  while (
    !signal.aborted &&
    (state.state === "pending" || state.index?.status === "queued" || state.index?.status === "processing")
  ) {
    await wait(1500, signal)

    if (signal.aborted) return
    const latest = await input.status(initial.id, AbortSignal.any([signal, AbortSignal.timeout(20_000)]))

    if (latest === undefined) continue
    const next = Option.getOrUndefined(decode(latest))

    if (!next) return
    state = next
  }

  return !signal.aborted && state.state === "available" && state.index?.status !== "failed"
    ? { id: initial.id, name }
    : undefined
}
