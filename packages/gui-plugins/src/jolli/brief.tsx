import { createLatest, type Plugin, type SessionRef } from "@opencode/plugin/gui"
import { createUntrustedMarkdown } from "@opencode/ui/context/marked-base"
import { Dialog, DialogBody, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { createMemo, Show } from "solid-js"
import { externalReference } from "./group/references"
import type definition from "./index"

export default function BriefDialog(props: {
  readonly ctx: Parameters<Plugin.Setup<typeof definition>>[0]
  readonly session: SessionRef
  readonly title: string
  readonly brief?: string
}) {
  const opened = createLatest(
    () => props.session.id,
    (sessionID, signal) => props.session.server.client.experimental.jolli.session.get({ sessionID }, { signal }),
  )

  const parse = createUntrustedMarkdown()
  const brief = createMemo(() => parse(props.brief ?? ""))
  const opener = createMemo(() => parse(opened.latest?.opener ?? ""))

  const markdown =
    "space-y-2 [overflow-wrap:anywhere] [&_h1]:font-semibold [&_h2]:font-semibold [&_h3]:font-semibold [&_ol]:list-decimal [&_ul]:list-disc [&_ol]:ps-5 [&_ul]:ps-5 [&_pre]:overflow-x-auto [&_pre]:rounded [&_pre]:bg-v2-background-bg-layer-01 [&_pre]:p-2 [&_th]:text-start [&_th]:font-semibold [&_th]:pe-3 [&_td]:pe-3 [&_tr]:border-b [&_tr]:border-v2-border-border-muted"

  return (
    <Dialog size="large" fit>
      <DialogHeader closeLabel={props.ctx.t("dialog.close")}>
        <DialogTitleGroup title={props.title} />
      </DialogHeader>
      <DialogBody class="min-h-0">
        <div
          role="region"
          aria-label={props.ctx.t("header.brief")}
          tabIndex={0}
          class="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-4 pb-4 text-14-regular"
          onClick={(event) => {
            if (!(event.target instanceof Element)) return
            const address = event.target.closest<HTMLButtonElement>("button[data-external-link]")?.dataset.externalLink
            const url = externalReference(address)

            if (url && !props.ctx.signal.aborted) props.ctx.system.openExternal(url)
          }}
        >
          <Show when={props.brief}>
            <section>
              <h2 class="mb-2 text-14-medium">{props.ctx.t("header.brief")}</h2>
              {/* The untrusted Markdown parser escapes HTML and renders network images as text. */}
              <div class={markdown} innerHTML={brief()} />
            </section>
          </Show>
          <Show when={opened.loading}>
            <p role="status">{props.ctx.t("dialog.loading")}</p>
          </Show>
          <Show when={opened.latest?.opener}>
            <section>
              <h2 class="mb-2 text-14-medium">{props.ctx.t("header.opener")}</h2>
              <div class={markdown} innerHTML={opener()} />
            </section>
          </Show>
        </div>
      </DialogBody>
    </Dialog>
  )
}
