import { createUntrustedMarkdown } from "@opencode/ui/context/marked-base"
import { createMemo } from "solid-js"
import { confirmExternal } from "./references"
import type { GroupContext } from "./types"

export function GroupMarkdown(props: { readonly ctx: GroupContext; readonly text: string }) {
  const parse = createUntrustedMarkdown()
  const html = createMemo(() => parse(props.text))

  return (
    <div
      class="break-words [&_code]:font-mono [&_li]:list-inside [&_ol>li]:list-decimal [&_p+p]:mt-2 [&_pre]:overflow-auto [&_ul>li]:list-disc"
      // The renderer escapes raw HTML, renders images as text and emits only validated link buttons.
      innerHTML={html()}
      onClick={(event) => {
        if (!(event.target instanceof Element)) return
        const link = event.target.closest<HTMLButtonElement>("button[data-external-link]")?.dataset.externalLink

        if (link) void confirmExternal(props.ctx, link)
      }}
    />
  )
}
