import type { BoxRenderable, ScrollBoxRenderable } from "@opentui/core"
import { Keymap } from "../context/keymap"
import { useTerminalDimensions } from "@opentui/solid"
import { useTheme } from "../context/theme"
import { useNewDesigns } from "../config"
import { DialogButtons, DialogHeader, DialogLayout, useDialog } from "./dialog"
import { createStore } from "solid-js/store"
import { Locale } from "../util/locale"

export type DialogConfirmProps = {
  title: string
  message: string
  onConfirm?: () => void
  onCancel?: () => void
  onClose?: () => void
  initial?: "confirm" | "cancel"
  scroll?: boolean
  label?: {
    confirm?: string
    cancel?: string
  }
}

const keys = ["cancel", "confirm"] as const

export function DialogConfirm(props: DialogConfirmProps) {
  const dialog = useDialog()
  const theme = useTheme().surface("dialog")
  const newDesigns = useNewDesigns()
  const dimensions = useTerminalDimensions()
  const [store, setStore] = createStore({
    active: props.initial ?? "confirm",
    // With `scroll`: the message's own height, and how much of it fits.
    rows: 1,
    visible: 1,
  })
  let scroll: ScrollBoxRenderable | undefined
  const maxHeight = () => Math.max(1, Math.floor(dimensions().height * 0.75) - 7)

  const choose = (key: "confirm" | "cancel") => {
    if (key === "confirm") props.onConfirm?.()
    if (key === "cancel") props.onCancel?.()
    const close = props.onClose ?? dialog.clear
    close()
  }

  const toggle = () => setStore("active", store.active === "confirm" ? "cancel" : "confirm")

  Keymap.createLayer(() => ({
    mode: "modal",
    commands: [
      { bind: "return", title: "Confirm dialog selection", group: "Dialog", run: () => choose(store.active) },
      { bind: "left", title: "Previous dialog option", group: "Dialog", run: toggle },
      { bind: "right", title: "Next dialog option", group: "Dialog", run: toggle },
      { bind: "tab", title: "Next dialog option", group: "Dialog", run: toggle },
      { bind: "shift+tab", title: "Previous dialog option", group: "Dialog", run: toggle },
      ...(newDesigns() || props.onClose
        ? [{ bind: "escape", title: "Cancel", group: "Dialog", run: () => choose("cancel") }]
        : []),
      ...(props.scroll
        ? [
            { bind: "up,k", title: "Scroll up", group: "Dialog", run: () => scroll?.scrollBy(-1) },
            { bind: "down,j", title: "Scroll down", group: "Dialog", run: () => scroll?.scrollBy(1) },
            { bind: "pageup", title: "Previous page", group: "Dialog", run: () => scroll?.scrollBy(-maxHeight()) },
            { bind: "pagedown", title: "Next page", group: "Dialog", run: () => scroll?.scrollBy(maxHeight()) },
          ]
        : []),
    ],
  }))
  return (
    <DialogLayout
      header={<DialogHeader title={props.title} onClose={props.onClose ? () => choose("cancel") : undefined} />}
      buttons={
        <DialogButtons
          buttons={keys.map((key) => ({ label: Locale.titlecase(props.label?.[key] ?? key), run: () => choose(key) }))}
          active={keys.indexOf(store.active)}
          onActive={(index) => setStore("active", keys[index]!)}
          hints={store.rows > store.visible ? [{ key: "↑↓", title: "scroll" }] : undefined}
        />
      }
    >
      {props.scroll ? (
        <scrollbox
          maxHeight={maxHeight()}
          ref={(value: ScrollBoxRenderable) => (scroll = value)}
          onSizeChange={function (this: BoxRenderable) {
            setStore("visible", this.height)
          }}
        >
          <box
            flexShrink={0}
            onSizeChange={function (this: BoxRenderable) {
              setStore("rows", this.height)
            }}
          >
            <text fg={theme.text.muted} wrapMode="word">
              {props.message}
            </text>
          </box>
        </scrollbox>
      ) : (
        <text fg={theme.text.muted}>{props.message}</text>
      )}
    </DialogLayout>
  )
}
