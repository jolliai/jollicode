import { createLatest, type ServerRef } from "@opencode/plugin/gui"
import type { Jolli } from "@opencode/schema/jolli"
import { Option, Schema } from "effect"
import { createSignal, Show } from "solid-js"
import { confirmExternal, externalReference } from "./references"
import { GroupMarkdown } from "./markdown"
import ReferenceFile, { referenceFileKind } from "./reference-file"
import type { GroupContext, GroupResult } from "./types"

const PlainText = Schema.decodeUnknownOption(Schema.String)

const Preview = Schema.decodeUnknownOption(
  Schema.Struct({
    url: Schema.optionalKey(Schema.String),
    mimeType: Schema.optionalKey(Schema.NullOr(Schema.String)),
    filename: Schema.optionalKey(Schema.String),
    title: Schema.optionalKey(Schema.String),
    text: Schema.optionalKey(Schema.String),
    content: Schema.optionalKey(Schema.String),
    description: Schema.optionalKey(Schema.String),
    worksheet: Schema.optionalKey(Schema.String),
    webPage: Schema.optionalKey(Schema.Struct({ url: Schema.String })),
    notOnSite: Schema.optionalKey(Schema.Struct({ text: Schema.String })),
  }),
)

export function ReferencePreview(props: {
  readonly ctx: GroupContext
  readonly server: ServerRef
  readonly request: Jolli.ReferenceRequest
  readonly title: string
  readonly accept: (answer: GroupResult) => boolean
}) {
  const t = props.ctx.t
  const [attempt, setAttempt] = createSignal(0)
  const [showFile, setShowFile] = createSignal(false)

  const resource = createLatest(attempt, async (_, signal) => {
    const reply = await props.server.client.experimental.jolli.reference.read(props.request, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    })

    if (signal.aborted || !props.accept(reply)) return
    const plain = Option.getOrUndefined(PlainText(reply.resource))

    if (plain !== undefined) return { text: plain }
    const reference = Option.getOrUndefined(Preview(reply.resource))

    if (
      !reference ||
      reference.url ||
      reference.webPage ||
      reference.text ||
      reference.notOnSite ||
      props.request.reference.kind !== "artifact"
    )
      return reference

    const content = await props.server.client.experimental.jolli.reference.read(
      { ...props.request, operation: "content" },
      { signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) },
    )

    return !signal.aborted && props.accept(content)
      ? { ...reference, ...Option.getOrUndefined(Preview(content.resource)) }
      : reference
  })

  const body = () => {
    const value = resource.latest

    return (
      value?.notOnSite?.text ??
      value?.text ??
      value?.content ??
      [value?.description, value?.worksheet].filter(Boolean).join("\n\n")
    )
  }

  const link = () => externalReference(resource.latest?.webPage?.url ?? resource.latest?.url)

  const kind = () =>
    referenceFileKind({
      name: resource.latest?.filename ?? resource.latest?.title ?? props.title,
      mime: resource.latest?.mimeType,
    })

  const preview = () => {
    const format = kind()
    const url = link()

    return format && url?.startsWith("https:") && !resource.latest?.webPage ? ({ format, url } as const) : undefined
  }

  return (
    <div class="flex min-h-0 flex-col gap-3">
      <Show when={!resource.loading} fallback={<p role="status">{t("groupChat.loading")}</p>}>
        <Show
          when={body() || link()}
          fallback={
            <div>
              <p role="status">{t("groupChat.referenceUnavailable")}</p>
              <props.ctx.ui.Button size="small" variant="ghost-muted" onClick={() => setAttempt((value) => value + 1)}>
                {t("groupChat.refresh")}
              </props.ctx.ui.Button>
            </div>
          }
        >
          <Show when={body()}>
            <div class="overflow-auto">
              <GroupMarkdown ctx={props.ctx} text={body()} />
            </div>
          </Show>
          <Show when={preview()}>
            {(file) => (
              <Show
                when={file().format === "text" || file().format === "markdown" || showFile()}
                fallback={
                  <props.ctx.ui.Button variant="ghost-muted" onClick={() => setShowFile(true)}>
                    {t("groupChat.previewFile")}
                  </props.ctx.ui.Button>
                }
              >
                <ReferenceFile ctx={props.ctx} title={props.title} url={file().url} kind={file().format} />
              </Show>
            )}
          </Show>
          <Show when={link()}>
            {(url) => (
              <props.ctx.ui.Button variant="ghost-muted" onClick={() => void confirmExternal(props.ctx, url())}>
                {t("groupChat.openReference")}
              </props.ctx.ui.Button>
            )}
          </Show>
        </Show>
      </Show>
    </div>
  )
}
