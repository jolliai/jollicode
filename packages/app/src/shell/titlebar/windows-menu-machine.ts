export type DesktopMenuBarState = { status: "closed" } | { status: "open"; menu: string }

export type DesktopMenuBarEvent =
  | { type: "opened"; menu: string }
  | { type: "closed"; menu: string }
  | { type: "hovered"; menu: string }

export function transitionDesktopMenuBar(state: DesktopMenuBarState, event: DesktopMenuBarEvent): DesktopMenuBarState {
  if (event.type === "closed") {
    // The previous menu closes after another trigger has already opened its menu.
    if (state.status === "closed" || state.menu !== event.menu) return state

    return { status: "closed" }
  }

  if (event.type === "hovered" && state.status === "closed") return state

  if (state.status === "open" && state.menu === event.menu) return state

  return { status: "open", menu: event.menu }
}
