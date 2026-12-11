import { makeEventListener } from "@solid-primitives/event-listener"
import { For, onMount, Show, type JSX } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { Menu } from "@opencode/ui/menu"
import { Icon } from "@opencode/ui/icon"
import { IconButton } from "@opencode/ui/icon-button"
import { Brand } from "@opencode/util/brand"

import { matchKeybind, parseKeybind, useCommand } from "@/shell/commands/command"
import {
  DESKTOP_MENU,
  desktopMenuKey,
  desktopMenuVisible,
  desktopMenuWithPlugins,
  type DesktopMenu,
  type DesktopMenuAction,
  type DesktopMenuEntry,
} from "@/shell/commands/desktop-menu"
import { usePlatform } from "@/runtime/platform/platform"
import { useLanguage } from "@/runtime/i18n/language"
import { useMenubarItems } from "@/runtime/plugin/menubar-items"
import { transitionDesktopMenuBar, type DesktopMenuBarEvent, type DesktopMenuBarState } from "./windows-menu-machine"

const accelerators = DESKTOP_MENU.flatMap((menu) => menu.items ?? []).flatMap((entry) => {
  if (entry.type === "separator" || !entry.action || !entry.accelerator?.windows) return []

  // Let the focused editor handle editing shortcuts without restoring stale menu focus.
  if (entry.action.startsWith("edit.")) return []

  return [{ action: entry.action, keybind: parseKeybind(entry.accelerator.windows) }]
})

export function windowsMenuAccelerator(event: KeyboardEvent) {
  return accelerators.find((entry) => matchKeybind(entry.keybind, event))?.action
}

export function WindowsAppMenu(props: {
  command: ReturnType<typeof useCommand>
  platform: ReturnType<typeof usePlatform>
  variant?: "icon" | "menubar"
}) {
  let lastFocused: HTMLElement | undefined
  const language = useLanguage()
  const menubar = useMenubarItems()
  const [state, setState] = createStore<DesktopMenuBarState>({ status: "closed" })
  const dispatch = (event: DesktopMenuBarEvent) => setState(reconcile(transitionDesktopMenuBar(state, event)))

  const menus = () =>
    DESKTOP_MENU.filter(
      (menu) =>
        desktopMenuVisible(menu, "windows") &&
        (props.variant !== "menubar" || (menu.id !== "go" && menu.id !== "window")),
    )

  const entries = (menu: DesktopMenu) =>
    desktopMenuWithPlugins(
      (menu.items ?? [])
        .filter((entry) => desktopMenuVisible(entry, "windows"))
        .map((entry) => ({ key: desktopMenuKey(entry), entry })),
      menubar?.items().filter((item) => item.menu === menu.id) ?? [],
    )

  const rememberFocus = () => {
    const active = document.activeElement
    lastFocused = active instanceof HTMLElement ? active : undefined
  }

  const commandDisabled = (id: string) => {
    const option = props.command.options.find((option) => option.id === id)

    if (!option) return true

    return option.disabled ?? false
  }

  const runCommand = (id: string) => {
    if (commandDisabled(id)) return
    props.command.trigger(id)
  }

  const runAction = (action: DesktopMenuAction) => {
    if (action.startsWith("edit.") && lastFocused?.isConnected) lastFocused.focus({ preventScroll: true })
    void props.platform.runDesktopMenuAction?.(action)
  }

  const runEntry = (entry: DesktopMenuEntry) => {
    if (entry.type === "separator") return

    if (entry.command) {
      runCommand(entry.command)

      return
    }

    if (entry.action) {
      runAction(entry.action)

      return
    }

    if (entry.href) props.platform.openExternal(entry.href)
  }

  const renderEntries = (menu: DesktopMenu) => (
    <For each={entries(menu)}>
      {(item) => {
        const entry = item.entry

        if ("menu" in entry)
          return (
            <DesktopMenuItem label={entry.label} disabled={!entry.enabled} onSelect={() => menubar?.run(entry.id)} />
          )

        if (entry.type === "separator") return <Menu.Separator />

        const label = () => (entry.labelKey ? language.t(entry.labelKey) : "")
        const keybind = () => (entry.command ? props.command.keybind(entry.command) : entry.accelerator?.windows)
        const disabled = () => (entry.command ? commandDisabled(entry.command) : false)

        return (
          <DesktopMenuItem label={label()} keybind={keybind()} disabled={disabled()} onSelect={() => runEntry(entry)} />
        )
      }}
    </For>
  )

  onMount(() => {
    makeEventListener(
      document,
      "keydown",
      (event) => {
        if (event.defaultPrevented) return
        const action = windowsMenuAccelerator(event)

        if (!action) return
        event.preventDefault()
        event.stopPropagation()
        runAction(action)
      },
      { capture: true },
    )
  })

  return (
    <Show
      when={props.variant === "menubar"}
      fallback={
        <Menu appearance="standard" gutter={4} modal={false} placement="bottom-start">
          <div
            data-component="desktop-icon-button"
            class="flex h-7 w-9 shrink-0 items-center justify-center rounded-[6px] px-1"
          >
            <Menu.Trigger
              as={IconButton}
              variant="ghost-muted"
              size="large"
              icon={<Icon name="menu" />}
              // JOLLI: the copy names the product as Brand.name (script/rebrand.ts); the button names the window's title,
              // as the menu's heading does.
              aria-label={language.t("desktop.menu.ariaLabel").replace(Brand.name, Brand.windowTitle)}
              onPointerDown={rememberFocus}
              onKeyDown={rememberFocus}
            />
          </div>
          <Menu.Portal>
            <Menu.Content class="desktop-app-menu">
              <Menu.Group>
                <Menu.GroupLabel class="desktop-app-menu-heading">{Brand.windowTitle}</Menu.GroupLabel>
                <For each={menus()}>
                  {(menu) => (
                    <DesktopMenuSubmenu label={language.t(menu.labelKey)}>{renderEntries(menu)}</DesktopMenuSubmenu>
                  )}
                </For>
              </Menu.Group>
            </Menu.Content>
          </Menu.Portal>
        </Menu>
      }
    >
      <div
        role="group"
        aria-label={language.t("desktop.menu.ariaLabel").replace(Brand.name, Brand.windowTitle)}
        class="flex min-w-0 shrink items-center overflow-hidden [app-region:no-drag]"
      >
        <For each={menus()}>
          {(menu) => (
            <Menu
              appearance="standard"
              gutter={4}
              modal={false}
              placement="bottom-start"
              open={state.status === "open" && state.menu === menu.id}
              onOpenChange={(open) => dispatch({ type: open ? "opened" : "closed", menu: menu.id })}
            >
              <Menu.Trigger
                class="flex h-7 shrink-0 cursor-default items-center whitespace-nowrap rounded-[6px] px-2 text-13 leading-4 font-medium text-v2-text-text-muted hover:bg-v2-overlay-simple-overlay-hover hover:text-v2-text-text-base focus-visible:outline-none focus-visible:bg-v2-overlay-simple-overlay-hover data-[expanded]:bg-v2-overlay-simple-overlay-pressed data-[expanded]:text-v2-text-text-base"
                onPointerDown={rememberFocus}
                onKeyDown={rememberFocus}
                onPointerEnter={() => dispatch({ type: "hovered", menu: menu.id })}
              >
                {language.t(menu.labelKey)}
              </Menu.Trigger>
              <Menu.Portal>
                <Menu.Content
                  class="desktop-app-menu"
                  onCloseAutoFocus={(event) => {
                    // Returning focus to the old trigger would dismiss the menu just opened by hovering its neighbor.
                    if (state.status === "open" && state.menu !== menu.id) event.preventDefault()
                  }}
                >
                  {renderEntries(menu)}
                </Menu.Content>
              </Menu.Portal>
            </Menu>
          )}
        </For>
      </div>
    </Show>
  )
}

function DesktopMenuSubmenu(props: { label: string; children: JSX.Element }) {
  return (
    <Menu.Sub>
      <Menu.SubTrigger>{props.label}</Menu.SubTrigger>
      <Menu.Portal>
        <Menu.SubContent class="desktop-app-menu desktop-app-menu-sub">{props.children}</Menu.SubContent>
      </Menu.Portal>
    </Menu.Sub>
  )
}

function DesktopMenuItem(props: { label: string; keybind?: string; disabled?: boolean; onSelect: () => void }) {
  return (
    <Menu.Item disabled={props.disabled} onSelect={props.onSelect} shortcut={props.keybind}>
      {props.label}
    </Menu.Item>
  )
}
