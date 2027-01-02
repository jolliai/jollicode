import { createStore, type SetStoreFunction, type Store } from "solid-js/store"
import type { Platform } from "@/runtime/platform/platform"
import type { Prompt } from "@/composer/state"
import { Persist, persisted } from "@/runtime/persistence/storage"
import {
  clonePromptHistoryComments,
  prependHistoryEntry,
  removeHistoryEntry,
  type PromptHistoryComment,
  type PromptHistoryStoredEntry,
} from "./entry"
import { clonePrompt } from "../prompt-parts"
import { PromptHistoryState } from "../schema"

export type ComposerHistoryStore = {
  entries: (mode: "normal" | "shell") => PromptHistoryStoredEntry[]
  add: (prompt: Prompt, mode: "normal" | "shell", comments: PromptHistoryComment[]) => void
  remove: (prompt: Prompt, mode: "normal" | "shell", comments: PromptHistoryComment[]) => void
}

type PromptHistoryState = typeof PromptHistoryState.Type

function createComposerHistoryStore(
  normal: Store<PromptHistoryState>,
  setNormal: SetStoreFunction<PromptHistoryState>,
  shell: Store<PromptHistoryState>,
  setShell: SetStoreFunction<PromptHistoryState>,
): ComposerHistoryStore {
  return {
    entries: (mode) => (mode === "shell" ? shell.entries : normal.entries),
    add(prompt, mode, comments) {
      const current = mode === "shell" ? shell : normal
      const setCurrent = mode === "shell" ? setShell : setNormal
      const next = prependHistoryEntry(current.entries, prompt, comments)

      if (next === current.entries) return
      setCurrent("entries", next)
    },
    remove(prompt, mode, comments) {
      const current = mode === "shell" ? shell : normal
      const setCurrent = mode === "shell" ? setShell : setNormal
      const next = removeHistoryEntry(current.entries, prompt, comments)

      if (next === current.entries) return
      setCurrent("entries", next)
    },
  }
}

export function createComposerHistory(target?: ReturnType<typeof Persist.prompt>, platform?: Platform) {
  if (!target) {
    const normal = createStore<PromptHistoryState>({ entries: [] })
    const shell = createStore<PromptHistoryState>({ entries: [] })

    return createComposerHistoryStore(...normal, ...shell)
  }

  // An old global list has no session attribution. Never replay it in a newly opened chat.
  const [normal, setNormal, normalInit] = persisted(
    { ...target, key: target.key + ":history", previousKey: undefined },
    PromptHistoryState,
    { entries: [] },
    platform,
  )

  const [shell, setShell, shellInit] = persisted(
    { ...target, key: target.key + ":history-shell", previousKey: undefined },
    PromptHistoryState,
    { entries: [] },
    platform,
  )

  const history = createComposerHistoryStore(normal, setNormal, shell, setShell)

  return {
    ...history,
    add(prompt: Prompt, mode: "normal" | "shell", comments: PromptHistoryComment[]) {
      const ready = mode === "shell" ? shellInit : normalInit

      if (!(ready instanceof Promise)) return history.add(prompt, mode, comments)
      const saved = clonePrompt(prompt)
      const metadata = clonePromptHistoryComments(comments)
      void ready.then(() => history.add(saved, mode, metadata))
    },
    remove(prompt: Prompt, mode: "normal" | "shell", comments: PromptHistoryComment[]) {
      const ready = mode === "shell" ? shellInit : normalInit

      if (!(ready instanceof Promise)) return history.remove(prompt, mode, comments)
      const saved = clonePrompt(prompt)
      const metadata = clonePromptHistoryComments(comments)
      void ready.then(() => history.remove(saved, mode, metadata))
    },
  }
}
