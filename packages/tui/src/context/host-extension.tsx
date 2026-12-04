// JOLLI: host-internal extension points that a builtin feature plugin fills in. This is not plugin SDK
// surface: upstream components read these hooks at a handful of call sites through `useHostExtension`
// from the client context, and with no registration every hook is absent and the host behaves as upstream.
import { createMemo, createSignal } from "solid-js"

export type SubmitBlockerInput = {
  readonly sessionID?: string
  readonly mode: "normal" | "shell"
  /** The model the prompt would use, when one is selected. */
  readonly model?: { readonly providerID: string; readonly modelID: string }
}

export type SessionStartInput = {
  readonly location: { readonly directory: string; readonly workspaceID?: string }
  readonly agent: string
  readonly model: { readonly providerID: string; readonly id: string; readonly variant?: string }
  /** Takes a session ID requested on the command line, if any. */
  readonly takeID: () => string | undefined
  /** Gives a taken command-line ID back when the start was refused, so a later attempt can still use it. */
  readonly restoreID: (id: string) => void
  /** Whether the student typed and sent this prompt themselves, rather than a startup or program submission. */
  readonly interactive: boolean
}

export type HostExtensionHooks = {
  /**
   * Starts the next session elsewhere before the prompt is sent, for example on a course gateway. Returns
   * undefined synchronously to leave the session to the host. The promise resolves to the ID of a session the
   * data layer already holds, or to undefined after the extension has told the user why it could not start.
   */
  readonly sessionStart?: (input: SessionStartInput) => Promise<string | undefined> | undefined
  /** Handles Enter on an empty home composer, for example an assistant that opens the conversation itself. */
  readonly emptySubmit?: (input: SessionStartInput) => Promise<boolean> | undefined
  /** Whether a model may be offered and selected; a course grant narrows the catalogue. */
  readonly modelFilter?: (model: { readonly providerID: string; readonly modelID: string }) => boolean
  /**
   * Narrows where the model a student picks for a new session is remembered, such as per course assistant, so a
   * pick made under one scope does not follow the student into another. Undefined keeps the host's own scope.
   */
  readonly modelSelectionScope?: () => string | undefined
  /** The model a new session should start with ahead of remembered picks, such as a course assistant's default. */
  readonly preferredModel?: () => { readonly providerID: string; readonly modelID: string } | undefined
  /** What the model chip says while no model is selected. */
  readonly emptyModelLabel?: () => { readonly provider: string; readonly model: string } | undefined
  /** A message explaining why the prompt cannot be sent, or undefined to let it through. Runs before the model check. */
  readonly submitBlocker?: (input: SubmitBlockerInput) => string | undefined
  /** Replaces the default `/connect` action, for example to open one integration directly. Return false to fall back. */
  readonly connect?: () => boolean
}

export type HostExtension = {
  readonly hooks: () => HostExtensionHooks
  readonly register: (hooks: HostExtensionHooks) => () => void
}

/** Created by the client context, so every consumer below it shares one registry without another provider. */
export function createHostExtension(): HostExtension {
  const [entries, setEntries] = createSignal<readonly HostExtensionHooks[]>([])
  // Later registrations win per hook, so a reloaded plugin replaces its earlier generation. Merged once per change:
  // the model checks read the hooks for every model in a catalogue.
  const hooks = createMemo(() => Object.assign({}, ...entries()) as HostExtensionHooks)
  return {
    hooks,
    register(hooks) {
      setEntries((current) => [...current, hooks])
      return () => setEntries((current) => current.filter((entry) => entry !== hooks))
    },
  }
}

/** What a component sees outside a client context, as in isolated tests: no hooks at all. */
export const emptyHostExtension: HostExtension = { hooks: () => ({}), register: () => () => {} }
