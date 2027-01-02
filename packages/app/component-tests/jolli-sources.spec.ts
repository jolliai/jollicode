import { expect, sourceURL, story } from "../../stories/playwright/story"

const modules = {
  sources: sourceURL(new URL("../../gui-plugins/src/jolli/sources.fixture.tsx", import.meta.url)),
  host: sourceURL(new URL("./plugin-host.fixture.tsx", import.meta.url)),
}

story(
  "a worksheet, submission and feedback open at the selected task, with no duplicate or stale links",
  async ({ mount, page }) => {
    await mount("ui-line-comment--editor")

    const host = await page.evaluateHandle(async (modules) => {
      const [{ mountSources }, { mountPlugins }] = await Promise.all([import(modules.sources), import(modules.host)])

      return mountSources(mountPlugins)
    }, modules)

    const panel = page.getByTestId("answer-sources")
    const current = panel.locator("section").filter({ hasText: "Explain the feedback" })
    await expect(current.getByRole("link")).toHaveCount(3)
    await expect(panel.locator("section").filter({ hasText: "Earlier work" }).getByRole("link")).toHaveCount(0)
    const worksheet = new URL("/learn/1/assignments/5", page.url()).href
    await page.context().route(worksheet, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: '<h1>Pointers lab</h1><p id="task-9">My solution</p><p id="feedback-9">Review notes</p>',
      }),
    )

    for (const [name, hash] of [
      ["Pointers lab", ""],
      ["My solution", "#task-9"],
      ["Review notes", "#feedback-9"],
    ]) {
      const opened = page.context().waitForEvent("page")
      await current.getByRole("link", { name }).click()
      const target = await opened
      await expect(target).toHaveURL(worksheet + hash)
      await expect(target.locator(hash || "h1")).toHaveText(name)
      await target.close()
    }

    await host.evaluate((host: { unmount(): void }) => host.unmount())
  },
)
