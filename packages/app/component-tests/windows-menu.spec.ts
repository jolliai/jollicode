import { expect, story } from "../../stories/playwright/story"

story(
  "desktop menu labels stay visible and an open menu follows the pointer across labels",
  async ({ page, mount }, testInfo) => {
    const root = await mount("app-desktop-window-menu--menu-bar")

    await expect(root.getByRole("button")).toHaveText(["File", "Edit", "View", "Help"])
    await root.screenshot({ path: testInfo.outputPath("desktop-window-menu.png") })
    await root.getByRole("button", { name: "File", exact: true }).click()
    await expect(page.getByRole("menuitem", { name: "New Session", exact: true })).toBeVisible()
    await root.getByRole("button", { name: "Edit", exact: true }).hover()
    await expect(page.getByRole("menuitem", { name: /^Copy/ })).toBeVisible()
    await expect(page.getByRole("menuitem", { name: "New Session", exact: true })).toBeHidden()
    await page.getByRole("menuitem", { name: /^Copy/ }).click()
    await expect(root.getByRole("status")).toHaveText("edit.copy")
    await root.getByRole("button", { name: "View", exact: true }).hover()
    await expect(page.getByRole("menu")).toHaveCount(0)
    await root.getByRole("button", { name: "File", exact: true }).click()
    await page.getByRole("menuitem", { name: "New Session", exact: true }).click()
    await expect(root.getByRole("status")).toHaveText("tab.new")
  },
)
