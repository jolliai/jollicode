import { expect, story } from "../../stories/playwright/story"

story("the todo list stays above the editor as the session narrows", async ({ mount, page }) => {
  await page.setViewportSize({ width: 1120, height: 800 })
  const component = await mount("session-todo-pill--collapsed")
  const pill = component.locator('[data-slot="session-todo-pill"]')
  const panel = page.locator('[data-slot="session-todo-panel"]')
  const editor = component.getByRole("textbox")
  await pill.click()
  await expect(panel.locator('[data-slot="session-todo-row"]')).toHaveCount(7)
  await page.setViewportSize({ width: 390, height: 680 })
  await expect(panel).toBeInViewport({ ratio: 0.99 })
  await expect(editor).toBeVisible()
  await expect
    .poll(async () => {
      const list = await panel.boundingBox()
      const input = await editor.boundingBox()

      return !!list && !!input && list.y + list.height <= input.y
    })
    .toBe(true)
  await page.keyboard.press("Escape")
  await expect(panel).toBeHidden()
  await expect(pill).toBeInViewport()
  await editor.click()
  await expect(editor).toBeFocused()
})
