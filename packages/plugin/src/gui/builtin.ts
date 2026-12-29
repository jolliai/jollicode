// The parts of the SDK only the app's built-in plugins use, for workspace imports only: `tsconfig.build.json` leaves it
// out of `dist`, and `script/pack.ts` exports it as `null`. Public SDK modules never import it.

import type { OpenCodeClient, SessionInfo } from "@opencode/client/promise"
import type { Schema } from "effect"
import type { Context } from "./context.js"
import {
  Registry,
  type Catalog,
  type Cleanup,
  type Contract,
  type Messages,
  type Persisted,
  type StoreDeclaration,
  type StoreFrom,
} from "./core.js"
import type { Desktop, Layout, Locale, OpenOptions, SessionRef, StorageScope, StoreOptions } from "./host-apis.js"
import type { MainContext } from "./main.js"
import type { Command, IconName, Panel, PanelTab, SlotMap } from "./registries.js"
import { type JSX } from "solid-js"

/** Receives a person's activation of an application link on the desktop session screen. Unlike Links.open, this
 * registry is not a programmatic way to open a URL.
 * @example
 * ```ts
 * ctx.add(BuiltinAppLink, { review: (href) => review(href) })
 * ```
 */
export const BuiltinAppLink = Registry.define<{
  /** Reviews the target; never launches the address directly.
   * @param href - The written target, not the link's label.
   */
  review(href: string): void
}>("app-link")

/**
 * Runs fn when the main thread is idle (a short timeout where requestIdleCallback is missing, e.g. Safari). Load lazy
 * chunks this way from setup, so they are compiled before a session first opens.
 *
 * @param fn - The work to run.
 * @returns Cancels it if it has not run.
 *
 * @example
 * ```ts
 * const Page = lazy(() => import("./page"))
 * onCleanup(onIdle(() => void Page.preload()))
 * ```
 */
export function onIdle(fn: () => void) {
  if (typeof requestIdleCallback !== "undefined") {
    const id = requestIdleCallback(fn)

    return () => cancelIdleCallback(id)
  }

  const id = setTimeout(fn, 200)

  return () => clearTimeout(id)
}

/** Work a built-in finishes before the host sends a prompt or a command to a session. */
export interface BuiltinPromptGate {
  /**
   * Called each time the host is about to send a prompt or a command to a session, once the server has created the
   * session and before the request goes out. Return at once when there is nothing to prepare, and wait only for work
   * that is in flight and can still succeed: the composer takes no other send meanwhile. The host waits for every
   * gate at the same time, for at most one second, then sends whatever they did; a gate that throws or rejects is
   * ignored. The prompt already shows in the conversation while the host waits, and Stop cancels it. Only a plugin
   * that ships with the app is asked: the host ignores a gate any other plugin adds.
   *
   * @param input - The session the prompt goes to, mounted or not, and a signal that aborts when the host stops
   *   waiting.
   */
  ready(input: {
    /** The session the prompt goes to. It may not be routed or mounted yet, as when a draft sends its first prompt. */
    readonly session: SessionRef
    /** Aborts when the host stops waiting: every gate settled, or the second passed. */
    readonly signal: AbortSignal
  }): Promise<void> | void
}

/**
 * Gates the host waits for before it sends a prompt or a command to a session. Use it for what the session's first
 * step must already find, such as a desktop attachment that adds tools; never for work that can finish later.
 *
 * @example
 * ```ts
 * ctx.add(BuiltinPromptGate, { ready: ({ session, signal }) => attach(session, signal) })
 * ```
 */
export const BuiltinPromptGate = Registry.define<BuiltinPromptGate>("prompt-gate")

/** A new-session draft, as a `BuiltinComposerPolicy` sees it. */
export type BuiltinDraftTarget = {
  /** Marks a draft. */
  readonly type: "draft"
  /** The server key. */
  readonly server: string
  /** The draft's id. */
  readonly draftID: string
  /** The directory the session starts in, or undefined while a new worktree is still to be made. */
  readonly directory: string | undefined
  /** The project's root. A new worktree is made from it, so its settings stand for the worktree's until it exists. */
  readonly project: string
}

/** An existing session's composer, as a `BuiltinComposerPolicy` sees it. */
export type BuiltinSessionTarget = {
  /** Marks a session. */
  readonly type: "session"
  /** The server key. */
  readonly server: string
  /** The session's id. */
  readonly sessionID: string
  /** The session's directory. */
  readonly directory: string
}

/** The composer a `BuiltinComposerPolicy` answers for: a new-session draft, or an existing session. */
export type BuiltinComposerTarget = BuiltinDraftTarget | BuiltinSessionTarget

/** A model, by provider and model id. */
export type BuiltinModelKey = {
  /** The provider's id. */
  readonly providerID: string
  /** The model's id within the provider. */
  readonly modelID: string
}

/** What `BuiltinComposerPolicy.metadata` is asked about. */
export type BuiltinDraftCreate = {
  /** The draft, with the directory its session is created in. */
  readonly target: BuiltinDraftTarget
  /** The model the session starts with. */
  readonly model: BuiltinModelKey
  /** Whether the person picked that model, rather than it resolving to a default. */
  readonly explicit: boolean
}

/** What `BuiltinComposerPolicy.blocked` is asked about. */
export type BuiltinComposerSend = {
  /** The composer the send comes from. */
  readonly target: BuiltinComposerTarget
  /** The composer's model, or undefined while none resolves. */
  readonly model: BuiltinModelKey | undefined
  /** Whether the person picked that model, rather than it resolving to a default. Always true for a session. */
  readonly explicit: boolean
  /** A prompt, or a shell command. */
  readonly mode: "normal" | "shell"
  /** The text about to be sent. */
  readonly text: string
}

/** What `BuiltinComposerPolicy.allows` is asked about. */
export type BuiltinComposerModel = {
  /** The composer offering the model. */
  readonly target: BuiltinComposerTarget
  /** The model. */
  readonly model: BuiltinModelKey
}

/**
 * Rules a built-in sets for the composer: what a draft's session is created with, when a send must wait, and which
 * models it may pick. One contribution owns them; the host asks only a plugin that ships with the app, and without one
 * every rule lets the composer behave as it does on its own. Every member is optional and read reactively.
 */
export interface BuiltinComposerPolicy {
  /**
   * Metadata the draft's session is created with, as `session.create` takes it.
   *
   * @param input - The draft, the model it starts with, and whether the person picked that model.
   * @returns The metadata, or undefined for none.
   */
  metadata?(input: BuiltinDraftCreate): SessionInfo["metadata"]
  /**
   * Why a send must not go out yet. The host shows the reason and keeps the draft; it asks before its own checks.
   *
   * @param input - The composer, its model, and what is about to be sent.
   * @returns The reason, or undefined to let the send go on.
   */
  blocked?(input: BuiltinComposerSend): string | undefined
  /**
   * Whether the composer may offer and pick a model. The model picker, favorites and recent lists leave the others
   * out, and a model resolved for a draft must pass it.
   *
   * @param input - The composer and the model.
   */
  allows?(input: BuiltinComposerModel): boolean
  /**
   * The model a draft starts with when the person has not picked one, ahead of the agent's own default.
   *
   * @param target - The draft.
   * @returns The model, or undefined to keep the host's order.
   */
  preferred?(target: BuiltinDraftTarget): BuiltinModelKey | undefined
  /**
   * What `/connect` runs instead of the host's provider dialog, such as a sign-in with checks of its own; undefined to
   * show every provider.
   */
  connect?(): (() => void) | undefined
}

/**
 * The composer rules a built-in sets; see `BuiltinComposerPolicy`.
 *
 * @example
 * ```ts
 * ctx.add(BuiltinComposerPolicy, { allows: ({ model }) => model.providerID.startsWith("school-") })
 * ```
 */
export const BuiltinComposerPolicy = Registry.define<BuiltinComposerPolicy>("composer-policy")

/**
 * Another source for Home's session list, active while a built-in narrows it, such as to one course. While active,
 * Home reads `load` page by page, up to as many sessions as its own query reads, instead of that query, and shows and
 * searches what it read together with the live sessions `matches` accepts. It clears its project selection when the
 * scope becomes active, and calls `projectSelected` when the person picks a project. One contribution owns it; the
 * host asks only a plugin that ships with the app.
 */
export interface BuiltinSessionScope {
  /**
   * A key naming the scope active on a server, such as a course id, or undefined while Home lists sessions as usual.
   * Home loads the list again when it changes. Reactive.
   *
   * @param server - The server key.
   */
  active(server: string): string | undefined
  /**
   * One page of the scope's root sessions, newest first.
   *
   * @param input - The server, the scope the pages are read for, the page's cursor (undefined for the first page), and
   *   its size.
   * @param options - Aborts with the query.
   */
  load(input: BuiltinScopePage, options: BuiltinScopeLoadOptions): Promise<BuiltinScopeSessions>
  /**
   * Whether a session the app knows belongs in the scope; the live sessions Home merges into the list must pass it.
   *
   * @param server - The server key.
   * @param session - The session.
   */
  matches(server: string, session: SessionInfo): boolean
  /**
   * The person picked a project on Home, which replaces the scope: clear it.
   *
   * @param server - The server key.
   */
  projectSelected?(server: string): void
}

/** The page `BuiltinSessionScope.load` reads. */
export type BuiltinScopePage = {
  /** The server key. */
  readonly server: string
  /**
   * The scope's key, as `active` returned it when Home began reading: every page is read for it, even if the scope
   * changed meanwhile, so a page never mixes two scopes.
   */
  readonly scope: string
  /** The page's cursor, from the previous page; undefined for the first page. */
  readonly cursor?: string
  /** The most sessions the page holds. The scope may hold fewer and still give a next page. */
  readonly limit: number
}

/** A page `BuiltinSessionScope.load` answers. */
export type BuiltinScopeSessions = {
  /** The page's root sessions, newest first. */
  readonly data: readonly SessionInfo[]
  /** Reads the next page, or undefined on the last. */
  readonly next?: string
}

/** How `BuiltinSessionScope.load` runs. */
export type BuiltinScopeLoadOptions = {
  /** Aborts with the query that asked. */
  readonly signal?: AbortSignal
}

/**
 * Another source for Home's session list; see `BuiltinSessionScope`.
 *
 * @example
 * ```ts
 * ctx.add(BuiltinSessionScope, { active: () => course()?.code, load, matches: (_, session) => inCourse(session) })
 * ```
 */
export const BuiltinSessionScope = Registry.define<BuiltinSessionScope>("session-scope")

/**
 * Text a built-in puts before a session's title where the app shows it: the session header, Home's rows and the tab
 * labels. Edit fields keep the bare title. One contribution owns it; the host asks only a plugin that ships with the app.
 */
export interface BuiltinSessionLabel {
  /**
   * The text before the session's title, such as a course code, or undefined for none. The host joins them as
   * `prefix · title`. Reactive.
   *
   * @param server - The server key.
   * @param session - The session.
   */
  prefix(server: string, session: SessionInfo): string | undefined
}

/**
 * The prefix a built-in gives session titles; see `BuiltinSessionLabel`.
 *
 * @example
 * ```ts
 * ctx.add(BuiltinSessionLabel, { prefix: (_, session) => courseCodeOf(session) })
 * ```
 */
export const BuiltinSessionLabel = Registry.define<BuiltinSessionLabel>("session-label")

/** Whether a built-in draws the vertical sidebar in place of the app's own rows; see `BuiltinSidebar`. */
export interface BuiltinSidebar {
  /**
   * True while the built-in's sidebar content shows. The host leaves out its Home, search and new-session rows and the
   * open tabs only then, so the sidebar is never left empty. Reactive.
   */
  active(): boolean
  /**
   * Opens the neighboring record in this sidebar's displayed order, including every record kind and current filter.
   * The host's previous/next session commands and shortcuts call it while this sidebar is active. Wrap at either
   * end, choose the first or last record when none is selected, and do nothing for an empty list. Leave unset to
   * retain the host's open-tab navigation. Use the sidebar's list order when its view is unmounted.
   *
   * @param offset - `-1` opens the previous record; `1` opens the next record.
   */
  navigate?(offset: -1 | 1): void
}

/**
 * The built-in that takes over the vertical sidebar when its brand asks for it (`Brand.builtinSidebar`).
 *
 * @example
 * ```ts
 * ctx.add(BuiltinSidebar, { active: () => signedIn() })
 * ```
 */
export const BuiltinSidebar = Registry.define<BuiltinSidebar>("sidebar")

/** A `Command` with the fields only built-ins set. */
export interface BuiltinCommand extends Command {
  /**
   * Published command id whose shortcut this command shares, e.g. `tab.close` for a command that closes a tab inside
   * its `scope`. The command takes that command's custom shortcut, or `bind` while it has none, and Settings >
   * Shortcuts lists only that command. Pair it with `scope`, so the shared shortcut reaches this command only there.
   */
  readonly follows?: string
}

/**
 * The `Command` registry, with the fields only built-ins set. The host reads every command through it.
 *
 * @example
 * ```ts
 * ctx.add(BuiltinCommand, { id: "close", title: ctx.t("close"), follows: "tab.close", scope: SCOPE, run: close })
 * ```
 */
export const BuiltinCommand = Registry.define<BuiltinCommand>("command")

/** A `PanelTab` with the fields only built-ins set. */
export interface BuiltinPanelTab extends PanelTab {
  /**
   * Renders before the tabs in stored order. Opening it also stores it first and leaves the preview tab open, so
   * closing it selects the first remaining tab. Fallback selection takes a `first` tab after the regular tabs and
   * before a pinned tab.
   */
  readonly first?: boolean
  /** Stable DOM ids for the trigger and the tab panel. */
  readonly dom?: {
    /** The trigger's id. */
    readonly tab?: string
    /** The tab panel's id. */
    readonly panel?: string
  }
}

/** A `Panel` with the fields only built-ins set. */
export interface BuiltinPanel extends Panel {
  /**
   * Stored tab keys from before plugins (e.g. "review"), or from this plugin's earlier id, mapped to this panel's tab
   * ids. The host rewrites them once.
   */
  readonly legacy?: Readonly<Record<string, string>>
  /**
   * Lists the panel's tabs, as `Panel.list` does; a tab may set the built-in fields.
   *
   * @param input - A session getter, the constant owning screen and this call's stored tab ids.
   */
  list(input: Parameters<Panel["list"]>[0]): readonly BuiltinPanelTab[]
}

/**
 * The `Panel` registry, with the fields only built-ins set. The host reads every panel through it.
 *
 * @example
 * ```ts
 * ctx.add(BuiltinPanel, { id: "main", region: "side", legacy: { review: "main" }, list, render })
 * ```
 */
export const BuiltinPanel = Registry.define<BuiltinPanel>("panel")

/** The slots of `SlotMap`, and those only built-ins fill. */
export interface BuiltinSlotMap extends SlotMap {
  /** Actions at the end of the session's location bar when the timeline header is hidden in the narrow layout. */
  readonly "session.narrow.header": Pick<SlotMap["session.header"], "session">
  /** Items after Copy branch name in the branch submenu. Only rendered for a named branch with an owning screen. */
  readonly "session.location.branch.menu": SlotMap["session.location.menu"]
  /** Items after the host's copy and reveal actions in the session directory's path submenu. Requires an owning screen. */
  readonly "session.location.path.menu": SlotMap["session.location.menu"]
  /**
   * Replaces the project menu's current location row; one contribution owns it. Without one the host shows a static
   * row.
   */
  readonly "session.location.workspace": SlotMap["session.location.menu"] & {
    /** The current worktree name, or the localized label for the local repository. */
    readonly label: string
    /** The location icon: monitor for the local repository, worktree for a worktree. */
    readonly icon: IconName
  }
  /**
   * Across the top of the side panel's New tab view, full width, above its launchers. A tab that opens in the view's
   * pane from here replaces the New tab, as a launcher's does.
   */
  readonly "session.panel.new": NewTabSlotInput
  /** In the side panel's New tab view, under its launchers and above the recently closed tabs. */
  readonly "session.panel.new.list": NewTabSlotInput
  /** Above a new-session draft's composer, full width. Each draft tab renders its own copy. */
  readonly "draft.composer": BuiltinDraftSlotInput
  /**
   * Sections at the top of the vertical sidebar, above its session list, in `order`. The contribution draws its own
   * heading and keeps its own collapsed state. Nothing renders while the tabs are horizontal.
   */
  readonly "sidebar.section": {}
  /** Below the last rendered answer row of a completed prompt, in either timeline presentation. */
  readonly "session.answer.end": Pick<SlotMap["session.header"], "session" | "screen"> & {
    /** The user message whose completed response this row ends. */
    readonly userMessageID: string
  }
  /**
   * The bottom of the vertical sidebar, below the open tabs and outside their scrolling, such as who is signed in. Nothing
   * renders while the tabs are horizontal.
   */
  readonly "sidebar.footer": {}
  /** Across the top of Home, above its session list. */
  readonly "home.header": {
    /** The server Home lists the sessions of. Reactive. */
    readonly server: string | undefined
  }
}

/** What the `draft.composer` slot passes to `render`. */
export type BuiltinDraftSlotInput = {
  /** The server key the draft creates its session on. */
  readonly server: string
  /** The draft's id, stable while its tab lives. Key per-draft state by it: several drafts can be open at once. */
  readonly draftID: string
  /** The directory the session starts in, or undefined while a new worktree is still to be made. Reactive. */
  readonly directory: string | undefined
  /**
   * The project's root. A new worktree is made from it, so its settings stand for the worktree's until it exists.
   * Reactive.
   */
  readonly project: string
}

/** What the slots of the side panel's New tab view pass to `render`. */
export type NewTabSlotInput = SlotMap["session.panel.end"] & {
  /**
   * Makes the plugin's next tab open in this New tab's pane. Call it just before opening the tab.
   *
   * @param plugin - The plugin's id, `ctx.id`.
   */
  target(plugin: string): void
  /**
   * Hands the view the control that takes the keyboard when the person opens this New tab, such as an address field.
   * Call it once the control is in the document; the returned function takes it back, as when the control goes.
   *
   * @param control - Focuses the control.
   */
  autofocus(control: {
    /** Gives the control the keyboard. */
    focus(): void
  }): () => void
}

/** A `Slot` that may also fill the slots only built-ins use. */
export type BuiltinSlot = {
  [At in keyof BuiltinSlotMap]: {
    /** The slot; see `BuiltinSlotMap`. */
    readonly at: At
    /** Slot contents render in ascending order. Defaults to 0. */
    readonly order?: number
    /**
     * Renders the content once; its own reactivity updates it.
     *
     * @param input - The slot's input.
     */
    render(input: BuiltinSlotMap[At]): JSX.Element
  }
}[keyof BuiltinSlotMap]

/**
 * The `Slot` registry, with the slots only built-ins fill. The host reads every slot through it.
 *
 * @example
 * ```ts
 * ctx.add(BuiltinSlot, { at: "session.location.workspace", render: (input) => <Row {...input} /> })
 * ```
 */
export const BuiltinSlot = Registry.define<BuiltinSlot>("slot")

/**
 * An older home of a built-in's window value, imported once into a store that has no value yet: a `StoreFrom` key, or
 * a part of a shared app key, chosen by `pick`. The older home keeps its copy until the store is removed; a key it
 * picks a part of stays for its other owners, while the store keeps a marker that blocks the import.
 *
 * @example
 * ```ts
 * BuiltinStore.global(Prefs, { projectExpanded: true }, {
 *   key: "settings.v3",
 *   pick: (value: { sessionSummary?: unknown } | null) => value?.sessionSummary,
 * })
 * ```
 */
export type BuiltinStoreFrom =
  | StoreFrom
  | {
      /** The raw stored key that holds the older value. */
      readonly key: string
      /**
       * For session scope: `key` is a global key (e.g. "layout") whose field `sessions` holds every session's
       * state by the host's session key. pick receives only this session's entry, or undefined.
       */
      readonly sessions?: string
      /**
       * Returns the part of the older JSON this store keeps, or undefined for none. The store decodes it as it decodes
       * a stored value (see `StoreDeclaration.schema`). With `pick`, the older key stays for its other owners.
       *
       * @param value - The older key's parsed JSON, or null when it is missing; with `sessions`, this session's entry
       *   or undefined.
       */
      // SAFETY: the older value is stored JSON with no schema of its own; the store decodes what pick returns.
      // oxlint-disable-next-line anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns -- see SAFETY above
      pick(value: unknown): unknown
    }

/** A `StoreDeclaration` whose older homes may be parts of shared app keys. Build one with `BuiltinStore`. */
export interface BuiltinStoreDeclaration<
  S extends StoreDeclaration["schema"] = StoreDeclaration["schema"],
  Scope extends "global" | "session" = "global" | "session",
> extends StoreDeclaration<S, Scope> {
  /** Older homes the value is imported from once, in place of `from`. See `BuiltinStoreFrom`. */
  readonly builtinFrom?: BuiltinStoreFrom | readonly BuiltinStoreFrom[]
}

/**
 * Declares a built-in's window state, as `Store` does, with older homes that may be parts of shared app keys.
 *
 * @example
 * ```ts
 * stores: { seen: BuiltinStore.global(Seen, {}, "highlights.v1") }
 * ```
 */
export const BuiltinStore = {
  /**
   * One value for the app, as `Store.global`.
   *
   * @param schema - Decodes the stored JSON; an object schema.
   * @param initial - The value before anything is stored.
   * @param from - Older homes to import the value from once.
   */
  global: <S extends StoreDeclaration["schema"]>(
    schema: S,
    initial: NoInfer<S["Type"]>,
    from?: BuiltinStoreFrom | readonly BuiltinStoreFrom[],
  ): BuiltinStoreDeclaration<S, "global"> => ({ scope: "global", schema, initial, builtinFrom: from }),
  /**
   * One value per session, as `Store.session`.
   *
   * @param schema - Decodes the stored JSON; an object schema.
   * @param initial - The value before anything is stored.
   * @param from - Older homes to import the value from once; `{ key, sessions, pick }` reads one session's entry of a
   *   global key.
   */
  session: <S extends StoreDeclaration["schema"]>(
    schema: S,
    initial: NoInfer<S["Type"]>,
    from?: BuiltinStoreFrom | readonly BuiltinStoreFrom[],
  ): BuiltinStoreDeclaration<S, "session"> => ({ scope: "session", schema, initial, builtinFrom: from }),
}

/** What `BuiltinStorage.store` opens: `StoreOptions` whose older homes may be parts of shared app keys. */
export interface BuiltinStoreOptions<S extends Schema.ConstraintCodec<object, unknown>>
  extends Omit<StoreOptions<S>, "from"> {
  /** Older homes to import the value from once. See `BuiltinStoreFrom`. */
  readonly from?: BuiltinStoreFrom | readonly BuiltinStoreFrom[]
}

type WindowStorage = Context["storage"]

/** Window storage whose older homes may be parts of shared app keys. */
export interface BuiltinStorage extends WindowStorage {
  /**
   * Opens a store, as `Storage.store` does.
   *
   * @param key - The store's key in your namespace.
   * @param options - Its schema, initial value, scope and older homes.
   */
  store<S extends Schema.ConstraintCodec<object, unknown>>(
    key: string,
    options: BuiltinStoreOptions<S>,
  ): Persisted<S["Type"]>
  /**
   * Deletes the value, as `Storage.remove` does.
   *
   * @param key - The store's key in your namespace.
   * @param options - The store's scope and older homes.
   */
  remove(
    key: string,
    options?: {
      /** The store's scope. Defaults to `"global"`. */
      readonly scope?: StorageScope
      /** The store's `from`. */
      readonly from?: BuiltinStoreFrom | readonly BuiltinStoreFrom[]
    },
  ): void
}

/** `Desktop` with the abilities only built-ins use. */
export interface BuiltinDesktop extends Desktop {
  /**
   * Keeps the window focused for automation and debugging.
   *
   * @param enabled - Turns it on or off.
   */
  forceFocus(enabled: boolean): Promise<void>
  /**
   * Hands a file row's drag to the system, so the file drops into other apps (a file manager, a browser, a chat app)
   * as the file itself. Call it from `dragstart` after setting the drag's data: a drop back into the app reads as
   * that data, as the row's own drag would. The host cancels the event's drag when it hands it over; when the file is
   * gone by then, nothing is dragged. When the system drag ends, the event's target gets the `dragend` its cancelled drag
   * never fired. Windows desktop only: returns false elsewhere, and the event's own drag goes on.
   *
   * @param event - The row's `dragstart`.
   * @param path - The file's absolute path on this computer.
   * @returns Whether the system drag started in place of the event's.
   */
  dragOut(event: DragEvent, path: string): boolean
}

/** `OpenOptions` with the placement only built-ins use. */
export interface BuiltinOpenOptions extends OpenOptions {
  /**
   * With `tab: "append"` or `"select"`, the stored tab the new tab lands directly after, as `${plugin}:${tab id}`,
   * for a tab that belongs beside the one it came from. Defaults to the end of the strip, which is also where the tab
   * lands when the strip does not store that key. A tab the strip stores already does not move.
   */
  readonly after?: string
}

/** `Layout.draft`'s input, with the draft's id a built-in may name. */
export type BuiltinDraftInput = Parameters<Layout["draft"]>[0] & {
  /** The draft's id; a new one is made when absent. A draft already open under it stays as it is. */
  readonly draftID?: string
}

/** What `BuiltinLayout.home` shows. */
export type BuiltinHomeInput = {
  /** The server key whose sessions Home lists. */
  readonly server: string
  /** The project's directory, to list only its sessions; omit it to list the server's. */
  readonly directory?: string
}

/** `Layout` with the abilities only built-ins use. */
export interface BuiltinLayout extends Layout {
  /**
   * `Layout.open`, which can also place the tab after another one.
   *
   * @param key - `${plugin}:${tab id}`.
   * @param session - The session whose strip changes.
   * @param options - How the tab lands; see `BuiltinOpenOptions`.
   */
  open(key: string, session: SessionRef, options?: BuiltinOpenOptions): void
  /**
   * `Layout.draft`, which can also name the draft's id, so the caller can key its own state for the draft before the
   * tab opens.
   *
   * @param input - Where the draft runs, what it asks, and optionally its id; a new id is made when none is given.
   */
  draft(input: BuiltinDraftInput): void
  /**
   * Replaces the draft with a session on its server. Focuses the session if the draft is active. Does nothing if
   * the draft has already closed.
   *
   * @param draftID - The id the draft was opened with.
   * @param sessionID - The id of the session created from the draft.
   */
  completeDraft(draftID: string, sessionID: string): void
  /**
   * Replaces matching new-session drafts with empty drafts at the same locations and tab positions.
   * @param server - The server key whose drafts to reset.
   * @param matches - Selects which project directories to reset on that server.
   */
  resetDrafts(server: string, matches: (directory: string) => boolean): void
  /** Whether the current session row can fit a readable conversation beside the minimum side pane. */
  fitsSide(): boolean
  /**
   * Shows Home, listing one project's sessions when `directory` names it, or the server's sessions when it does not.
   *
   * @param input - The server, and the project's directory.
   */
  home(input: BuiltinHomeInput): void
  /**
   * Opens one of this built-in's pages. The shell adds a history entry so Back returns to the previous screen.
   * @param id - The id declared in `BuiltinPage`, as a single URL segment.
   * @param item - An optional item shown by that page.
   */
  page(id: string, item?: string): void
  /**
   * Runs an app command as the command palette does, e.g. `mcp.toggle` (the `/mcp` dialog). Does nothing when the
   * command is unavailable or disabled. App command ids are the app's own, not a plugin contract.
   *
   * @param id - The app command's id.
   */
  command(id: string): void
}

/** `Locale` with the abilities only built-ins use. */
export interface BuiltinLocale extends Locale {
  /**
   * Overrides the writing direction.
   *
   * @param direction - `ltr` or `rtl`.
   */
  setDirection(direction: "ltr" | "rtl"): void
}

/**
 * A full-window page registered by a built-in. The shell retains its own navigation and frames the page.
 * @example
 * ```ts
 * ctx.add(BuiltinPage, { id: "library", render: (input) => <Library item={input.item} /> })
 * ```
 */
export const BuiltinPage = Registry.define<{
  /** One URL segment, scoped to the owning plugin. */
  readonly id: string
  /**
   * Draws the page while its route is active. It is disposed when the route leaves the page.
   * @param input - The route parameters, updated as navigation within the page changes.
   */
  render(input: {
    /** The optional item segment, decoded by the host. */
    readonly item: string | undefined
  }): JSX.Element
}>("builtin-page")

/** The window context as the app's host builds it for every plugin, with the members only built-ins use. */
export interface BuiltinContext extends Context {
  /**
   * Provides a separate implementation to each consuming plugin instance. The host supplies its identity and lifetime.
   * @param token - A contract owned by this provider.
   * @param bind - Creates the implementation the named consumer alone receives, until its signal aborts.
   * @returns Withdraws the contract early.
   */
  provideFor<T>(token: Contract<T>, bind: (consumer: string, signal: AbortSignal) => T): Cleanup
  /** Desktop-only abilities, `forceFocus` included; undefined on the web. */
  readonly desktop: BuiltinDesktop | undefined
  /** The interface language and its writing direction, which `setDirection` overrides. */
  readonly locale: BuiltinLocale
  /** The session layout, with `command`. */
  readonly layout: BuiltinLayout
  /** Stores whose older homes may be parts of shared app keys. */
  readonly storage: BuiltinStorage
  /**
   * RPC calls over the server's local interactive channel, which carries the person's own input: the host proves the
   * call comes from this machine's user, and the server admits only the RPC methods that need that proof. Prompts and
   * permission replies are not offered here; they go through the host's own composer and docks.
   *
   * @param server - The server's key, `ServerRef.id`.
   * @returns The channel, or undefined when the server has none (the web app, a remote, SSH or WSL server).
   *
   * @example
   * ```ts
   * const channel = builtinContext(ctx).interactive(server.id)
   * if (channel) await channel.rpc.call({ rpcID: "tasks", method: "list", input: {} })
   * ```
   */
  interactive(server: string): BuiltinInteractive | undefined
  /**
   * Makes a server API request whose caller needs the raw response, for example a download or a polling header.
   * It uses the selected server's transport and authentication. It rejects unavailable servers and redirects.
   * @param server - The server's key, `ServerRef.id`.
   * @param path - An API path on this server, optionally with a query.
   * @param init - The method, headers, body and signal for this request.
   * @returns The response, including statuses other than 2xx.
   */
  serverFetch(server: string, path: `/api/${string}`, init?: RequestInit): Promise<Response>
  /**
   * The projects the person has opened on a server, as Home's project list shows them. The server's own locations,
   * such as its configuration folder, are not among them. Reactive.
   *
   * @param server - The server's key, `ServerRef.id`.
   * @returns The projects, or an empty list for a server the app does not list.
   *
   * @example
   * ```ts
   * const projects = builtinContext(ctx).projects(server.id)
   * ```
   */
  projects(server: string): readonly BuiltinProject[]
}

/** A project the person has opened, as `BuiltinContext.projects` lists it. */
export interface BuiltinProject {
  /** The project's root directory. */
  readonly worktree: string
  /** The person's own name for the project, when they gave it one. */
  readonly name?: string
}

/** A server's local interactive channel, as `BuiltinContext.interactive` offers it. */
export interface BuiltinInteractive {
  /** Calls an RPC method through the channel; the server refuses methods that do not require it. */
  readonly rpc: Pick<OpenCodeClient["rpc"], "call">
}

/**
 * The members only built-ins use, on a window context from setup or `usePlugin()`.
 *
 * @param ctx - The plugin's context.
 * @returns The same object, typed with the built-in members.
 *
 * @example
 * ```ts
 * const locale = builtinContext(usePlugin()).locale
 * locale.setDirection(locale.direction() === "rtl" ? "ltr" : "rtl")
 * ```
 */
export function builtinContext(ctx: Context): BuiltinContext {
  // SAFETY: the app's window host builds every context as a `BuiltinContext` (its HostApi factories are typed by it),
  // and built-ins run only in that host.
  return ctx as BuiltinContext
}

/**
 * An older home of a built-in's main store value, imported once while the store holds nothing. Where `from` takes a
 * list, it names several, newest first, and the first that holds a value is imported. The older home keeps its copy
 * until the store is removed.
 * - `{ settings, file? }`: a key of a desktop settings file, the app's own unless `file` names another.
 * - `{ state }`: a key of another main storage namespace.
 *
 * @example
 * ```ts
 * builtinMainContext(ctx).storage.store("keepScreenActive", {
 *   schema: Schema.Boolean,
 *   initial: false,
 *   from: { state: ["opencode.settings", "keepScreenActive"] },
 * })
 * ```
 */
export type MainStoreFrom =
  | {
      /** The key in the settings file, e.g. `ssh.servers`. */
      readonly settings: string
      /** Another settings file of the desktop app, e.g. `opencode.updater`. Defaults to the app's settings file. */
      readonly file?: string
    }
  | {
      /** The storage namespace and the key in it, e.g. `["opencode.settings", "keepScreenActive"]`. */
      readonly state: readonly [namespace: string, key: string]
    }

type MainStorage = MainContext["storage"]

/** Main storage with older homes a built-in's values are imported from once. */
export interface BuiltinMainStorage extends MainStorage {
  /**
   * Opens a store, as `Storage.store` does in main.
   *
   * @param key - The store's key in your namespace.
   * @param options - The store's options.
   */
  store<S extends Schema.ConstraintCodec<unknown, unknown>>(
    key: string,
    options: {
      /** Decodes the stored JSON; any schema. */
      readonly schema: S
      /** The value before anything is stored, and after `remove`. */
      readonly initial: S["Type"]
      /** Older homes to import the value from once, while the key holds nothing. See `MainStoreFrom`. */
      readonly from?: MainStoreFrom | readonly MainStoreFrom[]
    },
  ): Persisted<S["Type"], S["Type"]>
  /**
   * Deletes the value, so opening the key again reads its `initial`. Pass the store's `from`: every older home it names
   * is deleted too, so none is imported again.
   *
   * @param key - The store's key in your namespace.
   * @param options - The store's options.
   */
  remove(
    key: string,
    options?: {
      /** The store's `from`. */
      readonly from?: MainStoreFrom | readonly MainStoreFrom[]
    },
  ): void
}

/** The app process's lifetime. */
export interface Lifecycle {
  /**
   * Marks the app as quitting and disposes every plugin but the caller, then runs handoff (e.g. quitAndInstall) or
   * relaunches. The caller outlives shutdown until the handoff settles, and keeps running when it fails: the other
   * plugins start again, then the promise rejects, so the caller can retry at once. It also rejects when a restart is
   * already in progress or the app is quitting.
   *
   * @param handoff - Runs once the others are disposed; omit it to relaunch.
   *
   * @example
   * ```ts
   * await builtinMainContext(ctx).lifecycle.restart(() => updater.quitAndInstall())
   * ```
   */
  restart(handoff?: () => void | Promise<void>): Promise<void>
}

/** The main context as the desktop host builds it for every plugin, with the members only built-ins use. */
export interface BuiltinMainContext extends MainContext {
  /** Synchronous storage whose stores may import older homes. */
  readonly storage: BuiltinMainStorage
  /** Restarts the app, keeping this plugin through a handoff. */
  readonly lifecycle: Lifecycle
  /**
   * Resolves the full CLI command for a long-lived service, including any development arguments.
   * Call before stopping the old service. On packaged Windows this waits for a verified copy outside
   * the install directory. Rejects on failure, cancellation or timeout.
   *
   * @param signal - Cancels this caller's wait without interrupting shared staging.
   * @example
   * ```ts
   * const command = await builtinMainContext(ctx).resolveServiceCommand(ctx.signal)
   * ```
   */
  resolveServiceCommand(signal: AbortSignal): Promise<readonly string[]>
}

/**
 * The members only built-ins use, on a main context.
 *
 * @param ctx - The plugin's main context.
 * @returns The same object, typed with the built-in members.
 *
 * @example
 * ```ts
 * const lifecycle = builtinMainContext(ctx).lifecycle
 * ```
 */
export function builtinMainContext(ctx: MainContext): BuiltinMainContext {
  // SAFETY: the desktop host builds every main context as a `BuiltinMainContext` (it types the context it builds by
  // it), and built-ins run only in that host.
  return ctx as BuiltinMainContext
}

/**
 * A built-in's copy by locale: English inline, and other locales inline or as a loader the host calls when the user
 * picks that locale, so a built-in's translations load only when used. A loader that fails leaves English.
 *
 * @example
 * ```ts
 * i18n: builtinCatalog({ en, de: () => import("./i18n/de") })
 * ```
 */
export type BuiltinCatalog = {
  /** English, the source copy and the fallback for every key. */
  readonly en: Messages
} & {
  readonly [locale: string]:
    | Messages
    | (() => Promise<{
        /** The locale's messages. */
        readonly default: Messages
      }>)
}

/**
 * Declares a built-in's catalog with lazily loaded locales. Both hosts load a locale's loader when the user picks it;
 * a plugin bundle's catalog is checked to be inline.
 *
 * @param catalog - English inline, other locales inline or as loaders.
 * @returns The catalog, as `Plugin.define` takes it.
 */
export function builtinCatalog(catalog: BuiltinCatalog): Catalog {
  // SAFETY: both hosts read a catalog as `BuiltinCatalog` and call a locale's loader; only built-ins pass one.
  return catalog as Catalog
}
