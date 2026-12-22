import { ProjectTrustPrompt } from "@opencode-ai/core/project/trust-prompt"
import { ProjectTrustText } from "@opencode-ai/core/project/trust-text"
import { TextAttributes, type BoxRenderable, type ScrollBoxRenderable } from "@opentui/core"
import type { ProjectTrustInfo, ProjectTrustItem } from "@opencode-ai/sdk/v2"
import { useTerminalDimensions } from "@opentui/solid"
import { createEffect, createMemo, For, on, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { sameTarget, type ProjectTrustTarget } from "../context/project-trust"
import { useTuiPaths } from "../context/runtime"
import { useSDK } from "../context/sdk"
import { useSync } from "../context/sync"
import { useTheme } from "../context/theme"
import { useBindings } from "../keymap"
import { usePluginRuntime } from "../plugin/runtime"
import { abbreviateHome } from "../runtime"
import { useDialog } from "../ui/dialog"
import { useToast } from "../ui/toast"

const KINDS: Record<ProjectTrustItem["kind"], string> = {
  plugin: "Plugin",
  tool: "Tool",
  mcp: "MCP server",
  lsp: "Language server",
  formatter: "Formatter",
  tui_plugin: "Terminal plugin",
  command: "Command",
  agent: "Agent",
  skill: "Skill",
  setting: "Setting",
  variable: "Variable",
  dependencies: "Dependencies",
}

/** Long enough to notice that the list is another one. A click may have been on its way to the old one. */
const HOLD_MS = 1000

const CHANGED = "The project changed while you were deciding. This is the new list."

type Action = "close" | "decline" | "trust" | "reopen" | "revoke"
const ACTIONS: Record<Action, string> = {
  close: "Close",
  decline: "Don't run, open anyway",
  trust: "Trust and run",
  reopen: "Reopen project",
  revoke: "Stop trusting",
}

/** What the project wants to run, and what the user can do about it. `asking`: nobody opened this dialog. */
export function DialogTrust(props: { asking?: boolean }) {
  const sync = useSync()
  const sdk = useSDK()
  const dialog = useDialog()
  const toast = useToast()
  const paths = useTuiPaths()
  const pluginRuntime = usePluginRuntime()
  const dimensions = useTerminalDimensions()
  const { theme } = useTheme()
  // The project that was on screen when this opened, or the first one after that.
  const target = createMemo((previous: ProjectTrustTarget | undefined) => previous ?? sync.trust.target)
  const answer = createMemo(() => {
    const value = target()
    return value && sync.trust.answer(value)
  })
  const refs: { scroll?: ScrollBoxRenderable; hold?: ReturnType<typeof setTimeout>; gone?: boolean } = {}
  const [store, setStore] = createStore({
    // Replaced as a whole and never merged, because the user decides about exactly what is on screen.
    shown: { info: answer()?.info },
    // The first action is the default, and never the one that runs anything.
    active: 0,
    notice: "",
    busy: false,
    held: false,
    rows: 1,
  })
  const show = (info: ProjectTrustInfo, notice = "") => {
    clearTimeout(refs.hold)
    setStore({ shown: { info }, active: 0, notice, held: true })
    refs.hold = setTimeout(() => setStore("held", false), HOLD_MS)
  }

  onMount(() => dialog.setSize("large"))
  onCleanup(() => {
    refs.gone = true
    clearTimeout(refs.hold)
  })
  createEffect(on(target, (value) => void sync.trust.refresh(value)))
  createEffect(() => {
    if (props.asking && !sameTarget(sync.trust.target, target())) dialog.clear()
  })
  createEffect(
    on(
      () => answer()?.info,
      (info) => {
        if (!info) return
        const question = ProjectTrustPrompt.view(info) === "question"
        if (props.asking && (!question || info.declined)) return dialog.clear()
        const previous = store.shown.info
        if (
          previous?.fingerprint === info.fingerprint &&
          previous?.state === info.state &&
          previous?.active === info.active
        )
          return
        const asked = question && previous && ProjectTrustPrompt.view(previous) === "question"
        show(info, asked && previous.fingerprint !== info.fingerprint ? CHANGED : "")
      },
      { defer: true },
    ),
  )

  const info = createMemo(() => store.shown.info)
  const view = createMemo(() => {
    const value = info()
    return value ? ProjectTrustPrompt.view(value) : "unavailable"
  })
  const title = createMemo(() => {
    switch (view()) {
      case "question":
        return info()?.changed
          ? "What this project wants to run has changed"
          : "This project wants to run code on your computer"
      case "problem":
        return "This project cannot be trusted"
      case "pending":
      case "trusted":
        return "You trust this project"
      default:
        return "Project trust"
    }
  })
  const text = createMemo((): string[] => {
    switch (view()) {
      case "question":
        return [
          "Only trust it if you trust its author.",
          "Later changes to other scripts and packages it uses will not ask again.",
        ]
      case "problem":
        return [problem(info())]
      case "pending":
        return ["It runs with your trust once the running reply has finished and the project is opened again."]
      case "trusted":
        return ["If you stop trusting it, what it has already run is not undone."]
      case "reopen":
        return ["Nothing in this project needs your trust any more. Reopen it to use all of its settings."]
      case "plain":
        return ["Nothing in this project needs your trust."]
      default:
        return [answer() ? "Projects cannot be trusted here." : "Checking the project…"]
    }
  })
  const actions = createMemo((): Action[] => {
    switch (view()) {
      case "question":
        return ["decline", "trust"]
      case "pending":
      case "reopen":
        return ["close", "reopen"]
      case "trusted":
        return ["close", "revoke"]
      default:
        return ["close"]
    }
  })
  const height = createMemo(() => Math.max(2, Math.floor(dimensions().height * 0.75) - 13 - (store.notice ? 2 : 0)))

  const send = (action: Exclude<Action, "close">) => {
    if (action === "revoke") return sdk.client.project.trust.revoke(target())
    return sdk.client.project.trust.decide({
      ...target(),
      fingerprint: info()?.fingerprint,
      decision: action === "decline" ? "declined" : "trusted",
    })
  }
  async function run(action: Action) {
    if (action === "close") return dialog.clear("user")
    if (store.busy || (action === "trust" && store.held)) return
    setStore("busy", true)
    const items = info()?.items ?? []
    const root = info()?.root
    const loaded = root !== undefined && pluginRuntime.projects().includes(root)
    const { data, error } = await send(action).catch((error: unknown) => ({ data: undefined, error }))
    setStore("busy", false)
    if (!data) {
      const changed = changedInfo(error)
      if (changed) return show(changed, CHANGED)
      return setStore("notice", "That did not work. Nothing was changed. Try again.")
    }
    void sync.trust.refresh(target())
    // The user may have gone on to another dialog.
    if (!refs.gone) dialog.clear("user")
    if (action === "decline") return
    const plugins = items.some((item) => item.kind === "tui_plugin")
    const replying = Object.values(sync.data.session_status).some((status) => status.type !== "idle")
    toast.show({
      variant: "info",
      duration: 8000,
      message: [
        action === "revoke" ? "Trust removed." : action === "trust" ? "Trusted." : "Reopening the project.",
        action !== "revoke" && replying && "This applies when the running reply has finished.",
        action === "trust" && plugins && "Restart Jolli Code to load its terminal plugins.",
        action === "revoke" && loaded && "Restart Jolli Code to stop its terminal plugins.",
      ]
        .filter(Boolean)
        .join(" "),
    })
  }

  const move = (offset: number) => setStore("active", (store.active + offset + actions().length) % actions().length)
  const key = (key: string, desc: string, cmd: () => void) => ({ key, desc, group: "Dialog", cmd })
  useBindings(() => ({
    bindings: [
      key("return", "Confirm dialog selection", () => void run(actions()[store.active])),
      key("left", "Previous dialog option", () => move(-1)),
      key("right", "Next dialog option", () => move(1)),
      key("tab", "Next dialog option", () => move(1)),
      key("up", "Scroll up", () => refs.scroll?.scrollBy(-1)),
      key("down", "Scroll down", () => refs.scroll?.scrollBy(1)),
      key("pageup", "Scroll up", () => refs.scroll?.scrollBy(-height())),
      key("pagedown", "Scroll down", () => refs.scroll?.scrollBy(height())),
    ],
  }))

  return (
    <box paddingLeft={2} paddingRight={2} gap={1}>
      <box flexDirection="row" justifyContent="space-between" gap={2}>
        <text attributes={TextAttributes.BOLD} fg={theme.text}>
          {title()}
        </text>
        <text flexShrink={0} fg={theme.textMuted} onMouseUp={() => dialog.clear("user")}>
          esc
        </text>
      </box>
      <text fg={theme.textMuted}>
        {ProjectTrustText.printable(abbreviateHome(target()?.directory ?? "", paths.home))}
      </text>
      <Show when={store.notice}>
        <text fg={theme.warning} wrapMode="word">
          {store.notice}
        </text>
      </Show>
      <Show when={info()?.items.length}>
        <scrollbox height={Math.min(height(), store.rows)} ref={(ref: ScrollBoxRenderable) => (refs.scroll = ref)}>
          <box
            onSizeChange={function (this: BoxRenderable) {
              setStore("rows", Math.max(1, this.height))
            }}
          >
            <For each={info()?.items}>
              {(item) => (
                <box flexDirection="row" gap={1}>
                  <text width={16} flexShrink={0} fg={theme.textMuted}>
                    {KINDS[item.kind]}
                  </text>
                  <text flexGrow={1} flexShrink={1} fg={theme.text} wrapMode="word">
                    {ProjectTrustText.printable(item.detail ?? item.path)}
                    <Show when={item.detail}>
                      <span style={{ fg: theme.textMuted }}> ({ProjectTrustText.printable(item.path)})</span>
                    </Show>
                  </text>
                </box>
              )}
            </For>
          </box>
        </scrollbox>
      </Show>
      <box>
        <For each={text()}>
          {(line) => (
            <text fg={theme.textMuted} wrapMode="word">
              {line}
            </text>
          )}
        </For>
      </box>
      <box flexDirection="row" justifyContent="flex-end" gap={1} paddingBottom={1}>
        <For each={actions()}>
          {(action, index) => (
            <box
              paddingLeft={1}
              paddingRight={1}
              backgroundColor={index() === store.active ? theme.primary : undefined}
              onMouseUp={() => void run(action)}
            >
              <text fg={index() === store.active ? theme.selectedListItemText : theme.textMuted}>
                {ACTIONS[action]}
              </text>
            </box>
          )}
        </For>
      </box>
    </box>
  )
}

function changedInfo(error: unknown) {
  if (typeof error !== "object" || error === null || !("trust" in error)) return
  if (ProjectTrustPrompt.supported(error.trust)) return error.trust as ProjectTrustInfo
}

function problem(info: ProjectTrustInfo | undefined) {
  const file = ProjectTrustText.printable(info?.problem?.path ?? "its files")
  if (info?.problem?.reason === "too_large")
    return `It has too much content to check (more than 2,000 files or 20 MB). The check stopped at ${file}.`
  if (info?.problem?.reason === "database") return "Your saved decisions could not be read."
  return `Jolli Code could not read ${file}.`
}
