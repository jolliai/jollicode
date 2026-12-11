import type { SessionInfo } from "@opencode/client/promise"
import { Brand } from "@opencode/util/brand"
import {
  BuiltinComposerPolicy,
  BuiltinSessionLabel,
  BuiltinSessionScope,
  BuiltinSidebar,
} from "@opencode/plugin/gui/builtin"
import { usePluginHost } from "./host"

/**
 * The contribution of the first plugin that ships with the app, for a registry one built-in owns. A plugin bundle that
 * adds an item under the registry's name is skipped, or it would decide what every draft is created with or what Home
 * lists.
 */
export function builtinItem<T>(
  items: readonly { readonly plugin: string; readonly value: T }[],
  builtin: (plugin: string) => boolean,
) {
  return items.find((item) => builtin(item.plugin))?.value
}

/** The built-in's composer rules, or undefined when none sets them. Reactive. */
export function useComposerPolicy() {
  const host = usePluginHost()

  return () => builtinItem(host.items(BuiltinComposerPolicy), host.builtin)
}

/** Whether a built-in draws the vertical sidebar now, in place of the app's rows and open tabs. Reactive. */
export function useBuiltinSidebar() {
  const host = usePluginHost()

  return () => builtinItem(host.items(BuiltinSidebar), host.builtin)?.active() ?? false
}

/** Lets the sidebar that replaces the app's rows own Previous and Next, including its filters and other record kinds. */
export function useBuiltinSidebarNavigation() {
  const host = usePluginHost()

  return (offset: -1 | 1) => {
    const sidebar = builtinItem(host.items(BuiltinSidebar), host.builtin)

    if (!Brand.builtinSidebar || !sidebar?.active() || !sidebar.navigate) return false
    sidebar.navigate(offset)

    return true
  }
}

/** The built-in's session scope for Home, or undefined when none sets one. Reactive. */
export function useSessionScope() {
  const host = usePluginHost()

  return () => builtinItem(host.items(BuiltinSessionScope), host.builtin)
}

/**
 * A session's title as the app shows it, with the built-in's prefix before it, such as a course code: `prefix · title`.
 * The bare title stays where it is edited. Reactive.
 */
export function useSessionLabel() {
  const host = usePluginHost()

  return (server: string, session: SessionInfo | undefined, title: string) => {
    const prefix = session && builtinItem(host.items(BuiltinSessionLabel), host.builtin)?.prefix(server, session)

    return prefix ? `${prefix} · ${title}` : title
  }
}
