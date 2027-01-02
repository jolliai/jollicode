import { Brand } from "@opencode/util/brand"
import { expect, sourceURL, story } from "../../stories/playwright/story"

story("the error page opens Jolli support for a failed connection", async ({ mount, page }) => {
  await mount("ui-line-comment--editor")

  const host = await page.evaluateHandle(
    async (url) => {
      const { mountSupport } = await import(url)

      return mountSupport()
    },
    sourceURL(new URL("./jolli-support.fixture.tsx", import.meta.url)),
  )

  const support = page.getByRole("button").filter({ hasText: Brand.supportEmail })
  await expect(support).toBeVisible()
  await support.click()
  expect(await host.evaluate((support) => support.opened)).toEqual([`mailto:${Brand.supportEmail}`])
  await host.evaluate((support) => support.unmount())
})
