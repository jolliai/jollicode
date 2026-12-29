import type { ProjectTrustReport } from "@opencode/client"
import { ProjectTrustPrompt } from "@opencode/util/project-trust-prompt"
import { ProjectTrustText } from "@opencode/util/project-trust-text"
import { TextAttributes, type BoxRenderable, type ScrollBoxRenderable } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { createEffect, createMemo, createResource, For, on, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useClient } from "../context/client"
import { useEvent } from "../context/event"
import { Keymap } from "../context/keymap"
import { useLocation } from "../context/location"
import { useTheme } from "../context/theme"
import { useDialog } from "../ui/dialog"
import { useToast } from "../ui/toast"

const KINDS: Record<string, string> = {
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

export function useTrustPrompt() {
  const client = useClient()
  const location = useLocation()
  const dialog = useDialog()
  const event = useEvent()
  const prompt = ProjectTrustPrompt.create()
  const directory = createMemo(() => location.current?.directory)
  const [result, { refetch }] = createResource(directory, async (directory) => {
    const response = await client.api.experimental.projectTrust.get({ location: { directory } }).catch(() => undefined)
    if (response && ProjectTrustPrompt.supported(response.data)) return { directory, info: response.data }
  })
  const answer = createMemo(() => (result()?.directory === directory() ? result() : undefined))
  function refresh() {
    const current = directory()
    if (!current) return
    prompt.loaded(current)
    void refetch()
  }
  onCleanup(
    event.on("experimental.projectTrust.updated", (_, meta) => {
      if (meta.directory === directory()) refresh()
    }),
  )
  onCleanup(
    event.on("location.shutdown", (_, meta) => {
      if (meta.directory === directory()) refresh()
    }),
  )
  onCleanup(client.event.on("server.connected", refresh))
  function open(asking = false) {
    const current = directory()
    if (!current) return
    dialog.replace(
      () => (
        <DialogTrust
          directory={current}
          answer={answer}
          asking={asking}
          refresh={refresh}
          onRevoke={(fingerprint) => prompt.dismissed(current, fingerprint)}
        />
      ),
      () => {
        const fingerprint = answer()?.info.fingerprint
        if (asking && fingerprint) prompt.dismissed(current, fingerprint)
      },
    )
  }
  createEffect(() => {
    const next = answer()
    if (next && !result.loading && !dialog.stack.length && prompt.ask(next.directory, next.info)) open(true)
  })
  return { open, info: () => answer()?.info }
}

export function DialogTrust(props: {
  directory: string
  answer: () => { directory: string; info: ProjectTrustReport } | undefined
  asking: boolean
  refresh: () => void
  onRevoke: (fingerprint: string) => void
}) {
  const client = useClient()
  const dialog = useDialog()
  const location = useLocation()
  const toast = useToast()
  const dimensions = useTerminalDimensions()
  const theme = useTheme()
  const answer = props.answer
  const refs: { scroll?: ScrollBoxRenderable; hold?: ReturnType<typeof setTimeout>; gone?: boolean } = {}
  const [store, setStore] = createStore({
    // Replaced as a whole and never merged, because the user decides about exactly what is on screen.
    shown: { info: undefined as ProjectTrustReport | undefined },
    // The first action is the default, and never the one that runs anything.
    active: 0,
    notice: "",
    busy: false,
    held: false,
    rows: 1,
  })
  const show = (info: ProjectTrustReport, notice = "") => {
    clearTimeout(refs.hold)
    setStore({ shown: { info }, active: 0, notice, held: true })
    refs.hold = setTimeout(() => setStore("held", false), HOLD_MS)
  }

  onMount(() => dialog.setSize("large"))
  onCleanup(() => {
    refs.gone = true
    clearTimeout(refs.hold)
  })

  createEffect(() => {
    if (location.current?.directory !== props.directory) dialog.clear()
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
        return store.notice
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

  const run = async (action: Action) => {
    if (store.busy) return
    if (action === "close") return dialog.clear()
    if ((action === "trust" || action === "reopen") && store.held) return
    const fingerprint = info()?.fingerprint
    if (!fingerprint && action !== "revoke") return
    const api = client.api.experimental.projectTrust
    const location = { directory: props.directory }
    setStore("busy", true)
    // The update can arrive before the response, and must not bring up the question again.
    if (action === "revoke" && fingerprint) props.onRevoke(fingerprint)
    const request =
      action === "revoke"
        ? api.revoke({ location })
        : action === "decline"
          ? api.decide({ location, fingerprint: fingerprint!, decision: "declined" })
          : action === "reopen"
            ? api.decide({ location, fingerprint: fingerprint!, decision: "trusted" })
            : client.interactiveTrust
              ? client.interactiveTrust({ location, fingerprint: fingerprint!, decision: "trusted" })
              : Promise.reject(new Error("Run jollicode trust in a local terminal to approve this project."))
    await request
      .then(() => {
        if (!refs.gone) dialog.clear()
      }, toast.error)
      .finally(() => {
        setStore("busy", false)
        props.refresh()
      })
  }

  const move = (offset: number) => setStore("active", (store.active + offset + actions().length) % actions().length)
  const key = (key: string, desc: string, cmd: () => void) => ({ bind: key, title: desc, group: "Dialog", run: cmd })
  Keymap.createLayer(() => ({
    mode: "modal",
    commands: [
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
        <text attributes={TextAttributes.BOLD} fg={theme.text.base}>
          {title()}
        </text>
        <text flexShrink={0} fg={theme.text.muted} onMouseUp={() => dialog.clear()}>
          esc
        </text>
      </box>
      <text fg={theme.text.muted}>{ProjectTrustText.printable(props.directory)}</text>
      <Show when={store.notice}>
        <text fg={theme.text.feedback.warning.base} wrapMode="word">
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
                  <text width={16} flexShrink={0} fg={theme.text.muted}>
                    {KINDS[item.kind]}
                  </text>
                  <text flexGrow={1} flexShrink={1} fg={theme.text.base} wrapMode="word">
                    {ProjectTrustText.printable(item.detail ?? item.path)}
                    <Show when={item.detail}>
                      <span style={{ fg: theme.text.muted }}> ({ProjectTrustText.printable(item.path)})</span>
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
            <text fg={theme.text.muted} wrapMode="word">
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
              backgroundColor={index() === store.active ? theme.background.action.primary.focused : undefined}
              onMouseUp={() => void run(action)}
            >
              <text
                fg={index() === store.active ? theme.text.action.primary.focused : theme.text.action.secondary.base}
              >
                {ACTIONS[action]}
              </text>
            </box>
          )}
        </For>
      </box>
    </box>
  )
}

function problem(info: ProjectTrustReport | undefined) {
  if (info?.problem?.reason === "too_large") return `It has too much content to check (more than 2,000 files or 20 MB).`
  if (info?.problem?.reason === "database") return "Your saved decisions could not be read."
  return `Jolli Code could not read the project files.`
}
