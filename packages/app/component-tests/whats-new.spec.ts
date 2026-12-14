import { expect, story } from "../../stories/playwright/story"

story("pages through release highlights without losing focus", async ({ mount, page }) => {
  await mount("app-dialog-whats-new--paged")
  const dialog = page.getByRole("dialog")
  const next = dialog.getByRole("button", { name: "Next", exact: true })

  await expect(dialog.getByRole("heading", { name: "Split panes" })).toBeVisible()
  await expect(next).toBeFocused()
  await page.keyboard.press("ArrowRight")
  await expect(dialog.getByRole("heading", { name: "Voice input" })).toBeVisible()
  await expect(next).toBeFocused()
  await page.keyboard.press("ArrowLeft")
  await expect(dialog.getByRole("heading", { name: "Split panes" })).toBeVisible()
  await next.click()
  await next.click()
  await expect(dialog.getByRole("heading", { name: "Session tabs" })).toBeVisible()
  const done = dialog.getByRole("button", { name: "Get started", exact: true })

  await expect(done).toBeFocused()
  await done.click()
  await expect(dialog).toBeHidden()
})

story("dismissing future release notes updates the preference and closes the dialog", async ({ mount, page }) => {
  const frame = await mount("app-dialog-whats-new--single")
  const dialog = page.getByRole("dialog")

  await dialog.getByRole("button", { name: "Don't show these in the future", exact: true }).click()
  await expect(dialog).toBeHidden()
  await expect(frame.getByText("Release notes disabled", { exact: true })).toBeVisible()
})
