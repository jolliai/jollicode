import type { ServerRef } from "@opencode/plugin/gui"
import type { Jolli } from "@opencode/schema/jolli"
import { ResizeHandle } from "@opencode/ui/resize-handle"
import { createUniqueId, For, Show } from "solid-js"
import { ReferencePreview } from "./preview"
import type { ReferenceTab, ReferenceTabs } from "./reference-tabs"
import type { GroupContext, GroupResult } from "./types"

export const MIN_REFERENCE_WIDTH = 320

export function ReferenceDock(props: {
  readonly ctx: GroupContext
  readonly server: ServerRef
  readonly target: Jolli.ReferenceTarget
  readonly state: ReferenceTabs
  readonly active: ReferenceTab
  readonly width: number
  readonly maxWidth: number
  readonly expanded: boolean
  readonly narrow: boolean
  readonly resize: (width: number) => void
  readonly expand: () => void
  readonly select: (tab: ReferenceTab) => void
  readonly close: (key: string) => void
  readonly accept: (answer: GroupResult) => boolean
}) {
  const t = props.ctx.t
  const panel = createUniqueId()

  return (
    <aside
      class="relative flex min-h-0 min-w-0 shrink-0 flex-col rounded-lg border border-v2-border-border-muted bg-v2-background-bg-base"
      style={{ width: props.expanded ? "100%" : `${props.width}px` }}
      aria-label={t("groupChat.references")}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented) return
        event.stopPropagation()
        props.close(props.active.key)
      }}
    >
      <Show when={!props.expanded}>
        <ResizeHandle
          direction="horizontal"
          edge="start"
          size={props.width}
          min={MIN_REFERENCE_WIDTH}
          max={props.maxWidth}
          onResize={props.resize}
          role="separator"
          aria-label={t("groupChat.resizeReferences")}
          aria-orientation="vertical"
          aria-valuemin={MIN_REFERENCE_WIDTH}
          aria-valuemax={props.maxWidth}
          aria-valuenow={props.width}
          tabIndex={0}
          onKeyDown={(event) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
            const rtl = getComputedStyle(event.currentTarget).direction === "rtl"
            const grows = (event.key === "ArrowLeft") !== rtl

            event.preventDefault()
            props.resize(props.width + (grows ? 16 : -16))
          }}
        />
      </Show>
      <header class="flex h-10 shrink-0 items-center gap-1 border-b border-v2-border-border-muted px-2">
        <div
          class="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
          role="tablist"
          aria-label={t("groupChat.references")}
          onKeyDown={(event) => {
            const tabs = props.state.tabs
            const index = tabs.findIndex((tab) => tab.key === props.active.key)
            let next: number

            switch (event.key) {
              case "ArrowLeft":
                next = (index - 1 + tabs.length) % tabs.length
                break
              case "ArrowRight":
                next = (index + 1) % tabs.length
                break
              case "Home":
                next = 0
                break
              case "End":
                next = tabs.length - 1
                break
              default:
                return
            }

            const target = event.currentTarget

            event.preventDefault()
            props.select(tabs[next]!)
            queueMicrotask(() => target.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')?.focus())
          }}
        >
          <For each={props.state.tabs}>
            {(item, index) => (
              <div
                class="flex max-w-52 shrink-0 items-center rounded-md"
                classList={{ "bg-v2-overlay-simple-overlay-hover": props.active.key === item.key }}
              >
                <button
                  type="button"
                  id={`${panel}-${index()}`}
                  role="tab"
                  aria-controls={panel}
                  aria-selected={props.active.key === item.key}
                  tabIndex={props.active.key === item.key ? 0 : -1}
                  title={item.title}
                  class="min-w-0 truncate px-2 py-1 text-start text-13"
                  onClick={() => props.select(item)}
                >
                  {item.title}
                </button>
                <props.ctx.ui.IconButton
                  icon="close"
                  label={t("groupChat.closeReference", { title: item.title })}
                  onClick={() => props.close(item.key)}
                />
              </div>
            )}
          </For>
        </div>
        <props.ctx.ui.IconButton
          icon="reset"
          label={t("groupChat.reloadReference")}
          onClick={() => props.select(props.active)}
        />
        <Show when={!props.narrow}>
          <props.ctx.ui.IconButton
            icon={props.expanded ? "collapse" : "expand"}
            label={t(props.expanded ? "groupChat.restoreReferences" : "groupChat.expandReferences")}
            onClick={props.expand}
          />
        </Show>
      </header>
      <div
        role="tabpanel"
        id={panel}
        aria-labelledby={`${panel}-${props.state.tabs.indexOf(props.active)}`}
        class="min-h-0 flex-1 overflow-auto p-4"
      >
        <Show when={`${props.active.key}/${props.state.generation}`} keyed>
          {(_key) => (
            <ReferencePreview
              ctx={props.ctx}
              server={props.server}
              request={{ target: props.target, reference: props.active.reference, operation: "read" }}
              title={props.active.title}
              accept={props.accept}
            />
          )}
        </Show>
      </div>
    </aside>
  )
}
