import type { Jolli } from "@opencode/schema/jolli"

export type ReferenceTab = {
  readonly key: string
  readonly title: string
  readonly reference: Jolli.Reference
}

export type ReferenceTabs = {
  readonly tabs: readonly ReferenceTab[]
  readonly active?: string
  readonly generation: number
}

export function openReferenceTab(state: ReferenceTabs, tab: ReferenceTab): ReferenceTabs {
  const tabs = state.tabs.some((item) => item.key === tab.key) ? state.tabs : [...state.tabs, tab]

  return { tabs, active: tab.key, generation: state.generation + 1 }
}

export function closeReferenceTab(state: ReferenceTabs, key: string): ReferenceTabs {
  const index = state.tabs.findIndex((tab) => tab.key === key)

  if (index < 0) return state
  const tabs = state.tabs.filter((tab) => tab.key !== key)

  if (state.active !== key) return { ...state, tabs }

  return { ...state, tabs, active: (tabs[index] ?? tabs[index - 1])?.key }
}
