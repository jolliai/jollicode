import { createLatest } from "@opencode/plugin/gui"
import { FileViewer } from "@opencode/plugin/gui/file"
import { artifactKind } from "@opencode/util/artifact"
import { createMemo, createSignal, ErrorBoundary, Match, onCleanup, Show, Switch } from "solid-js"
import { Dynamic } from "solid-js/web"
import { GroupMarkdown } from "./markdown"
import type { GroupContext } from "./types"

const MAX_BYTES = 25 * 1024 * 1024

const MAX_TEXT_BYTES = 1024 * 1024

export function referenceFileKind(input: { readonly name: string; readonly mime?: string | null }) {
  switch (input.mime?.split(";", 1)[0]?.toLowerCase().trim()) {
    case "text/plain":
      return "text"
    case "text/markdown":
      return "markdown"
    case "application/pdf":
      return "pdf"
    case "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
      return "document"
    case "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":
      return "spreadsheet"
    case "application/vnd.openxmlformats-officedocument.presentationml.presentation":
      return "presentation"
  }

  const kind = artifactKind(input.name)

  if (kind === "pdf" || kind === "document" || kind === "spreadsheet" || kind === "presentation") return kind
}

export default function ReferenceFile(props: {
  readonly ctx: GroupContext
  readonly title: string
  readonly url: string
  readonly kind: NonNullable<ReturnType<typeof referenceFileKind>>
}) {
  const t = props.ctx.t

  const data = createLatest(
    () => props.url,
    (url, signal) =>
      referenceBytes(
        url,
        props.kind === "text" || props.kind === "markdown" ? MAX_TEXT_BYTES : MAX_BYTES,
        AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      ),
  )

  return (
    <Show
      when={data.latest}
      keyed
      fallback={<p role="status">{t(data.loading ? "groupChat.loading" : "groupChat.referenceUnavailable")}</p>}
    >
      {(bytes) => (
        <Switch fallback={<OfficeReference {...props} bytes={bytes} />}>
          <Match when={props.kind === "text"}>
            <pre class="break-words whitespace-pre-wrap">{new TextDecoder().decode(bytes)}</pre>
          </Match>
          <Match when={props.kind === "markdown"}>
            <GroupMarkdown ctx={props.ctx} text={new TextDecoder().decode(bytes)} />
          </Match>
          <Match when={props.kind === "pdf"}>
            <PdfReference ctx={props.ctx} title={props.title} bytes={bytes} />
          </Match>
        </Switch>
      )}
    </Show>
  )
}

function OfficeReference(props: {
  readonly ctx: GroupContext
  readonly kind: NonNullable<ReturnType<typeof referenceFileKind>>
  readonly bytes: Uint8Array<ArrayBuffer>
}) {
  const t = props.ctx.t
  const [fault, setFault] = createSignal<string>()
  const viewer = createMemo(() => props.ctx.list(FileViewer).find((view) => view.kinds.includes(props.kind)))

  // The Office workers own their buffer; keep the signature check on the original bytes.
  const bytes = createMemo(() => props.bytes.slice())

  return (
    <Show when={viewer()} keyed fallback={<p>{t("groupChat.referenceUnavailable")}</p>}>
      {(view) => {
        const problem = view.problem?.(props.bytes)

        return (
          <ErrorBoundary fallback={<p>{t("groupChat.referenceUnavailable")}</p>}>
            <Show when={!problem && !fault()} fallback={<p role="status">{problem ?? fault()}</p>}>
              <div class="relative flex h-[55vh] min-h-0">
                <Dynamic
                  component={view.View}
                  bytes={bytes()}
                  onDetails={() => undefined}
                  onError={(reason) => setFault(reason ?? t("groupChat.referenceUnavailable"))}
                />
              </div>
            </Show>
          </ErrorBoundary>
        )
      }}
    </Show>
  )
}

function PdfReference(props: {
  readonly ctx: GroupContext
  readonly title: string
  readonly bytes: Uint8Array<ArrayBuffer>
}) {
  const signature = new TextDecoder().decode(props.bytes.subarray(0, 5))

  if (signature !== "%PDF-") return <p>{props.ctx.t("groupChat.referenceUnavailable")}</p>
  const url = URL.createObjectURL(new Blob([props.bytes], { type: "application/pdf" }))

  onCleanup(() => URL.revokeObjectURL(url))

  return <iframe class="h-[55vh] w-full border-0" title={props.title} src={`${url}#navpanes=0`} />
}

async function referenceBytes(url: string, maxBytes: number, signal: AbortSignal) {
  const response = await fetch(url, { credentials: "omit", redirect: "error", signal })

  if (!response.ok || !response.body) throw new Error("Unreadable reference")

  if (Number(response.headers.get("Content-Length")) > maxBytes) {
    await response.body.cancel()
    throw new Error("Reference is too large")
  }

  const reader = response.body.getReader()
  const chunks: Uint8Array<ArrayBuffer>[] = []
  let length = 0

  try {
    while (true) {
      const next = await reader.read()

      if (next.done) break
      length += next.value.byteLength

      if (length > maxBytes) throw new Error("Reference is too large")
      chunks.push(next.value)
    }
  } finally {
    void reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }

  const result = new Uint8Array(length)
  let offset = 0

  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.byteLength
  }

  return result
}
