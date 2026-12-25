import type { BoxRenderable, MouseEvent } from "@opentui/core"

/**
 * The mouse handlers of a drawn button. It runs when it is pressed and released, not when a drag that began elsewhere,
 * of a scrollbar or a selection, ends on it. Its text needs `selectable={false}`: a press on text that can be selected
 * starts a selection, whose release the button may never hear.
 */
export function onPress(run: () => void) {
  let pressed = false
  return {
    onMouseDown() {
      pressed = true
    },
    onMouseUp(this: BoxRenderable, event: MouseEvent) {
      // A button pressed and then dragged off hears the release too, wherever it happens.
      const inside =
        event.x >= this.x && event.x < this.x + this.width && event.y >= this.y && event.y < this.y + this.height
      const clicked = pressed && inside
      pressed = false
      if (clicked) run()
    },
  }
}
