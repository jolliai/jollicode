import { TextAttributes, type BoxRenderable, type MouseEvent, type ScrollBoxRenderable } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { useTheme } from "../context/theme"
import { useDialog, type DialogContext } from "./dialog"
import { createStore } from "solid-js/store"
import { For, Show } from "solid-js"
import { Locale } from "../util/locale"
import { useBindings } from "../keymap"

export type DialogConfirmProps = {
  title: string
  message: string
  onConfirm?: () => void
  onCancel?: () => void
  label?: string
}

export type DialogConfirmResult = boolean | undefined

export function DialogConfirm(props: DialogConfirmProps) {
  const dialog = useDialog()
  const { theme } = useTheme()
  const dimensions = useTerminalDimensions()
  const [store, setStore] = createStore({
    active: "confirm" as "confirm" | "cancel",
    // The message's own height, and how much of it the screen leaves room for.
    rows: 1,
    visible: 1,
  })
  const refs: { scroll?: ScrollBoxRenderable } = {}
  // The button the mouse went down on. One answers only when it is released there too, not when a drag ends on it.
  let pressed: "confirm" | "cancel" | undefined

  useBindings(() => ({
    bindings: [
      {
        key: "return",
        desc: "Confirm dialog selection",
        group: "Dialog",
        cmd: () => {
          if (store.active === "confirm") props.onConfirm?.()
          if (store.active === "cancel") props.onCancel?.()
          dialog.clear()
        },
      },
      {
        key: "left",
        desc: "Previous dialog option",
        group: "Dialog",
        cmd: () => {
          setStore("active", store.active === "confirm" ? "cancel" : "confirm")
        },
      },
      {
        key: "right",
        desc: "Next dialog option",
        group: "Dialog",
        cmd: () => {
          setStore("active", store.active === "confirm" ? "cancel" : "confirm")
        },
      },
      { key: "up", desc: "Scroll up", group: "Dialog", cmd: () => refs.scroll?.scrollBy(-1) },
      { key: "down", desc: "Scroll down", group: "Dialog", cmd: () => refs.scroll?.scrollBy(1) },
    ],
  }))
  return (
    // The dialog opens a quarter of the way down, under a row of padding: what is left below is all there is to show it.
    <box
      paddingLeft={2}
      paddingRight={2}
      gap={1}
      maxHeight={dimensions().height - Math.ceil(dimensions().height / 4) - 1}
    >
      <box flexDirection="row" justifyContent="space-between" flexShrink={0}>
        <text attributes={TextAttributes.BOLD} fg={theme.text}>
          {props.title}
        </text>
        <text fg={theme.textMuted} onMouseUp={() => dialog.clear()}>
          esc
        </text>
      </box>
      <box paddingBottom={1} flexShrink={1} minHeight={0}>
        <scrollbox
          // A basis, not a height: a fixed height keeps it from giving way to what the screen has room for.
          flexBasis={store.rows}
          flexGrow={0}
          flexShrink={1}
          minHeight={1}
          ref={(ref: ScrollBoxRenderable) => (refs.scroll = ref)}
          onSizeChange={function (this: BoxRenderable) {
            setStore("visible", Math.max(1, this.height))
          }}
          verticalScrollbarOptions={{
            trackOptions: { backgroundColor: theme.background, foregroundColor: theme.borderActive },
          }}
        >
          <box
            flexShrink={0}
            onSizeChange={function (this: BoxRenderable) {
              setStore("rows", Math.max(1, this.height))
            }}
          >
            <text fg={theme.textMuted}>{props.message}</text>
          </box>
        </scrollbox>
        <Show when={store.rows > store.visible}>
          <text fg={theme.text} flexShrink={0}>
            {"↑↓"} <span style={{ fg: theme.textMuted }}>scroll to read all of it</span>
          </text>
        </Show>
      </box>
      <box flexDirection="row" justifyContent="flex-end" paddingBottom={1} flexShrink={0}>
        <For each={["cancel", "confirm"] as const}>
          {(key) => (
            <box
              paddingLeft={1}
              paddingRight={1}
              backgroundColor={key === store.active ? theme.primary : undefined}
              onMouseDown={() => (pressed = key)}
              onMouseOut={function (this: BoxRenderable, event: MouseEvent) {
                if (!contains(this, event)) pressed = undefined
              }}
              onMouseUp={function (this: BoxRenderable, event: MouseEvent) {
                const clicked = pressed === key && contains(this, event)
                pressed = undefined
                if (!clicked) return
                if (key === "confirm") props.onConfirm?.()
                if (key === "cancel") props.onCancel?.()
                dialog.clear()
              }}
            >
              {/* Selectable text would turn a press here into a selection, whose end the button never hears. */}
              <text fg={key === store.active ? theme.selectedListItemText : theme.textMuted} selectable={false}>
                {Locale.titlecase(key === "cancel" ? (props.label ?? key) : key)}
              </text>
            </box>
          )}
        </For>
      </box>
    </box>
  )
}

/** A button pressed and then dragged off can hear the release too, wherever it happens. */
function contains(box: BoxRenderable, at: { x: number; y: number }) {
  return at.x >= box.x && at.x < box.x + box.width && at.y >= box.y && at.y < box.y + box.height
}

DialogConfirm.show = (dialog: DialogContext, title: string, message: string, label?: string) => {
  return new Promise<DialogConfirmResult>((resolve) => {
    dialog.replace(
      () => (
        <DialogConfirm
          title={title}
          message={message}
          onConfirm={() => resolve(true)}
          onCancel={() => resolve(false)}
          label={label}
        />
      ),
      () => resolve(undefined),
    )
  })
}
